// MEMORY: lessons the team learns from rejected work, kept in Omega's memory store.
// They survive crashes and carry over to the next night, so the agents improve over time.
import { FileMemoryStore } from "@future-agi/omega-core";
import { log } from "./log.js";

const store = new FileMemoryStore(".omega/memory.json");

/** Saves one lesson, unless the exact same lesson is already stored. */
export async function rememberLesson(lesson: string, sourceFile: string): Promise<void> {
  const existing = await store.list("global");
  if (existing.some((record) => record.content === lesson)) return;
  await store.put({ scope: "global", kind: "procedural", content: lesson, tags: ["lesson", sourceFile], importance: 0.7 });
  log("memory", `Learned: ${lesson}`);
}

/** The newest lessons, with lessons about this same file first. */
export async function recallLessons(sourceFile: string, limit = 5): Promise<string[]> {
  const lessons = (await store.list("global"))
    .filter((record) => record.tags.includes("lesson"))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // newest first (ISO dates sort as text)
  const sameFile = lessons.filter((record) => record.tags.includes(sourceFile));
  const otherFiles = lessons.filter((record) => !record.tags.includes(sourceFile));
  return [...sameFile, ...otherFiles].slice(0, limit).map((record) => record.content);
}

/** Lessons saved since a moment in time, e.g. tonight's, for the Morning Report. */
export async function lessonsSince(isoTime: string): Promise<string[]> {
  return (await store.list("global"))
    .filter((record) => record.tags.includes("lesson") && record.createdAt >= isoTime)
    .map((record) => record.content);
}
