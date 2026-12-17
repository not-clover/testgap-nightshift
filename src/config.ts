// Loads settings from .env and checks they exist before any agent starts.
// Failing at startup with a clear message beats failing halfway through a run.
import "dotenv/config"; // reads .env and puts each line into process.env

// Returns a setting's value, or stops the program with a helpful error if it's missing.
function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing setting "${name}". Add it to your .env file (see .env.example).`);
  }
  return value;
}

if (!process.env.GEMINI_API_KEY) {
  throw new Error('Missing GEMINI_API_KEY. Set it once with: setx GEMINI_API_KEY "your-key"');
}

// One object holding every setting, so other files import "config" instead of reading .env themselves.
export const config = {
  targetRepo: required("TARGET_REPO"),
  sonarOrg: required("SONAR_ORG"),
  sonarProject: required("SONAR_PROJECT"),
  model: process.env.MODEL ?? "google:gemini-3.5-flash", // use this default if MODEL is empty
  baseBranch: process.env.BASE_BRANCH ?? "dev",
  targetPython: process.env.TARGET_PYTHON ?? String.raw`.venv\Scripts\python.exe`,
} as const; // "as const" makes the settings read-only, so no agent can change them mid-run
