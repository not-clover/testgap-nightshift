// NIGHT SHIFT: the whole team, run as Omega durable tasks.
// Every step is journaled by Omega. Pull the plug at any moment and run `npm run night` again:
// finished steps are replayed from the journal (not redone), and an interrupted step is re-run safely.
import {
  FileOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskEpochReceipt,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import { getBaseline, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import { runFixer, type FixResult, type TestTask } from "./fixer.js";
import { log } from "./log.js";
import { recallLessons, rememberLesson } from "./memory.js";
import { planTasks } from "./planner.js";
import { writeMorningReport } from "./reporter.js";
import { sleep } from "./retry.js";
import { runScout, type ScoutReport } from "./scout.js";
import { runSkeptic, type Verdict } from "./skeptic.js";
import { readJson, writeJsonAtomic } from "./state.js";

const NIGHT_FILE = ".omega/current-night.json";
const journal = new FileOmegaDurableTaskJournalStore(".omega/journal.jsonl");
const IDLE_CHECK_MS = 15 * 60_000; // when there's no work left, log and look again every 15 minutes

/** Which night we're in. A restart continues the same night instead of starting a new one. */
interface NightInfo {
  nightId: string;
  startedAt: string;
  finished: boolean;
}

/** What one task produced (rebuilt from Omega's journal on every restart). */
export interface TaskOutcome {
  task: TestTask;
  fix: FixResult | null;
  verdict: Verdict | null;
  error?: string;
}

function currentNight(): NightInfo {
  const saved = readJson<NightInfo>(NIGHT_FILE);
  if (saved && !saved.finished) {
    log("night", `Resuming night ${saved.nightId} (started ${saved.startedAt})`);
    return saved;
  }
  const startedAt = new Date().toISOString();
  const night: NightInfo = { nightId: `night-${startedAt.slice(0, 16).replace(":", "")}`, startedAt, finished: false };
  writeJsonAtomic(NIGHT_FILE, night);
  log("night", `Starting ${night.nightId}`);
  return night;
}

/** Omega's journal stores JSON. Our typed results are plain JSON objects, so this conversion is safe. */
const toJson = (value: unknown) => value as JsonValue;
const fromJson = <T>(value: JsonValue | undefined) => value as unknown as T;

/**
 * Runs one durable task through Omega. Steps that already succeeded are replayed from the journal;
 * a step that was interrupted (started, never finished) is taken over and run again.
 * Returns null if this task already failed earlier tonight (Omega won't re-run a failed step).
 */
async function runDurable(taskId: string, epochId: string, steps: OmegaDurableTaskStepDefinition[]): Promise<OmegaDurableTaskEpochReceipt | null> {
  const recovery = await planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds: steps.map((step) => step.stepId) });
  if (recovery.failedStepIds.length > 0) {
    log("night", `${taskId}: failed earlier tonight (${recovery.failedStepIds.join(", ")}); not retrying it`);
    return null;
  }
  if (recovery.completedStepIds.length > 0 && recovery.decision !== "terminal") {
    log("night", `${taskId}: replaying finished step(s) ${recovery.completedStepIds.join(", ")} from Omega's journal`);
  }
  if (recovery.startedStepIds.length > 0) {
    log("night", `${taskId}: step(s) ${recovery.startedStepIds.join(", ")} were interrupted; running them again`);
  }
  return runOmegaDurableTaskEpoch({
    taskId,
    epochId,
    steps,
    journal,
    takeOverStepIds: recovery.startedStepIds, // safe: on one laptop, an interrupted step's process is gone
    claimLeaseMs: 60 * 60_000, // longer than any single step (Tirion is capped at 15 min)
  });
}

/** Start of the night: Scout + baseline + Planner, journaled so a restart doesn't re-plan. */
async function planNight(epochId: string): Promise<TestTask[]> {
  const receipt = await runDurable("plan", epochId, [
    { stepId: "scout", stepKind: "activity", handler: async () => ({ result: toJson(await runScout()) }) },
    { stepId: "baseline", stepKind: "activity", handler: async () => ({ result: toJson(await getBaseline()) }) },
    {
      stepId: "plan",
      stepKind: "activity",
      handler: async (context) => {
        const scout = fromJson<ScoutReport>(context.priorResults.scout);
        const baseline = fromJson<CoverageSnapshot>(context.priorResults.baseline);
        return { result: toJson(await planTasks(scout.gaps, baseline.missingByFile)) };
      },
    },
  ]);
  if (receipt?.status !== "succeeded") throw new Error(`Planning failed: ${receipt?.summary ?? "it failed earlier tonight"}`);
  const tasks = fromJson<TestTask[]>(receipt.steps.find((step) => step.stepId === "plan")?.result);
  log("night", `Plan: ${tasks.length} tasks`);
  return tasks;
}

/** One task, as three durable steps: fix (Tirion) -> check (Skeptic) -> learn (Omega memory). */
async function runTask(task: TestTask, epochId: string): Promise<TaskOutcome> {
  const receipt = await runDurable(task.id, epochId, [
    {
      stepId: "fix",
      stepKind: "activity",
      handler: async () => {
        const lessons = await recallLessons(task.sourceFile);
        return { result: toJson(await runFixer({ ...task, lessons })) };
      },
    },
    {
      stepId: "check",
      stepKind: "activity",
      handler: async (context) => ({ result: toJson(await runSkeptic(task, fromJson<FixResult>(context.priorResults.fix))) }),
    },
    {
      stepId: "learn",
      stepKind: "activity",
      handler: async (context) => {
        const verdict = fromJson<Verdict>(context.priorResults.check);
        if (verdict.accepted) return { result: { learned: false } };
        const weak = verdict.review?.weakTests.length ? ` Weak tests: ${verdict.review.weakTests.join(", ")}.` : "";
        await rememberLesson(`A task on ${task.sourceFile} was rejected because: ${verdict.reasons.join("; ")}.${weak}`, task.sourceFile);
        return { result: { learned: true } };
      },
    },
  ]);
  if (!receipt) return { task, fix: null, verdict: null, error: "failed earlier tonight" };
  const resultOf = (stepId: string) => receipt.steps.find((step) => step.stepId === stepId)?.result;
  const failedStep = receipt.steps.find((step) => step.status === "failed");
  if (failedStep) log("night", `${task.id}: step ${failedStep.stepId} FAILED: ${failedStep.error ?? "unknown error"}`);
  return {
    task,
    fix: fromJson<FixResult | null>(resultOf("fix") ?? null),
    verdict: fromJson<Verdict | null>(resultOf("check") ?? null),
    error: failedStep ? `${failedStep.stepId}: ${failedStep.error ?? "failed"}` : undefined,
  };
}

/**
 * Runs tasks strictly one after another (they share one Git checkout of the target repo),
 * stopping early when time or budget runs out. Written as recursion rather than a loop with
 * `await` inside, which keeps the "one at a time" intent explicit.
 */
async function runInOrder(tasks: TestTask[], epochId: string, outcomes: TaskOutcome[], canContinue: () => boolean): Promise<void> {
  const [next, ...rest] = tasks;
  if (!next || !canContinue()) return;
  outcomes.push(await runTask(next, epochId));
  await runInOrder(rest, epochId, outcomes, canContinue);
}

const spentUsd = (outcomes: TaskOutcome[]) => outcomes.reduce((sum, outcome) => sum + (outcome.fix?.tirion.estimatedUsd ?? 0), 0);

/** Keeps the night alive (and the log ticking) until the end time. */
async function idleUntil(stopAt: number): Promise<void> {
  const remainingMs = stopAt - Date.now();
  if (remainingMs <= 0) return;
  log("night", `No work left. Idle; ${Math.round(remainingMs / 60_000)} min until the shift ends`);
  await sleep(Math.min(IDLE_CHECK_MS, remainingMs));
  await idleUntil(stopAt);
}

export async function runNight(): Promise<TaskOutcome[]> {
  const night = currentNight();
  const stopAt = Date.parse(night.startedAt) + config.nightHours * 60 * 60_000;
  log("night", `Shift ends ${new Date(stopAt).toISOString()}; budget $${config.budgetUsd.toFixed(2)}`);

  const tasks = await planNight(night.nightId);
  const outcomes: TaskOutcome[] = [];
  const canContinue = () => {
    if (Date.now() >= stopAt) {
      log("night", "Shift time is up; stopping before the next task");
      return false;
    }
    if (spentUsd(outcomes) >= config.budgetUsd) {
      log("night", `Budget reached ($${spentUsd(outcomes).toFixed(2)}); stopping before the next task`);
      return false;
    }
    return true;
  };

  // Pass 1: every planned task.
  await runInOrder(tasks, night.nightId, outcomes, canContinue);

  // Pass 2: retry each rejected task once, telling the Fixer exactly why it was rejected.
  const retries: TestTask[] = outcomes
    .filter((outcome) => outcome.verdict && !outcome.verdict.accepted && !outcome.task.id.endsWith("-retry"))
    .map((outcome) => ({ ...outcome.task, id: `${outcome.task.id}-retry`, feedback: outcome.verdict?.reasons.join("; ") }));
  if (retries.length > 0) log("night", `Retrying ${retries.length} rejected task(s) with the Skeptic's feedback`);
  await runInOrder(retries, night.nightId, outcomes, canContinue);

  const accepted = outcomes.filter((outcome) => outcome.verdict?.accepted).length;
  log("night", `Work done: ${accepted} accepted, ${outcomes.length - accepted} not accepted, ~$${spentUsd(outcomes).toFixed(2)} spent`);
  writeJsonAtomic(".omega/outcomes.json", outcomes);

  // The Morning Report and the pull request, as one more durable step (a restart won't open a second PR).
  const report = await runDurable("report", night.nightId, [
    { stepId: "report", stepKind: "activity", handler: async () => ({ result: toJson(await writeMorningReport(night, outcomes, tasks.length)) }) },
  ]);
  const reportStep = report?.steps.find((step) => step.stepId === "report");
  if (reportStep?.status === "failed") log("night", `Morning Report FAILED: ${reportStep.error ?? "unknown error"}`);

  await idleUntil(stopAt);
  writeJsonAtomic(NIGHT_FILE, { ...night, finished: true });
  log("night", "Shift over");
  return outcomes;
}
