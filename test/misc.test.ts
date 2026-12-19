import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { passedCount, suiteSeconds } from "../src/checks.js";
import { buildPrompt, testFileFor } from "../src/fixer.js";
import { mutantTask, mutantTimeoutSeconds } from "../src/hunter.js";
import { retryTask } from "../src/night.js";
import { pinnedSonarIssues } from "../src/reporter.js";
import { sonarFixTask } from "../src/gate.js";
import { RetryableError, withRetry } from "../src/retry.js";
import { mutationSummary } from "../src/skeptic.js";
import { readJson, statePath, writeJsonAtomic } from "../src/state.js";
import { parseTirionOutput } from "../src/tirion.js";
import { mutation, outcome, task } from "./helpers.js";

describe("small helpers", () => {
  it("passedCount reads pytest's summary line", () => {
    assert.equal(passedCount("258 passed, 1 skipped in 36.3s"), 258);
    assert.equal(passedCount("3 failed, 12 passed in 2s"), 12);
    assert.equal(passedCount("no tests ran"), 0);
  });
  it("suiteSeconds reads the suite's duration", () => {
    assert.equal(suiteSeconds("224 passed, 1 skipped in 36.30s"), 36.3);
    assert.equal(suiteSeconds("crashed"), undefined);
  });
  it("a planted bug may take 3x the suite time plus 30s, between 1 and 10 minutes", () => {
    const snapshot = (resultLine: string) => ({ commit: "c", testsPassed: true, resultLine, totalPercent: 80, missingByFile: {} });
    assert.equal(mutantTimeoutSeconds(snapshot("224 passed in 36.3s")), 139);
    assert.equal(mutantTimeoutSeconds(snapshot("224 passed in 5s")), 60);
    assert.equal(mutantTimeoutSeconds(snapshot("224 passed in 400s")), 600);
    assert.equal(mutantTimeoutSeconds(snapshot("no duration")), 390);
  });
  it("mutationSummary shows a fraction, or n/a when nothing could be planted", () => {
    assert.equal(mutationSummary(mutation(3, 4)), "3/4");
    assert.equal(mutationSummary(mutation(0, 0)), "n/a (no mutants possible)");
    assert.equal(mutationSummary(null), "-");
  });
  it("writeJsonAtomic and readJson round-trip, and readJson returns undefined for a missing file", () => {
    const path = statePath("roundtrip.json");
    writeJsonAtomic(path, { a: [1, 2] });
    assert.deepEqual(readJson(path), { a: [1, 2] });
    assert.equal(existsSync(`${path}.tmp`), false);
    assert.equal(readJson(statePath("missing.json")), undefined);
  });
});

describe("withRetry", () => {
  it("retries a RetryableError and returns the later success", async () => {
    let calls = 0;
    const result = await withRetry("test", async () => {
      calls++;
      if (calls < 3) throw new RetryableError("busy");
      return "ok";
    }, 5, 1);
    assert.equal(result, "ok");
    assert.equal(calls, 3);
  });
  it("does not retry other errors", async () => {
    let calls = 0;
    await assert.rejects(withRetry("test", async () => {
      calls++;
      throw new Error("wrong key");
    }, 5, 1), /wrong key/);
    assert.equal(calls, 1);
  });
});

describe("Tirion output", () => {
  it("finds the result JSON among other output", () => {
    const output = ['Working...', '{"schema_version":1,"session_id":"abc","outcome":{"status":"completed"},"exit_code":0,"final_text":"done","usage":{"session":{"estimated_usd_micros":52000}}}'].join("\n");
    assert.deepEqual(parseTirionOutput(output, true), { status: "completed", exitCode: 0, finalText: "done", sessionId: "abc", resumed: true, estimatedUsd: 0.052, error: undefined });
  });
  it("costs a resumed run by its own turn, not the whole session", () => {
    const output = '{"schema_version":1,"session_id":"sess_1","outcome":{"status":"completed"},"exit_code":0,"usage":{"turn":{"estimated_usd_micros":642},"session":{"estimated_usd_micros":14290}}}';
    assert.equal(parseTirionOutput(output, true)?.estimatedUsd, 0.000642);
  });
  it("returns undefined when there is no result", () => {
    assert.equal(parseTirionOutput("crash", false), undefined);
  });
});

describe("task chains", () => {
  it("a retry continues the rejected branch, file and Tirion session", () => {
    const rejected = outcome(task("t1"), false);
    const retry = retryTask(rejected);
    assert.equal(retry.id, "t1-retry");
    assert.equal(retry.rootId, "t1");
    assert.equal(retry.feedback, "weak");
    assert.deepEqual(retry.startFrom, { branch: "nightshift/t1", testFile: "tests/test_t1.py", sessionId: "s-t1" });
    assert.equal(testFileFor(retry), "tests/test_t1.py");
  });
  it("a retry of an attempt that wrote nothing starts fresh", () => {
    const rejected = outcome(task("t1"), false);
    rejected.fix = { ...rejected.fix!, committed: false };
    assert.equal(retryTask(rejected).startFrom, undefined);
  });
  it("a Sonar fix continues the shipped file and lists Sonar's findings in the prompt", () => {
    const shipped = outcome(task("t1"), true) as Parameters<typeof sonarFixTask>[0];
    const fixTask = sonarFixTask(shipped, [{ key: "k", rule: "python:S5914", path: "tests/test_t1.py", line: 7, message: "Replace this expression", severity: "MAJOR", type: "CODE_SMELL", reliabilityOrSecurity: false }], 1);
    assert.equal(fixTask.id, "t1-sonar1");
    assert.equal(fixTask.kind, "sonar-fix");
    assert.match(buildPrompt(fixTask, testFileFor(fixTask)), /\[python:S5914\] line 7: Replace this expression/);
  });
  it("a hunt with surviving bugs becomes a mutant task on their lines", () => {
    const hunt = { id: "hunt-text-41", sourceFile: "src/pkg/_text.py", lines: "41-80", exclude: "", finishedAt: "", mutation: { ...mutation(1, 3, ["line 44: Eq -> NotEq", "line 61: Add -> Sub"]) } };
    const mutant = mutantTask(hunt);
    assert.equal(mutant?.id, "m-text-41");
    assert.equal(mutant?.uncoveredLines, "44, 61");
    assert.deepEqual(mutant?.survivors?.map((s) => s.id), ["0:0", "1:0"]);
    assert.match(buildPrompt(mutant!, testFileFor(mutant!)), /line 44: Eq -> NotEq/);
  });
  it("a hunt where every bug was caught makes no task", () => {
    assert.equal(mutantTask({ id: "h", sourceFile: "f", lines: "1-40", exclude: "", finishedAt: "", mutation: mutation(3, 3) }), null);
  });
});

describe("pinnedSonarIssues", () => {
  it("matches Sonar issues on lines a shipped test newly covers", () => {
    const shipped = outcome(task("t1", { sourceFile: "src/a.py" }), true, { newlyCoveredLines: [10, 11] }) as Parameters<typeof pinnedSonarIssues>[0][number];
    const issue = (line: number | null, path = "src/a.py") => ({ key: `${line}`, rule: "r", path, line, message: "m", severity: "MAJOR", type: "BUG", reliabilityOrSecurity: true });
    const pinned = pinnedSonarIssues([shipped], [issue(11), issue(12), issue(null), issue(10, "src/b.py")]);
    assert.deepEqual(pinned.map((item) => item.issue.key), ["11"]);
  });
});

describe("eval fixtures", () => {
  it("every case in cases.json has a fixture file and a valid label", () => {
    const { cases } = JSON.parse(readFileSync("evals/reviewer/cases.json", "utf8")) as { cases: { fixture: string; label: string }[] };
    assert.ok(cases.length >= 8);
    for (const item of cases) {
      assert.ok(existsSync(`evals/reviewer/${item.fixture}`), item.fixture);
      assert.ok(["approve", "reject"].includes(item.label));
    }
    assert.equal(cases.filter((item) => item.label === "approve").length, cases.filter((item) => item.label === "reject").length);
  });
});

describe("planHunts", () => {
  it("gives files with the same name in different folders their own hunt ids", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { config } = await import("../src/config.js");
    const { planHunts } = await import("../src/hunter.js");
    for (const folder of ["src/pkg", "src/pkg/en"]) {
      mkdirSync(join(config.targetRepo, folder), { recursive: true });
      writeFileSync(join(config.targetRepo, folder, "__init__.py"), "x = 1\n");
    }
    const baseline = { commit: "c", testsPassed: true, resultLine: "", totalPercent: 0, missingByFile: { "src/pkg/en/__init__.py": [], "src/pkg/__init__.py": [] } };
    const ids = planHunts([], baseline).map((hunt) => hunt.id);
    assert.deepEqual(ids, ["hunt-init__-1", "hunt-init__-1-2"]);
  });
});
