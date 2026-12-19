// Runs another program (Python, pytest...) and collects its output, with a time limit.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { config } from "./config.js";

export interface CommandResult {
  exitCode: number;   // 0 usually means success; for pytest, 0 = all tests passed
  output: string;     // everything the program printed (the last 200,000 characters)
  timedOut: boolean;
  durationMs: number;
}

export function runCommand(command: string, args: string[], cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, windowsHide: true });

    let output = "";
    const append = (chunk: string) => {
      output += chunk;
      if (output.length > 200_000) output = output.slice(-200_000);
    };
    // Decode as UTF-8 per stream, so a character split across two chunks is not garbled.
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);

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

/** Runs the target repo's own Python (from its virtual environment) inside the target repo. */
export function runPython(args: string[], timeoutMs: number): Promise<CommandResult> {
  // A full path (not just "python") means the OS never searches PATH (Sonar S4036).
  const python = join(config.targetRepo, config.targetPython);
  return runCommand(python, args, config.targetRepo, timeoutMs);
}
