// FIXER: hands one test-writing task to Tirion on its own branch, keeps only changes inside tests/.
import { basename } from "node:path";
import { config } from "./config.js";
import { changedFiles, git } from "./git.js";
import { log, startHeartbeat } from "./log.js";
import { runTirion, type TirionResult } from "./tirion.js";

const TIRION_TIMEOUT_SECONDS = 900; // 15 minutes per task

/** One unit of work: write tests for some untested lines of one source file. */
export interface TestTask {
  id: string;             // short and unique, e.g. "t007-inflect"; becomes part of the branch name
  sourceFile: string;     // e.g. "src/textblob/en/inflect.py"
  uncoveredLines: string; // e.g. "548, 554-559, 565-574"
  brief: string;          // what to focus on (written by the Planner later; by hand for now)
  lessons?: string[];     // lessons from earlier rejected tasks (from Omega memory)
  feedback?: string;      // why a previous attempt at THIS task was rejected (retry pass)
}

export interface FixResult {
  taskId: string;
  branch: string;
  testFile: string;
  committed: boolean;       // true if a test file was saved on the branch
  outOfScope: string[];     // files Tirion changed outside tests/ (NOT kept, but reported)
  tirion: TirionResult;
}

/** Each task gets its own test file, so tasks can never overwrite each other's tests. */
export function testFileFor(task: TestTask): string {
  const moduleName = basename(task.sourceFile, ".py").replace(/^_+/, ""); // "_text.py" -> "text"
  return `tests/test_nightshift_${moduleName}_${task.id.replaceAll("-", "_")}.py`;
}

/** The instructions Tirion receives. Clear rules here prevent most bad output later. */
function buildPrompt(task: TestTask, testFile: string): string {
  return [
    `You are writing pytest unit tests for the Python library in this repository.`,
    ``,
    `TARGET: ${task.sourceFile}, lines ${task.uncoveredLines}. These lines are currently not run by any test.`,
    `FOCUS: ${task.brief}`,
    ``,
    `RULES:`,
    `1. Create exactly one new file: ${testFile}. Do not create or change any other file.`,
    `2. Never modify anything under src/. You are adding tests, not changing the library.`,
    `3. Every test must assert specific, meaningful results (exact return values, raised exceptions).`,
    `   Tests that only call code without checking its result are not acceptable.`,
    `4. No network access, no sleeping, no randomness without a fixed seed. Tests must be fast and repeatable.`,
    `5. Do not use pytest.skip, xfail, or mocks of the function under test.`,
    `6. Run: ${config.targetPython} -m pytest ${testFile} -q`,
    `7. To find out what the code returns, write your guess as a test and run pytest: a failing assert shows the real value.`,
    `   Never run "python -c", piped scripts or other ad-hoc commands. Commands run in Windows PowerShell, where complex quoting breaks.`,
    `   Fix your tests until they all pass. If a line truly cannot be tested, leave it and say why.`,
    ``,
    ...(task.lessons?.length ? [`LESSONS FROM EARLIER TASKS (follow them):`, ...task.lessons.map((lesson) => `- ${lesson}`), ``] : []),
    ...(task.feedback ? [`A PREVIOUS ATTEMPT AT THIS TASK WAS REJECTED. Fix exactly this: ${task.feedback}`, ``] : []),
    `When done, reply with a short summary: which lines you covered, and any you could not.`,
  ].join("\n");
}

export async function runFixer(task: TestTask): Promise<FixResult> {
  const branch = `nightshift/${task.id}`;
  const testFile = testFileFor(task);
  log("fixer", `Task ${task.id}: ${task.sourceFile} lines ${task.uncoveredLines}`);

  // Start from a clean base branch. --force throws away leftovers from a crashed run;
  // "clean -fd -- tests" deletes untracked files in tests/ only (never .venv or anything else).
  git("checkout", "--force", config.baseBranch);
  git("clean", "-fd", "--", "tests");
  git("checkout", "-B", branch); // -B: create the branch, or reset it if it exists (safe to re-run)

  log("fixer", `Calling Tirion on branch ${branch} (limit ${TIRION_TIMEOUT_SECONDS}s)`);
  const stopHeartbeat = startHeartbeat("fixer", task.id);
  let tirion: TirionResult;
  try {
    tirion = await runTirion(buildPrompt(task, testFile), config.targetRepo, TIRION_TIMEOUT_SECONDS);
  } finally {
    stopHeartbeat(); // "finally" runs even if Tirion throws, so the heartbeat never keeps ticking forever
  }
  log("fixer", `Tirion finished: ${tirion.status} (exit ${tirion.exitCode}, ~$${tirion.estimatedUsd.toFixed(4)})`);

  // Keep only changes inside tests/. Everything else is reported, then thrown away.
  const changes = changedFiles();
  const inScope = changes.filter((file) => file.startsWith("tests/"));
  const outOfScope = changes.filter((file) => !file.startsWith("tests/"));
  if (outOfScope.length > 0) log("fixer", `Ignoring changes outside tests/: ${outOfScope.join(", ")}`);

  let committed = false;
  if (inScope.length > 0) {
    git("add", "--", ...inScope);
    git("commit", "-m", `test: cover ${task.sourceFile} (${task.id}) [nightshift]`);
    committed = true;
    log("fixer", `Committed ${inScope.join(", ")} on ${branch}`);
  } else {
    log("fixer", `No test file produced for ${task.id}`);
  }

  // Leave the target repo clean on the base branch for the next task.
  git("checkout", "--force", config.baseBranch);
  return { taskId: task.id, branch, testFile, committed, outOfScope, tirion };
}
