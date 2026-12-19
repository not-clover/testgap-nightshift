// Runs the full Skeptic on the demo branch, for testing. The night loop (Step 9) will call runSkeptic itself.
import { runSkeptic } from "./skeptic.js";

const verdict = await runSkeptic(
  {
    id: "demo-inflect",
    sourceFile: "src/textblob/en/inflect.py",
    uncoveredLines: "548, 554-559, 565-574, 579, 598, 856, 860-862, 865, 873, 891",
    brief: "",
  },
  { branch: "nightshift/demo-inflect", testFile: "tests/test_nightshift_inflect_demo_inflect.py", committed: true },
);

console.log(JSON.stringify(verdict, null, 2));
