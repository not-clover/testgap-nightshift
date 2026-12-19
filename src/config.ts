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

/** A number setting. A typo must stop the run: NaN would silently switch off a limit (spent >= NaN is never true). */
function numberSetting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Setting "${name}" must be a number of 0 or more, but it is "${raw}". Fix it in your .env file.`);
  }
  return value;
}

const isWindows = process.platform === "win32";

export const config = {
  targetRepo: required("TARGET_REPO"),
  sonarOrg: required("SONAR_ORG"),
  sonarProject: required("SONAR_PROJECT"),
  repoSlug: required("REPO_SLUG"),
  // Optional: public SonarQube Cloud projects can be read without a token.
  sonarToken: process.env.SONAR_TOKEN ?? "",
  model: process.env.MODEL ?? "bedrock:global.amazon.ergo-1.0",
  baseBranch: process.env.BASE_BRANCH ?? "dev",
  // Full path to the Tirion executable (find it with: (Get-Command tirion).Source). "tirion" = look it up on PATH.
  tirionPath: process.env.TIRION_PATH ?? "tirion",
  targetPython: process.env.TARGET_PYTHON ?? (isWindows ? String.raw`.venv\Scripts\python.exe` : ".venv/bin/python"),
  // The Python package pytest-cov measures (the target's import name).
  covPackage: process.env.COV_PACKAGE ?? "textblob",

  // Night limits: the shift stops starting new tasks when time or budget runs out.
  nightHours: numberSetting("NIGHT_HOURS", 7),
  budgetUsd: numberSetting("BUDGET_USD", 8),
  maxTasks: numberSetting("MAX_TASKS", 999),
  // Minutes kept free at the end of the shift for the pull request, the Sonar quality gate loop and the report.
  wrapUpMinutes: numberSetting("WRAP_UP_MINUTES", 50),
  // List prices of MODEL in USD per million tokens, used to cost Omega agent calls.
  omegaUsdPerMInput: numberSetting("OMEGA_USD_PER_M_INPUT", 1),
  omegaUsdPerMOutput: numberSetting("OMEGA_USD_PER_M_OUTPUT", 3),
  skipFiles: (process.env.SKIP_FILES ?? "")
    .split(",")
    .map((file) => file.trim())
    .filter((file) => file.length > 0),

  // Sonar outer loop: how many fix rounds after the pull request, and how long to wait for each analysis.
  sonarGateRounds: numberSetting("SONAR_GATE_ROUNDS", 2),
  sonarWaitMinutes: numberSetting("SONAR_WAIT_MINUTES", 20),

  // Pass 3: hunt planted bugs that the EXISTING tests miss, once the coverage work is done.
  mutantHunt: (process.env.MUTANT_HUNT ?? "on") !== "off",
  // Below this share of correct answers in the reviewer eval, the AI review alone is not trusted tonight.
  minReviewerAccuracy: numberSetting("MIN_REVIEWER_ACCURACY", 0.75),
  // Continue a rejected attempt in the same Tirion session (tirion --resume). Set to "off" if your Tirion lacks it.
  tirionResume: (process.env.TIRION_RESUME ?? "on") !== "off",

  // Where the agents keep their state (journal, memory, verdicts, traces).
  stateDir: process.env.NIGHTSHIFT_STATE_DIR ?? ".omega",
} as const;
