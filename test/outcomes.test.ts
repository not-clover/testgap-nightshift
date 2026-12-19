import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { coverageStats, finalRejections, hourlyTimeline, huntWindows, latestShippedPerRoot, sumMutations } from "../src/outcomes.js";
import { mutation, outcome, task, verdict } from "./helpers.js";

describe("coverageStats", () => {
  it("counts each planned task once, by its final status", () => {
    const planned = [task("t1"), task("t2"), task("t3"), task("t4"), task("t5")];
    const outcomes = [
      outcome(planned[0], true),
      outcome(planned[1], false),
      outcome(planned[2], false),
      outcome(planned[3], null),
      outcome(task("t2-retry", { rootId: "t2" }), true),
      outcome(task("t3-retry", { rootId: "t3" }), false),
    ];
    assert.deepEqual(coverageStats(planned, outcomes), { planned: 5, acceptedFirstTry: 1, acceptedOnRetry: 1, rejected: 1, failed: 1, notReached: 1 });
  });
  it("ignores Sonar fix attempts when deciding first-try success", () => {
    const planned = [task("t1")];
    const outcomes = [outcome(planned[0], true), outcome(task("t1-sonar1", { rootId: "t1", kind: "sonar-fix" }), false)];
    assert.equal(coverageStats(planned, outcomes).acceptedFirstTry, 1);
  });
});

describe("latestShippedPerRoot", () => {
  it("keeps the latest accepted attempt of each chain", () => {
    const original = outcome(task("t1"), true);
    const sonarFix = outcome(task("t1-sonar1", { rootId: "t1", kind: "sonar-fix" }), true);
    const other = outcome(task("t2"), true);
    assert.deepEqual(latestShippedPerRoot([original, other, sonarFix]).map((o) => o.task.id), ["t1-sonar1", "t2"]);
  });
  it("keeps the original when the Sonar fix was rejected", () => {
    const original = outcome(task("t1"), true);
    const badFix = outcome(task("t1-sonar1", { rootId: "t1", kind: "sonar-fix" }), false);
    assert.deepEqual(latestShippedPerRoot([original, badFix]).map((o) => o.task.id), ["t1"]);
  });
});

describe("finalRejections", () => {
  it("lists only chains that were never accepted, with their last attempt", () => {
    const outcomes = [
      outcome(task("t1"), false),
      outcome(task("t1-retry", { rootId: "t1" }), true),
      outcome(task("t2"), false),
      outcome(task("t2-retry", { rootId: "t2" }), false),
    ];
    assert.deepEqual(finalRejections(outcomes).map((o) => o.task.id), ["t2-retry"]);
  });
});

describe("sumMutations", () => {
  it("adds killed and tested, skipping missing results", () => {
    assert.deepEqual(sumMutations([mutation(2, 3), null, mutation(4, 4), undefined]), { killed: 6, tested: 7 });
  });
});

describe("hourlyTimeline", () => {
  it("puts verdicts, hunts and restarts into the hour they happened", () => {
    const start = "2026-12-20T00:00:00.000Z";
    const rows = hourlyTimeline(
      start,
      [verdict("a", true, { checkedAt: "2026-12-20T00:10:00.000Z" }), verdict("b", false, { checkedAt: "2026-12-20T01:59:00.000Z" })],
      [{ id: "h", sourceFile: "f", lines: "1-40", exclude: "", mutation: null, finishedAt: "2026-12-20T02:30:00.000Z" }],
      ["2026-12-20T01:00:01.000Z"],
      3,
    );
    assert.deepEqual(rows, [
      { hour: 0, accepted: 1, rejected: 0, hunts: 0, restarts: 0 },
      { hour: 1, accepted: 0, rejected: 1, hunts: 0, restarts: 1 },
      { hour: 2, accepted: 0, rejected: 0, hunts: 1, restarts: 0 },
    ]);
  });
  it("clamps events after the last hour into the last row", () => {
    const rows = hourlyTimeline("2026-12-20T00:00:00.000Z", [verdict("a", true, { checkedAt: "2026-12-20T09:00:00.000Z" })], [], [], 2);
    assert.equal(rows[1].accepted, 1);
  });
});

describe("huntWindows", () => {
  it("cuts a file into windows and lists the never-run lines of each", () => {
    assert.deepEqual(huntWindows(90, [5, 41, 85], 40), [
      { start: 1, end: 40, exclude: [5] },
      { start: 41, end: 80, exclude: [41] },
      { start: 81, end: 90, exclude: [85] },
    ]);
  });
});
