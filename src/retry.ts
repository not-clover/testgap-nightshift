// Retries flaky operations (rate limits, overloaded servers, network blips) with exponential backoff.
import { randomInt } from "node:crypto";
import { log } from "./log.js";

/** Throw this for errors worth retrying (429, 503, timeouts). Any other error fails immediately. */
export class RetryableError extends Error {}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `operation`, retrying RetryableErrors after 2s, 4s, 8s... plus up to 1s of jitter. */
export async function withRetry<T>(label: string, operation: () => Promise<T>, attempts = 5, baseDelayMs = 2_000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RetryableError) || attempt >= attempts) throw error;
      const delayMs = baseDelayMs * 2 ** (attempt - 1) + randomInt(Math.max(1, Math.min(1_000, baseDelayMs)));
      log("retry", `${label} failed (${error.message}); attempt ${attempt}/${attempts}, waiting ${Math.round(delayMs / 1000)}s`);
      await sleep(delayMs);
    }
  }
}
