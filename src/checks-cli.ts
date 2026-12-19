// Runs checks 1-4 on the demo branch, for testing. The Skeptic (8D) will call these itself.
import { config } from "./config.js";
import { countPassingRuns, filesChangedOnBranch, getBaseline, measureCoverage, newlyCoveredLines } from "./checks.js";
import { git } from "./git.js";

const branch = "nightshift/demo-inflect";
const sourceFile = "src/textblob/en/inflect.py";
const testFile = "tests/test_nightshift_inflect_demo_inflect.py";

const baseline = await getBaseline();
console.log(`Baseline: ${baseline.totalPercent}% (${baseline.resultLine})`);
console.log(`Check 1, files changed on ${branch}:`, filesChangedOnBranch(branch));

git("checkout", "--force", branch);
try {
  console.log(`Check 3, stable runs: ${await countPassingRuns(testFile)}/3`);
  const after = await measureCoverage("branch");
  console.log(`Check 2, whole suite passed: ${after.testsPassed} (${after.resultLine})`);
  console.log(`Branch coverage: ${after.totalPercent}%`);
  console.log(`Check 4, newly covered lines in ${sourceFile}:`, newlyCoveredLines(baseline, after, sourceFile));
} finally {
  git("checkout", "--force", config.baseBranch); // always return TextBlob to dev, even if a check crashes
}
