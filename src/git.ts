// Runs git commands inside the TARGET repo (TextBlob), never inside this agent repo.
import { execFileSync } from "node:child_process";
import { config } from "./config.js";

/**
 * git("status", "--porcelain") runs `git status --porcelain` in the target repo and returns its output.
 * execFileSync passes arguments as a list, NOT through a shell, so text like a task name can never
 * be misread as an extra command (that mistake is called "command injection").
 */
export function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: config.targetRepo, encoding: "utf8" }).trimEnd();
}

/** Files changed or added since the last commit, e.g. ["tests/test_x.py", "src/a.py"]. */
export function changedFiles(): string[] {
  return git("status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.slice(3).trim()); // each line looks like "?? tests/test_x.py"; drop the 3-char status
}

/** Runs a GitHub CLI command inside the target repo (used to open the morning pull request). */
export function gh(...args: string[]): string {
  return execFileSync("gh", args, { cwd: config.targetRepo, encoding: "utf8" }).trim();
}
