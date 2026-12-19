// Runs another program (Python, pytest...) and collects its output, with a time limit.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { config } from "./config.js";

export interface CommandResult {
  exitCode: number;   // 0 usually means success; for pytest, 0 = all tests passed
  output: string;     // everything the program printed (the last 200,000 characters)
  timedOut: boolean;  // true if we had to stop it
  durationMs: number;
}

export function runCommand(command: string, args: string[], cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, windowsHide: true });

    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 200_000) output = output.slice(-200_000); // keep memory bounded on chatty programs
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, output, timedOut, durationMs: Date.now() - startedAt });
    });
  });
}

/** Runs TextBlob's own Python (from its .venv) inside the TextBlob folder. */
export function runPython(args: string[], timeoutMs: number): Promise<CommandResult> {
  // A full path (not just "python") means Windows never searches PATH, so Sonar's S4036 doesn't apply here.
  const python = join(config.targetRepo, config.targetPython);
  return runCommand(python, args, config.targetRepo, timeoutMs);
}
