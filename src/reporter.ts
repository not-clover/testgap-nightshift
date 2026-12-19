// REPORTER: turns the night's verdicts into (1) one pull request with every accepted test, verified by
// GitHub Actions and SonarQube Cloud, and (2) the Morning Report a developer reads with their coffee.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { askAgent, omegaSpendSince } from "./agent.js";
import { getBaseline, measureCoverage } from "./checks.js";
import { config } from "./config.js";
import type { FixResult } from "./fixer.js";
import { gh, git } from "./git.js";
import { log } from "./log.js";
import { lessonsSince } from "./memory.js";
import type { TaskOutcome } from "./night.js";
import { mutationSummary, type Verdict } from "./skeptic.js";

export interface ReportResult {
  reportPath: string;
  prUrl: string | null;
}

interface NightFacts {
  nightId: string;
  startedAt: string;
}

/** An outcome the Skeptic accepted, with both results guaranteed present. */
type Shipped = TaskOutcome & { fix: FixResult; verdict: Verdict };
const isShipped = (outcome: TaskOutcome): outcome is Shipped => Boolean(outcome.fix && outcome.verdict?.accepted);

/** Estimated USD of every Tirion run among these outcomes. */
export const tirionSpend = (outcomes: TaskOutcome[]) => outcomes.reduce((sum, outcome) => sum + (outcome.fix?.tirion.estimatedUsd ?? 0), 0);

/** Counts log lines tonight that contain `text` (restarts recovered, retries survived...). */
function countLogLines(text: string, sinceIso: string): number {
  return readdirSync("logs")
    .filter((file) => file.endsWith(".log"))
    .flatMap((file) => readFileSync(join("logs", file), "utf8").split("\n"))
    .filter((line) => line.slice(0, 24) >= sinceIso && line.includes(text)).length;
}

function saveReport(path: string, lines: string[]): void {
  mkdirSync("reports", { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

/** "258 passed, 1 skipped in 36.3s" -> 258. Finds the word "passed" and reads the number before it. */
function testCount(resultLine: string): number {
  const words = resultLine.replaceAll(",", " ").split(" ");
  const index = words.indexOf("passed");
  return index > 0 ? Number(words[index - 1]) : 0;
}

/** One branch holding every accepted test file, as a single commit on top of the base branch. */
function buildNightBranch(nightId: string, shipped: Shipped[]): string {
  const branch = `nightshift/${nightId}`;
  git("checkout", "--force", config.baseBranch);
  git("checkout", "-B", branch); // -B: recreate on every run, so a restart never doubles anything
  for (const outcome of shipped) git("checkout", outcome.fix.branch, "--", outcome.fix.testFile); // copy just that file
  git("commit", "-m", `test: Night Shift ${nightId}, ${shipped.length} verified test files [nightshift]`);
  return branch;
}

/** Pushes the branch to your fork and opens (or updates) its pull request. Returns the PR's address. */
function publish(branch: string, title: string, bodyFile: string): string {
  git("push", "--force", "origin", branch); // the branch belongs to the agents and is rebuilt each run
  let existing = "";
  try {
    existing = gh("pr", "view", branch, "--repo", config.repoSlug, "--json", "url", "--jq", ".url");
  } catch {
    existing = ""; // no pull request for this branch yet
  }
  if (existing) {
    gh("pr", "edit", branch, "--repo", config.repoSlug, "--body-file", bodyFile);
    return existing;
  }
  // --repo is important: without it, gh would open the PR against the ORIGINAL TextBlob, not your fork.
  const output = gh("pr", "create", "--repo", config.repoSlug, "--base", config.baseBranch, "--head", branch, "--title", title, "--body-file", bodyFile);
  return output.split("\n").at(-1) ?? output;
}

const SUMMARY_INSTRUCTIONS = `You write the opening of a morning report for a busy tech lead.
In 2-3 plain sentences, say what an overnight test-writing agent team achieved, using ONLY the numbers given.
Mention anything that needs a human's attention. No headings, no hype, no emojis.`;

/** A short human summary written by the Reporter agent. Falls back to plain text if the AI is unavailable. */
async function writeSummary(facts: object): Promise<string> {
  try {
    return (await askAgent("reporter", SUMMARY_INSTRUCTIONS, JSON.stringify(facts))).trim();
  } catch {
    return "The summary agent was unavailable; the numbers below are complete.";
  }
}

export async function writeMorningReport(night: NightFacts, outcomes: TaskOutcome[], plannedCount: number, stopReason?: string): Promise<ReportResult> {
  const shipped = outcomes.filter(isShipped);
  const rejected = outcomes.filter((outcome) => outcome.verdict && !outcome.verdict.accepted);
  const failed = outcomes.filter((outcome) => outcome.error);
  const baseline = await getBaseline();
  const tirionUsd = tirionSpend(outcomes);
  const omegaUsd = omegaSpendSince(night.startedAt);
  const spent = tirionUsd + omegaUsd;
  const hours = (Date.now() - Date.parse(night.startedAt)) / 3_600_000;

  // 1. One branch with every accepted test, checked as a whole (tests can clash with each other).
  let after = baseline;
  let branch: string | null = null;
  let prUrl: string | null = null;
  if (shipped.length > 0) {
    branch = buildNightBranch(night.nightId, shipped);
    try {
      after = await measureCoverage("night");
    } finally {
      git("checkout", "--force", config.baseBranch);
    }
  }

  // 2. The report itself.
  const suspicious = shipped.flatMap((outcome) =>
    (outcome.verdict.review?.suspiciousExpectations ?? []).map((item) => `- **${item.test}** (task \`${outcome.task.id}\`): ${item.reason}`),
  );
  const lessons = await lessonsSince(night.startedAt);
  const facts = {
    coverageBefore: baseline.totalPercent,
    coverageAfter: after.totalPercent,
    testsBefore: testCount(baseline.resultLine),
    testsAfter: testCount(after.resultLine),
    wholeSuitePasses: after.testsPassed,
    tasksPlanned: plannedCount,
    accepted: shipped.length,
    rejected: rejected.length,
    failed: failed.length,
    suspiciousExpectations: suspicious.length,
    estimatedCostUsd: Number(spent.toFixed(2)),
    ...(stopReason ? { stoppedEarlyBecause: stopReason } : {}),
  };
  const summary = await writeSummary(facts);
  const reportPath = resolve(`reports/morning-${night.nightId}.md`);

  const lines = [
    `# 🌙 Night Shift report: ${night.nightId.replace("night-", "")}`,
    ``,
    summary,
    ``,
    `| | Before | After |`,
    `|---|---|---|`,
    `| Coverage (whole TextBlob suite) | ${baseline.totalPercent}% | **${after.totalPercent}%** |`,
    `| Tests | ${facts.testsBefore} | **${facts.testsAfter}** |`,
    `| Whole suite passes | ${baseline.testsPassed ? "yes" : "no"} | ${after.testsPassed ? "yes" : "**NO, see below**"} |`,
    ``,
    `**Tasks:** ${plannedCount} planned · ${shipped.length} accepted · ${rejected.length} rejected · ${failed.length} failed · ${Math.max(0, plannedCount - outcomes.filter((o) => !o.task.id.endsWith("-retry")).length)} not reached`,
    `**Cost:** ~$${spent.toFixed(2)} (Tirion $${tirionUsd.toFixed(2)} + Omega agents $${omegaUsd.toFixed(2)}, at list prices; covered by AWS free-plan credits) · **Ran:** ${hours.toFixed(1)} h unattended`,
    `**Reliability:** ${countLogLines("Resuming night", night.startedAt)} restart(s) recovered from Omega's journal · ${countLogLines("trying again in", night.startedAt)} failed step(s) re-attempted · ${countLogLines("[retry]", night.startedAt)} transient error(s) retried`,
    ...(stopReason && stopReason !== "shift time was up" ? [`**Stopped early:** ${stopReason}`] : []),
    ``,
    `## ⚠️ Needs a human (${suspicious.length})`,
    `Expected values the AI reviewer found odd. The tests pass, so this is what TextBlob does today, but it may be a bug worth checking.`,
    ``,
    ...(suspicious.length > 0 ? suspicious : ["- Nothing flagged."]),
    ``,
    `## ✅ Shipped (${shipped.length})`,
    `| Task | File | Lines newly covered | Planted bugs caught | Reviewer score |`,
    `|---|---|---|---|---|`,
    ...shipped.map((o) => `| \`${o.task.id}\` | \`${o.task.sourceFile}\` | ${o.verdict.newlyCoveredLines.length} | ${mutationSummary(o.verdict.mutation)} | ${o.verdict.review?.score ?? "-"}/5 |`),
    ``,
    `## ❌ Rejected (${rejected.length}), and why`,
    ...(rejected.length > 0 ? rejected.map((o) => `- \`${o.task.id}\`: ${o.verdict?.reasons.join("; ")}`) : ["- None."]),
    ...(failed.length > 0 ? [``, `## 💥 Failed steps (${failed.length})`, ...failed.map((o) => `- \`${o.task.id}\`: ${o.error}`)] : []),
    ``,
    `## 🧠 Learned tonight (saved to Omega memory)`,
    ...(lessons.length > 0 ? lessons.map((lesson) => `- ${lesson}`) : ["- No new lessons."]),
    ``,
    `---`,
    `Every shipped test passed 3/3 runs, raised coverage on untested lines, caught at least 60% of deliberately planted bugs (or, where no bug could be planted, scored at least 4/5 with the AI reviewer), and passed an AI review. Only files in \`tests/\` were changed.`,
  ];

  // 3. Pull request (only if the combined suite is green; a red suite is reported, never proposed).
  if (branch && after.testsPassed) {
    saveReport(reportPath, lines); // the PR description is the report itself
    prUrl = publish(branch, `Night Shift ${night.nightId.replace("night-", "")}: +${shipped.length} verified test files`, reportPath);
    const prNumber = prUrl.split("/").at(-1);
    lines.push(``, `**Pull request:** ${prUrl} · **Sonar analysis:** https://sonarcloud.io/summary/new_code?id=${config.sonarProject}&pullRequest=${prNumber}`);
  } else if (branch) {
    lines.push(``, `**No pull request opened:** the accepted tests pass one by one, but the combined suite failed (${after.resultLine}). Branch \`${branch}\` is kept for a human to inspect.`);
  }

  saveReport(reportPath, lines); // final version, now including the PR and Sonar links
  const prNote = prUrl ? `; pull request ${prUrl}` : "";
  log("reporter", `Morning Report written to ${reportPath}${prNote}`);
  return { reportPath, prUrl };
}
