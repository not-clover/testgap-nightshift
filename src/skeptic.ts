// SKEPTIC: decides whether a Fixer branch is good enough to keep. Facts first, AI opinion last.
import { config } from "./config.js";
import {
  countPassingRuns, filesChangedOnBranch, getBaseline, measureCoverage, newlyCoveredLines, runMutationCheck,
  type CoverageSnapshot, type MutationResult,
} from "./checks.js";
import { kindOf, type FixResult, type TestTask } from "./fixer.js";
import { git } from "./git.js";
import { log, startHeartbeat } from "./log.js";
import { reviewTests, type Review } from "./reviewer.js";
import { statePath, writeJsonAtomic } from "./state.js";

export const MIN_MUTATION_SCORE = 0.6;            // the tests must catch at least 60% of planted bugs
export const MIN_REVIEW_SCORE_WITHOUT_MUTANTS = 4; // when no bug can be planted, the AI reviewer must be convinced instead

/** The only parts of a Fixer result the Skeptic needs. */
export type FixOutcome = Pick<FixResult, "branch" | "testFile" | "committed">;

export interface SkepticOptions {
  /** False when tonight's reviewer eval scored too low: then the AI review alone can't ship a test. */
  trustReviewerAlone?: boolean;
}

export interface Verdict {
  taskId: string;
  branch: string;
  accepted: boolean;
  reasons: string[];            // why it was rejected (empty when accepted)
  outOfScope: string[];
  stableRuns: number;
  suiteResult: string;
  coverageBefore: number;
  coverageAfter: number;
  newlyCoveredLines: number[];
  mutation: MutationResult | null;
  review: Review | null;
  checkedAt: string;
}

export const verdictFile = (taskId: string) => statePath("verdicts", `${taskId}.json`);

export async function runSkeptic(task: TestTask, fix: FixOutcome, options: SkepticOptions = {}): Promise<Verdict> {
  const verdict: Verdict = {
    taskId: task.id, branch: fix.branch, accepted: false, reasons: [], outOfScope: [], stableRuns: 0,
    suiteResult: "", coverageBefore: 0, coverageAfter: 0, newlyCoveredLines: [], mutation: null, review: null,
    checkedAt: new Date().toISOString(),
  };

  if (!fix.committed) {
    verdict.reasons.push("the Fixer produced no test changes");
    return finish(verdict);
  }

  const baseline = await getBaseline();
  verdict.coverageBefore = baseline.totalPercent;

  verdict.outOfScope = filesChangedOnBranch(fix.branch).filter((file) => !file.startsWith("tests/"));
  if (verdict.outOfScope.length > 0) verdict.reasons.push(`changed files outside tests/: ${verdict.outOfScope.join(", ")}`);

  log("skeptic", `Checking ${fix.branch}`);
  git("checkout", "--force", fix.branch);
  const stopHeartbeat = startHeartbeat("skeptic", task.id);
  try {
    await checkFacts(task, fix, baseline, verdict);
    // Only spend time (mutation) and money (AI) once the facts already pass.
    if (verdict.reasons.length === 0) await checkQuality(task, fix, verdict, options);
  } finally {
    stopHeartbeat();
    git("checkout", "--force", config.baseBranch);
  }

  verdict.accepted = verdict.reasons.length === 0;
  return finish(verdict);
}

/** Stable, whole suite passes, and (for coverage work) a real coverage gain. */
async function checkFacts(task: TestTask, fix: FixOutcome, baseline: CoverageSnapshot, verdict: Verdict): Promise<void> {
  verdict.stableRuns = await countPassingRuns(fix.testFile);
  if (verdict.stableRuns < 3) verdict.reasons.push(`new tests passed only ${verdict.stableRuns}/3 runs`);

  const after = await measureCoverage("branch");
  verdict.suiteResult = after.resultLine;
  verdict.coverageAfter = after.totalPercent;
  if (!after.testsPassed) verdict.reasons.push(`whole test suite failed: ${after.resultLine}`);

  verdict.newlyCoveredLines = newlyCoveredLines(baseline, after, task.sourceFile);
  // Mutant tasks target lines that are already covered, so they can't add coverage; they must kill bugs instead.
  if (kindOf(task) !== "mutant" && verdict.newlyCoveredLines.length === 0) {
    verdict.reasons.push(`no untested line in ${task.sourceFile} is covered now`);
  }
}

/** Planted bugs caught, and the AI reviewer's opinion. */
async function checkQuality(task: TestTask, fix: FixOutcome, verdict: Verdict, options: SkepticOptions): Promise<void> {
  const isMutantTask = kindOf(task) === "mutant";
  // A mutant task must catch exactly the bugs the existing tests missed; other tasks get fresh bugs planted in their lines.
  verdict.mutation = isMutantTask
    ? await runMutationCheck(task.sourceFile, task.uncoveredLines, fix.testFile, { ids: (task.survivors ?? []).map((survivor) => survivor.id) })
    : await runMutationCheck(task.sourceFile, task.uncoveredLines, fix.testFile);
  const { killed, tested } = verdict.mutation;
  if (tested > 0 && killed / tested < MIN_MUTATION_SCORE) {
    verdict.reasons.push(`tests caught only ${killed}/${tested} planted bugs (need ${MIN_MUTATION_SCORE * 100}%)`);
  }
  if (isMutantTask && tested === 0) verdict.reasons.push("the targeted planted bugs could not be planted again");

  verdict.review = await reviewTests(task.sourceFile, task.uncoveredLines, fix.testFile, { stableRuns: verdict.stableRuns, killed, tested });
  if (verdict.review.verdict === "reject") verdict.reasons.push(`AI reviewer rejected: ${verdict.review.summary}`);
  if (tested === 0 && !isMutantTask) {
    if (options.trustReviewerAlone === false) {
      verdict.reasons.push("no bug could be planted in these lines, and tonight's reviewer eval scored too low to trust the AI review alone");
    } else if (verdict.review.score < MIN_REVIEW_SCORE_WITHOUT_MUTANTS) {
      verdict.reasons.push(
        `no bug could be planted in these lines, and the AI reviewer scored the tests only ${verdict.review.score}/5 (need ${MIN_REVIEW_SCORE_WITHOUT_MUTANTS} when mutation testing is impossible)`,
      );
    }
  }
}

/** "3/4", or "n/a (no mutants possible)" when no bug could be planted in the task's lines. */
export function mutationSummary(mutation: MutationResult | null): string {
  if (!mutation) return "-";
  return mutation.tested > 0 ? `${mutation.killed}/${mutation.tested}` : "n/a (no mutants possible)";
}

/** Saves the verdict (crash-safe) and logs a one-line summary. */
function finish(verdict: Verdict): Verdict {
  writeJsonAtomic(verdictFile(verdict.taskId), verdict);
  if (verdict.accepted) {
    log("skeptic", `ACCEPTED ${verdict.taskId}: +${verdict.newlyCoveredLines.length} lines covered, planted bugs caught: ${mutationSummary(verdict.mutation)}`);
  } else {
    log("skeptic", `REJECTED ${verdict.taskId}: ${verdict.reasons.join("; ")}`);
  }
  for (const item of verdict.review?.suspiciousExpectations ?? []) log("skeptic", `  suspicious: ${item.test}: ${item.reason}`);
  return verdict;
}
