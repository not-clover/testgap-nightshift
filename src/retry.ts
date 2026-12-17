// Retries flaky operations (rate limits, overloaded servers, network blips) with exponential backoff:
// wait 2s, then 4s, then 8s... so we back off instead of hammering a server that's already struggling.
import { randomInt } from "node:crypto";
import { log } from "./log.js";

/** Throw this for errors worth retrying (429, 503, timeouts). Any other error fails immediately. */
export class RetryableError extends Error {}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(
  label: string,
  operation: () => Promise<T>,
  attempts = 5,
  baseDelayMs = 2_000,
  attempt = 1, // which try this is; callers never pass this, it counts up as we retry
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    // Give up on non-retryable errors (e.g. a wrong project key) or after the last attempt.
    if (!(error instanceof RetryableError) || attempt >= attempts) throw error;

    // 2s, 4s, 8s, 16s... plus up to 1s of random "jitter", so retries from different
    // agents don't all hit the server at the same instant.
    const delayMs = baseDelayMs * 2 ** (attempt - 1) + randomInt(1_000);
    log("retry", `${label} failed (${error.message}); attempt ${attempt}/${attempts}, waiting ${Math.round(delayMs / 1000)}s`);
    await sleep(delayMs);

    // Try again by calling ourselves with the attempt number one higher.
    return withRetry(label, operation, attempts, baseDelayMs, attempt + 1);
  }
}
