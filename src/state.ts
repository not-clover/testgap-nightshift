// Saving files so that pulling the plug can never leave a half-written, corrupted file behind.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "./config.js";

/** A path inside the agents' state folder (.omega by default). */
export const statePath = (...parts: string[]) => join(config.stateDir, ...parts);

/**
 * Write to a temporary file first, then rename it over the real one.
 * A rename either fully happens or doesn't happen at all, so after a crash you see
 * either the old complete file or the new complete file, never half of one.
 */
export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tempPath, path);
}

/** Read a JSON file, or return undefined if it doesn't exist yet (e.g. the very first run). */
export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
