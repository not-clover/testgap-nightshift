// PASS 3, MUTANT HUNTER: once the untested lines are done, look for lines that ARE tested but badly.
// Plant small bugs in already-covered lines and run the EXISTING test suite: a bug nobody notices marks a
// spot where the tests run the code without checking it. Each such spot becomes a Tirion task whose new
// tests must catch exactly those bugs (the Skeptic plants them again to check).
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runMutationCheck, suiteSeconds, type CoverageSnapshot } from "./checks.js";
import { config } from "./config.js";
import type { Survivor, TestTask } from "./fixer.js";
import { git } from "./git.js";
import { log } from "./log.js";
import { huntWindows, type HuntResult } from "./outcomes.js";
import { toRanges } from "./planner.js";
import type { Gap } from "./scout.js";

const WINDOW_LINES = 40;
const MUTANTS_PER_HUNT = 8;

/**
 * Seconds one planted bug may take: the whole suite runs once per bug, and some bugs make the code loop forever.
 * 3x the base branch's suite time plus 30s, between 1 and 10 minutes.
 */
export function mutantTimeoutSeconds(baseline: CoverageSnapshot): number {
  const seconds = suiteSeconds(baseline.resultLine) ?? 120;
  return Math.min(600, Math.max(60, Math.round(seconds * 3 + 30)));
}

export interface PlannedHunt {
  id: string;
  sourceFile: string;
  lines: string;
  exclude: string;
}

/** Every hunt for tonight: riskiest files first (Scout order), then the rest, in 40-line windows. */
export function planHunts(gaps: Gap[], baseline: CoverageSnapshot): PlannedHunt[] {
  const ranked = gaps.map((gap) => gap.path);
  const rankedSet = new Set(ranked);
  const unranked = Object.keys(baseline.missingByFile).filter((file) => !rankedSet.has(file)).sort((a, b) => a.localeCompare(b));
  const files = [...ranked, ...unranked].filter((file) => !config.skipFiles.includes(file) && file.endsWith(".py"));
  const hunts: PlannedHunt[] = [];
  const usedIds = new Set<string>();
  for (const file of files) {
    let totalLines: number;
    try {
      totalLines = readFileSync(join(config.targetRepo, file), "utf8").split(/\r?\n/).length;
    } catch {
      continue; // listed by coverage but not on disk (e.g. generated)
    }
    const moduleName = basename(file, ".py").replace(/^_+/, "");
    for (const window of huntWindows(totalLines, baseline.missingByFile[file] ?? [], WINDOW_LINES)) {
      const id = uniqueId(`hunt-${moduleName}-${window.start}`, usedIds);
      hunts.push({ id, sourceFile: file, lines: `${window.start}-${window.end}`, exclude: toRanges(window.exclude) });
    }
  }
  return hunts;
}

/**
 * Two files with the same name in different folders (e.g. two __init__.py) would get the same hunt id, and the
 * journal would replay one file's result for the other. The plan's order is fixed, so the suffix is stable.
 */
function uniqueId(id: string, used: Set<string>): string {
  let unique = id;
  let copy = 1;
  while (used.has(unique)) {
    copy++;
    unique = `${id}-${copy}`;
  }
  used.add(unique);
  return unique;
}

/** Plants bugs in one window on the clean base branch and runs the whole existing suite against each. */
export async function runHunt(hunt: PlannedHunt, timeoutSeconds: number, deadline: number): Promise<HuntResult> {
  git("checkout", "--force", config.baseBranch);
  git("clean", "-fd", "--", "tests");
  const mutation = await runMutationCheck(hunt.sourceFile, hunt.lines, "tests", {
    maxMutants: MUTANTS_PER_HUNT,
    exclude: hunt.exclude,
    timeoutSeconds,
    deadline,
  });
  git("checkout", "--force", config.baseBranch); // mutate.py restores the file itself; this is a second safety net
  if (mutation.tested > 0) {
    log("hunter", `${hunt.sourceFile} ${hunt.lines}: existing tests caught ${mutation.killed}/${mutation.tested} planted bugs`);
  }
  return { id: hunt.id, sourceFile: hunt.sourceFile, lines: hunt.lines, exclude: hunt.exclude, mutation, finishedAt: new Date().toISOString() };
}

/** The Tirion task for a hunt whose planted bugs survived, or null when the existing tests caught them all. */
export function mutantTask(hunt: HuntResult): TestTask | null {
  const mutation = hunt.mutation;
  if (!mutation || mutation.survivedIds.length === 0) return null;
  const survivors: Survivor[] = mutation.survivedIds.map((id, index) => ({ id, description: mutation.survived[index] ?? id }));
  const lines = [...new Set(survivors.map((survivor) => Number(/line (\d+)/.exec(survivor.description)?.[1])).filter((line) => line > 0))];
  return {
    id: hunt.id.replace(/^hunt-/, "m-"),
    kind: "mutant",
    sourceFile: hunt.sourceFile,
    uncoveredLines: toRanges(lines),
    brief: "Existing tests run these lines without noticing the planted bugs listed above; pin down the exact behaviour.",
    survivors,
  };
}
