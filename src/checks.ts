// Facts the Skeptic checks on a task branch. No AI here: tests either pass or they don't.
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config.js";
import { git } from "./git.js";
import { log, startHeartbeat } from "./log.js";
import { runPython } from "./process.js";
import { readJson, statePath, writeJsonAtomic } from "./state.js";

const SUITE_TIMEOUT_MS = 15 * 60_000;
const SINGLE_FILE_TIMEOUT_MS = 5 * 60_000;
const baselineFile = () => statePath("baseline-coverage.json");

/** The result of one full test run with coverage. */
export interface CoverageSnapshot {
  commit: string;                           // which exact code was measured
  testsPassed: boolean;
  resultLine: string;                       // pytest's summary, e.g. "258 passed, 1 skipped in 112.42s"
  totalPercent: number;
  missingByFile: Record<string, number[]>;  // "src/textblob/en/inflect.py" -> [548, 554, ...]
}

interface CoverageJson {
  totals: { percent_covered: number };
  files: Record<string, { missing_lines: number[] }>;
}

/** Every file that differs between the base branch and the task branch. */
export function filesChangedOnBranch(branch: string): string[] {
  return git("diff", "--name-only", `${config.baseBranch}...${branch}`)
    .split("\n")
    .filter((file) => file.length > 0);
}

/** "258 passed, 1 skipped in 36.3s" -> 258 */
export function passedCount(resultLine: string): number {
  const words = resultLine.split(/[\s,]+/);
  const index = words.indexOf("passed");
  return index > 0 ? Number(words[index - 1]) || 0 : 0;
}

/** Runs the WHOLE suite with coverage on whatever is checked out right now. */
export async function measureCoverage(label: string): Promise<CoverageSnapshot> {
  const reportPath = resolve(statePath(`coverage-${label}.json`));
  rmSync(reportPath, { force: true }); // a crash can never make us read stale numbers

  const result = await runPython(
    ["-m", "pytest", "-q", "-p", "no:cacheprovider", `--cov=${config.covPackage}`, `--cov-report=json:${reportPath}`],
    SUITE_TIMEOUT_MS,
  );

  const report = readJson<CoverageJson>(reportPath);
  const resultLine = result.output.trim().split(/\r?\n/).at(-1)?.replaceAll("=", "").trim() ?? "";
  if (!report) throw new Error(`pytest produced no coverage report (${resultLine})`);

  // Windows writes "src\textblob\x.py"; normalise so paths match Sonar's.
  const missingByFile: Record<string, number[]> = {};
  for (const [file, data] of Object.entries(report.files)) missingByFile[file.replaceAll("\\", "/")] = data.missing_lines;

  return {
    commit: git("rev-parse", "HEAD"),
    testsPassed: result.exitCode === 0 && !result.timedOut,
    resultLine,
    totalPercent: Math.round(report.totals.percent_covered * 10) / 10,
    missingByFile,
  };
}

/** Coverage of the base branch. Measured once, then reused until the base branch gets a new commit. */
export async function getBaseline(): Promise<CoverageSnapshot> {
  const baseCommit = git("rev-parse", config.baseBranch);
  const cached = readJson<CoverageSnapshot>(baselineFile());
  if (cached?.commit === baseCommit) return cached;

  log("skeptic", `Measuring baseline coverage on ${config.baseBranch} (whole suite)`);
  git("checkout", "--force", config.baseBranch);
  const snapshot = await measureCoverage("baseline");
  writeJsonAtomic(baselineFile(), snapshot);
  log("skeptic", `Baseline ${snapshot.totalPercent}% (${snapshot.resultLine})`);
  return snapshot;
}

/** Runs one test file several times at once; returns how many runs passed. */
export async function countPassingRuns(testFile: string, runs = 3): Promise<number> {
  const results = await Promise.all(
    Array.from({ length: runs }, () => runPython(["-m", "pytest", "-q", "-p", "no:cacheprovider", testFile], SINGLE_FILE_TIMEOUT_MS)),
  );
  return results.filter((result) => result.exitCode === 0).length;
}

/** Lines of `file` that were untested before and are tested now. */
export function newlyCoveredLines(before: CoverageSnapshot, after: CoverageSnapshot, file: string): number[] {
  const stillMissing = new Set(after.missingByFile[file] ?? []);
  return (before.missingByFile[file] ?? []).filter((line) => !stillMissing.has(line));
}

/** How many planted bugs the tests caught. */
export interface MutationResult {
  candidates: number;    // places a bug could be planted
  tested: number;        // how many we actually tried (capped, to save time)
  killed: number;        // bugs the tests caught
  survived: string[];    // bugs the tests MISSED, e.g. "line 556: Eq -> NotEq"
  survivedIds: string[]; // the same bugs as mutate.py ids, so they can be planted again exactly
}

export interface MutationOptions {
  maxMutants?: number;
  exclude?: string;  // statement lines to skip (they never run in the tests)
  ids?: string[];    // plant exactly these bugs
  timeoutSeconds?: number; // per planted bug; a run that hangs past it counts as caught
  deadline?: number;       // epoch ms after which no new bug is planted
}

/** "224 passed, 1 skipped in 36.3s" -> 36.3 (how long the whole suite took), or undefined. */
export function suiteSeconds(resultLine: string): number | undefined {
  const match = /in ([\d.]+)s/.exec(resultLine);
  return match ? Number(match[1]) : undefined;
}

interface MutateJson {
  candidates: number;
  tested: number;
  killed: number;
  survived: string[];
  survived_ids?: string[];
}

/** Plants bugs in `lines` of `sourceFile` (on the checked-out branch) and runs `testTarget` (a file or "tests") against each. */
export async function runMutationCheck(sourceFile: string, lines: string, testTarget: string, options: MutationOptions = {}): Promise<MutationResult> {
  const script = resolve("scripts/mutate.py");
  const args = [script, "--source", sourceFile, "--lines", lines, "--test", testTarget, "--max", String(options.maxMutants ?? 12)];
  if (options.exclude) args.push("--exclude", options.exclude);
  if (options.ids?.length) args.push("--ids", options.ids.join(","));
  if (options.timeoutSeconds) args.push("--timeout", String(Math.round(options.timeoutSeconds)));
  if (options.deadline) args.push("--deadline", String(options.deadline / 1000));
  const stopHeartbeat = startHeartbeat("skeptic", `mutation check of ${sourceFile}`);
  try {
    const result = await runPython(args, 60 * 60_000);
    const lastLine = result.output.trim().split(/\r?\n/).at(-1) ?? "";
    let parsed: MutateJson;
    try {
      parsed = JSON.parse(lastLine) as MutateJson;
    } catch {
      throw new Error(`Mutation check printed no result. Output: ${result.output.slice(-500)}`);
    }
    return { candidates: parsed.candidates, tested: parsed.tested, killed: parsed.killed, survived: parsed.survived, survivedIds: parsed.survived_ids ?? [] };
  } finally {
    stopHeartbeat();
  }
}
