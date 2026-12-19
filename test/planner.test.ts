import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_LINES_PER_TASK, simpleChunks, toRanges, validateGroups } from "../src/planner.js";

describe("toRanges", () => {
  it("joins consecutive numbers into ranges", () => {
    assert.equal(toRanges([548, 554, 555, 556]), "548, 554-556");
  });
  it("sorts and removes duplicates", () => {
    assert.equal(toRanges([5, 3, 4, 4, 9]), "3-5, 9");
  });
  it("returns an empty string for no numbers", () => {
    assert.equal(toRanges([]), "");
  });
  it("handles a single number", () => {
    assert.equal(toRanges([7]), "7");
  });
});

describe("simpleChunks", () => {
  it("keeps lines at most 3 apart together", () => {
    assert.deepEqual(simpleChunks([1, 2, 5, 9, 20]), [[1, 2, 5], [9], [20]]);
  });
  it("never makes a chunk bigger than the limit", () => {
    const lines = Array.from({ length: MAX_LINES_PER_TASK * 2 + 1 }, (_, index) => index + 1);
    const chunks = simpleChunks(lines);
    assert.deepEqual(chunks.map((chunk) => chunk.length), [MAX_LINES_PER_TASK, MAX_LINES_PER_TASK, 1]);
  });
});

describe("validateGroups", () => {
  it("drops lines that are not untested and lines used twice", () => {
    const groups = validateGroups({ tasks: [{ lines: [1, 2, 99], brief: "a" }, { lines: [2, 3], brief: "b" }] }, [1, 2, 3]);
    assert.deepEqual(groups, [{ lines: [1, 2], brief: "a" }, { lines: [3], brief: "b" }]);
  });
  it("splits a group that is too big", () => {
    const untested = Array.from({ length: 20 }, (_, index) => index + 1);
    const groups = validateGroups({ tasks: [{ lines: untested, brief: "all" }] }, untested);
    assert.equal(groups.length, 2);
    assert.ok(groups.every((group) => group.lines.length <= MAX_LINES_PER_TASK && group.brief === "all"));
  });
  it("returns nothing for a task with no valid lines", () => {
    assert.deepEqual(validateGroups({ tasks: [{ lines: [50], brief: "x" }] }, [1]), []);
  });
});
