// AI REVIEWER (part of the Skeptic): judges test QUALITY, the one thing plain code can't.
// Its opinion comes last and is only asked for once all the factual checks have passed.
// It runs through Omega (agent.ts): the answer is schema-checked, repaired if malformed, traced and costed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@future-agi/omega-core";
import { askJson, type AgentDefinition } from "./agent.js";
import { config } from "./config.js";

export interface Review {
  verdict: "approve" | "reject";
  score: number;                                              // 1 (useless) to 5 (excellent)
  weakTests: string[];                                        // tests that would pass even with wrong results
  suspiciousExpectations: { test: string; reason: string }[]; // expected values that look wrong
  summary: string;
}

/** The verified results the reviewer must accept as true. */
export interface ReviewFacts {
  stableRuns: number;
  killed: number;
  tested: number;
  /** The reviewer eval holds the mutation result back, to test the reviewer where its score alone decides. */
  mutationWithheld?: boolean;
}

const CONTEXT_LINES = 25;

const REVIEW_SCHEMA: JsonObject = {
  type: "object",
  required: ["verdict", "score", "weakTests", "suspiciousExpectations", "summary"],
  properties: {
    verdict: { type: "string", enum: ["approve", "reject"] },
    score: { type: "integer", minimum: 1, maximum: 5 },
    weakTests: { type: "array", items: { type: "string" } },
    suspiciousExpectations: {
      type: "array",
      items: {
        type: "object",
        required: ["test", "reason"],
        properties: { test: { type: "string" }, reason: { type: "string" } },
      },
    },
    summary: { type: "string", maxLength: 600 },
  },
};

export const REVIEWER: AgentDefinition = {
  name: "skeptic-reviewer",
  output: REVIEW_SCHEMA,
  instructions: `You are a strict senior Python reviewer checking AI-written pytest tests.

You get: VERIFIED FACTS (from actually running the tests), the SOURCE lines under test, and the TEST FILE.
The facts are certain. Every test passes, so every expected value IS what the code returns today.
Never claim a test fails or that an expectation "does not match" the code's behaviour.

Judge only test QUALITY:
- Do the asserts check specific results, or would they pass even if the code returned something wrong?
- Do the tests exercise the target lines' real logic, without mocking the code under test?

Reply with ONLY one JSON object, no markdown:
{"verdict": "approve" or "reject", "score": 1-5, "weakTests": ["test name"], "suspiciousExpectations": [{"test": "test name and case", "reason": "why"}], "summary": "one or two sentences"}

- "reject" ONLY if most tests are weak, trivial, or mock the code they test.
- suspiciousExpectations: cases where today's behaviour looks like a BUG for users, or likely differs by
  operating system (e.g. depends on the default text encoding). Report them; they never cause a rejection.`,
};

/** The target lines plus 25 lines of context on each side, numbered, so the reviewer reads the real code. */
export function sourceExcerpt(source: string, lines: string): string {
  const sourceLines = source.split(/\r?\n/);
  const numbers = lines
    .split(",")
    .flatMap((part) => part.trim().split("-").map(Number))
    .filter((line) => Number.isInteger(line) && line > 0);
  if (numbers.length === 0) return sourceLines.map((text, index) => `${index + 1}: ${text}`).join("\n");
  const from = Math.max(1, Math.min(...numbers) - CONTEXT_LINES);
  const to = Math.min(sourceLines.length, Math.max(...numbers) + CONTEXT_LINES);
  return sourceLines.slice(from - 1, to).map((text, index) => `${from + index}: ${text}`).join("\n");
}

function mutationFact(facts: ReviewFacts): string {
  if (facts.mutationWithheld) {
    return "the mutation-testing result is withheld from you. Your score decides: give 4 or 5 only if the asserts pin down exact results.";
  }
  if (facts.tested > 0) return `the tests caught ${facts.killed} of ${facts.tested} deliberately planted bugs.`;
  return "no bug could be planted in these lines (no comparisons, arithmetic, booleans or returns), so mutation testing could not check these tests. Your score decides: give 4 or 5 only if the asserts pin down exact results.";
}

/** The reviewer's whole input: the verified facts, the source excerpt and the test file. */
export function buildReviewInput(sourceFile: string, source: string, lines: string, testFile: string, testCode: string, facts: ReviewFacts): string {
  return [
    `VERIFIED FACTS: all tests passed ${facts.stableRuns}/3 runs; the whole suite passes;`,
    mutationFact(facts),
    "",
    `SOURCE ${sourceFile} (target lines ${lines}):`,
    sourceExcerpt(source, lines),
    "",
    `TEST FILE ${testFile}:`,
    testCode,
  ].join("\n");
}

/** A string field of the answer as text: strings and numbers as they are, anything else as "". */
const textOf = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");

/** Makes any answer safe to act on: only an explicit "approve" counts, and the score is clamped to 1-5. */
export function normalizeReview(raw: Partial<Record<keyof Review, unknown>>): Review {
  const suspicious = Array.isArray(raw.suspiciousExpectations) ? raw.suspiciousExpectations : [];
  return {
    // Anything unclear is treated as a rejection: when in doubt, don't ship.
    verdict: raw.verdict === "approve" ? "approve" : "reject",
    score: Math.min(5, Math.max(1, Math.round(Number(raw.score)) || 1)),
    weakTests: Array.isArray(raw.weakTests) ? raw.weakTests.map(textOf) : [],
    suspiciousExpectations: suspicious
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map((item) => ({ test: textOf(item.test), reason: textOf(item.reason) })),
    summary: typeof raw.summary === "string" ? raw.summary : "",
  };
}

/** Asks the reviewer agent to judge one test file in the target repo. */
export async function reviewTests(sourceFile: string, lines: string, testFile: string, facts: ReviewFacts): Promise<Review> {
  const source = readFileSync(join(config.targetRepo, sourceFile), "utf8");
  const testCode = readFileSync(join(config.targetRepo, testFile), "utf8");
  const input = buildReviewInput(sourceFile, source, lines, testFile, testCode, facts);
  return normalizeReview(await askJson<Partial<Record<keyof Review, unknown>>>(REVIEWER, input));
}
