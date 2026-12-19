// One door for every Omega agent call (Planner, Reviewer, Reporter), so each call's cost is recorded.
// Bedrock doesn't return a price, so cost = tokens x the list prices in .env (OMEGA_USD_PER_M_*).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { runAgent } from "@future-agi/omega-core";
import { config } from "./config.js";
import { RetryableError, withRetry } from "./retry.js";

const SPEND_FILE = ".omega/omega-spend.jsonl";

type Usage = NonNullable<Awaited<ReturnType<typeof runAgent>>["usage"]>;

interface SpendRecord {
  at: string;
  agent: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  usageReported: boolean;
}

function recordSpend(agent: string, usage: Usage | undefined): void {
  const inputTokens = usage?.inputTokens ?? 0;
  // Reasoning tokens are billed at the output rate.
  const outputTokens = (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0);
  const usd = (inputTokens * config.omegaUsdPerMInput + outputTokens * config.omegaUsdPerMOutput) / 1_000_000;
  const record: SpendRecord = { at: new Date().toISOString(), agent, inputTokens, outputTokens, usd, usageReported: Boolean(usage) };
  mkdirSync(".omega", { recursive: true });
  appendFileSync(SPEND_FILE, JSON.stringify(record) + "\n", "utf8");
}

/** Runs one Omega agent with retries and returns its text answer. Every successful call is costed. */
export async function askAgent(name: string, instructions: string, input: string): Promise<string> {
  const result = await withRetry(`${name} agent`, async () => {
    try {
      return await runAgent({ name, instructions, model: config.model }, input);
    } catch (error) {
      throw new RetryableError((error as Error).message);
    }
  });
  recordSpend(name, result.usage);
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

/** Estimated USD spent on Omega agent calls since a moment in time (e.g. the start of tonight's shift). */
export function omegaSpendSince(isoTime: string): number {
  if (!existsSync(SPEND_FILE)) return 0;
  return readFileSync(SPEND_FILE, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SpendRecord)
    .filter((record) => record.at >= isoTime)
    .reduce((sum, record) => sum + record.usd, 0);
}
