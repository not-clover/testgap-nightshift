// Loaded before every test file (node --import): settings for a throwaway environment, so tests never
// touch a real target repo, the real .omega folder or the real run log.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "nightshift-test-"));
// Plain "=" on purpose: a TARGET_REPO set in the shell must never point the tests at a real repo.
process.env.TARGET_REPO = join(scratch, "target");
process.env.SONAR_ORG = "test-org";
process.env.SONAR_PROJECT = "test-org_project";
process.env.REPO_SLUG = "test-user/project";
process.env.NIGHTSHIFT_STATE_DIR = join(scratch, "state");
process.env.NIGHTSHIFT_LOG = join(scratch, "test.log");
process.env.OMEGA_TRACE_FILE = join(scratch, "traces.json");
process.env.OMEGA_USD_PER_M_INPUT = "1";
process.env.OMEGA_USD_PER_M_OUTPUT = "3";
process.env.PUBLISH_DASHBOARD = "off"; // tests must never commit or push
