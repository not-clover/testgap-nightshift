import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, it } from "node:test";
import { escapeHtml, renderDashboard, type DashboardModel } from "../src/dashboard.js";
import { sendDiscordNotification } from "../src/discord.js";
import { loadSavedReportInput } from "../src/report-data.js";
import {
  groupPinnedSonarIssues, possibleBugItems, possibleBugsSection, savedSummary, summaryFacts,
  type PinnedSonarIssue, type ReportData,
} from "../src/reporter.js";
import type { SonarIssue } from "../src/sonar.js";
import { statePath, writeJsonAtomic } from "../src/state.js";
import { outcome, task } from "./helpers.js";

const issue = (extra: Partial<SonarIssue> = {}): SonarIssue => ({
  key: "k",
  rule: "python:S1",
  path: "src/a.py",
  line: 10,
  message: "Something looks wrong.",
  severity: "MAJOR",
  type: "BUG",
  reliabilityOrSecurity: true,
  ...extra,
});

const pinned = (testFile: string, taskId: string, extra: Partial<SonarIssue> = {}): PinnedSonarIssue => ({
  issue: issue(extra),
  taskId,
  testFile,
});

const baseline = { commit: "c", testsPassed: true, resultLine: "1 passed", totalPercent: 80, missingByFile: {} };

function reportData(extra: Partial<ReportData> = {}): ReportData {
  return {
    input: {
      night: { nightId: "night-test", startedAt: "2026-12-20T00:00:00.000Z" },
      plan: {
        scout: { scannedAt: "", project: { path: "", uncoveredLines: 0, linesToCover: 0, coverage: 0, cognitiveComplexity: 0 }, gaps: [], issues: [] },
        baseline,
        tasks: [],
        reviewerEval: null,
      },
      outcomes: [],
      hunts: [],
      rounds: [],
    },
    after: { ...baseline, totalPercent: 81, resultLine: "2 passed" },
    branch: null,
    prUrl: null,
    finalRound: undefined,
    shipped: [],
    pinned: [],
    suspicious: [],
    tirionUsd: 0,
    omegaUsd: 0,
    spent: 0,
    hours: 1,
    asOf: "2026-12-20T01:00:00.000Z",
    restarts: [],
    stoppedEarly: undefined,
    ...extra,
  };
}

describe("possible bugs", () => {
  it("groups the same Sonar issue by file + line + rule and keeps every test file that pins it", () => {
    const groups = groupPinnedSonarIssues([
      pinned("tests/test_a.py", "t1"),
      pinned("tests/test_b.py", "t2"),
      pinned("tests/test_a.py", "t1"),
      pinned("tests/test_c.py", "t3", { key: "other", line: 11 }),
    ]);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0].pins, [
      { testFile: "tests/test_a.py", taskIds: ["t1"] },
      { testFile: "tests/test_b.py", taskIds: ["t2"] },
    ]);
    assert.equal(groups[1].line, 11);
  });

  it("uses the grouped item count in the heading, the summary sentence and the list", () => {
    const pinnedItems = [
      pinned("tests/test_a.py", "t1"),
      pinned("tests/test_b.py", "t2"),
      pinned("tests/test_a.py", "t1", { key: "other", line: 11 }),
    ];
    const suspicious = [{ test: "test_odd", reason: "looks wrong", taskId: "t1", testFile: "tests/test_a.py" }];
    const data = reportData({ pinned: pinnedItems, suspicious });
    const items = possibleBugItems(pinnedItems, suspicious);
    const lines = possibleBugsSection(data);
    const headingCount = Number(/\((\d+)\)$/.exec(lines[0])?.[1]);
    const sentenceCount = Number(/^(\d+) possible/.exec(lines[1])?.[1]);
    const bulletCount = lines.filter((line) => line.startsWith("- ")).length;

    assert.equal(items.length, 3); // two grouped Sonar issues + one reviewer-flagged expectation
    assert.equal(headingCount, items.length);
    assert.equal(sentenceCount, items.length);
    assert.equal(bulletCount, items.length);
    assert.equal(lines.filter((line) => line.includes("Sonar [python:S1]") && line.includes("line 10:")).length, 1);
    assert.match(lines.join("\n"), /tests\/test_a\.py/);
    assert.match(lines.join("\n"), /tests\/test_b\.py/);
    assert.equal((summaryFacts(data) as { possibleBugsNeedingHuman: number }).possibleBugsNeedingHuman, items.length);
    assert.match(savedSummary(data), new RegExp(`^.*${items.length} possible bugs need a human\\.$`));
  });
});

describe("dashboard HTML", () => {
  const model: DashboardModel = {
    nightId: "night-<script>alert(1)</script>",
    coverageBefore: 80,
    coverageAfter: 90,
    testsBefore: 10,
    testsAfter: 20,
    accepted: 1,
    rejected: 1,
    sonarGate: "<img src=x onerror=alert(1)>",
    hours: "1.0",
    cost: "0.01",
    bugOfTheNight: { test: 'test "<script>"', testFile: "tests/<x>.py", reason: "<b>bad</b>" },
    possibleBugs: [
      {
        kind: "sonar",
        path: "src/<a>.py",
        line: 1,
        rule: "R&R",
        message: "<script>alert(2)</script>",
        pins: [{ testFile: "tests/<t>.py", taskIds: ["t<1>"] }],
      },
      { kind: "reviewer", test: "test_x", testFile: "tests/x.py", reason: "<script>alert(3)</script>" },
    ],
    timeline: [{ hour: 0, accepted: 1, rejected: 1, hunts: 0, restarts: 0 }],
    rejectedTasks: [{ task: "t<1>", reason: "<script>alert(4)</script>" }],
    plantedBugsMissed: ["<script>alert(5)</script>"],
    lessons: ["<b>lesson</b>"],
    prUrl: "https://example.test/pr?a=1&b=2",
    sonarUrl: null,
    reportHref: "../reports/morning-night-test.md",
  };

  it("escapes every piece of data", () => {
    const html = renderDashboard(model);
    assert.ok(!html.includes("<script>"));
    assert.ok(!html.includes("<img src=x"));
    assert.ok(!html.includes("<b>bad</b>"));
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(html.includes("a=1&amp;b=2"));
  });

  it("is self-contained apart from Google Fonts: no scripts or other outside files", () => {
    const html = renderDashboard(model);
    assert.doesNotMatch(html, /<script/i);

    // The only outside files allowed are Google Fonts (plus the inline moon icon); any other <link> fails.
    for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
      assert.match(tag, /href="(https:\/\/fonts\.(googleapis|gstatic)\.com[/"]|data:image\/svg\+xml)/);
    }
    assert.doesNotMatch(html, /@import/i);
    assert.match(html, /<meta name="viewport"/);
  });

  it("escapes the basic HTML characters", () => {
    assert.equal(escapeHtml(`<>&"'`), "&lt;&gt;&amp;&quot;&#39;");
  });
});

describe("saved report data", () => {
  it("rebuilds a night from the saved .omega files when there is no journal", () => {
    const nightId = "night-2026-12-20T2256";
    const files = ["current-night.json", "outcomes.json", "gaps.json", "baseline-coverage.json", "reviewer-eval.json"];
    const scout = {
      scannedAt: "2026-12-20T22:56:48.000Z",
      project: { path: "p", uncoveredLines: 1, linesToCover: 10, coverage: 90, cognitiveComplexity: 1 },
      gaps: [],
      issues: [issue()],
    };
    writeJsonAtomic(statePath("current-night.json"), { nightId, startedAt: "2026-12-20T22:56:00.000Z", finished: true });
    writeJsonAtomic(statePath("outcomes.json"), { outcomes: [outcome(task("t1"), true)], hunts: [], rounds: [] });
    writeJsonAtomic(statePath("gaps.json"), scout);
    writeJsonAtomic(statePath("baseline-coverage.json"), baseline);
    writeJsonAtomic(statePath("reviewer-eval.json"), null);
    try {
      const input = loadSavedReportInput(nightId);
      assert.equal(input.night.nightId, nightId);
      assert.equal(input.night.startedAt, "2026-12-20T22:56:00.000Z");
      assert.equal(input.outcomes.length, 1);
      assert.deepEqual(input.plan.tasks.map((item) => item.id), ["t1"]);
      assert.deepEqual(input.plan.scout.issues.map((item) => item.key), ["k"]);
      assert.equal(input.plan.reviewerEval, null);
      assert.equal(input.asOf, "2026-12-20T00:30:00.000Z");
    } finally {
      for (const file of files) rmSync(statePath(file), { force: true });
    }
  });
});

describe("Discord", () => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  it("does nothing when DISCORD_WEBHOOK_URL is not set", async () => {
    const webhook = process.env.DISCORD_WEBHOOK_URL;
    const dashboard = process.env.DASHBOARD_URL;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    delete process.env.DISCORD_WEBHOOK_URL;
    try {
      await sendDiscordNotification("night-test");
      assert.equal(calls, 0);
    } finally {
      restore("DISCORD_WEBHOOK_URL", webhook);
      restore("DASHBOARD_URL", dashboard);
      globalThis.fetch = originalFetch;
    }
  });

  it("warns without logging the webhook when the post fails", async () => {
    const webhook = process.env.DISCORD_WEBHOOK_URL;
    const dashboard = process.env.DASHBOARD_URL;
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    const secret = "https://discord.test/api/webhooks/secret";
    const logs: string[] = [];
    process.env.DISCORD_WEBHOOK_URL = secret;
    process.env.DASHBOARD_URL = "https://example.test/dashboard";
    globalThis.fetch = (async () => {
      throw new Error(`connection failed for ${secret}`);
    }) as typeof fetch;
    console.log = (line?: unknown) => {
      logs.push(String(line));
    };
    try {
      await sendDiscordNotification("night-test");
    } finally {
      restore("DISCORD_WEBHOOK_URL", webhook);
      restore("DASHBOARD_URL", dashboard);
      globalThis.fetch = originalFetch;
      console.log = originalLog;
    }
    assert.ok(logs.some((line) => line.includes("WARNING")));
    assert.ok(logs.every((line) => !line.includes(secret)));
  });
});

describe("publishing the dashboard", () => {
  it("builds the address of one night's page", async () => {
    const { nightPageUrl } = await import("../src/publish.js");
    assert.equal(nightPageUrl("https://me.github.io/repo/", "night-2026-12-20T2256"), "https://me.github.io/repo/nights/night-2026-12-20T2256.html");
    assert.equal(nightPageUrl("https://me.github.io/repo", "night-<x>"), "https://me.github.io/repo/nights/night-_x_.html");
  });

  it("does nothing, and lets Discord post, when PUBLISH_DASHBOARD is not on", async () => {
    const { publishDashboard } = await import("../src/publish.js");
    const saved = process.env.PUBLISH_DASHBOARD;
    delete process.env.PUBLISH_DASHBOARD;
    try {
      assert.equal(await publishDashboard("night-test"), true);
    } finally {
      if (saved !== undefined) process.env.PUBLISH_DASHBOARD = saved;
    }
  });
});
