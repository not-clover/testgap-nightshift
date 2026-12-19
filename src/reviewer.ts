// AI REVIEWER (part of the Skeptic): judges test QUALITY, the one thing plain code can't.
// Its opinion comes last and is only asked for once all the factual checks have passed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent } from "@future-agi/omega-core";
import { config } from "./config.js";
import { RetryableError, withRetry } from "./retry.js";

export interface Review {
  verdict: "approve" | "reject";
  score: number;                                                   // 1 (useless) to 5 (excellent)
  weakTests: string[];                                             // tests that would pass even with wrong results
  suspiciousExpectations: { test: string; reason: string }[];      // expected values that look wrong
  summary: string;
}

const INSTRUCTIONS = `You are a strict senior Python reviewer checking AI-written pytest tests.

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
  operating system (e.g. depends on the default text encoding). Report them; they never cause a rejection.`;
/** The verified results the reviewer must accept as true. */
export interface ReviewFacts {
  stableRuns: number;
  killed: number;
  tested: number;
}

/** The target lines plus 25 lines of context on each side, numbered, so the reviewer reads the real code. */
function sourceExcerpt(sourceFile: string, lines: string): string {
  const source = readFileSync(join(config.targetRepo, sourceFile), "utf8").split(/\r?\n/);
  const numbers = lines.split(",").flatMap((part) => part.trim().split("-").map(Number));
  const from = Math.max(1, Math.min(...numbers) - 25);
  const to = Math.min(source.length, Math.max(...numbers) + 25);
  return source.slice(from - 1, to).map((text, index) => `${from + index}: ${text}`).join("\n");
}

/** Asks the reviewer agent (via Omega, on Bedrock) to judge one test file. */
export async function reviewTests(sourceFile: string, lines: string, testFile: string, facts: ReviewFacts): Promise<Review> {
  const testCode = readFileSync(join(config.targetRepo, testFile), "utf8");
  const input = [
    `VERIFIED FACTS: all tests passed ${facts.stableRuns}/3 runs on Windows (Python 3.12); the whole suite passes;`,
    `the tests caught ${facts.killed} of ${facts.tested} deliberately planted bugs.`,
    ``,
    `SOURCE ${sourceFile} (target lines ${lines}):`,
    sourceExcerpt(sourceFile, lines),
    ``,
    `TEST FILE ${testFile}:`,
    testCode,
  ].join("\n");

  const result = await withRetry("AI review", async () => {
    try {
      return await runAgent({ name: "skeptic-reviewer", instructions: INSTRUCTIONS, model: config.model }, input);
    } catch (error) {
      throw new RetryableError((error as Error).message);
    }
  });

  const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  return parseReview(text);
}

/** Pulls the JSON object out of the reply and checks every field, because AI output can be malformed. */
export function parseReview(text: string): Review {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error(`Reviewer replied without JSON: ${text.slice(0, 300)}`);

  const raw = JSON.parse(text.slice(start, end + 1)) as Partial<Review>;
  return {
    // Only an explicit "approve" counts. Anything unclear is treated as a rejection: when in doubt, don't ship.
    verdict: raw.verdict === "approve" ? "approve" : "reject",
    score: Math.min(5, Math.max(1, Number(raw.score) || 1)),
    weakTests: Array.isArray(raw.weakTests) ? raw.weakTests.map(String) : [],
    suspiciousExpectations: Array.isArray(raw.suspiciousExpectations) ? raw.suspiciousExpectations : [],
    summary: String(raw.summary ?? ""),
  };
}
