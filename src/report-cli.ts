// Rebuilds a Morning Report from saved state, with no AI calls and no pull request update:
//   npm run report                  (latest night)
//   npm run report -- night-...     (one saved night)
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSavedReportInput } from "./report-data.js";
import { writeMorningReport } from "./reporter.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const input = loadSavedReportInput(argv[0]);
  const result = await writeMorningReport(input, { aiSummary: false, updatePullRequest: false });
  console.log(`Rebuilt ${result.reportPath} from saved data (no AI calls).`);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    console.error(`report: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
