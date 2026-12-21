// One door for every Omega agent call (Planner, Reviewer, Lesson writer, Reporter).
// Each call runs in an Omega app with:
//   - structured output: Omega validates the JSON against a schema and asks the model to repair a bad reply,
//   - a guardrail: no secret (API key, token) can leave in an answer, since answers end up in a public PR,
//   - tracing: every model call is recorded in Omega's trace file (OMEGA_TRACE_FILE),
//   - cost: tokens x the list prices in .env, appended to omega-spend.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  agent,
  createOmega,
  createProviderFromModel,
  FileTraceSink,
  secretsCheck,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type OmegaApp,
  type TraceSink,
} from "@future-agi/omega-core";
import { config } from "./config.js";
import { log } from "./log.js";
import { RetryableError, withRetry } from "./retry.js";
import { statePath } from "./state.js";

const spendFile = () => statePath("omega-spend.jsonl");
export const traceFile = () => process.env.OMEGA_TRACE_FILE ?? statePath("traces.json");

/** What an agent is: a name, its instructions and (for JSON agents) the schema its answer must match. */
export interface AgentDefinition {
  name: string;
  instructions: string;
  output?: JsonObject;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

interface SpendRecord {
  at: string;
  agent: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  usageReported: boolean;
  traceId?: string;
}

let provider: ModelProvider | undefined;
let trace: TraceSink | undefined;

/** Lets the unit tests swap Bedrock for a scripted provider. */
export function setProviderForTests(fake: ModelProvider | undefined): void {
  provider = fake;
}

export function getProvider(): ModelProvider {
  provider ??= createProviderFromModel(config.model);
  return provider;
}

export function getTraceSink(): TraceSink {
  trace ??= new FileTraceSink(traceFile());
  return trace;
}

/** Omega's agent spec for a definition, with the no-secrets guardrail on every answer. */
export function buildAgent(definition: AgentDefinition) {
  return agent({
    name: definition.name,
    instructions: definition.instructions,
    model: getProvider().id,
    output: definition.output,
    guardrails: [
      {
        id: "no-secrets-in-answers",
        description: "Answers go into reports and a public pull request, so they must never contain a secret.",
        severity: "block",
        check: secretsCheck(),
        stages: ["output"],
      },
    ],
  });
}

function buildApp(definition: AgentDefinition): OmegaApp {
  return createOmega({ agents: [buildAgent(definition)], providers: [getProvider()], trace: getTraceSink() });
}

/** The agent spec Omega's EvalRunner needs, plus the runtime to run it on. */
export function evalTarget(definition: AgentDefinition): { spec: AgentSpec; app: OmegaApp } {
  const built = buildAgent(definition);
  return { spec: built.spec, app: createOmega({ agents: [built], providers: [getProvider()], trace: getTraceSink() }) };
}

export function recordSpend(agentName: string, usage: Usage | undefined, traceId?: string): void {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0); // reasoning is billed as output
  const usd = (inputTokens * config.omegaUsdPerMInput + outputTokens * config.omegaUsdPerMOutput) / 1_000_000;
  const record: SpendRecord = { at: new Date().toISOString(), agent: agentName, inputTokens, outputTokens, usd, usageReported: Boolean(usage), traceId };
  mkdirSync(dirname(spendFile()), { recursive: true });
  appendFileSync(spendFile(), JSON.stringify(record) + "\n", "utf8");
}

/** Errors that a retry can't fix: the model failed the schema after its repair turns, or a guardrail blocked it. */
function isPermanent(error: Error): boolean {
  return error.name === "OmegaStructuredOutputError" || error.name === "OmegaGuardrailBlockedError";
}

async function retrying<T>(name: string, call: () => Promise<T>): Promise<T> {
  return withRetry(`${name} agent`, async () => {
    try {
      return await call();
    } catch (error) {
      if (isPermanent(error as Error)) throw error;
      throw new RetryableError((error as Error).message);
    }
  });
}

/** Runs a JSON agent through Omega's runJson: the answer is parsed and checked against the schema. */
export async function askJson<T>(definition: AgentDefinition, input: string): Promise<T> {
  if (!definition.output) throw new Error(`${definition.name} has no output schema`);
  const result = await retrying(definition.name, () => buildApp(definition).runJson(input, { maxRepairs: 2 }));
  recordSpend(definition.name, (result.usage ?? result.run.usage) as Usage | undefined, result.run.traceId);
  if (result.repairs > 0) log("omega", `${definition.name}: answer repaired by Omega after ${result.repairs} invalid repl${result.repairs === 1 ? "y" : "ies"}`);
  return result.value as T;
}

/** Runs a text agent and returns its answer. */
export async function askText(definition: AgentDefinition, input: string): Promise<string> {
  const result = await retrying(definition.name, () => buildApp(definition).run(input));
  recordSpend(definition.name, result.usage as Usage | undefined, result.traceId);
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

/**
 * Spend records since a moment in time. A line cut short by a power cut is skipped: otherwise every
 * budget check after the restart would throw, and the night could never run again.
 */
function spendRecordsSince(isoTime: string, untilIso?: string): SpendRecord[] {
  if (!existsSync(spendFile())) return [];
  const records: SpendRecord[] = [];
  for (const line of readFileSync(spendFile(), "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const record = JSON.parse(line) as SpendRecord;
      if (record.at >= isoTime && (!untilIso || record.at <= untilIso)) records.push(record);
    } catch {
      // a half-written last line: nothing to count
    }
  }
  return records;
}

/** Estimated USD spent on Omega agent calls since a moment in time (e.g. the start of tonight's shift). */
export function omegaSpendSince(isoTime: string, untilIso?: string): number {
  return spendRecordsSince(isoTime, untilIso).reduce((sum, record) => sum + (Number(record.usd) || 0), 0);
}

/** How many Omega agent calls were made since a moment in time. */
export function omegaCallsSince(isoTime: string, untilIso?: string): number {
  return spendRecordsSince(isoTime, untilIso).length;
}
