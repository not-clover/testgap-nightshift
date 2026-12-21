// SAVED NIGHT DATA: rebuilds the Morning Report input for a night from the state the agents already
// wrote (.omega/journal.jsonl, outcomes.json, gaps.json, baseline, reviewer eval). No AI, no network.
import { existsSync, readFileSync } from "node:fs";
import type { CoverageSnapshot } from "./checks.js";
import { kindOf, rootOf, type FixResult, type TestTask } from "./fixer.js";
import type { GateRound, PublishResult } from "./gate.js";
import { mutantTask } from "./hunter.js";
import type { NightPlan } from "./night.js";
import { type HuntResult, latestShippedPerRoot, type TaskOutcome } from "./outcomes.js";
import type { ReportInput } from "./reporter.js";
import type { ReviewerEvalResult } from "./reviewer-eval.js";
import { gapsFile, type ScoutReport } from "./scout.js";
import type { PullRequestGate, SonarIssue } from "./sonar.js";
import type { Verdict } from "./skeptic.js";
import { readJson, statePath } from "./state.js";

interface NightInfo {
  nightId: string;
  startedAt: string;
  finished: boolean;
}

interface JournalRecord {
  taskId: string;
  epochId: string;
  stepId: string;
  status: string;
  result?: unknown;
  error?: string;
  createdAt: string;
}

interface SavedOutcomes {
  outcomes: TaskOutcome[];
  hunts: HuntResult[];
  rounds: GateRound[];
}

const EMPTY_SCOUT: ScoutReport = {
  scannedAt: "",
  project: { path: "", uncoveredLines: 0, linesToCover: 0, coverage: 0, cognitiveComplexity: 0 },
  gaps: [],
  issues: [],
};

const EMPTY_BASELINE: CoverageSnapshot = { commit: "", testsPassed: false, resultLine: "", totalPercent: 0, missingByFile: {} };
const TASK_STEPS = ["fix", "check", "learn"];
const RESERVED_TASK = (id: string) => id === "plan" || id === "report" || id.startsWith("hunt-") || /^publish-r\d+$/.test(id) || /^gate-r\d+$/.test(id);
const stepKey = (taskId: string, stepId: string) => `${taskId}\u0000${stepId}`;
const attemptOf = (epochId: string, nightId: string) => (epochId === nightId ? 1 : Number(/-attempt(\d+)$/.exec(epochId)?.[1] ?? 1));

/** Every journal record for one night, including records from its retry attempts. */
function readJournal(nightId: string): JournalRecord[] {
  const path = statePath("journal.jsonl");
  if (!existsSync(path)) return [];
  const records: JournalRecord[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as JournalRecord;
      if (record.epochId === nightId || record.epochId.startsWith(`${nightId}-attempt`)) records.push(record);
    } catch {
      // a half-written final line is not a night's result
    }
  }
  return records;
}

function latestNightInJournal(): string | undefined {
  const path = statePath("journal.jsonl");
  if (!existsSync(path)) return undefined;
  let latest: string | undefined;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const { epochId } = JSON.parse(line) as JournalRecord;
      const match = /^(night-\d{4}-\d{2}-\d{2}T\d{4})(?:-attempt\d+)?$/.exec(epochId);
      if (match && (!latest || match[1] > latest)) latest = match[1];
    } catch {
      // ignore a partial line
    }
  }
  return latest;
}

/** The night to report when the caller does not name one: the current/latest saved night. */
export function latestNightId(): string | undefined {
  return readJson<NightInfo>(statePath("current-night.json"))?.nightId ?? latestNightInJournal();
}

function nightStartFromId(nightId: string): string | undefined {
  const match = /^night-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})$/.exec(nightId);
  return match ? `${match[1]}T${match[2]}:${match[3]}:00.000Z` : undefined;
}

/** Planned tasks when the journal's plan step is missing: one base coverage task per chain. */
function plannedTasksFrom(outcomes: TaskOutcome[]): TestTask[] {
  const byRoot = new Map<string, TestTask>();
  for (const outcome of outcomes) {
    if (kindOf(outcome.task) !== "coverage") continue;
    const root = rootOf(outcome.task);
    const base: TestTask = { ...outcome.task, id: root, rootId: undefined };
    if (!byRoot.has(root) || outcome.task.id === root) byRoot.set(root, base);
  }
  return [...byRoot.values()];
}

function lastActivity(outcomes: TaskOutcome[], hunts: HuntResult[], rounds: GateRound[]): string | undefined {
  const times = [
    ...outcomes.map((outcome) => outcome.verdict?.checkedAt),
    ...hunts.map((hunt) => hunt.finishedAt),
    ...rounds.map((round) => round.publish.pushedAt),
  ].filter((time): time is string => Boolean(time));
  return times.sort().at(-1);
}

/**
 * Loads one night's report input from saved state. The journal is the per-night record; outcomes.json
 * is used for the latest night when it was written by that night's wrap-up, or when no journal exists.
 */
export function loadSavedReportInput(nightIdArg?: string): ReportInput {
  const nightId = nightIdArg ?? latestNightId();
  if (!nightId) throw new Error("No saved night found. Run a night first, or pass a night id.");

  const current = readJson<NightInfo>(statePath("current-night.json"));
  const currentMatches = current?.nightId === nightId;
  const records = readJournal(nightId);
  const hasJournal = records.length > 0;
  const saved = readJson<SavedOutcomes>(statePath("outcomes.json"));

  const succeeded = new Map<string, JournalRecord>();
  const byTask = new Map<string, JournalRecord[]>();
  for (const record of records) {
    if (record.status === "succeeded" && record.result !== undefined) succeeded.set(stepKey(record.taskId, record.stepId), record);
    const taskRecords = byTask.get(record.taskId) ?? [];
    taskRecords.push(record);
    byTask.set(record.taskId, taskRecords);
  }
  const resultOf = (taskId: string, stepId: string) => succeeded.get(stepKey(taskId, stepId))?.result;
  const firstAt = (taskId: string) => (byTask.get(taskId) ?? []).map((record) => record.createdAt).sort()[0];
  const hasReport = resultOf("report", "report") !== undefined;

  // outcomes.json is overwritten by each night's wrap-up. Use it only when it belongs to this night.
  const useSaved = Boolean(saved) && (currentMatches ? Boolean(current?.finished) || hasReport : !current ? !hasJournal || hasReport : false);
  if (!hasJournal && !useSaved && !currentMatches) {
    throw new Error(`No saved data for night "${nightId}" in ${statePath(".")}.`);
  }

  const planTaskResult = resultOf("plan", "plan");
  const planTasks = Array.isArray(planTaskResult) ? (planTaskResult as TestTask[]) : undefined;
  const planById = new Map((planTasks ?? []).map((task) => [task.id, task]));
  const savedTasks = new Map((useSaved ? saved?.outcomes ?? [] : []).map((outcome) => [outcome.task.id, outcome.task]));

  const huntResults = [...byTask.keys()]
    .filter((id) => id.startsWith("hunt-"))
    .map((id) => resultOf(id, "hunt") as HuntResult | undefined)
    .filter((hunt): hunt is HuntResult => Boolean(hunt))
    .sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));

  const baseTaskFor = (id: string): TestTask | undefined => {
    const known = planById.get(id) ?? savedTasks.get(id);
    if (known) return known;
    if (!id.startsWith("m-")) return undefined;
    const hunt = huntResults.find((item) => item.id.replace(/^hunt-/, "m-") === id);
    return hunt ? mutantTask(hunt) ?? undefined : undefined;
  };

  const taskFor = (id: string): TestTask | undefined => {
    const direct = baseTaskFor(id);
    if (direct) return direct;
    const retryRoot = id.endsWith("-retry") ? id.slice(0, -"-retry".length) : undefined;
    if (retryRoot) {
      const base = baseTaskFor(retryRoot);
      if (base) return { ...base, id, rootId: retryRoot };
    }
    const sonarFix = /^(.*)-sonar\d+$/.exec(id);
    if (sonarFix) {
      const base = baseTaskFor(sonarFix[1]);
      if (base) return { ...base, id, rootId: rootOf(base), kind: "sonar-fix" };
    }
    return undefined;
  };

  const errorFor = (taskId: string): string | undefined => {
    const taskRecords = (byTask.get(taskId) ?? []).filter((record) => TASK_STEPS.includes(record.stepId));
    const lastAttempt = Math.max(...taskRecords.map((record) => attemptOf(record.epochId, nightId)));
    const last = taskRecords.filter((record) => attemptOf(record.epochId, nightId) === lastAttempt);
    const failed = TASK_STEPS.map((stepId) => last.find((record) => record.stepId === stepId && record.status === "failed")).find(Boolean);
    if (failed) return `${failed.stepId}: ${failed.error ?? "failed"}`;
    const hasStep = (stepId: string) => last.some((record) => record.stepId === stepId && record.status === "succeeded" && record.result !== undefined);
    if (!hasStep("fix") || !hasStep("check")) return "every attempt failed tonight";
    return undefined;
  };

  const journalOutcomes: TaskOutcome[] = [...byTask.keys()]
    .filter((id) => !RESERVED_TASK(id))
    .filter((id) => (byTask.get(id) ?? []).some((record) => TASK_STEPS.includes(record.stepId)))
    .sort((a, b) => (firstAt(a) ?? "").localeCompare(firstAt(b) ?? "") || a.localeCompare(b))
    .map((id) => {
      const task = taskFor(id) ?? { id, sourceFile: "", uncoveredLines: "", brief: "" };
      const fix = resultOf(id, "fix") as FixResult | undefined;
      const verdict = resultOf(id, "check") as Verdict | undefined;
      const error = errorFor(id);
      return { task, fix: fix ?? null, verdict: verdict ?? null, ...(error ? { error } : {}) };
    });

  const outcomes = useSaved ? saved?.outcomes ?? [] : journalOutcomes;
  const hunts = useSaved ? saved?.hunts ?? [] : huntResults;

  const journalRounds: GateRound[] = [...new Set([...byTask.keys()].flatMap((id) => {
    const publish = /^publish-r(\d+)$/.exec(id);
    const gate = /^gate-r(\d+)$/.exec(id);
    return publish ? [Number(publish[1])] : gate ? [Number(gate[1])] : [];
  }))]
    .sort((a, b) => a - b)
    .map((round) => {
      const published = resultOf(`publish-r${round}`, "publish") as PublishResult | undefined;
      const checked = resultOf(`gate-r${round}`, "gate") as { gate: PullRequestGate | null; newIssues: SonarIssue[] } | undefined;
      const fixOutcomes = outcomes.filter((outcome) => outcome.task.kind === "sonar-fix" && outcome.task.id.endsWith(`-sonar${round}`));
      return {
        round,
        publish: published ?? {
          branch: null,
          prUrl: null,
          prNumber: null,
          headSha: null,
          shippedTaskIds: latestShippedPerRoot(outcomes).map((outcome) => outcome.task.id),
          note: "publishing failed",
        },
        gate: checked?.gate ?? null,
        newIssues: checked?.newIssues ?? [],
        fixTaskIds: fixOutcomes.map((outcome) => outcome.task.id),
        fixesAccepted: fixOutcomes.filter((outcome) => outcome.verdict?.accepted).length,
      };
    });
  const rounds = useSaved ? saved?.rounds ?? [] : journalRounds;

  const scout = (resultOf("plan", "scout") as ScoutReport | undefined) ?? readJson<ScoutReport>(gapsFile()) ?? EMPTY_SCOUT;
  const baseline = (resultOf("plan", "baseline") as CoverageSnapshot | undefined) ?? readJson<CoverageSnapshot>(statePath("baseline-coverage.json")) ?? EMPTY_BASELINE;
  const reviewerEvalResult = resultOf("plan", "reviewer-eval");
  const reviewerEval = (reviewerEvalResult !== undefined ? reviewerEvalResult : readJson<ReviewerEvalResult>(statePath("reviewer-eval.json"))) as ReviewerEvalResult | null | undefined;

  const startedAt = currentMatches && current
    ? current.startedAt
    : records.map((record) => record.createdAt).sort()[0] ?? nightStartFromId(nightId) ?? new Date().toISOString();
  const asOf = records.map((record) => record.createdAt).sort().at(-1)
    ?? lastActivity(outcomes, hunts, rounds)
    ?? new Date().toISOString();

  return {
    night: { nightId, startedAt },
    plan: {
      scout,
      baseline,
      tasks: planTasks ?? plannedTasksFrom(outcomes),
      reviewerEval: reviewerEval ?? null,
    },
    outcomes,
    hunts,
    rounds,
    asOf,
  };
}
