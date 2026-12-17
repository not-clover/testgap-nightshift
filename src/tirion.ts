// Calls Tirion in headless mode and turns its JSON result into a typed object.
import { spawn } from "node:child_process";

export interface TirionResult {
  status: string;        // "completed", "failed", "cancelled"...
  exitCode: number;      // 0 = success
  finalText: string;     // Tirion's last message, e.g. its summary of what it did
  sessionId?: string;    // lets a human replay the session later with `tirion --resume <id>`
  estimatedUsd: number;  // cost estimate at paid prices (real cost is $0 on the free tier)
  error?: string;
}

// The parts of Tirion's result JSON we read (field names match what you saw in Step 5).
interface TirionJson {
  session_id?: string;
  outcome?: { status?: string };
  exit_code?: number;
  final_text?: string;
  error?: string;
  usage?: { session?: { estimated_usd_micros?: number | null } };
}

/** Runs one Tirion task inside `cwd` and waits for it to finish (or time out). */
export function runTirion(prompt: string, cwd: string, timeoutSeconds: number): Promise<TirionResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "tirion",
      [
        "--prompt", prompt,
        "--prompt-permission-mode", "fail-on-ask", // never wait for a human approval at night
        "--format", "result-json",                 // one machine-readable JSON object at the end
        "--timeout", String(timeoutSeconds),       // Tirion stops itself after this long
      ],
      { cwd, windowsHide: true }, // windowsHide: no console window pops up on Windows
    );

    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

    // Backup kill switch: if Tirion itself hangs past its own timeout, stop it 60s later.
    const killTimer = setTimeout(() => child.kill(), (timeoutSeconds + 60) * 1000);

    child.on("error", (error) => {
      clearTimeout(killTimer);
      reject(new Error(`Could not start Tirion: ${error.message}`));
    });

    child.on("close", () => {
      clearTimeout(killTimer);
      // Tirion prints some human-readable lines too; the result is the line holding "schema_version".
      const jsonLine = output.split(/\r?\n/).find((line) => line.startsWith("{") && line.includes('"schema_version"'));
      if (!jsonLine) {
        reject(new Error(`Tirion printed no result JSON. Last output: ${output.slice(-500)}`));
        return;
      }
      const data = JSON.parse(jsonLine) as TirionJson;
      resolve({
        status: data.outcome?.status ?? "unknown",
        exitCode: data.exit_code ?? -1,
        finalText: data.final_text ?? "",
        sessionId: data.session_id,
        estimatedUsd: (data.usage?.session?.estimated_usd_micros ?? 0) / 1_000_000, // micros = millionths of a dollar
        error: data.error,
      });
    });
  });
}
