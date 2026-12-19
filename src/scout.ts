// SCOUT: reads coverage and open issues from SonarQube Cloud, ranks untested code by risk, saves the list.
// No AI here on purpose: fetching and sorting numbers should be free, instant and exact.
import { config } from "./config.js";
import { log } from "./log.js";
import { fetchFileCoverage, fetchOpenIssues, fetchProjectCoverage, type CoverageMetrics, type SonarIssue } from "./sonar.js";
import { statePath, writeJsonAtomic } from "./state.js";

export const gapsFile = () => statePath("gaps.json");

/** A file with untested lines, plus how urgently it needs tests. */
export interface Gap extends CoverageMetrics {
  bugLikeIssues: number; // open Sonar reliability/security issues in the file
  priority: number;
}

export interface ScoutReport {
  scannedAt: string;
  project: CoverageMetrics;
  gaps: Gap[];
  issues: SonarIssue[]; // every open issue on the main branch (used again by the Morning Report)
}

/**
 * Risk = untested lines × log2(2 + cognitive complexity) × (1 + 0.5 × bug-like Sonar issues).
 * More untested lines, more complex code and code Sonar already distrusts all make bugs more likely to hide.
 * log2 keeps complexity from overpowering size; "+ 2" keeps simple files (complexity 0) at ×1.
 */
export function rankGaps(files: CoverageMetrics[], issues: SonarIssue[] = []): Gap[] {
  return files
    .filter((file) => file.uncoveredLines > 0)
    .map((file) => {
      const bugLikeIssues = issues.filter((issue) => issue.path === file.path && issue.reliabilityOrSecurity).length;
      const priority = Math.round(file.uncoveredLines * Math.log2(2 + file.cognitiveComplexity) * (1 + 0.5 * bugLikeIssues));
      return { ...file, bugLikeIssues, priority };
    })
    .sort((a, b) => b.priority - a.priority);
}

export async function runScout(): Promise<ScoutReport> {
  log("scout", `Reading coverage and issues for ${config.sonarProject} from SonarQube Cloud`);
  const project = await fetchProjectCoverage();
  log("scout", `Project coverage ${project.coverage}% (${project.uncoveredLines} of ${project.linesToCover} lines untested)`);

  const issues = await fetchOpenIssues();
  log("scout", `${issues.length} open Sonar issues (${issues.filter((issue) => issue.reliabilityOrSecurity).length} reliability/security)`);

  const gaps = rankGaps(await fetchFileCoverage(), issues);
  log("scout", `Found ${gaps.length} files with untested lines:`);
  for (const gap of gaps) {
    const flagged = gap.bugLikeIssues > 0 ? `, ${gap.bugLikeIssues} bug-like Sonar issue(s)` : "";
    log("scout", `  priority ${String(gap.priority).padStart(4)}  ${gap.path}  (${gap.uncoveredLines} untested, complexity ${gap.cognitiveComplexity}${flagged})`);
  }

  const report: ScoutReport = { scannedAt: new Date().toISOString(), project, gaps, issues };
  writeJsonAtomic(gapsFile(), report);
  log("scout", `Saved ranked gaps to ${gapsFile()}`);
  return report;
}
