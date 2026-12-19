// What the night produced, and the arithmetic the Morning Report needs. No I/O here, so it is easy to test.
import type { MutationResult } from "./checks.js";
import { kindOf, rootOf, type FixResult, type TestTask } from "./fixer.js";
import type { Verdict } from "./skeptic.js";

/** What one task produced (rebuilt from Omega's journal on every restart). */
export interface TaskOutcome {
  task: TestTask;
  fix: FixResult | null;
  verdict: Verdict | null;
  error?: string;
}

/** One pass-3 hunt: planted bugs in lines the EXISTING tests already run. */
export interface HuntResult {
  id: string;
  sourceFile: string;
  lines: string;   // the window hunted, e.g. "41-80"
  exclude: string; // statement lines in the window that no test runs (skipped)
  mutation: MutationResult | null;
  finishedAt: string;
}

export type Shipped = TaskOutcome & { fix: FixResult; verdict: Verdict };
export const isShipped = (outcome: TaskOutcome): outcome is Shipped => Boolean(outcome.fix && outcome.verdict?.accepted);

/** The test files to ship: for each chain of attempts, its LATEST accepted attempt (a Sonar fix replaces the original). */
export function latestShippedPerRoot(outcomes: TaskOutcome[]): Shipped[] {
  const byRoot = new Map<string, Shipped>();
  for (const outcome of outcomes) if (isShipped(outcome)) byRoot.set(rootOf(outcome.task), outcome);
  return [...byRoot.values()];
}

export interface CoverageStats {
  planned: number;
  acceptedFirstTry: number;
  acceptedOnRetry: number;
  rejected: number;   // never accepted, at least one verdict
  failed: number;     // never accepted, no verdict at all (every attempt crashed)
  notReached: number; // planned, never attempted (time or budget ran out)
}

/** One final status per planned coverage task, so a task retried after a rejection is never counted twice. */
export function coverageStats(planned: TestTask[], outcomes: TaskOutcome[]): CoverageStats {
  const stats: CoverageStats = { planned: planned.length, acceptedFirstTry: 0, acceptedOnRetry: 0, rejected: 0, failed: 0, notReached: 0 };
  for (const task of planned) {
    const chain = outcomes.filter((outcome) => rootOf(outcome.task) === task.id && kindOf(outcome.task) !== "sonar-fix");
    if (chain.length === 0) stats.notReached++;
    else if (chain[0].verdict?.accepted) stats.acceptedFirstTry++;
    else if (chain.some((outcome) => outcome.verdict?.accepted)) stats.acceptedOnRetry++;
    else if (chain.some((outcome) => outcome.verdict)) stats.rejected++;
    else stats.failed++;
  }
  return stats;
}

/** Final rejections only: chains with no accepted attempt, reported with their last reasons. */
export function finalRejections(outcomes: TaskOutcome[]): TaskOutcome[] {
  const accepted = new Set(outcomes.filter((outcome) => outcome.verdict?.accepted).map((outcome) => rootOf(outcome.task)));
  const lastByRoot = new Map<string, TaskOutcome>();
  for (const outcome of outcomes) if (outcome.verdict && !outcome.verdict.accepted) lastByRoot.set(rootOf(outcome.task), outcome);
  return [...lastByRoot.entries()].filter(([root]) => !accepted.has(root)).map(([, outcome]) => outcome);
}

export interface MutationTotals {
  killed: number;
  tested: number;
}

export function sumMutations(results: (MutationResult | null | undefined)[]): MutationTotals {
  return results.reduce<MutationTotals>(
    (sum, result) => ({ killed: sum.killed + (result?.killed ?? 0), tested: sum.tested + (result?.tested ?? 0) }),
    { killed: 0, tested: 0 },
  );
}

export interface TimelineRow {
  hour: number;        // hours since the start of the shift (0 = first hour)
  accepted: number;
  rejected: number;
  hunts: number;
  restarts: number;
}

/** Hour-by-hour activity, from the timestamps the night recorded (verdicts, hunts, restarts in the log). */
export function hourlyTimeline(startedAt: string, verdicts: Verdict[], hunts: HuntResult[], restartTimes: string[], hours: number): TimelineRow[] {
  const start = Date.parse(startedAt);
  const rows: TimelineRow[] = Array.from({ length: Math.max(1, Math.ceil(hours)) }, (_, hour) => ({ hour, accepted: 0, rejected: 0, hunts: 0, restarts: 0 }));
  const rowAt = (iso: string) => rows[Math.min(rows.length - 1, Math.max(0, Math.floor((Date.parse(iso) - start) / 3_600_000)))];
  for (const verdict of verdicts) rowAt(verdict.checkedAt)[verdict.accepted ? "accepted" : "rejected"]++;
  for (const hunt of hunts) rowAt(hunt.finishedAt).hunts++;
  for (const time of restartTimes) rowAt(time).restarts++;
  return rows;
}

/** "41-80" style windows over a file, with the never-run statement lines of each window listed separately. */
export interface HuntWindow {
  start: number;
  end: number;
  exclude: number[];
}

export function huntWindows(totalLines: number, missing: number[], size = 40): HuntWindow[] {
  const windows: HuntWindow[] = [];
  for (let start = 1; start <= totalLines; start += size) {
    const end = Math.min(totalLines, start + size - 1);
    windows.push({ start, end, exclude: missing.filter((line) => line >= start && line <= end) });
  }
  return windows;
}
