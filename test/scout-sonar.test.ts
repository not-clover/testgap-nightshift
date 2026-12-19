import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rankGaps } from "../src/scout.js";
import { isAnalysisOfPush, pathOfComponent, toIssues, type CoverageMetrics, type SonarIssue } from "../src/sonar.js";

const file = (path: string, uncoveredLines: number, cognitiveComplexity: number): CoverageMetrics => ({
  path, uncoveredLines, cognitiveComplexity, linesToCover: 100, coverage: 50,
});

describe("rankGaps", () => {
  it("orders by untested lines weighted by complexity, and drops fully tested files", () => {
    const ranked = rankGaps([file("a.py", 10, 0), file("b.py", 10, 14), file("c.py", 0, 50)]);
    assert.deepEqual(ranked.map((gap) => [gap.path, gap.priority]), [["b.py", 40], ["a.py", 10]]);
  });
  it("raises files with bug-like Sonar issues", () => {
    const issue = (path: string, reliabilityOrSecurity: boolean): SonarIssue => ({
      key: "k", rule: "r", path, line: 1, message: "m", severity: "MAJOR", type: "BUG", reliabilityOrSecurity,
    });
    const ranked = rankGaps([file("a.py", 10, 0), file("b.py", 12, 0)], [issue("a.py", true), issue("a.py", true), issue("b.py", false)]);
    assert.deepEqual(ranked.map((gap) => [gap.path, gap.bugLikeIssues, gap.priority]), [["a.py", 2, 20], ["b.py", 0, 12]]);
  });
});

describe("Sonar issue parsing", () => {
  it("strips the project key from a component", () => {
    assert.equal(pathOfComponent("org_proj:src/pkg/mod.py"), "src/pkg/mod.py");
    assert.equal(pathOfComponent("no-colon"), "no-colon");
  });
  it("reads the classic type field", () => {
    const [issue] = toIssues([{ key: "1", rule: "python:S1", component: "p:src/a.py", line: 4, message: "m", severity: "MAJOR", type: "BUG" }]);
    assert.deepEqual(issue, { key: "1", rule: "python:S1", path: "src/a.py", line: 4, message: "m", severity: "MAJOR", type: "BUG", reliabilityOrSecurity: true });
  });
  it("reads the newer impacts field and file-level issues", () => {
    const [issue] = toIssues([{ key: "2", rule: "python:S2", component: "p:src/b.py", message: "m", impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }] }]);
    assert.equal(issue.line, null);
    assert.equal(issue.type, "MAINTAINABILITY");
    assert.equal(issue.severity, "LOW");
    assert.equal(issue.reliabilityOrSecurity, false);
  });
});

describe("isAnalysisOfPush", () => {
  it("needs a finished analysis", () => {
    assert.equal(isAnalysisOfPush(undefined, "abc", "abc"), false);
  });
  it("compares commits when Sonar reports one", () => {
    assert.equal(isAnalysisOfPush("2026-12-20T02:00:00+0000", "abc", "abc"), true);
    assert.equal(isAnalysisOfPush("2026-12-20T02:00:00+0000", "old", "new"), false);
  });
  it("without a commit from Sonar, only an analysis after the push counts", () => {
    assert.equal(isAnalysisOfPush("2026-12-20T01:00:00+0000", undefined, "new", "2026-12-20T01:30:00.000Z"), false);
    assert.equal(isAnalysisOfPush("2026-12-20T02:00:00+0000", undefined, "new", "2026-12-20T01:30:00.000Z"), true);
  });
  it("counts any finished analysis when nothing is known about the push", () => {
    assert.equal(isAnalysisOfPush("2026-12-20T02:00:00+0000"), true);
  });
});
