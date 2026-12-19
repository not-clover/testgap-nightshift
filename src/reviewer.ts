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

Reply with ONLY one JSON object, no markdown, no other text, in exactly this shape:
{"verdict": "approve" or "reject", "score": 1-5, "weakTests": ["test name"], "suspiciousExpectations": [{"test": "test name and case", "reason": "why"}], "summary": "one or two sentences"}

Rules:
- "reject" if most tests lack specific assertions, only check trivial things, or mock the code they test.
- weakTests: tests that would still pass if the function returned a wrong value.
- suspiciousExpectations: expected values that look wrong for correct behaviour (odd inputs, or a likely bug
  in the library that the test locks in). These are worth reporting but do not cause a rejection on their own.
- Be concise. Do not invent tests that are not in the file.`;

/** Asks the reviewer agent (via Omega, on Bedrock) to judge one test file. */
export async function reviewTests(sourceFile: string, lines: string, testFile: string): Promise<Review> {
  const testCode = readFileSync(join(config.targetRepo, testFile), "utf8");
  const input = `SOURCE FILE: ${sourceFile}\nTARGET LINES: ${lines}\n\nTEST FILE ${testFile}:\n${testCode}`;

  const result = await withRetry("AI review", async () => {
    try {
      return await runAgent({ name: "skeptic-reviewer", instructions: INSTRUCTIONS, model: config.model }, input);
    } catch (error) {
      throw new RetryableError((error as Error).message); // treat model errors (rate limits, timeouts) as retryable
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
