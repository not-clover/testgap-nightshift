// Omega durable tasks: every step is journaled. Pull the plug and start again: finished steps are replayed
// from the journal (not redone), and an interrupted step is run again.
import {
  FileOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskEpochReceipt,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import { log } from "./log.js";
import { sleep } from "./retry.js";
import { statePath } from "./state.js";

export type { OmegaDurableTaskEpochReceipt as DurableReceipt, OmegaDurableTaskStepDefinition as DurableStep } from "@future-agi/omega-core";

const RETRY_PAUSE_MS = 60_000; // wait before a fresh attempt at a failed step
export const TASK_ATTEMPTS = 3;

let journal: FileOmegaDurableTaskJournalStore | undefined;
const getJournal = () => (journal ??= new FileOmegaDurableTaskJournalStore(statePath("journal.jsonl")));

/** Omega's journal stores JSON. Our typed results are plain JSON objects, so these casts are safe. */
export const toJson = (value: unknown) => value as JsonValue;
export const fromJson = <T>(value: JsonValue | undefined) => value as unknown as T;

/** Attempt 1 uses the night's id as its epoch; later attempts get their own epoch, so Omega runs them fresh. */
export const epochFor = (nightId: string, attempt: number) => (attempt === 1 ? nightId : `${nightId}-attempt${attempt}`);

/**
 * Runs one durable task through Omega. Omega never re-runs a failed step inside an epoch, so a failure
 * gets a fresh attempt in a new epoch (up to maxAttempts in total, counted across restarts).
 * Returns null once every attempt has failed.
 */
export async function runDurable(
  taskId: string,
  nightId: string,
  steps: OmegaDurableTaskStepDefinition[],
  maxAttempts = TASK_ATTEMPTS,
): Promise<OmegaDurableTaskEpochReceipt | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const epochId = epochFor(nightId, attempt);
    const recovery = await planOmegaDurableTaskRecovery({ taskId, epochId, journal: getJournal(), expectedStepIds: steps.map((step) => step.stepId) });
    if (recovery.failedStepIds.length > 0) {
      if (attempt === maxAttempts) log("night", `${taskId}: all ${maxAttempts} attempts failed tonight (last at ${recovery.failedStepIds.join(", ")}); giving up on it`);
      continue; // this attempt failed before a restart: move on to the next one
    }
    if (recovery.completedStepIds.length > 0 && recovery.decision !== "terminal") {
      log("night", `${taskId}: replaying finished step(s) ${recovery.completedStepIds.join(", ")} from Omega's journal`);
    }
    if (recovery.startedStepIds.length > 0) log("night", `${taskId}: step(s) ${recovery.startedStepIds.join(", ")} were interrupted; running them again`);

    const receipt = await runOmegaDurableTaskEpoch({
      taskId,
      epochId,
      steps,
      journal: getJournal(),
      takeOverStepIds: recovery.startedStepIds, // safe: on one machine, an interrupted step's process is gone
      claimLeaseMs: 90 * 60_000,                // longer than any single step
    });
    if (receipt.status !== "failed" || attempt === maxAttempts) return receipt;
    const failed = receipt.steps.find((step) => step.status === "failed");
    log("night", `${taskId}: attempt ${attempt}/${maxAttempts} failed at ${failed?.stepId ?? "?"} (${failed?.error ?? "unknown error"}); trying again in ${RETRY_PAUSE_MS / 60_000} min`);
    await sleep(RETRY_PAUSE_MS);
  }
  return null;
}

/** The result of one step of a receipt, typed. */
export function stepResult<T>(receipt: OmegaDurableTaskEpochReceipt | null, stepId: string): T | undefined {
  return fromJson<T | undefined>(receipt?.steps.find((step) => step.stepId === stepId)?.result);
}

/**
 * True if this task already finished tonight (all steps done, or every attempt failed).
 * Replaying a finished task costs nothing, so after a restart the night replays it even when time is up:
 * otherwise its result would be missing from the Morning Report.
 */
export async function alreadyFinished(taskId: string, nightId: string, stepIds: string[], maxAttempts = TASK_ATTEMPTS): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const recovery = await planOmegaDurableTaskRecovery({ taskId, epochId: epochFor(nightId, attempt), journal: getJournal(), expectedStepIds: stepIds });
    if (stepIds.every((stepId) => recovery.completedStepIds.includes(stepId))) return true;
    if (recovery.failedStepIds.length === 0) return false; // this attempt is unfinished or never started
  }
  return true; // every attempt failed
}
