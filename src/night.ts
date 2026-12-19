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
import { existsSync, rmSync } from "node:fs";
import { omegaSpendSince } from "./agent.js";
import { getBaseline, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import { runFixer, type FixResult, type TestTask } from "./fixer.js";
import { log } from "./log.js";
import { recallLessons, rememberLesson } from "./memory.js";
import { planTasks } from "./planner.js";
import { tirionSpend, writeMorningReport } from "./reporter.js";
import { sleep } from "./retry.js";
import { GAPS_FILE, runScout, type ScoutReport } from "./scout.js";
import { runSkeptic, type Verdict } from "./skeptic.js";
import { readJson, writeJsonAtomic } from "./state.js";

const NIGHT_FILE = ".omega/current-night.json";
const journal = new FileOmegaDurableTaskJournalStore(".omega/journal.jsonl");
const STOP_FILE = ".omega/STOP"; // kill switch: create this file to end the shift cleanly
const IDLE_CHECK_MS = 60_000; // while idle, look for the STOP file every minute...
const IDLE_LOG_MS = 15 * 60_000; // ...but only write an "idle" log line every 15 minutes
const RETRY_PAUSE_MS = 60_000; // wait before a fresh attempt at a failed step
const TASK_ATTEMPTS = 3;
const PLAN_ATTEMPTS = 20; // planning must not give up easily: without a plan the whole night is lost

const stopRequested = () => existsSync(STOP_FILE);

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
  if (stopRequested()) {
    rmSync(STOP_FILE, { force: true });
    log("night", `Removed an old ${STOP_FILE} left over from an earlier night`);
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

/** Attempt 1 uses the night's id as its epoch; later attempts get their own epoch, so Omega runs them fresh. */
const epochFor = (nightId: string, attempt: number) => (attempt === 1 ? nightId : `${nightId}-attempt${attempt}`);

/**
 * Runs one durable task through Omega. Steps that already succeeded are replayed from the journal;
 * a step that was interrupted (started, never finished) is taken over and run again.
 * Omega never re-runs a failed step inside an epoch, so a failure gets a fresh attempt in a new epoch
 * (up to maxAttempts in total, counted across restarts). Returns null once every attempt has failed.
 */
async function runDurable(
  taskId: string,
  nightId: string,
  steps: OmegaDurableTaskStepDefinition[],
  maxAttempts = TASK_ATTEMPTS,
  attempt = 1,
): Promise<OmegaDurableTaskEpochReceipt | null> {
  const epochId = epochFor(nightId, attempt);
  const recovery = await planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds: steps.map((step) => step.stepId) });
  if (recovery.failedStepIds.length > 0) {
    if (attempt >= maxAttempts) {
      log("night", `${taskId}: all ${maxAttempts} attempts failed tonight (last at ${recovery.failedStepIds.join(", ")}); giving up on it`);
      return null;
    }
    return runDurable(taskId, nightId, steps, maxAttempts, attempt + 1); // that attempt failed before a restart
  }
  if (recovery.completedStepIds.length > 0 && recovery.decision !== "terminal") {
    log("night", `${taskId}: replaying finished step(s) ${recovery.completedStepIds.join(", ")} from Omega's journal`);
  }
  if (recovery.startedStepIds.length > 0) {
    log("night", `${taskId}: step(s) ${recovery.startedStepIds.join(", ")} were interrupted; running them again`);
  }
  const receipt = await runOmegaDurableTaskEpoch({
    taskId,
    epochId,
    steps,
    journal,
    takeOverStepIds: recovery.startedStepIds, // safe: on one laptop, an interrupted step's process is gone
    claimLeaseMs: 60 * 60_000, // longer than any single step (Tirion is capped at 15 min)
  });
  if (receipt.status === "failed" && attempt < maxAttempts) {
    const failed = receipt.steps.find((step) => step.status === "failed");
    log("night", `${taskId}: attempt ${attempt}/${maxAttempts} failed at ${failed?.stepId ?? "?"} (${failed?.error ?? "unknown error"}); trying again in ${RETRY_PAUSE_MS / 60_000} min`);
    await sleep(RETRY_PAUSE_MS);
    return runDurable(taskId, nightId, steps, maxAttempts, attempt + 1);
  }
  return receipt;
}

/** Sonar first; if Sonar is unreachable, the last saved scan is better than losing the night. */
async function scoutOrLastScan(): Promise<ScoutReport> {
  try {
    return await runScout();
  } catch (error) {
    const last = readJson<ScoutReport>(GAPS_FILE);
    if (!last) throw error;
    log("scout", `SonarQube Cloud unreachable (${(error as Error).message}); using the last scan from ${last.scannedAt}`);
    return last;
  }
}

/** Start of the night: Scout + baseline + Planner, journaled so a restart doesn't re-plan. */
async function planNight(nightId: string): Promise<TestTask[]> {
  const receipt = await runDurable("plan", nightId, [
    { stepId: "scout", stepKind: "activity", handler: async () => ({ result: toJson(await scoutOrLastScan()) }) },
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
  ], PLAN_ATTEMPTS);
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
  if (!receipt) return { task, fix: null, verdict: null, error: `failed ${TASK_ATTEMPTS} times tonight` };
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

/** Keeps the night alive (and the log ticking) until the end time, or until someone creates the STOP file. */
async function idleUntil(stopAt: number, lastLogAt = 0): Promise<void> {
  const remainingMs = stopAt - Date.now();
  if (remainingMs <= 0 || stopRequested()) return;
  let loggedAt = lastLogAt;
  if (Date.now() - lastLogAt >= IDLE_LOG_MS) {
    log("night", `No work left. Idle; ${Math.round(remainingMs / 60_000)} min until the shift ends`);
    loggedAt = Date.now();
  }
  await sleep(Math.min(IDLE_CHECK_MS, remainingMs));
  await idleUntil(stopAt, loggedAt);
}

export async function runNight(): Promise<TaskOutcome[]> {
  const night = currentNight();
  const stopAt = Date.parse(night.startedAt) + config.nightHours * 60 * 60_000;
  log("night", `Shift ends ${new Date(stopAt).toISOString()}; budget $${config.budgetUsd.toFixed(2)}`);

  const tasks = await planNight(night.nightId);
  const outcomes: TaskOutcome[] = [];
  const spentUsd = () => tirionSpend(outcomes) + omegaSpendSince(night.startedAt); // Tirion + every Omega agent call
  let stopReason: string | undefined;
  const canContinue = () => {
    if (stopReason) return false;
    if (stopRequested()) stopReason = `stopped by a human (${STOP_FILE})`;
    else if (Date.now() >= stopAt) stopReason = "shift time was up";
    else if (spentUsd() >= config.budgetUsd) stopReason = `budget reached ($${spentUsd().toFixed(2)} of $${config.budgetUsd.toFixed(2)})`;
    if (stopReason) log("night", `Stopping before the next task: ${stopReason}`);
    return !stopReason;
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
  log("night", `Work done: ${accepted} accepted, ${outcomes.length - accepted} not accepted, ~$${spentUsd().toFixed(2)} spent`);
  writeJsonAtomic(".omega/outcomes.json", outcomes);

  // The Morning Report and the pull request, as one more durable step (a restart won't open a second PR).
  const report = await runDurable("report", night.nightId, [
    { stepId: "report", stepKind: "activity", handler: async () => ({ result: toJson(await writeMorningReport(night, outcomes, tasks.length, stopReason)) }) },
  ]);
  const reportStep = report?.steps.find((step) => step.stepId === "report");
  if (reportStep?.status === "failed") log("night", `Morning Report FAILED: ${reportStep.error ?? "unknown error"}`);

  await idleUntil(stopAt);
  if (stopRequested()) {
    rmSync(STOP_FILE, { force: true });
    log("night", `Ending the shift early because of ${STOP_FILE} (file removed)`);
  }
  writeJsonAtomic(NIGHT_FILE, { ...night, finished: true });
  log("night", "Shift over");
  return outcomes;
}
