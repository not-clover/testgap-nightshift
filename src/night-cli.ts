// Starts (or resumes) the night shift. Exit code 0 = the shift is over; anything else = crashed (run-night.ps1 restarts it).
import { log } from "./log.js";
import { runNight } from "./night.js";

process.on("unhandledRejection", (reason) => {
  log("night", `CRASHED (unhandled rejection): ${reason instanceof Error ? reason.stack : String(reason)}`);
  process.exit(1);
});

try {
  await runNight();
} catch (error) {
  log("night", `CRASHED: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
}
