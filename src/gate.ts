// SONAR OUTER LOOP: after the work, the team opens ONE pull request with every accepted test file and lets
// SonarQube Cloud analyse it. If Sonar finds new issues in those test files, the files go back to Tirion
// (continuing the same Tirion session), the Skeptic checks the fix, and the pull request is updated and
// analysed again. Every round is journaled, so a restart never opens a second PR or redoes a finished round.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getBaseline, measureCoverage, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import { runDurable, stepResult, toJson } from "./durable.js";
import type { TestTask } from "./fixer.js";
import { rootOf } from "./fixer.js";
import { gh, git } from "./git.js";
import { log } from "./log.js";
import { latestShippedPerRoot, type Shipped, type TaskOutcome } from "./outcomes.js";
import { sleep } from "./retry.js";
import { fetchOpenIssues, fetchPullRequestGate, type PullRequestGate, type SonarIssue } from "./sonar.js";
import { statePath } from "./state.js";

const POLL_MS = 60_000;

export interface PublishResult {
  branch: string | null;
  prUrl: string | null;
  prNumber: string | null;
  headSha: string | null;
  pushedAt?: string;       // when the branch was pushed: an older Sonar analysis belongs to an earlier push
  after?: CoverageSnapshot; // missing only when publishing itself failed
  shippedTaskIds: string[];
  note?: string; // why no pull request was opened, when none was
}

interface GateCheck {
  gate: PullRequestGate;
  newIssues: SonarIssue[];
}

export interface GateRound {
  round: number;
  publish: PublishResult;
  gate: PullRequestGate | null;
  newIssues: SonarIssue[]; // new issues Sonar found in the night's test files on this PR
  fixTaskIds: string[];    // Tirion fix tasks this round started
  fixesAccepted: number;
}

export type TaskRunner = (task: TestTask) => Promise<TaskOutcome>;

/** One branch holding every accepted test file, as a single commit on top of the base branch. */
export function buildNightBranch(nightId: string, shipped: Shipped[]): string {
  const branch = `nightshift/${nightId}`;
  git("checkout", "--force", config.baseBranch);
  git("clean", "-fd", "--", "tests");
  git("checkout", "-B", branch); // recreated on every run, so a restart never doubles anything
  for (const outcome of shipped) git("checkout", outcome.fix.branch, "--", outcome.fix.testFile); // copy just that file
  git("commit", "-m", `test: Night Shift ${nightId}, ${shipped.length} verified test files [nightshift]`);
  return branch;
}

/** Pushes the branch to your fork and opens (or updates) its pull request. */
function openOrUpdatePullRequest(branch: string, title: string, body: string): string {
  git("push", "--force", "origin", branch); // the branch belongs to the agents and is rebuilt each run
  // Absolute path: gh runs inside the target repo, so a relative path would point into the wrong folder.
  const bodyFile = resolve(statePath("pr-body.md"));
  writeFileSync(bodyFile, body, "utf8");
  let existing = "";
  try {
    // Only an OPEN pull request can be updated; a closed or merged one for the same branch needs a new PR.
    existing = gh("pr", "view", branch, "--repo", config.repoSlug, "--json", "url,state", "--jq", 'select(.state == "OPEN") | .url');
  } catch {
    existing = ""; // no pull request for this branch yet
  }
  if (existing) return existing;
  // --repo matters: without it, gh would open the PR against the ORIGINAL repo, not your fork.
  const output = gh("pr", "create", "--repo", config.repoSlug, "--base", config.baseBranch, "--head", branch, "--title", title, "--body-file", bodyFile);
  return output.split("\n").at(-1) ?? output;
}

/** Replaces the pull request's description (the Morning Report becomes the PR description). */
export function updatePullRequestBody(prUrl: string, bodyFile: string): void {
  gh("pr", "edit", prUrl, "--repo", config.repoSlug, "--body-file", resolve(bodyFile));
}

async function publish(nightId: string, shipped: Shipped[]): Promise<PublishResult> {
  const baseline = await getBaseline();
  const shippedTaskIds = shipped.map((outcome) => outcome.task.id);
  if (shipped.length === 0) return { branch: null, prUrl: null, prNumber: null, headSha: null, after: baseline, shippedTaskIds, note: "no test file was accepted tonight" };

  const branch = buildNightBranch(nightId, shipped);
  let after: CoverageSnapshot;
  let headSha: string;
  try {
    headSha = git("rev-parse", "HEAD");
    after = await measureCoverage("night"); // the accepted files together: they could clash with each other
  } finally {
    git("checkout", "--force", config.baseBranch);
  }
  if (!after.testsPassed) {
    return { branch, prUrl: null, prNumber: null, headSha, after, shippedTaskIds, note: `the accepted tests pass one by one, but the combined suite failed (${after.resultLine})` };
  }
  const title = `Night Shift ${nightId.replace("night-", "")}: +${shipped.length} verified test files`;
  const pushedAt = new Date().toISOString();
  let prUrl: string;
  try {
    prUrl = openOrUpdatePullRequest(branch, title, "The Night Shift is still running: SonarQube Cloud is checking this pull request. The Morning Report will replace this description.");
  } catch (error) {
    // A failed push or gh call must not cost the Morning Report: report it, keep the branch for a human.
    const message = (error as Error).message.split("\n")[0];
    log("gate", `Could not push or open the pull request: ${message}`);
    return { branch, prUrl: null, prNumber: null, headSha, after, shippedTaskIds, note: `pushing or opening the pull request failed (${message}); branch \`${branch}\` is kept locally` };
  }
  log("gate", `Pull request ${prUrl} (head ${headSha.slice(0, 7)}, ${shipped.length} test files)`);
  return { branch, prUrl, prNumber: prUrl.split("/").at(-1) ?? null, headSha, pushedAt, after, shippedTaskIds };
}

/** Waits for Sonar to analyse the pushed commit, then reads the gate and the new issues in the night's test files. */
async function waitForSonar(published: PublishResult, testFiles: string[], deadline: number): Promise<GateCheck> {
  const prNumber = published.prNumber ?? "";
  let gate: PullRequestGate = { analysed: false, status: "PENDING", failedConditions: [] };
  while (Date.now() < deadline) {
    try {
      gate = await fetchPullRequestGate(prNumber, published.headSha ?? undefined, published.pushedAt);
    } catch (error) {
      log("gate", `Could not read the quality gate yet (${(error as Error).message})`);
    }
    if (gate.analysed) break;
    log("gate", `Waiting for SonarQube Cloud to analyse PR #${prNumber} (${Math.round((deadline - Date.now()) / 60_000)} min left)`);
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
  if (!gate.analysed) {
    log("gate", `SonarQube Cloud did not finish analysing PR #${prNumber} in time`);
    return { gate, newIssues: [] };
  }
  const newIssues = (await fetchOpenIssues(prNumber)).filter((issue) => testFiles.includes(issue.path));
  log("gate", `Quality gate of PR #${prNumber}: ${gate.status}; ${newIssues.length} new issue(s) in the night's test files`);
  return { gate, newIssues };
}

/** A Tirion task that fixes Sonar's findings in one shipped test file, continuing the session that wrote it. */
export function sonarFixTask(outcome: Shipped, issues: SonarIssue[], round: number): TestTask {
  return {
    ...outcome.task,
    id: `${rootOf(outcome.task)}-sonar${round}`,
    rootId: rootOf(outcome.task),
    kind: "sonar-fix",
    feedback: undefined,
    sonarFindings: issues.map((issue) => ({ rule: issue.rule, line: issue.line, message: issue.message })),
    startFrom: { branch: outcome.fix.branch, testFile: outcome.fix.testFile, sessionId: outcome.fix.tirion.sessionId },
  };
}

/**
 * Publish -> Sonar analysis -> fix the findings -> publish again, for at most SONAR_GATE_ROUNDS fix rounds.
 * Fix outcomes are appended to `outcomes`, so the Morning Report and the final PR use the fixed files.
 */
export async function runSonarLoop(nightId: string, outcomes: TaskOutcome[], runTask: TaskRunner, stopAt: number): Promise<GateRound[]> {
  const rounds: GateRound[] = [];
  for (let round = 1; round <= config.sonarGateRounds + 1; round++) {
    const shipped = latestShippedPerRoot(outcomes);
    const current = await publishAndCheck(nightId, round, shipped, stopAt);
    rounds.push(current);
    if (!shouldFix(current, round, stopAt)) break;
    await sendBackToTirion(current, shipped, outcomes, runTask);
    log("gate", `Round ${round}: ${current.fixesAccepted}/${current.fixTaskIds.length} Sonar fix(es) accepted by the Skeptic`);
    if (current.fixesAccepted === 0) break; // nothing changed, so another analysis would say the same
  }
  return rounds;
}

/** One round's publish (journaled) and Sonar check (journaled). A failed publish is reported, never thrown. */
async function publishAndCheck(nightId: string, round: number, shipped: Shipped[], stopAt: number): Promise<GateRound> {
  const publishReceipt = await runDurable(`publish-r${round}`, nightId, [
    { stepId: "publish", stepKind: "activity", handler: async () => ({ result: toJson(await publish(nightId, shipped)) }) },
  ]);
  // Throwing here would lose the Morning Report and make every restart fail the same way.
  const published = stepResult<PublishResult>(publishReceipt, "publish") ?? {
    branch: null, prUrl: null, prNumber: null, headSha: null,
    shippedTaskIds: shipped.map((outcome) => outcome.task.id),
    note: `publishing failed (${publishReceipt?.summary ?? "every attempt failed"})`,
  };
  const current: GateRound = { round, publish: published, gate: null, newIssues: [], fixTaskIds: [], fixesAccepted: 0 };
  if (!published.prUrl) {
    log("gate", `No pull request: ${published.note ?? "unknown reason"}`);
    return current;
  }
  const testFiles = shipped.map((outcome) => outcome.fix.testFile);
  const deadline = Math.min(stopAt, Date.now() + config.sonarWaitMinutes * 60_000);
  const gateReceipt = await runDurable(`gate-r${round}`, nightId, [
    { stepId: "gate", stepKind: "activity", handler: async () => ({ result: toJson(await waitForSonar(published, testFiles, deadline)) }) },
  ]);
  const checked = stepResult<GateCheck>(gateReceipt, "gate");
  current.gate = checked?.gate ?? null;
  current.newIssues = checked?.newIssues ?? [];
  return current;
}

/** True if this round's Sonar findings should go back to Tirion: there are some, a round is left, and time too. */
function shouldFix(current: GateRound, round: number, stopAt: number): boolean {
  if (!current.publish.prUrl || current.newIssues.length === 0) return false;
  const lastRound = round > config.sonarGateRounds;
  const timeLeft = stopAt - Date.now() > 20 * 60_000; // a fix round needs Tirion, the Skeptic and another analysis
  if (lastRound || !timeLeft) {
    log("gate", `Leaving ${current.newIssues.length} Sonar issue(s) for a human (${lastRound ? "no fix rounds left" : "not enough time left"})`);
    return false;
  }
  return true;
}

/** One Tirion fix task per shipped test file with findings; the outcomes are appended to `outcomes`. */
async function sendBackToTirion(current: GateRound, shipped: Shipped[], outcomes: TaskOutcome[], runTask: TaskRunner): Promise<void> {
  for (const outcome of shipped) {
    const issues = current.newIssues.filter((issue) => issue.path === outcome.fix.testFile);
    if (issues.length === 0) continue;
    const task = sonarFixTask(outcome, issues, current.round);
    current.fixTaskIds.push(task.id);
    // One at a time on purpose: every task checks out its own branch in the same target repo.
    const fixed = await runTask(task);
    outcomes.push(fixed);
    if (fixed.verdict?.accepted) current.fixesAccepted++;
  }
}
