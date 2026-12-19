// FIXER: hands one test-writing task to Tirion on its own branch, keeps only changes inside tests/.
import { basename } from "node:path";
import { config } from "./config.js";
import { changedFiles, git } from "./git.js";
import { log, startHeartbeat } from "./log.js";
import { runTirion, type TirionResult } from "./tirion.js";

const TIRION_TIMEOUT_SECONDS = 900; // 15 minutes per task

/**
 * What kind of work a task is:
 * - coverage:  write tests for lines no test runs (passes 1 and 2)
 * - mutant:    lines ARE tested, but the existing tests miss planted bugs there (pass 3)
 * - sonar-fix: SonarQube Cloud found issues in a test file the team wrote (the Sonar outer loop)
 */
export type TaskKind = "coverage" | "mutant" | "sonar-fix";

/** A planted bug the tests missed, as mutate.py describes and identifies it. */
export interface Survivor {
  id: string;          // "57:0"
  description: string; // "line 556: Eq -> NotEq"
}

export interface SonarFinding {
  rule: string;
  line: number | null;
  message: string;
}

/** An earlier attempt this task continues: same branch history, same test file, same Tirion session. */
export interface StartFrom {
  branch: string;
  testFile: string;
  sessionId?: string;
}

/** One unit of work for the Fixer. */
export interface TestTask {
  id: string;             // short and unique, e.g. "t007-inflect"; becomes part of the branch name
  rootId?: string;        // the first task in a chain of attempts (retry, Sonar fix); defaults to id
  kind?: TaskKind;        // defaults to "coverage"
  sourceFile: string;     // e.g. "src/textblob/en/inflect.py"
  uncoveredLines: string; // the lines the task is about, e.g. "548, 554-559"
  brief: string;          // what to focus on (written by the Planner)
  lessons?: string[];     // lessons from earlier rejected tasks (from Omega memory)
  feedback?: string;      // why a previous attempt at THIS task was rejected
  survivors?: Survivor[]; // mutant tasks: the planted bugs to catch
  sonarFindings?: SonarFinding[]; // sonar-fix tasks: what Sonar reported in the test file
  startFrom?: StartFrom;
}

export interface FixResult {
  taskId: string;
  branch: string;
  testFile: string;
  committed: boolean;       // true if the test file changed on the branch
  outOfScope: string[];     // files Tirion changed outside tests/ (NOT kept, but reported)
  tirion: TirionResult;
}

export const kindOf = (task: TestTask): TaskKind => task.kind ?? "coverage";
export const rootOf = (task: TestTask): string => task.rootId ?? task.id;

/** Each task chain gets its own test file, so tasks can never overwrite each other's tests. */
export function testFileFor(task: TestTask): string {
  if (task.startFrom) return task.startFrom.testFile;
  const moduleName = basename(task.sourceFile, ".py").replace(/^_+/, ""); // "_text.py" -> "text"
  return `tests/test_nightshift_${moduleName}_${task.id.replaceAll("-", "_")}.py`;
}

function goal(task: TestTask, testFile: string): string[] {
  switch (kindOf(task)) {
    case "mutant":
      return [
        `TARGET: ${task.sourceFile}, lines ${task.uncoveredLines}. Existing tests RUN these lines but do not check them well:`,
        `when we planted each of these small bugs, every existing test still passed:`,
        ...(task.survivors ?? []).map((survivor) => `- ${survivor.description}`),
        `Write tests in ${testFile} that FAIL if any of these bugs is present, by asserting the exact results of the real code.`,
      ];
    case "sonar-fix":
      return [
        `SonarQube Cloud reported these issues in ${testFile}, a test file written earlier for ${task.sourceFile}:`,
        ...(task.sonarFindings ?? []).map((finding) => `- [${finding.rule}] line ${finding.line ?? "?"}: ${finding.message}`),
        `Fix every issue in ${testFile}. Keep every check the tests make; never weaken or delete an assert to silence Sonar.`,
      ];
    default:
      return [
        `TARGET: ${task.sourceFile}, lines ${task.uncoveredLines}. These lines are currently not run by any test.`,
        `FOCUS: ${task.brief}`,
      ];
  }
}

/** The instructions Tirion receives. Clear rules here prevent most bad output later. */
export function buildPrompt(task: TestTask, testFile: string): string {
  const shell = process.platform === "win32" ? "Windows PowerShell" : "a POSIX shell";
  return [
    `You are writing pytest unit tests for the Python library in this repository.`,
    ``,
    ...goal(task, testFile),
    ``,
    `RULES:`,
    `1. Only change ${testFile}${task.startFrom ? " (it already exists: improve it)" : " (create it)"}. Do not create or change any other file.`,
    `2. Never modify anything under src/. You are adding tests, not changing the library.`,
    `3. Every test must assert specific, meaningful results (exact return values, raised exceptions).`,
    `   Tests that only call code without checking its result are not acceptable.`,
    `4. No network access, no sleeping, no randomness without a fixed seed. Tests must be fast and repeatable.`,
    `5. Do not use pytest.skip, xfail, or mocks of the function under test.`,
    `6. Run: ${config.targetPython} -m pytest ${testFile} -q`,
    `7. To find out what the code returns, write your guess as a test and run pytest: a failing assert shows the real value.`,
    `   Never run "python -c", piped scripts or other ad-hoc commands. Commands run in ${shell}, where complex quoting breaks.`,
    `   Fix your tests until they all pass. If a line truly cannot be tested, leave it and say why.`,
    ``,
    ...(task.lessons?.length ? [`LESSONS FROM EARLIER TASKS (follow them):`, ...task.lessons.map((lesson) => `- ${lesson}`), ``] : []),
    ...(task.feedback ? [`A PREVIOUS ATTEMPT AT THIS TASK WAS REJECTED. Fix exactly this: ${task.feedback}`, ``] : []),
    `When done, reply with a short summary: what you covered, and anything you could not.`,
  ].join("\n");
}

/** Runs Tirion, continuing the earlier session when there is one; falls back to a fresh session if resuming fails. */
async function callTirion(task: TestTask, prompt: string): Promise<TirionResult> {
  const sessionId = config.tirionResume ? task.startFrom?.sessionId : undefined;
  if (sessionId) {
    try {
      const resumed = await runTirion(prompt, config.targetRepo, { timeoutSeconds: TIRION_TIMEOUT_SECONDS, resumeSessionId: sessionId });
      if (resumed.exitCode === 0 || resumed.status === "completed") return resumed;
      log("fixer", `Resuming Tirion session ${sessionId} did not complete (${resumed.status}); starting a fresh session`);
    } catch (error) {
      log("fixer", `Resuming Tirion session ${sessionId} failed (${(error as Error).message}); starting a fresh session`);
    }
    git("checkout", "--force", "--", "."); // drop anything the failed resume left half-written
    git("clean", "-fd", "--", "tests");
  }
  return runTirion(prompt, config.targetRepo, { timeoutSeconds: TIRION_TIMEOUT_SECONDS });
}

export async function runFixer(task: TestTask): Promise<FixResult> {
  const branch = `nightshift/${task.id}`;
  const testFile = testFileFor(task);
  log("fixer", `Task ${task.id} (${kindOf(task)}): ${task.sourceFile} lines ${task.uncoveredLines}`);

  // Start clean. --force throws away leftovers from a crashed run; "clean -fd -- tests" only touches tests/.
  git("checkout", "--force", config.baseBranch);
  git("clean", "-fd", "--", "tests");
  // -B: create the branch, or reset it if it exists (safe to re-run). A continued task starts from the earlier attempt.
  git("checkout", "-B", branch, task.startFrom?.branch ?? config.baseBranch);

  const resuming = task.startFrom?.sessionId && config.tirionResume ? ", resuming session " + task.startFrom.sessionId : "";
  log("fixer", `Calling Tirion on branch ${branch} (limit ${TIRION_TIMEOUT_SECONDS}s)${resuming}`);
  const stopHeartbeat = startHeartbeat("fixer", task.id);
  let tirion: TirionResult;
  try {
    tirion = await callTirion(task, buildPrompt(task, testFile));
  } finally {
    stopHeartbeat();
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
    git("commit", "-m", `test: ${kindOf(task)} work on ${task.sourceFile} (${task.id}) [nightshift]`);
    committed = true;
    log("fixer", `Committed ${inScope.join(", ")} on ${branch}`);
  } else {
    log("fixer", `No test changes produced for ${task.id}`);
  }

  git("checkout", "--force", config.baseBranch);
  return { taskId: task.id, branch, testFile, committed, outOfScope, tirion };
}
