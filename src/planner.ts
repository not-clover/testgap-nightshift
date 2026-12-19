// PLANNER: turns untested lines into small, concrete test-writing tasks.
// Code decides WHAT is untested (exact line numbers from the coverage run).
// The AI decides HOW to group those lines and writes a brief for each group.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { JsonObject } from "@future-agi/omega-core";
import { askJson, type AgentDefinition } from "./agent.js";
import { config } from "./config.js";
import type { TestTask } from "./fixer.js";
import { log } from "./log.js";
import type { Gap } from "./scout.js";

export const MAX_LINES_PER_TASK = 12; // small tasks: easier for Tirion, easier to verify, cheaper to retry

export interface PlannedGroup {
  lines: number[];
  brief: string;
}

interface PlannerAnswer {
  tasks: { lines: number[]; brief: string }[];
}

const PLAN_SCHEMA: JsonObject = {
  type: "object",
  required: ["tasks"],
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        required: ["lines", "brief"],
        properties: {
          lines: { type: "array", items: { type: "integer" }, minItems: 1 },
          brief: { type: "string", minLength: 1, maxLength: 400 },
        },
      },
    },
  },
};

export const PLANNER: AgentDefinition = {
  name: "planner",
  output: PLAN_SCHEMA,
  instructions: `You plan unit-test work for one Python file.
You get the file with line numbers, and the list of UNTESTED line numbers.

Group the untested lines into small tasks. Lines from the same function or branch go together.
At most ${MAX_LINES_PER_TASK} lines per task.
Leave out lines that cannot reasonably be unit tested (network calls, downloads, user input, OS-specific code).
For each task write a one- or two-sentence brief: which behaviour to test and which tricky inputs to try.`,
};

/** "548, 554, 555, 556" -> "548, 554-556" (shorter for prompts and logs). */
export function toRanges(numbers: number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts: string[] = [];
  let index = 0;
  while (index < sorted.length) {
    const start = sorted[index];
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) end = sorted[++index];
    parts.push(start === end ? String(start) : `${start}-${end}`);
    index++;
  }
  return parts.join(", ");
}

/** Fallback when the AI fails: nearby lines together, at most MAX_LINES_PER_TASK per group. */
export function simpleChunks(lines: number[]): number[][] {
  const chunks: number[][] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    const current = chunks.at(-1);
    if (current && current.length < MAX_LINES_PER_TASK && line - (current.at(-1) ?? line) <= 3) current.push(line);
    else chunks.push([line]);
  }
  return chunks;
}

/** Keeps only real untested lines, each line once, and splits any group that is too big. */
export function validateGroups(answer: PlannerAnswer, untested: number[]): PlannedGroup[] {
  const allowed = new Set(untested);
  const used = new Set<number>();
  const groups: PlannedGroup[] = [];
  for (const task of answer.tasks) {
    const lines = task.lines.map(Number).filter((line) => allowed.has(line) && !used.has(line));
    lines.forEach((line) => used.add(line));
    for (const chunk of simpleChunks(lines)) groups.push({ lines: chunk, brief: task.brief });
  }
  return groups;
}

async function planFile(sourceFile: string, untested: number[]): Promise<PlannedGroup[]> {
  const source = readFileSync(join(config.targetRepo, sourceFile), "utf8").split(/\r?\n/);
  const numbered = source.map((text, index) => `${index + 1}: ${text}`).join("\n");
  const input = `FILE: ${sourceFile}\nUNTESTED LINES: ${toRanges(untested)}\n\n${numbered}`;
  try {
    const groups = validateGroups(await askJson<PlannerAnswer>(PLANNER, input), untested);
    const planned = groups.reduce((sum, group) => sum + group.lines.length, 0);
    log("planner", `${sourceFile}: ${groups.length} tasks covering ${planned} of ${untested.length} untested lines`);
    return groups;
  } catch (error) {
    log("planner", `AI planning failed for ${sourceFile} (${(error as Error).message}); using simple chunks instead`);
    return simpleChunks(untested).map((lines) => ({ lines, brief: "Test the behaviour of these lines with specific assertions." }));
  }
}

/** Plans tasks for every gap the Scout found, riskiest file first. */
export async function planTasks(gaps: Gap[], missingByFile: Record<string, number[]>): Promise<TestTask[]> {
  const files = gaps
    .map((gap) => gap.path)
    .filter((file) => !config.skipFiles.includes(file) && (missingByFile[file]?.length ?? 0) > 0);
  for (const skipped of config.skipFiles) log("planner", `Skipping ${skipped} (listed in SKIP_FILES)`);

  // One AI call per file, all at once. Order is kept: the riskiest file's tasks come first.
  const plans = await Promise.all(files.map((file) => planFile(file, missingByFile[file])));

  const tasks: TestTask[] = [];
  plans.forEach((groups, fileIndex) => {
    const moduleName = basename(files[fileIndex], ".py").replace(/^_+/, "");
    for (const group of groups) {
      const number = String(tasks.length + 1).padStart(3, "0");
      tasks.push({ id: `t${number}-${moduleName}`, kind: "coverage", sourceFile: files[fileIndex], uncoveredLines: toRanges(group.lines), brief: group.brief });
    }
  });
  return tasks.slice(0, config.maxTasks);
}
