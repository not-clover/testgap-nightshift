// Calls Tirion in headless mode and turns its JSON result into a typed object.
import { spawn } from "node:child_process";
import { config } from "./config.js";

const MAX_OUTPUT_CHARS = 2_000_000; // keep the end, where the result JSON is

export interface TirionResult {
  status: string;        // "completed", "failed", "cancelled"...
  exitCode: number;      // 0 = success
  finalText: string;     // Tirion's last message, e.g. its summary of what it did
  sessionId?: string;    // lets a later attempt continue this session (tirion --resume <id>)
  resumed: boolean;      // true if this run continued an earlier session
  estimatedUsd: number;  // cost estimate at list prices
  error?: string;
}

interface TirionJson {
  session_id?: string;
  outcome?: { status?: string };
  exit_code?: number;
  final_text?: string;
  error?: string;
  // turn = this run only; session = every run of the session so far (bigger after a --resume)
  usage?: { turn?: { estimated_usd_micros?: number | null }; session?: { estimated_usd_micros?: number | null } };
}

export interface TirionOptions {
  timeoutSeconds: number;
  resumeSessionId?: string; // continue this session instead of starting a new one
}

/** Finds Tirion's result line (the JSON object holding "schema_version") in its output. */
export function parseTirionOutput(output: string, resumed: boolean): TirionResult | undefined {
  const jsonLine = output.split(/\r?\n/).find((line) => line.startsWith("{") && line.includes('"schema_version"'));
  if (!jsonLine) return undefined;
  const data = JSON.parse(jsonLine) as TirionJson;
  return {
    status: data.outcome?.status ?? "unknown",
    exitCode: data.exit_code ?? -1,
    finalText: data.final_text ?? "",
    sessionId: data.session_id,
    resumed,
    // This run's cost only, so a resumed retry doesn't count the earlier attempt a second time.
    estimatedUsd: (data.usage?.turn?.estimated_usd_micros ?? data.usage?.session?.estimated_usd_micros ?? 0) / 1_000_000,
    error: data.error,
  };
}

/** Runs one Tirion task inside `cwd` and waits for it to finish (or time out). */
export function runTirion(prompt: string, cwd: string, options: TirionOptions): Promise<TirionResult> {
  const args = [
    ...(options.resumeSessionId ? ["--resume", options.resumeSessionId] : []),
    "--prompt", prompt,
    "--prompt-permission-mode", "fail-on-ask", // never wait for a human approval at night
    "--format", "result-json",                 // one machine-readable JSON object at the end
    "--timeout", String(options.timeoutSeconds),
  ];
  return new Promise((resolve, reject) => {
    // TIRION_PATH: a full path means the OS never searches PATH for the executable (Sonar S4036).
    const child = spawn(config.tirionPath, args, { cwd, windowsHide: true });

    let output = "";
    const append = (chunk: string) => {
      output += chunk;
      if (output.length > MAX_OUTPUT_CHARS) output = output.slice(-MAX_OUTPUT_CHARS);
    };
    // Decode as UTF-8 per stream, so a character split across two chunks is not garbled.
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);

    // Backup kill switch: if Tirion hangs past its own timeout, stop it 60s later.
    const killTimer = setTimeout(() => child.kill(), (options.timeoutSeconds + 60) * 1000);

    child.on("error", (error) => {
      clearTimeout(killTimer);
      reject(new Error(`Could not start Tirion: ${error.message}`));
    });

    child.on("close", () => {
      clearTimeout(killTimer);
      const result = parseTirionOutput(output, Boolean(options.resumeSessionId));
      if (result) resolve(result);
      else reject(new Error(`Tirion printed no result JSON. Last output: ${output.slice(-500)}`));
    });
  });
}
