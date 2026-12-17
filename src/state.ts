// Saving files so that pulling the plug can never leave a half-written, corrupted file behind.
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Write to a temporary file first, then rename it over the real one.
 * A rename is "atomic": it either fully happens or doesn't happen at all.
 * So after a crash you see either the old complete file or the new complete file, never half of one.
 */
export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8"); // null, 2 = pretty-print with 2-space indent
  renameSync(tempPath, path);
}

/** Read a JSON file, or return undefined if it doesn't exist yet (e.g. the very first run). */
export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
