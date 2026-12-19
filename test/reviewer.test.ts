import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildReviewInput, sourceExcerpt } from "../src/reviewer.js";
import { judgesFor } from "../src/reviewer-eval.js";

const source = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");

describe("sourceExcerpt", () => {
  it("shows the target lines with 25 lines of context, numbered", () => {
    const excerpt = sourceExcerpt(source, "50, 52-53").split("\n");
    assert.equal(excerpt[0], "25: line 25");
    assert.equal(excerpt.at(-1), "78: line 78");
  });
  it("stops at the start and end of the file", () => {
    const excerpt = sourceExcerpt(source, "2-99").split("\n");
    assert.equal(excerpt.length, 100);
  });
});

describe("buildReviewInput", () => {
  it("states the mutation result when bugs were planted", () => {
    const input = buildReviewInput("src/a.py", source, "10", "tests/t.py", "def test(): pass", { stableRuns: 3, killed: 2, tested: 4 });
    assert.match(input, /caught 2 of 4 deliberately planted bugs/);
  });
  it("tells the reviewer its score decides when no bug could be planted", () => {
    const input = buildReviewInput("src/a.py", source, "10", "tests/t.py", "", { stableRuns: 3, killed: 0, tested: 0 });
    assert.match(input, /no bug could be planted/);
  });
  it("says the result is withheld in the eval", () => {
    const input = buildReviewInput("src/a.py", source, "10", "tests/t.py", "", { stableRuns: 3, killed: 0, tested: 0, mutationWithheld: true });
    assert.match(input, /withheld/);
    assert.doesNotMatch(input, /no bug could be planted/);
  });
});

describe("reviewer eval judges", () => {
  const passes = (label: "approve" | "reject", answer: string) =>
    (judgesFor(label) ?? []).every((judge) => new RegExp(String(judge.params?.pattern)).test(answer));

  it("an approve case needs verdict approve AND a score of 4 or 5", () => {
    assert.equal(passes("approve", '{"verdict":"approve","score":4}'), true);
    assert.equal(passes("approve", '{"verdict": "approve", "score": 3}'), false);
    assert.equal(passes("approve", '{"verdict":"reject","score":5}'), false);
  });
  it("a reject case passes on a reject verdict or a score below 4", () => {
    assert.equal(passes("reject", '{"verdict":"reject","score":5}'), true);
    assert.equal(passes("reject", '{"verdict":"approve","score":2}'), true);
    assert.equal(passes("reject", '{"verdict":"approve","score":4}'), false);
  });
});
