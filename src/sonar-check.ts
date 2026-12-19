// Prints what the agents read from SonarQube Cloud, so you can check it before a night:
//   npm run sonar-check          (main branch: coverage, ranking, open issues)
//   npm run sonar-check -- 1     (also pull request #1: quality gate and its new issues)
import { config } from "./config.js";
import { rankGaps } from "./scout.js";
import { fetchFileCoverage, fetchOpenIssues, fetchProjectCoverage, fetchPullRequestGate, sonarPullRequestUrl } from "./sonar.js";

const project = await fetchProjectCoverage();
console.log(`Project ${config.sonarProject}: coverage ${project.coverage}%, ${project.uncoveredLines}/${project.linesToCover} lines untested`);

const issues = await fetchOpenIssues();
console.log(`Open issues on the main branch: ${issues.length} (${issues.filter((issue) => issue.reliabilityOrSecurity).length} reliability/security)`);
for (const issue of issues.slice(0, 10)) console.log(`  ${issue.type} ${issue.severity} ${issue.path}:${issue.line ?? "-"} [${issue.rule}] ${issue.message}`);

console.log("Top 5 gaps:");
for (const gap of rankGaps(await fetchFileCoverage(), issues).slice(0, 5)) {
  console.log(`  ${gap.priority}  ${gap.path} (${gap.uncoveredLines} untested, complexity ${gap.cognitiveComplexity}, ${gap.bugLikeIssues} bug-like issues)`);
}

const pullRequest = process.argv[2];
if (pullRequest) {
  const gate = await fetchPullRequestGate(pullRequest);
  console.log(`PR #${pullRequest}: analysed=${gate.analysed} status=${gate.status} commit=${gate.analysedCommit ?? "(Sonar returned no commit sha)"} date=${gate.analysisDate ?? "-"}`);
  for (const condition of gate.failedConditions) console.log(`  failed: ${condition}`);
  const prIssues = await fetchOpenIssues(pullRequest);
  console.log(`New issues on PR #${pullRequest}: ${prIssues.length}`);
  for (const issue of prIssues.slice(0, 10)) console.log(`  ${issue.path}:${issue.line ?? "-"} [${issue.rule}] ${issue.message}`);
  console.log(sonarPullRequestUrl(pullRequest));
}
