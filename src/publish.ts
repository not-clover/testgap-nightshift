// PUBLISH: puts the night's dashboard and report online BEFORE Discord links to them.
// Commits only docs/ and reports/ in this agent repo and pushes them; GitHub Pages then serves the new page.
// Off unless PUBLISH_DASHBOARD=on, so tests and `npm run report` on a laptop never push by accident.
import { log } from "./log.js";
import { runCommand } from "./process.js";

const GIT_TIMEOUT_MS = 2 * 60_000;
const PAGE_WAIT_MS = 5 * 60_000; // GitHub Pages usually needs about a minute
const POLL_MS = 15_000;
const PUBLISHED_PATHS = ["docs", "reports"];

export const publishingOn = () => process.env.PUBLISH_DASHBOARD?.trim().toLowerCase() === "on";

/** The public address of one night's page, e.g. https://you.github.io/repo/nights/night-2026-12-20T2256.html */
export function nightPageUrl(dashboardUrl: string, nightId: string): string {
  const base = dashboardUrl.endsWith("/") ? dashboardUrl : `${dashboardUrl}/`;
  return `${base}nights/${nightId.replaceAll(/[^A-Za-z0-9._-]/g, "_")}.html`;
}

async function gitHere(...args: string[]): Promise<string> {
  // runCommand passes arguments as a list (no shell); cwd = this agent repo, where the night runs.
  const result = await runCommand("git", args, process.cwd(), GIT_TIMEOUT_MS);
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.output.trim().slice(-300)}`);
  return result.output.trim();
}

/** Waits until GitHub Pages serves the night's page, so Discord's link preview isn't a 404. */
async function waitForPage(url: string): Promise<void> {
  const deadline = Date.now() + PAGE_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
      if (response.ok) return;
    } catch {
      // not reachable yet: try again
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
  log("reporter", "WARNING: the dashboard page was not live after 5 minutes; posting the link anyway");
}

/**
 * Commits and pushes the dashboard and report, then waits for the page to go live.
 * Returns false only when publishing was on and the push failed (then Discord should not link to a missing page).
 */
export async function publishDashboard(nightId: string): Promise<boolean> {
  if (!publishingOn()) return true;
  try {
    await gitHere("add", "--", ...PUBLISHED_PATHS);
    const staged = await gitHere("diff", "--cached", "--name-only", "--", ...PUBLISHED_PATHS);
    if (staged.length > 0) {
      await gitHere("commit", "-m", `Morning Report: ${nightId}`, "--", ...PUBLISHED_PATHS);
      await gitHere("push");
      log("reporter", "Dashboard and report pushed to GitHub");
    }
  } catch (error) {
    log("reporter", `WARNING: could not publish the dashboard (${(error as Error).message}); skipping the Discord post`);
    return false;
  }
  const dashboardUrl = process.env.DASHBOARD_URL?.trim();
  if (dashboardUrl) await waitForPage(nightPageUrl(dashboardUrl, nightId));
  return true;
}
