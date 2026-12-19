// Runs the reviewer eval on its own: npm run eval-reviewer
import { runReviewerEval } from "./reviewer-eval.js";

const result = await runReviewerEval();
console.log(JSON.stringify(result, null, 2));
