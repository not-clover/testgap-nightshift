// Runs the Fixer once on a hand-written task, for testing. Step 9's Planner will create tasks itself.
import { runFixer } from "./fixer.js";

const result = await runFixer({
  id: "demo-inflect",
  sourceFile: "src/textblob/en/inflect.py",
  uncoveredLines: "548, 554-559, 565-574, 579, 598, 856, 860-862, 865, 873, 891",
  brief: "These lines are in the pluralize/singularize rules. Test unusual words and the custom/classical options.",
});

console.log(JSON.stringify(result, null, 2));
