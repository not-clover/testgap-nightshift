// SCOUT: reads coverage from SonarQube Cloud, ranks untested code by risk, saves the list.
// No AI here on purpose: fetching and sorting numbers should be free, instant and exact.
import { config } from "./config.js";
import { log } from "./log.js";
import { fetchFileCoverage, fetchProjectCoverage, type CoverageMetrics } from "./sonar.js";
import { writeJsonAtomic } from "./state.js";

export const GAPS_FILE = ".omega/gaps.json";

/** A file with untested lines, plus how urgently it needs tests. */
export interface Gap extends CoverageMetrics {
  priority: number;
}

export interface ScoutReport {
  scannedAt: string;
  project: CoverageMetrics;
  gaps: Gap[];
}

/**
 * Risk = untested lines × log2(2 + cognitive complexity).
 * More untested lines: more risk. More complex code: bugs hide more easily.
 * log2 keeps complexity from overpowering size. "+ 2" keeps simple files (complexity 0) at ×1.
 */
export function rankGaps(files: CoverageMetrics[]): Gap[] {
  return files
    .filter((file) => file.uncoveredLines > 0)
    .map((file) => ({
      ...file,
      priority: Math.round(file.uncoveredLines * Math.log2(2 + file.cognitiveComplexity)),
    }))
    .sort((a, b) => b.priority - a.priority); // highest priority first
}

export async function runScout(): Promise<ScoutReport> {
  log("scout", `Reading coverage for ${config.sonarProject} from SonarQube Cloud`);

  const project = await fetchProjectCoverage();
  log("scout", `Project coverage ${project.coverage}% (${project.uncoveredLines} of ${project.linesToCover} lines untested)`);

  const gaps = rankGaps(await fetchFileCoverage());
  log("scout", `Found ${gaps.length} files with untested lines:`);
  for (const gap of gaps) {
    log("scout", `  priority ${String(gap.priority).padStart(4)}  ${gap.path}  (${gap.uncoveredLines} untested, complexity ${gap.cognitiveComplexity})`);
  }

  const report: ScoutReport = { scannedAt: new Date().toISOString(), project, gaps };
  writeJsonAtomic(GAPS_FILE, report);
  log("scout", `Saved ranked gaps to ${GAPS_FILE}`);
  return report;
}
