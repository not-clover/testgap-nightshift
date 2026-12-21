// REPORTER: turns the night into the Morning Report a developer reads with their coffee.
// Possible bugs come first, then what Sonar said about the pull request, then the work itself.
// Every number here comes from the night's own records (verdicts, hunts, Sonar, the log): nothing is estimated
// except money, which is tokens x list prices.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { askText, omegaCallsSince, omegaSpendSince, type AgentDefinition } from "./agent.js";
import { passedCount, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import { writeDashboardPages, type DashboardModel, type DashboardPossibleBug } from "./dashboard.js";
import { sendDiscordNotification } from "./discord.js";
import { publishDashboard } from "./publish.js";
import { kindOf, rootOf } from "./fixer.js";
import { updatePullRequestBody, type GateRound } from "./gate.js";
import { log } from "./log.js";
import { lessonsSince } from "./memory.js";
import type { NightPlan } from "./night.js";
import {
  coverageStats, finalRejections, hourlyTimeline, latestShippedPerRoot, sumMutations,
  type HuntResult, type Shipped, type TaskOutcome,
} from "./outcomes.js";
import { latestNightId } from "./report-data.js";
import { mutationSummary, type Verdict } from "./skeptic.js";
import { sonarPullRequestUrl, type SonarIssue } from "./sonar.js";

export interface ReportResult {
  reportPath: string;
  prUrl: string | null;
  dashboardPath?: string;
}

export interface ReportInput {
  night: { nightId: string; startedAt: string };
  plan: NightPlan;
  outcomes: TaskOutcome[];
  hunts: HuntResult[];
  rounds: GateRound[];
  stopReason?: string;
  /** Saved-data reports use the night's last saved timestamp instead of now. */
  asOf?: string;
}

export interface ReportOptions {
  /** False for the saved-data report: no AI summary call. */
  aiSummary?: boolean;
  /** False to leave the pull request description alone. */
  updatePullRequest?: boolean;
}

/** A line Sonar already flagged that a new test now runs: the test pins down what the code does there today. */
export interface PinnedSonarIssue {
  issue: SonarIssue;
  taskId: string;
  testFile: string;
}

/** One Sonar issue, however many shipped tests pin it, listed once. */
export interface PinnedBugGroup {
  path: string;
  line: number;
  rule: string;
  message: string;
  pins: { testFile: string; taskIds: string[] }[];
}

export type PossibleBugItem =
  | ({ kind: "sonar" } & PinnedBugGroup)
  | { kind: "reviewer"; test: string; testFile: string; reason: string };

/** Group pinned Sonar issues by file + line + rule, collecting every test file (and task) that pins each. */
export function groupPinnedSonarIssues(pinned: PinnedSonarIssue[]): PinnedBugGroup[] {
  const groups = new Map<string, PinnedBugGroup>();
  for (const item of pinned) {
    const { path, line, rule, message } = item.issue;
    if (line === null) continue;
    const key = `${path}\u0000${line}\u0000${rule}`;
    let group = groups.get(key);
    if (!group) {
      group = { path, line, rule, message, pins: [] };
      groups.set(key, group);
    }
    let pin = group.pins.find((candidate) => candidate.testFile === item.testFile);
    if (!pin) {
      pin = { testFile: item.testFile, taskIds: [] };
      group.pins.push(pin);
    }
    if (!pin.taskIds.includes(item.taskId)) pin.taskIds.push(item.taskId);
  }
  return [...groups.values()];
}

/** The exact items in the report's "Possible bugs" section: grouped Sonar issues, then reviewer-flagged expectations. */
export function possibleBugItems(pinned: PinnedSonarIssue[], suspicious: SuspiciousItem[]): PossibleBugItem[] {
  return [
    ...groupPinnedSonarIssues(pinned).map((group) => ({ kind: "sonar" as const, ...group })),
    ...suspicious.map((item) => ({ kind: "reviewer" as const, test: item.test, testFile: item.testFile, reason: item.reason })),
  ];
}

/** Estimated USD of every Tirion run among these outcomes. */
export const tirionSpend = (outcomes: TaskOutcome[]) => outcomes.reduce((sum, outcome) => sum + (outcome.fix?.tirion.estimatedUsd ?? 0), 0);

/** Sonar issues (bug-like or not) on lines that a shipped test newly covers. */
export function pinnedSonarIssues(shipped: Shipped[], issues: SonarIssue[]): PinnedSonarIssue[] {
  const pinned: PinnedSonarIssue[] = [];
  for (const outcome of shipped) {
    const covered = new Set(outcome.verdict.newlyCoveredLines);
    for (const issue of issues) {
      if (issue.path === outcome.task.sourceFile && issue.line !== null && covered.has(issue.line)) {
        pinned.push({ issue, taskId: outcome.task.id, testFile: outcome.fix.testFile });
      }
    }
  }
  return pinned;
}

/** Timestamps of log lines tonight that contain `text` (e.g. restarts). */
function logTimesSince(text: string, sinceIso: string, untilIso?: string): string[] {
  let files: string[];
  try {
    files = readdirSync("logs").filter((file) => file.endsWith(".log"));
  } catch {
    return [];
  }
  return files
    .flatMap((file) => readFileSync(join("logs", file), "utf8").split("\n"))
    .filter((line) => line.slice(0, 24) >= sinceIso && (!untilIso || line.slice(0, 24) <= untilIso) && line.includes(text))
    .map((line) => line.slice(0, 24));
}

const fileLink = (branch: string | null, path: string) =>
  branch ? `[\`${path.split("/").at(-1)}\`](https://github.com/${config.repoSlug}/blob/${branch}/${path})` : `\`${path}\``;

const percent = (killed: number, tested: number) => (tested > 0 ? `${Math.round((killed / tested) * 100)}%` : "n/a");

const REPORTER: AgentDefinition = {
  name: "reporter",
  instructions: `You write the opening of a morning report for a busy tech lead.
In 2-3 plain sentences, say what an overnight test-writing agent team achieved, using ONLY the numbers given.
Lead with anything that needs a human's attention. No headings, no hype, no emojis.`,
};

async function writeSummary(facts: object): Promise<string> {
  try {
    return (await askText(REPORTER, JSON.stringify(facts))).trim();
  } catch {
    return "The summary agent was unavailable; the numbers below are complete.";
  }
}

function sonarSection(rounds: GateRound[]): string[] {
  const published = rounds.filter((round) => round.publish.prUrl);
  if (published.length === 0) {
    const note = rounds[0]?.publish.note;
    return [`## 🔍 SonarQube Cloud quality gate`, note ? `No pull request was opened: ${note}.` : "No pull request was opened.", ``];
  }
  const lines = [`## 🔍 SonarQube Cloud quality gate`, `| Round | Quality gate | New issues in tonight's test files | Sent back to Tirion | Fixes accepted |`, `|---|---|---|---|---|`];
  for (const round of published) {
    const status = round.gate?.analysed ? round.gate.status : "not analysed in time";
    lines.push(`| ${round.round} | ${status} | ${round.newIssues.length} | ${round.fixTaskIds.length} | ${round.fixesAccepted} |`);
  }
  const last = published.at(-1)!;
  if (last.gate?.failedConditions.length) lines.push(``, `Failed conditions: ${last.gate.failedConditions.join("; ")}`);
  if (last.newIssues.length > 0) {
    lines.push(``, `Still open for a human:`, ...last.newIssues.map((issue) => `- \`${issue.path}\` line ${issue.line ?? "?"}: [${issue.rule}] ${issue.message}`));
  }
  if (last.publish.prNumber) lines.push(``, `[Open the analysis in SonarQube Cloud](${sonarPullRequestUrl(last.publish.prNumber)})`);
  lines.push(``);
  return lines;
}

/** A shipped test's odd expected value, with where it came from. */
export interface SuspiciousItem {
  test: string;
  reason: string;
  taskId: string;
  testFile: string;
}

/** Everything the report sections read, worked out once. */
export interface ReportData {
  input: ReportInput;
  after: CoverageSnapshot;
  branch: string | null;
  prUrl: string | null;
  finalRound: GateRound | undefined;
  shipped: Shipped[];
  pinned: PinnedSonarIssue[];
  suspicious: SuspiciousItem[];
  tirionUsd: number;
  omegaUsd: number;
  spent: number;
  hours: number;
  asOf: string;
  restarts: string[];
  stoppedEarly: string | undefined; // the stop reason, unless the shift simply ran out of time
}

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
const bulletsOr = (items: string[], none: string) => (items.length > 0 ? items.map((item) => `- ${item}`) : [`- ${none}`]);
const section = (show: boolean, lines: () => string[]) => (show ? lines() : []);

function gatherReportData(input: ReportInput): ReportData {
  const { night, plan, outcomes, rounds, stopReason } = input;
  const finalRound = [...rounds].reverse().find((round) => round.publish.prUrl) ?? rounds.at(-1);
  const shipped = latestShippedPerRoot(outcomes).filter((outcome) => !finalRound || finalRound.publish.shippedTaskIds.includes(outcome.task.id));
  const asOf = input.asOf ?? new Date().toISOString();
  const tirionUsd = tirionSpend(outcomes);
  const omegaUsd = omegaSpendSince(night.startedAt, asOf);
  return {
    input,
    after: finalRound?.publish.after ?? plan.baseline,
    branch: finalRound?.publish.branch ?? null,
    prUrl: finalRound?.publish.prUrl ?? null,
    finalRound,
    shipped,
    // Possible bugs: Sonar already distrusted these lines, and tonight's tests now pin down their behaviour.
    pinned: pinnedSonarIssues(shipped, plan.scout.issues ?? []),
    suspicious: shipped.flatMap((outcome) =>
      (outcome.verdict.review?.suspiciousExpectations ?? []).map((item) => ({ ...item, taskId: outcome.task.id, testFile: outcome.fix.testFile })),
    ),
    tirionUsd,
    omegaUsd,
    spent: tirionUsd + omegaUsd,
    hours: (Date.parse(asOf) - Date.parse(night.startedAt)) / 3_600_000,
    asOf,
    restarts: logTimesSince("Resuming night", night.startedAt, asOf),
    stoppedEarly: stopReason && stopReason !== "shift time was up" ? stopReason : undefined,
  };
}

/** The numbers the summary agent may use (and nothing else). */
export function summaryFacts(data: ReportData): object {
  const { plan, outcomes, hunts } = data.input;
  const stats = coverageStats(plan.tasks, outcomes);
  const huntTotals = sumMutations(hunts.map((hunt) => hunt.mutation));
  const gate = data.finalRound?.gate;
  return {
    coverageBefore: plan.baseline.totalPercent,
    coverageAfter: data.after.totalPercent,
    testsBefore: passedCount(plan.baseline.resultLine),
    testsAfter: passedCount(data.after.resultLine),
    wholeSuitePasses: data.after.testsPassed,
    coverageTasksPlanned: stats.planned,
    acceptedFirstTry: stats.acceptedFirstTry,
    acceptedOnRetry: stats.acceptedOnRetry,
    rejected: stats.rejected,
    possibleBugsNeedingHuman: possibleBugItems(data.pinned, data.suspicious).length,
    sonarFlaggedLinesNowPinnedByTests: groupPinnedSonarIssues(data.pinned).length,
    suspiciousExpectations: data.suspicious.length,
    plantedBugsMissedByExistingTests: huntTotals.tested - huntTotals.killed,
    sonarQualityGate: gate?.analysed ? gate.status : "not analysed",
    estimatedCostUsd: Number(data.spent.toFixed(2)),
    ...(data.stoppedEarly ? { stoppedEarlyBecause: data.stoppedEarly } : {}),
  };
}

function beforeAfterSection(data: ReportData): string[] {
  const { baseline, scout } = data.input.plan;
  const shippedMutation = sumMutations(data.shipped.map((outcome) => outcome.verdict.mutation));
  return [
    `| | Before | After |`,
    `|---|---|---|`,
    `| Coverage (whole suite, measured locally with pytest-cov on both commits) | ${baseline.totalPercent}% | **${data.after.totalPercent}%** |`,
    `| Passing tests | ${passedCount(baseline.resultLine)} | **${passedCount(data.after.resultLine)}** |`,
    `| Whole suite passes | ${baseline.testsPassed ? "yes" : "no"} | ${data.after.testsPassed ? "yes" : "**NO**"} |`,
    `| Planted bugs caught on the newly tested lines | 0 (no test ran them) | **${shippedMutation.killed}/${shippedMutation.tested}** |`,
    ``,
    `SonarQube Cloud reported ${scout.project.coverage}% coverage for the base branch at the start of the night (Sonar excludes the files listed in its project settings, so it differs from the local number).`,
    ``,
  ];
}

export function possibleBugsSection(data: ReportData): string[] {
  const { pinned, suspicious, branch } = data;
  const items = possibleBugItems(pinned, suspicious).map((item) => {
    if (item.kind === "reviewer") return `🤔 **${item.test}** in ${fileLink(branch, item.testFile)}: ${item.reason}`;
    const pins = item.pins
      .map((pin) => `${fileLink(branch, pin.testFile)} (task ${pin.taskIds.map((id) => `\`${id}\``).join(", ")})`)
      .join(", ");
    const message = item.message.trim();
    const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
    return `🔍 \`${item.path}\` line ${item.line}: Sonar [${item.rule}] *${sentence}* Now pinned by ${pins}.`;
  });
  const count = items.length;
  return [
    `## ⚠️ Possible bugs: needs a human (${count})`,
    `${count} possible ${plural(count, "bug", "bugs")} ${count === 1 ? "needs" : "need"} a human.`,
    `Tests record what the code does **today**. Where Sonar already flagged a line, or the reviewer found an expected value odd, today's behaviour may be the bug.`,
    ``,
    ...(items.length > 0 ? bulletsOr(items, "") : ["Nothing flagged."]),
    ``,
  ];
}

/** What to review first: files touching Sonar-flagged lines, then files with odd expectations, then the biggest gains. */
function reviewFirstSection(data: ReportData): string[] {
  const reviewScore = (outcome: Shipped) =>
    data.pinned.filter((item) => item.taskId === outcome.task.id).length * 100 +
    (outcome.verdict.review?.suspiciousExpectations.length ?? 0) * 10 +
    outcome.verdict.newlyCoveredLines.length;
  const reviewFirst = [...data.shipped].sort((a, b) => reviewScore(b) - reviewScore(a)).slice(0, 3);
  return section(reviewFirst.length > 0, () => [
    `## 👀 Review these first`,
    ...reviewFirst.map((outcome, index) => `${index + 1}. ${fileLink(data.branch, outcome.fix.testFile)} for \`${outcome.task.sourceFile}\` lines ${outcome.task.uncoveredLines}`),
    ``,
  ]);
}

function evalLineOf(evalResult: NightPlan["reviewerEval"]): string {
  if (!evalResult) return "did not run; the AI review alone was not trusted tonight";
  const trust = evalResult.trusted ? "trusted" : "**not** trusted";
  return `${evalResult.correct}/${evalResult.cases} hand-labelled test files judged correctly; the AI review alone was ${trust} tonight`;
}

function numbersSection(data: ReportData): string[] {
  const { night, plan, outcomes, hunts } = data.input;
  const stats = coverageStats(plan.tasks, outcomes);
  const huntTotals = sumMutations(hunts.map((hunt) => hunt.mutation));
  const mutantShipped = data.shipped.filter((outcome) => kindOf(outcome.task) === "mutant");
  const mutantsNowCaught = mutantShipped.reduce((sum, outcome) => sum + (outcome.verdict.mutation?.killed ?? 0), 0);
  const newlyCovered = data.shipped.reduce((sum, outcome) => sum + outcome.verdict.newlyCoveredLines.length, 0);
  const costPerLine = newlyCovered > 0 ? ` · $${(data.spent / newlyCovered).toFixed(3)} per newly covered line` : "";
  const files = plural(mutantShipped.length, "file now catches", "files now catch");
  return [
    `## 📊 The night in numbers`,
    `- **Coverage tasks:** ${stats.planned} planned · ${stats.acceptedFirstTry} accepted first try · ${stats.acceptedOnRetry} accepted on retry (same Tirion session, with the Skeptic's reasons) · ${stats.rejected} rejected · ${stats.failed} failed · ${stats.notReached} not reached`,
    `- **Mutant hunt (pass 3):** ${hunts.length} ${plural(hunts.length, "window", "windows")} of already-tested code · existing tests caught ${huntTotals.killed}/${huntTotals.tested} planted bugs (${percent(huntTotals.killed, huntTotals.tested)}) · ${mutantShipped.length} new test ${files} ${mutantsNowCaught} of the bugs they missed`,
    `- **Cost:** ~$${data.spent.toFixed(2)} (Tirion $${data.tirionUsd.toFixed(2)} + ${omegaCallsSince(night.startedAt, data.asOf)} Omega agent calls $${data.omegaUsd.toFixed(2)}, at list prices; covered by AWS free-plan credits)${costPerLine}`,
    `- **Ran:** ${data.hours.toFixed(1)} h unattended · ${data.restarts.length} restart(s) recovered from Omega's journal · ${logTimesSince("trying again in", night.startedAt, data.asOf).length} failed step(s) re-attempted · ${logTimesSince("[retry]", night.startedAt, data.asOf).length} transient error(s) retried`,
    `- **Reviewer eval (Omega EvalRunner, start of night):** ${evalLineOf(plan.reviewerEval)}`,
    ...section(Boolean(data.stoppedEarly), () => [`- **Stopped early:** ${data.stoppedEarly}`]),
    ``,
  ];
}

export function shippedSection(data: ReportData): string[] {
  const row = (outcome: Shipped) => {
    const score = outcome.verdict.review ? `${outcome.verdict.review.score}/5` : "-";
    return `| \`${outcome.task.id}\` | ${kindOf(outcome.task)} | \`${outcome.task.sourceFile}\` | ${outcome.verdict.newlyCoveredLines.length} | ${mutationSummary(outcome.verdict.mutation)} | ${score} | ${fileLink(data.branch, outcome.fix.testFile)} |`;
  };
  return [
    `## ✅ Shipped (${data.shipped.length})`,
    `<details>`,
    `<summary>Show the ${data.shipped.length} shipped test ${plural(data.shipped.length, "file", "files")}</summary>`,
    ``,
    `| Task | Kind | File | Lines newly covered | Planted bugs caught | Reviewer score | Test file |`,
    `|---|---|---|---|---|---|---|`,
    ...data.shipped.map(row),
    ``,
    `</details>`,
    ``,
  ];
}

/** Planted bugs that got past tonight's new tests, and past the existing suite (pass 3). */
function plantedBugLists(data: ReportData): { missedByNewTests: string[]; weakSpots: string[] } {
  return {
    missedByNewTests: data.shipped.flatMap((outcome) => (outcome.verdict.mutation?.survived ?? []).map((bug) => `\`${outcome.task.sourceFile}\` ${bug}`)),
    weakSpots: data.input.hunts.flatMap((hunt) =>
      hunt.mutation && hunt.mutation.survived.length > 0
        ? [`\`${hunt.sourceFile}\` lines ${hunt.lines}: caught ${hunt.mutation.killed}/${hunt.mutation.tested}; missed ${hunt.mutation.survived.join(", ")}`]
        : [],
    ),
  };
}

function plantedBugSections(data: ReportData): string[] {
  const { missedByNewTests, weakSpots } = plantedBugLists(data);
  return [
    ...section(missedByNewTests.length > 0, () => [
      `## 🧬 Planted bugs tonight's tests still miss (${missedByNewTests.length})`,
      `Accepted because they caught at least 60%, but these got through:`,
      ...bulletsOr(missedByNewTests.slice(0, 15), ""),
      ``,
    ]),
    ...section(weakSpots.length > 0, () => [
      `## 🧬 Weak spots in the existing tests (${weakSpots.length})`,
      `Lines the existing suite runs, where a planted bug went unnoticed:`,
      ...bulletsOr(weakSpots.slice(0, 15), ""),
      ``,
    ]),
  ];
}

function rejectedSection(data: ReportData): string[] {
  const { outcomes } = data.input;
  const rejections = finalRejections(outcomes);
  const failed = outcomes.filter((outcome) => outcome.error && !outcome.verdict);
  return [
    `## ❌ Rejected (${rejections.length}), and why`,
    ...bulletsOr(rejections.map((outcome) => `\`${rootOf(outcome.task)}\` (last attempt \`${outcome.task.id}\`): ${outcome.verdict?.reasons.join("; ")}`), "None."),
    ...section(failed.length > 0, () => [``, `## 💥 Failed (${failed.length})`, ...failed.map((outcome) => `- \`${outcome.task.id}\`: ${outcome.error}`)]),
    ``,
  ];
}

function timelineFor(data: ReportData) {
  const { night, outcomes, hunts } = data.input;
  const verdicts = outcomes.map((outcome) => outcome.verdict).filter((verdict): verdict is Verdict => Boolean(verdict));
  return hourlyTimeline(night.startedAt, verdicts, hunts, data.restarts, Math.max(data.hours, config.nightHours));
}

function timelineSection(data: ReportData): string[] {
  return [
    `## 🕐 Hour by hour`,
    `| Hour | Accepted | Rejected | Mutant hunts | Restarts |`,
    `|---|---|---|---|---|`,
    ...timelineFor(data).map((row) => `| ${row.hour + 1} | ${row.accepted} | ${row.rejected} | ${row.hunts} | ${row.restarts} |`),
    ``,
  ];
}

/** A plain summary for the saved-data report, which must not call the AI summary agent. */
export function savedSummary(data: ReportData): string {
  const { plan, outcomes } = data.input;
  const stats = coverageStats(plan.tasks, outcomes);
  const count = possibleBugItems(data.pinned, data.suspicious).length;
  return `Coverage went from ${plan.baseline.totalPercent}% to ${data.after.totalPercent}%. ${stats.acceptedFirstTry + stats.acceptedOnRetry} tasks were accepted and ${stats.rejected} rejected; ${count} possible ${plural(count, "bug", "bugs")} ${count === 1 ? "needs" : "need"} a human.`;
}

/** The saved-data view of the night, shared by the HTML dashboard and the Markdown report. */
function dashboardModelFor(data: ReportData, lessons: string[]): Omit<DashboardModel, "reportHref"> {
  const { plan, outcomes } = data.input;
  const stats = coverageStats(plan.tasks, outcomes);
  const gate = data.finalRound?.gate;
  const { missedByNewTests, weakSpots } = plantedBugLists(data);
  const possibleBugs: DashboardPossibleBug[] = possibleBugItems(data.pinned, data.suspicious).map((item) =>
    item.kind === "sonar"
      ? { kind: "sonar", path: item.path, line: item.line, rule: item.rule, message: item.message, pins: item.pins }
      : { kind: "reviewer", test: item.test, testFile: item.testFile, reason: item.reason },
  );
  return {
    nightId: data.input.night.nightId,
    coverageBefore: plan.baseline.totalPercent,
    coverageAfter: data.after.totalPercent,
    testsBefore: passedCount(plan.baseline.resultLine),
    testsAfter: passedCount(data.after.resultLine),
    accepted: stats.acceptedFirstTry + stats.acceptedOnRetry,
    rejected: stats.rejected,
    sonarGate: gate?.analysed ? gate.status : "not analysed",
    hours: data.hours.toFixed(1),
    cost: data.spent.toFixed(2),
    bugOfTheNight: data.suspicious[0]
      ? { test: data.suspicious[0].test, testFile: data.suspicious[0].testFile, reason: data.suspicious[0].reason }
      : null,
    possibleBugs,
    timeline: timelineFor(data),
    rejectedTasks: [
      ...finalRejections(outcomes).map((outcome) => ({
        task: rootOf(outcome.task),
        reason: outcome.verdict?.reasons.join("; ") ?? "",
      })),
      ...outcomes
        .filter((outcome) => outcome.error && !outcome.verdict)
        .map((outcome) => ({ task: rootOf(outcome.task), reason: outcome.error ?? "failed" })),
    ],
    plantedBugsMissed: [...missedByNewTests, ...weakSpots].map((item) => item.replaceAll("`", "")),
    lessons,
    prUrl: data.prUrl,
    sonarUrl: data.finalRound?.publish.prNumber ? sonarPullRequestUrl(data.finalRound.publish.prNumber) : null,
  };
}

export async function writeMorningReport(input: ReportInput, options: ReportOptions = {}): Promise<ReportResult> {
  const data = gatherReportData(input);
  const { night, rounds } = input;
  const { prUrl } = data;
  const summary = options.aiSummary === false ? savedSummary(data) : await writeSummary(summaryFacts(data));
  const lessons = await lessonsSince(night.startedAt, data.asOf);

  const lines = [
    `# 🌙 Night Shift report: ${night.nightId.replace("night-", "")}`,
    ``,
    summary,
    ``,
    ...beforeAfterSection(data),
    ...possibleBugsSection(data),
    ...sonarSection(rounds),
    ...reviewFirstSection(data),
    ...numbersSection(data),
    ...shippedSection(data),
    ...plantedBugSections(data),
    ...rejectedSection(data),
    `## 🧠 Learned tonight (saved to Omega memory)`,
    ...bulletsOr(lessons, "No new lessons."),
    ``,
    ...timelineSection(data),
    `---`,
    `Every shipped test passed 3/3 runs and the whole suite; coverage work raised coverage on untested lines; every file caught at least 60% of deliberately planted bugs (or, where no bug could be planted, scored at least 4/5 with an AI reviewer that passed tonight's eval) and passed an AI review. Only files in \`tests/\` were changed.`,
    ...section(Boolean(prUrl), () => [``, `**Pull request:** ${prUrl}`]),
  ];

  mkdirSync("reports", { recursive: true });
  const reportPath = resolve(`reports/morning-${night.nightId}.md`);
  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf8");
  if (prUrl && options.updatePullRequest !== false) {
    try {
      updatePullRequestBody(prUrl, reportPath);
    } catch (error) {
      log("reporter", `Could not update the pull request description (${(error as Error).message})`);
    }
  }

  const isLatest = night.nightId === (latestNightId() ?? night.nightId);
  const dashboardPages = writeDashboardPages(dashboardModelFor(data, lessons), reportPath, isLatest);
  // Put the page online first (when PUBLISH_DASHBOARD=on), so the Discord link works the moment it arrives.
  if (await publishDashboard(night.nightId)) await sendDiscordNotification(night.nightId);

  const prNote = prUrl ? `; pull request ${prUrl}` : "";
  log("reporter", `Morning Report written to ${reportPath}${prNote}; dashboard ${dashboardPages[0]}`);
  return { reportPath, prUrl, dashboardPath: dashboardPages[0] };
}
