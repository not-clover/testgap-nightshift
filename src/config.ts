// Loads settings from .env and checks they exist before any agent starts.
// Failing at startup with a clear message beats failing at 3 a.m. halfway through a run.
import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing setting "${name}". Add it to your .env file (see .env.example).`);
  }
  return value;
}

export const config = {
  targetRepo: required("TARGET_REPO"),
  sonarOrg: required("SONAR_ORG"),
  sonarProject: required("SONAR_PROJECT"),
  repoSlug: required("REPO_SLUG"),
  model: process.env.MODEL ?? "bedrock:global.amazon.ergo-1.0",
  baseBranch: process.env.BASE_BRANCH ?? "dev",
  targetPython: process.env.TARGET_PYTHON ?? String.raw`.venv\Scripts\python.exe`,

  // Night limits: the shift stops starting new tasks when time or budget runs out.
  nightHours: Number(process.env.NIGHT_HOURS ?? 7),
  budgetUsd: Number(process.env.BUDGET_USD ?? 8),
  maxTasks: Number(process.env.MAX_TASKS ?? 999),
  // List prices of MODEL in USD per million tokens, used to cost Omega agent calls.
  omegaUsdPerMInput: Number(process.env.OMEGA_USD_PER_M_INPUT ?? 1),
  omegaUsdPerMOutput: Number(process.env.OMEGA_USD_PER_M_OUTPUT ?? 3),
  skipFiles: (process.env.SKIP_FILES ?? "")
    .split(",")
    .map((file) => file.trim())
    .filter((file) => file.length > 0),
} as const;
