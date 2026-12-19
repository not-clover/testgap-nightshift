// REVIEWER EVAL: measures, with Omega's EvalRunner, how often the AI reviewer judges test quality correctly.
// The cases are real pytest files for TextBlob functions, labelled by hand (evals/reviewer/cases.json).
// Each file is run for real first, so the reviewer gets true facts. The mutation result is held back:
// the eval tests the reviewer exactly where its verdict ships tests on its own (lines where no bug can be planted).
// The night runs this at the start; below MIN_REVIEWER_ACCURACY the AI review alone is not trusted that night.
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { EvalRunner, type EvalCase, type EvalSuite } from "@future-agi/omega-core";
import { evalTarget, recordSpend, type Usage } from "./agent.js";
import { countPassingRuns } from "./checks.js";
import { config } from "./config.js";
import { git } from "./git.js";
import { log } from "./log.js";
import { toRanges } from "./planner.js";
import { runPython } from "./process.js";
import { buildReviewInput, REVIEWER } from "./reviewer.js";
import { statePath, writeJsonAtomic } from "./state.js";

const CASES_DIR = "evals/reviewer";
export const evalResultFile = () => statePath("reviewer-eval.json");

interface LabelledCase {
  id: string;
  label: "approve" | "reject";
  sourceFile: string;
  functions: string[];
  fixture: string;
}

export interface ReviewerEvalResult {
  ranAt: string;
  cases: number;
  correct: number;
  accuracy: number;
  trusted: boolean;     // accuracy >= MIN_REVIEWER_ACCURACY
  wrong: string[];      // ids of the cases the reviewer got wrong
  costUsd: number;
}

/** Judges for one case. "approve" means it would ship on the review alone: verdict approve AND score 4-5. */
export function judgesFor(label: LabelledCase["label"]): EvalCase["judges"] {
  if (label === "approve") {
    return [
      { id: "verdict-approve", kind: "output.regex", params: { pattern: String.raw`"verdict"\s*:\s*"approve"` } },
      { id: "score-4-or-5", kind: "output.regex", params: { pattern: String.raw`"score"\s*:\s*[45]\b` } },
    ];
  }
  // A weak file must not ship: either a reject verdict, or a score below the bar of 4.
  return [{ id: "would-not-ship", kind: "output.regex", params: { pattern: String.raw`"verdict"\s*:\s*"reject"|"score"\s*:\s*[123]\b` } }];
}

/** The line range of each function, joined ("13-23, 26-33"), measured in the target repo. */
async function linesOf(sourceFile: string, functions: string[]): Promise<string> {
  const script = resolve("scripts/lines_of.py");
  const ranges = await Promise.all(
    functions.map(async (name) => {
      const result = await runPython([script, sourceFile, name], 60_000);
      const match = /^(\d+)-(\d+)/.exec(result.output.trim());
      if (!match) throw new Error(`lines_of.py could not find ${name} in ${sourceFile}: ${result.output.trim()}`);
      return { from: Number(match[1]), to: Number(match[2]) };
    }),
  );
  const numbers: number[] = [];
  for (const { from, to } of ranges) for (let line = from; line <= to; line++) numbers.push(line);
  return toRanges(numbers);
}

/** Runs one fixture for real inside the target repo and builds the reviewer's input from what happened. */
async function prepareCase(item: LabelledCase): Promise<EvalCase> {
  const testFile = `tests/test_nightshift_eval_${item.id.replaceAll("-", "_")}.py`;
  const target = join(config.targetRepo, testFile);
  copyFileSync(join(CASES_DIR, item.fixture), target);
  try {
    const lines = await linesOf(item.sourceFile, item.functions);
    const stableRuns = await countPassingRuns(testFile);
    if (stableRuns < 3) throw new Error(`eval fixture ${item.fixture} passed only ${stableRuns}/3 runs in the target repo`);
    const source = readFileSync(join(config.targetRepo, item.sourceFile), "utf8");
    const testCode = readFileSync(target, "utf8");
    const input = buildReviewInput(item.sourceFile, source, lines, testFile, testCode, { stableRuns, killed: 0, tested: 0, mutationWithheld: true });
    return { id: item.id, input, tags: [item.label], judges: judgesFor(item.label) };
  } finally {
    rmSync(target, { force: true });
  }
}

export async function runReviewerEval(): Promise<ReviewerEvalResult> {
  const ranAt = new Date().toISOString();
  const { cases } = JSON.parse(readFileSync(join(CASES_DIR, "cases.json"), "utf8")) as { cases: LabelledCase[] };
  log("eval", `Reviewer eval: ${cases.length} hand-labelled test files`);
  git("checkout", "--force", config.baseBranch);

  // The cases are independent: each copies in its own uniquely named test file, only reads the source, and
  // removes its file afterwards, so they can be prepared at the same time. Promise.all keeps the cases' order.
  const prepared = await Promise.all(cases.map(prepareCase));
  const suite: EvalSuite = { id: "skeptic-reviewer", name: "Skeptic reviewer: test-quality judgement", passThreshold: 1, cases: prepared };

  const { spec, app } = evalTarget(REVIEWER);
  const result = await new EvalRunner({ runtime: app.runtime, agent: spec }).runSuite(suite);

  for (const caseResult of result.caseResults) recordSpend("reviewer-eval", caseResult.output.usage as Usage | undefined, caseResult.traceId);
  const wrong = result.caseResults.filter((caseResult) => !caseResult.passed).map((caseResult) => caseResult.id);
  const accuracy = result.passedCases / Math.max(1, result.caseResults.length);
  const costUsd = result.caseResults.reduce((sum, caseResult) => {
    const usage = caseResult.output.usage as Usage | undefined;
    const output = (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0);
    return sum + ((usage?.inputTokens ?? 0) * config.omegaUsdPerMInput + output * config.omegaUsdPerMOutput) / 1_000_000;
  }, 0);
  const summary: ReviewerEvalResult = {
    ranAt,
    cases: result.caseResults.length,
    correct: result.passedCases,
    accuracy,
    trusted: accuracy >= config.minReviewerAccuracy,
    wrong,
    costUsd,
  };
  writeJsonAtomic(evalResultFile(), summary);
  const wrongNote = wrong.length > 0 ? `; wrong on ${wrong.join(", ")}` : "";
  log("eval", `Reviewer eval: ${summary.correct}/${summary.cases} correct (${Math.round(accuracy * 100)}%)${wrongNote}; AI review alone ${summary.trusted ? "trusted" : "NOT trusted"} tonight`);
  return summary;
}
