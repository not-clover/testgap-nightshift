// Timestamped logging: every line goes to the screen AND to the run log.
// The hackathon requires a log proving 6+ hours of unattended work. This file writes it.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// run-night.ps1 sets NIGHTSHIFT_LOG once, so every restart of the night writes to the same file.
const logFile = process.env.NIGHTSHIFT_LOG ?? join("logs", `run-${new Date().toISOString().slice(0, 10)}.log`);
mkdirSync(dirname(logFile), { recursive: true });

/** Writes "2026-12-17T13:30:05.123Z [scout] message" to the screen and the log file. */
export function log(agent: string, message: string): void {
  const line = `${new Date().toISOString()} [${agent}] ${message}`;
  console.log(line);
  // Synchronous on purpose: if the plug is pulled right after, this line is already on disk.
  appendFileSync(logFile, line + "\n", "utf8");
}

/**
 * Logs "still working" every minute until the returned stop() is called, so long jobs
 * (Tirion, the test suite) never leave a silent gap that looks like a crash in the run log.
 */
export function startHeartbeat(agent: string, what: string, everyMs = 60_000): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const minutes = Math.round((Date.now() - startedAt) / 60_000);
    log(agent, `still working on ${what} (${minutes}m elapsed)`);
  }, everyMs);
  return () => clearInterval(timer);
}
