// Facts the Skeptic checks on a task branch. No AI here: tests either pass or they don't.
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config.js";
import { git } from "./git.js";
import { log, startHeartbeat } from "./log.js";
import { runPython } from "./process.js";
import { readJson, writeJsonAtomic } from "./state.js";

const SUITE_TIMEOUT_MS = 10 * 60_000;   // the whole TextBlob suite takes ~2 min; 10 min is a safe ceiling
const SINGLE_FILE_TIMEOUT_MS = 5 * 60_000;
const BASELINE_FILE = ".omega/baseline-coverage.json";

/** The result of one full test run with coverage. */
export interface CoverageSnapshot {
  commit: string;                           // which exact code was measured
  testsPassed: boolean;
  resultLine: string;                       // pytest's summary, e.g. "258 passed, 1 skipped in 112.42s"
  totalPercent: number;
  missingByFile: Record<string, number[]>;  // "src/textblob/en/inflect.py" -> [548, 554, ...]
}

// The parts of pytest-cov's JSON report we read.
interface CoverageJson {
  totals: { percent_covered: number };
  files: Record<string, { missing_lines: number[] }>;
}

/** CHECK 1 (scope): every file that differs between the base branch and the task branch. */
export function filesChangedOnBranch(branch: string): string[] {
  // "dev...branch" (three dots) = changes made on the branch since it split off from dev
  return git("diff", "--name-only", `${config.baseBranch}...${branch}`)
    .split("\n")
    .filter((file) => file.length > 0);
}

/** CHECKS 2 + 4: runs the WHOLE suite with coverage on whatever is checked out right now. */
export async function measureCoverage(label: string): Promise<CoverageSnapshot> {
  // Absolute path, because pytest runs inside the TextBlob folder but the report belongs to us.
  const reportPath = resolve(`.omega/coverage-${label}.json`);
  rmSync(reportPath, { force: true }); // delete any old report, so a crash can't make us read stale numbers

  const result = await runPython(
    ["-m", "pytest", "-q", "-p", "no:cacheprovider", "--cov=textblob", `--cov-report=json:${reportPath}`],
    SUITE_TIMEOUT_MS,
  );

  const report = readJson<CoverageJson>(reportPath);
  const resultLine = result.output.trim().split(/\r?\n/).at(-1)?.replaceAll("=", "").trim() ?? "";
  if (!report) throw new Error(`pytest produced no coverage report (${resultLine})`);

  // Windows writes "src\textblob\x.py"; normalise to "src/textblob/x.py" so paths match Sonar's.
  const missingByFile: Record<string, number[]> = {};
  for (const [file, data] of Object.entries(report.files)) {
    missingByFile[file.replaceAll("\\", "/")] = data.missing_lines;
  }

  return {
    commit: git("rev-parse", "HEAD"),
    testsPassed: result.exitCode === 0 && !result.timedOut,
    resultLine,
    totalPercent: Math.round(report.totals.percent_covered * 10) / 10,
    missingByFile,
  };
}

/** Coverage of the base branch. Measured once, then reused until dev gets a new commit. */
export async function getBaseline(): Promise<CoverageSnapshot> {
  const baseCommit = git("rev-parse", config.baseBranch);
  const cached = readJson<CoverageSnapshot>(BASELINE_FILE);
  if (cached?.commit === baseCommit) return cached; // same code as last time: no need to re-run 2 minutes of tests

  log("skeptic", `Measuring baseline coverage on ${config.baseBranch} (whole suite, ~2 min)`);
  git("checkout", "--force", config.baseBranch);
  const snapshot = await measureCoverage("baseline");
  writeJsonAtomic(BASELINE_FILE, snapshot);
  log("skeptic", `Baseline ${snapshot.totalPercent}% (${snapshot.resultLine})`);
  return snapshot;
}

/** CHECK 3 (stability): runs one test file several times at once; returns how many runs passed. */
export async function countPassingRuns(testFile: string, runs = 3): Promise<number> {
  // The runs are independent separate processes, so running them in parallel is safe and faster.
  // Parallel runs also expose tests that secretly depend on timing or shared state.
  const results = await Promise.all(
    Array.from({ length: runs }, () => runPython(["-m", "pytest", "-q", "-p", "no:cacheprovider", testFile], SINGLE_FILE_TIMEOUT_MS)),
  );
  return results.filter((result) => result.exitCode === 0).length;
}

/** CHECK 4: lines of `file` that were untested before and are tested now. */
export function newlyCoveredLines(before: CoverageSnapshot, after: CoverageSnapshot, file: string): number[] {
  const stillMissing = new Set(after.missingByFile[file] ?? []);
  return (before.missingByFile[file] ?? []).filter((line) => !stillMissing.has(line));
}

/** CHECK 5 result: how many planted bugs the tests caught. */
export interface MutationResult {
  candidates: number;  // places a bug could be planted
  tested: number;      // how many we actually tried (capped, to save time)
  killed: number;      // bugs the tests caught
  survived: string[];  // bugs the tests MISSED, e.g. "line 556: Eq -> NotEq"
}

/** CHECK 5: plants bugs in the task's lines (on the checked-out branch) and runs the new tests against each. */
export async function runMutationCheck(sourceFile: string, lines: string, testFile: string, maxMutants = 12): Promise<MutationResult> {
  const script = resolve("scripts/mutate.py"); // our script, run by TextBlob's Python inside TextBlob's folder
  const stopHeartbeat = startHeartbeat("skeptic", `mutation check of ${sourceFile}`);
  try {
    const result = await runPython(
      [script, "--source", sourceFile, "--lines", lines, "--test", testFile, "--max", String(maxMutants)],
      30 * 60_000,
    );
    const lastLine = result.output.trim().split(/\r?\n/).at(-1) ?? "";
    try {
      return JSON.parse(lastLine) as MutationResult;
    } catch {
      throw new Error(`Mutation check printed no result. Output: ${result.output.slice(-500)}`);
    }
  } finally {
    stopHeartbeat();
  }
}
