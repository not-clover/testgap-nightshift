// The Omega wiring, with a scripted model instead of Bedrock: structured output with repair,
// the no-secrets guardrail, cost records and the trace file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { askJson, askText, omegaCallsSince, omegaSpendSince, setProviderForTests, traceFile } from "../src/agent.js";
import { normalizeReview, REVIEWER } from "../src/reviewer.js";
import { scriptedProvider } from "./helpers.js";

const VALID_REVIEW = JSON.stringify({ verdict: "approve", score: 5, weakTests: [], suspiciousExpectations: [], summary: "Good." });

afterEach(() => setProviderForTests(undefined));

describe("askJson", () => {
  it("returns the schema-checked answer and records its cost", async () => {
    const since = new Date().toISOString();
    setProviderForTests(scriptedProvider([VALID_REVIEW]));
    const review = await askJson<{ verdict: string; score: number }>(REVIEWER, "review this");
    assert.equal(review.verdict, "approve");
    assert.equal(review.score, 5);
    // 1000 input tokens at $1/M + 100 output tokens at $3/M
    assert.equal(Math.round(omegaSpendSince(since) * 1e6), 1300);
    assert.equal(omegaCallsSince(since), 1);
  });

  it("lets Omega repair an answer that breaks the schema", async () => {
    const provider = scriptedProvider(['{"verdict": "maybe", "score": 9}', VALID_REVIEW]);
    setProviderForTests(provider);
    const review = await askJson<{ verdict: string }>(REVIEWER, "review this");
    assert.equal(review.verdict, "approve");
    assert.equal(provider.requests.length, 2);
  });

  it("gives up without retrying when the answer never fits the schema", async () => {
    const provider = scriptedProvider(["not json at all"]);
    setProviderForTests(provider);
    await assert.rejects(askJson(REVIEWER, "review this"), { name: "OmegaStructuredOutputError" });
    assert.equal(provider.requests.length, 3); // the first answer plus 2 repair turns, and no retries after that
  });

  it("blocks an answer that contains a secret", async () => {
    const leaked = JSON.stringify({ verdict: "approve", score: 5, weakTests: [], suspiciousExpectations: [], summary: "key AKIAIOSFODNN7EXAMPLE" });
    setProviderForTests(scriptedProvider([leaked]));
    await assert.rejects(askJson(REVIEWER, "review this"), { name: "OmegaGuardrailBlockedError" });
  });

  it("writes the run to Omega's trace file", async () => {
    setProviderForTests(scriptedProvider([VALID_REVIEW]));
    await askJson(REVIEWER, "review this");
    assert.ok(existsSync(traceFile()));
    assert.ok(JSON.parse(readFileSync(traceFile(), "utf8")).length > 0);
  });
});

describe("askText", () => {
  it("returns the answer text", async () => {
    setProviderForTests(scriptedProvider(["All good."]));
    assert.equal(await askText({ name: "reporter", instructions: "Write." }, "facts"), "All good.");
  });
});

describe("normalizeReview", () => {
  it("treats anything but an explicit approve as a reject and clamps the score", () => {
    assert.deepEqual(normalizeReview({ verdict: "approve", score: 9 }), { verdict: "approve", score: 5, weakTests: [], suspiciousExpectations: [], summary: "" });
    assert.equal(normalizeReview({ score: 0 }).verdict, "reject");
    assert.equal(normalizeReview({ score: 0 }).score, 1);
  });
});

describe("spend records", () => {
  it("skip a line cut short by a power cut instead of throwing", async () => {
    const { appendFileSync } = await import("node:fs");
    const { statePath } = await import("../src/state.js");
    const since = new Date().toISOString();
    setProviderForTests(scriptedProvider([VALID_REVIEW]));
    await askJson(REVIEWER, "review this");
    appendFileSync(statePath("omega-spend.jsonl"), '{"at":"9999-01-01T00:00:00.000Z","agent":"x","us', "utf8");
    assert.equal(omegaCallsSince(since), 1);
    assert.equal(Math.round(omegaSpendSince(since) * 1e6), 1300);
  });
});

describe("normalizeReview suspicious expectations", () => {
  it("keeps only objects, as text", () => {
    const review = normalizeReview({ suspiciousExpectations: [{ test: "t1", reason: "odd" }, "junk", null, { test: { nested: 1 } }] });
    assert.deepEqual(review.suspiciousExpectations, [{ test: "t1", reason: "odd" }, { test: "", reason: "" }]);
  });
});
