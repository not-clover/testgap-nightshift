// MEMORY: lessons the team learns from rejected work, kept in Omega's memory store.
// A lesson-writer agent turns each rejection into one general rule; the rules survive crashes and carry over
// to the next night, and the Fixer gets the most relevant ones in its prompt.
import { FileMemoryStore, type JsonObject } from "@future-agi/omega-core";
import { askJson, type AgentDefinition } from "./agent.js";
import { log } from "./log.js";
import { statePath } from "./state.js";

let store: FileMemoryStore | undefined;
const memory = () => (store ??= new FileMemoryStore(statePath("memory.json")));

interface LessonAnswer {
  generalizable: boolean;
  lesson: string;
}

const LESSON_SCHEMA: JsonObject = {
  type: "object",
  required: ["generalizable", "lesson"],
  properties: { generalizable: { type: "boolean" }, lesson: { type: "string", maxLength: 300 } },
};

export const LESSON_WRITER: AgentDefinition = {
  name: "lesson-writer",
  output: LESSON_SCHEMA,
  instructions: `An AI agent wrote pytest tests, and an automatic checker rejected them. You get the file, the
task and the checker's reasons. Write ONE short rule (max 2 sentences, imperative, e.g. "Assert the exact list
returned, not just its length.") that would have avoided this rejection and that also helps on OTHER tasks.
Do not repeat numbers or test names from this task. If the rejection was bad luck with nothing general to learn
(a timeout, an infrastructure error), set generalizable to false.`,
};

const normalize = (text: string) => text.toLowerCase().replaceAll(/\s+/g, " ").trim();

/** Turns one rejection into a general lesson (via the lesson-writer agent) and saves it, unless it is already known. */
export async function rememberLesson(rejection: string, sourceFile: string, brief: string): Promise<string | null> {
  let lesson = rejection;
  try {
    const answer = await askJson<LessonAnswer>(LESSON_WRITER, `FILE: ${sourceFile}\nTASK: ${brief}\nREJECTED BECAUSE: ${rejection}`);
    if (!answer.generalizable) {
      log("memory", `Nothing general to learn from: ${rejection}`);
      return null;
    }
    lesson = answer.lesson.trim();
  } catch (error) {
    log("memory", `Lesson writer unavailable (${(error as Error).message}); saving the raw rejection`);
  }
  const existing = await memory().list("global");
  if (existing.some((record) => normalize(record.content) === normalize(lesson))) return null;
  await memory().put({ scope: "global", kind: "procedural", content: lesson, tags: ["lesson", sourceFile], importance: 0.7, metadata: { rejection } });
  log("memory", `Learned: ${lesson}`);
  return lesson;
}

/** The newest lessons, with lessons about this same file first. */
export async function recallLessons(sourceFile: string, limit = 5): Promise<string[]> {
  const lessons = (await memory().list("global"))
    .filter((record) => record.tags.includes("lesson"))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const sameFile = lessons.filter((record) => record.tags.includes(sourceFile));
  const otherFiles = lessons.filter((record) => !record.tags.includes(sourceFile));
  return [...sameFile, ...otherFiles].slice(0, limit).map((record) => record.content);
}

/** Lessons saved since a moment in time, e.g. tonight's, for the Morning Report. */
export async function lessonsSince(isoTime: string, untilIso?: string): Promise<string[]> {
  return (await memory().list("global"))
    .filter((record) => record.tags.includes("lesson") && record.createdAt >= isoTime && (!untilIso || record.createdAt <= untilIso))
    .map((record) => record.content);
}
