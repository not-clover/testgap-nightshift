// Timestamped logging: every line goes to the screen AND to logs/run-YYYY-MM-DD.log.
// The hackathon requires a timestamped log proving 6+ hours of unattended work. This file is it.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const LOG_DIR = "logs";
mkdirSync(LOG_DIR, { recursive: true }); // create logs/ if missing; "recursive" means no error if it exists

// One file per run, named after the day the run started (so a run crossing midnight stays in one file).
const logFile = join(LOG_DIR, `run-${new Date().toISOString().slice(0, 10)}.log`);

/** Writes "2026-12-17T13:30:05.123Z [scout] message" to the screen and the log file. */
export function log(agent: string, message: string): void {
  const line = `${new Date().toISOString()} [${agent}] ${message}`;
  console.log(line);
  // appendFileSync (not the async version) finishes writing BEFORE the next line of code runs.
  // If the plug is pulled a moment later, this line is already safely on disk.
  appendFileSync(logFile, line + "\n", "utf8");
}

/**
 * Logs "still working" every minute until the returned stop() function is called.
 * Long jobs (Tirion, the test suite) would otherwise leave silent gaps in the run log,
 * and a 15-minute gap looks exactly like a crash to anyone reading it.
 */
export function startHeartbeat(agent: string, what: string, everyMs = 60_000): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const minutes = Math.round((Date.now() - startedAt) / 60_000);
    log(agent, `still working on ${what} (${minutes}m elapsed)`);
  }, everyMs);
  return () => clearInterval(timer);
}
