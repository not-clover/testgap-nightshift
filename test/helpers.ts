import type { ModelProvider } from "@future-agi/omega-core";
import type { MutationResult } from "../src/checks.js";
import type { FixResult, TestTask } from "../src/fixer.js";
import type { TaskOutcome } from "../src/outcomes.js";
import type { Verdict } from "../src/skeptic.js";

/** A model provider that answers from a script, one reply per call, and remembers what it was asked. */
export function scriptedProvider(replies: string[]): ModelProvider & { requests: unknown[] } {
  const requests: unknown[] = [];
  let call = 0;
  return {
    id: "scripted:model",
    supports: ["text"],
    requests,
    async generate(request) {
      requests.push(request);
      const content = replies[Math.min(call, replies.length - 1)];
      call++;
      return { content, usage: { inputTokens: 1000, outputTokens: 100 } };
    },
  } as ModelProvider & { requests: unknown[] };
}

export function task(id: string, extra: Partial<TestTask> = {}): TestTask {
  return { id, sourceFile: "src/pkg/mod.py", uncoveredLines: "10-12", brief: "b", ...extra };
}

export function mutation(killed: number, tested: number, survived: string[] = []): MutationResult {
  return { candidates: tested, tested, killed, survived, survivedIds: survived.map((_, index) => `${index}:0`) };
}

export function verdict(taskId: string, accepted: boolean, extra: Partial<Verdict> = {}): Verdict {
  return {
    taskId, branch: `nightshift/${taskId}`, accepted, reasons: accepted ? [] : ["weak"], outOfScope: [], stableRuns: 3,
    suiteResult: "10 passed", coverageBefore: 80, coverageAfter: 81, newlyCoveredLines: accepted ? [10, 11] : [],
    mutation: null, review: null, checkedAt: "2026-12-20T00:30:00.000Z", ...extra,
  };
}

export function fix(taskId: string, extra: Partial<FixResult> = {}): FixResult {
  return {
    taskId, branch: `nightshift/${taskId}`, testFile: `tests/test_${taskId}.py`, committed: true, outOfScope: [],
    tirion: { status: "completed", exitCode: 0, finalText: "", sessionId: `s-${taskId}`, resumed: false, estimatedUsd: 0.05 },
    ...extra,
  };
}

export function outcome(t: TestTask, accepted: boolean | null, extra: Partial<Verdict> = {}): TaskOutcome {
  if (accepted === null) return { task: t, fix: null, verdict: null, error: "fix: crashed" };
  return { task: t, fix: fix(t.id), verdict: verdict(t.id, accepted, extra) };
}
