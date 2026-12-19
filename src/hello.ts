// Smoke test: proves Omega can reach the model (Bedrock) with your AWS credentials.
// If this prints a sentence, the whole AI pipeline works.
import { runAgent } from "@future-agi/omega-core";
import { config } from "./config.js"; // ".js" even though the file is .ts: that's how modern Node imports work

console.log(`Model: ${config.model}`);
console.log(`Target repo: ${config.targetRepo}`);

// runAgent(definition, input): one agent, one question, one answer.
const result = await runAgent(
  {
    name: "hello",
    instructions: "You are a test agent. Reply in one short, cheerful sentence.",
    model: config.model,
  },
  "Announce that the Test-Gap Night Shift agent team is online.",
);

// An AI reply can be plain text or a list of parts. Only print it directly if it's text;
// otherwise turn it into readable JSON so we never print "[object Object]".
const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
console.log(`Agent says: ${text}`);
