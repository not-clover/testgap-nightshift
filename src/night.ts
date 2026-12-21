// NIGHT SHIFT: the whole team, run as Omega durable tasks.
//   start:   Scout (Sonar) -> baseline -> Planner -> reviewer eval (Omega EvalRunner)
//   pass 1:  every planned coverage task: Fixer (Tirion) -> Skeptic -> lesson (Omega memory)
//   pass 2:  rejected tasks again, continuing the same branch and Tirion session, with the Skeptic's reasons
//   pass 3:  mutant hunt: bugs the EXISTING tests miss -> Tirion tasks to catch them
//   wrap-up: one PR -> SonarQube Cloud quality gate -> Tirion fixes Sonar's findings -> Morning Report
// Pull the plug at any moment and start again: finished steps are replayed from Omega's journal.
import { existsSync, rmSync } from "node:fs";
import { omegaSpendSince } from "./agent.js";
import { getBaseline, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import { alreadyFinished, fromJson, runDurable, stepResult, toJson, type DurableStep } from "./durable.js";
import { runFixer, type FixResult, type TestTask } from "./fixer.js";
import { runSonarLoop } from "./gate.js";
import { mutantTask, mutantTimeoutSeconds, planHunts, runHunt } from "./hunter.js";
import { log } from "./log.js";
import { recallLessons, rememberLesson } from "./memory.js";
import type { HuntResult, TaskOutcome } from "./outcomes.js";
import { planTasks } from "./planner.js";
import { tirionSpend, writeMorningReport } from "./reporter.js";
import { sleep } from "./retry.js";
import { runReviewerEval, type ReviewerEvalResult } from "./reviewer-eval.js";
import { gapsFile, runScout, type ScoutReport } from "./scout.js";
import { runSkeptic, type Verdict } from "./skeptic.js";
import { readJson, statePath, writeJsonAtomic } from "./state.js";

export type { TaskOutcome } from "./outcomes.js";

const nightFile = () => statePath("current-night.json");
const stopFile = () => statePath("STOP"); // kill switch: create this file to end the shift cleanly
const IDLE_CHECK_MS = 60_000;
const IDLE_LOG_MS = 15 * 60_000;
const PLAN_ATTEMPTS = 20; // without a plan the whole night is lost, so planning must not give up easily
const TASK_STEPS = ["fix", "check", "learn"];

const stopRequested = () => existsSync(stopFile());

interface NightInfo {
  nightId: string;
  startedAt: string;
  finished: boolean;
}

export interface NightPlan {
  scout: ScoutReport;
  baseline: CoverageSnapshot;
  tasks: TestTask[];
  reviewerEval: ReviewerEvalResult | null;
}

function currentNight(): NightInfo {
  const saved = readJson<NightInfo>(nightFile());
  if (saved && !saved.finished) {
    log("night", `Resuming night ${saved.nightId} (started ${saved.startedAt})`);
    return saved;
  }
  if (stopRequested()) {
    rmSync(stopFile(), { force: true });
    log("night", `Removed an old ${stopFile()} left over from an earlier night`);
  }
  const startedAt = new Date().toISOString();
  const night: NightInfo = { nightId: `night-${startedAt.slice(0, 16).replace(":", "")}`, startedAt, finished: false };
  writeJsonAtomic(nightFile(), night);
  log("night", `Starting ${night.nightId}`);
  return night;
}

/** Sonar first; if Sonar is unreachable, the last saved scan is better than losing the night. */
async function scoutOrLastScan(): Promise<ScoutReport> {
  try {
    return await runScout();
  } catch (error) {
    const last = readJson<ScoutReport>(gapsFile());
    if (!last) throw error;
    log("scout", `SonarQube Cloud unreachable (${(error as Error).message}); using the last scan from ${last.scannedAt}`);
    return { ...last, issues: last.issues ?? [] };
  }
}

/** A failed eval must not lose the night: then the AI review alone is simply not trusted. */
async function evalOrNull(): Promise<ReviewerEvalResult | null> {
  try {
    return await runReviewerEval();
  } catch (error) {
    log("eval", `Reviewer eval failed (${(error as Error).message}); the AI review alone is not trusted tonight`);
    return null;
  }
}

/** Start of the night, journaled so a restart doesn't re-plan. */
async function planNight(nightId: string): Promise<NightPlan> {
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
    { stepId: "reviewer-eval", stepKind: "activity", handler: async () => ({ result: toJson(await evalOrNull()) }) },
  ], PLAN_ATTEMPTS);
  if (receipt?.status !== "succeeded") throw new Error(`Planning failed: ${receipt?.summary ?? "it failed earlier tonight"}`);
  const plan: NightPlan = {
    scout: stepResult<ScoutReport>(receipt, "scout")!,
    baseline: stepResult<CoverageSnapshot>(receipt, "baseline")!,
    tasks: stepResult<TestTask[]>(receipt, "plan") ?? [],
    reviewerEval: stepResult<ReviewerEvalResult | null>(receipt, "reviewer-eval") ?? null,
  };
  log("night", `Plan: ${plan.tasks.length} coverage tasks`);
  return plan;
}

function taskSteps(task: TestTask, trustReviewerAlone: boolean): DurableStep[] {
  return [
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
      handler: async (context) => ({ result: toJson(await runSkeptic(task, fromJson<FixResult>(context.priorResults.fix), { trustReviewerAlone })) }),
    },
    {
      stepId: "learn",
      stepKind: "activity",
      handler: async (context) => {
        const verdict = fromJson<Verdict>(context.priorResults.check);
        if (verdict.accepted) return { result: { learned: null } };
        const weak = verdict.review?.weakTests.length ? ` Weak tests: ${verdict.review.weakTests.join(", ")}.` : "";
        return { result: { learned: await rememberLesson(`${verdict.reasons.join("; ")}.${weak}`, task.sourceFile, task.brief) } };
      },
    },
  ];
}

/** One task, as three durable steps: fix (Tirion) -> check (Skeptic) -> learn (Omega memory). */
async function runTask(task: TestTask, nightId: string, trustReviewerAlone: boolean): Promise<TaskOutcome> {
  const receipt = await runDurable(task.id, nightId, taskSteps(task, trustReviewerAlone));
  if (!receipt) return { task, fix: null, verdict: null, error: "every attempt failed tonight" };
  const failedStep = receipt.steps.find((step) => step.status === "failed");
  if (failedStep) log("night", `${task.id}: step ${failedStep.stepId} FAILED: ${failedStep.error ?? "unknown error"}`);
  return {
    task,
    fix: stepResult<FixResult>(receipt, "fix") ?? null,
    verdict: stepResult<Verdict>(receipt, "check") ?? null,
    error: failedStep ? `${failedStep.stepId}: ${failedStep.error ?? "failed"}` : undefined,
  };
}

/** A rejected coverage task, tried once more: same branch and test file, same Tirion session, with the reasons. */
export function retryTask(outcome: TaskOutcome): TestTask {
  const fix = outcome.fix;
  return {
    ...outcome.task,
    id: `${outcome.task.id}-retry`,
    rootId: outcome.task.id,
    feedback: outcome.verdict?.reasons.join("; "),
    startFrom: fix?.committed ? { branch: fix.branch, testFile: fix.testFile, sessionId: fix.tirion.sessionId } : undefined,
  };
}

/** Keeps the night alive (and the log ticking) until the end time, or until someone creates the STOP file. */
async function idleUntil(stopAt: number): Promise<void> {
  let loggedAt = 0;
  while (Date.now() < stopAt && !stopRequested()) {
    if (Date.now() - loggedAt >= IDLE_LOG_MS) {
      log("night", `Work and report done. Idle; ${Math.round((stopAt - Date.now()) / 60_000)} min until the shift ends`);
      loggedAt = Date.now();
    }
    await sleep(Math.min(IDLE_CHECK_MS, stopAt - Date.now()));
  }
}

/** Everything the passes of one night share. */
interface Shift {
  night: NightInfo;
  plan: NightPlan;
  workUntil: number;
  outcomes: TaskOutcome[];
  hunts: HuntResult[];
  stopReason?: string;
  run: (task: TestTask) => Promise<TaskOutcome>;
}

const spentUsd = (shift: Shift) => tirionSpend(shift.outcomes) + omegaSpendSince(shift.night.startedAt);

/** Whether new work may start; the first "no" is remembered (and logged) as the night's stop reason. */
function canStartNew(shift: Shift): boolean {
  if (shift.stopReason) return false;
  if (stopRequested()) shift.stopReason = `stopped by a human (${stopFile()})`;
  else if (Date.now() >= shift.workUntil) shift.stopReason = "shift time was up";
  else if (spentUsd(shift) >= config.budgetUsd) shift.stopReason = `budget reached ($${spentUsd(shift).toFixed(2)} of $${config.budgetUsd.toFixed(2)})`;
  if (shift.stopReason) log("night", `No new work: ${shift.stopReason}`);
  return !shift.stopReason;
}

/** A task that already finished before a restart is replayed even when no new work may start. */
async function mayRun(shift: Shift, id: string, steps: string[]): Promise<boolean> {
  return (await alreadyFinished(id, shift.night.nightId, steps)) || canStartNew(shift);
}

/** Runs tasks one after another (they share one target repo checkout) until no new work may start. */
async function runTasks(shift: Shift, tasks: TestTask[]): Promise<void> {
  for (const task of tasks) {
    if (!(await mayRun(shift, task.id, TASK_STEPS))) return;
    shift.outcomes.push(await shift.run(task));
  }
}

/** Pass 3: hunt bugs the existing tests miss, while time is left. */
async function runHuntPass(shift: Shift): Promise<void> {
  const { plan, night } = shift;
  if (!config.mutantHunt) return;
  if (!plan.baseline.testsPassed) {
    log("night", "Pass 3 skipped: the existing suite does not pass on the base branch, so planted bugs would prove nothing");
    return;
  }
  const planned = planHunts(plan.scout.gaps, plan.baseline);
  const timeoutSeconds = mutantTimeoutSeconds(plan.baseline);
  log("night", `Pass 3: up to ${planned.length} mutant hunts in already-tested code (${timeoutSeconds}s limit per planted bug)`);
  for (const hunt of planned) {
    if (!(await mayRun(shift, hunt.id, ["hunt"]))) return;
    const receipt = await runDurable(hunt.id, night.nightId, [
      { stepId: "hunt", stepKind: "activity", handler: async () => ({ result: toJson(await runHunt(hunt, timeoutSeconds, shift.workUntil)) }) },
    ]);
    const result = stepResult<HuntResult>(receipt, "hunt");
    if (!result) continue;
    shift.hunts.push(result);
    const task = mutantTask(result);
    if (task) await runTasks(shift, [task]);
  }
}

/** Wrap-up: the Sonar outer loop (journaled per round), then the Morning Report (journaled). */
async function wrapUp(shift: Shift, stopAt: number): Promise<void> {
  const { night, plan, outcomes, hunts, stopReason } = shift;
  const rounds = await runSonarLoop(night.nightId, outcomes, shift.run, stopAt);
  writeJsonAtomic(statePath("outcomes.json"), { outcomes, hunts, rounds });
  try {
    const report = await runDurable("report", night.nightId, [
      {
        stepId: "report",
        stepKind: "activity",
        handler: async () => ({ result: toJson(await writeMorningReport({ night, plan, outcomes, hunts, rounds, stopReason })) }),
      },
    ]);
    const reportStep = report?.steps.find((step) => step.stepId === "report");
    if (!report || reportStep?.status === "failed") log("night", `Morning Report FAILED: ${reportStep?.error ?? "every attempt failed"}`);
  } catch (error) {
    // The report (dashboard, Discord, PR description) must never cost the night itself.
    log("night", `Morning Report FAILED: ${(error as Error).message}`);
  }
}

export async function runNight(): Promise<TaskOutcome[]> {
  const night = currentNight();
  const stopAt = Date.parse(night.startedAt) + config.nightHours * 3_600_000;
  const workUntil = stopAt - config.wrapUpMinutes * 60_000; // then: pull request, Sonar loop, report
  log("night", `Shift ends ${new Date(stopAt).toISOString()} (new work until ${new Date(workUntil).toISOString()}); budget $${config.budgetUsd.toFixed(2)}`);

  const plan = await planNight(night.nightId);
  const trustReviewerAlone = plan.reviewerEval?.trusted ?? false;
  const shift: Shift = { night, plan, workUntil, outcomes: [], hunts: [], run: (task) => runTask(task, night.nightId, trustReviewerAlone) };

  // Pass 1: every planned coverage task.
  await runTasks(shift, plan.tasks);

  // Pass 2: each rejected task once more, continuing where it stopped.
  const retries = shift.outcomes.filter((outcome) => outcome.verdict && !outcome.verdict.accepted).map(retryTask);
  if (retries.length > 0) log("night", `Pass 2: retrying ${retries.length} rejected task(s) with the Skeptic's reasons`);
  await runTasks(shift, retries);

  await runHuntPass(shift);

  const accepted = shift.outcomes.filter((outcome) => outcome.verdict?.accepted).length;
  log("night", `Work done: ${accepted} accepted, ${shift.outcomes.length - accepted} not accepted, ${shift.hunts.length} hunts, ~$${spentUsd(shift).toFixed(2)} spent`);

  await wrapUp(shift, stopAt);

  await idleUntil(stopAt);
  if (stopRequested()) {
    rmSync(stopFile(), { force: true });
    log("night", `Ending the shift early because of ${stopFile()} (file removed)`);
  }
  writeJsonAtomic(nightFile(), { ...night, finished: true });
  log("night", "Shift over");
  return shift.outcomes;
}

