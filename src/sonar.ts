// Everything the agents need from SonarQube Cloud's Web API, in one place.
import { config } from "./config.js";
import { RetryableError, withRetry } from "./retry.js";

const SONAR_API = "https://sonarcloud.io/api";
const METRICS = "uncovered_lines,lines_to_cover,coverage,cognitive_complexity";

/** Coverage facts about one file (or the whole project), with numbers instead of Sonar's strings. */
export interface CoverageMetrics {
  path: string;
  uncoveredLines: number;
  linesToCover: number;
  coverage: number; // percent, e.g. 64.2
  cognitiveComplexity: number;
}

/** One open Sonar issue, reduced to what the agents use. */
export interface SonarIssue {
  key: string;
  rule: string;
  path: string;        // "src/textblob/_text.py"
  line: number | null; // null for file-level issues
  message: string;
  severity: string;
  type: string;
  reliabilityOrSecurity: boolean; // bug-like: worth a human's attention
}

/** The quality gate of one pull request, as far as Sonar has analysed it. */
export interface PullRequestGate {
  analysed: boolean;        // Sonar has analysed the commit we pushed
  status: string;           // "OK", "ERROR", "NONE" or "PENDING" (not analysed yet)
  failedConditions: string[];
  analysisDate?: string;
}

// The shapes of Sonar's JSON answers (only the parts we use).
interface Measure { metric: string; value?: string }
interface Component { key: string; path?: string; measures: Measure[] }
interface ComponentTreeResponse { paging: { total: number }; components: Component[] }
interface ComponentResponse { component: Component }
interface RawIssue {
  key: string;
  rule: string;
  component: string;
  line?: number;
  message: string;
  severity?: string;
  type?: string;
  impacts?: { softwareQuality: string; severity: string }[];
}
interface IssuesResponse { paging?: { total: number }; total?: number; issues: RawIssue[] }
interface PullRequestsResponse {
  pullRequests: { key: string; analysisDate?: string; commit?: { sha?: string }; status?: { qualityGateStatus?: string } }[];
}
interface GateResponse {
  projectStatus: { status: string; conditions?: { status: string; metricKey: string; actualValue?: string; errorThreshold?: string }[] };
}

/** One GET request to Sonar, retried on rate limits, server errors and network problems. */
async function sonarGet<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  const url = `${SONAR_API}/${endpoint}?${new URLSearchParams(params).toString()}`;
  const headers: Record<string, string> = config.sonarToken ? { Authorization: `Bearer ${config.sonarToken}` } : {};
  return withRetry(`Sonar ${endpoint}`, async () => {
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new RetryableError(`network error: ${(error as Error).message}`);
    }
    if (response.status === 429 || response.status >= 500) throw new RetryableError(`HTTP ${response.status}`);
    if (!response.ok) throw new Error(`Sonar ${endpoint} returned HTTP ${response.status}: ${await response.text()}`);
    return (await response.json()) as T;
  });
}

/** Sonar sends numbers as strings ("64.2"); turn a component into clean numbers. */
function toMetrics(component: Component): CoverageMetrics {
  const value = (metric: string) => Number(component.measures.find((m) => m.metric === metric)?.value ?? 0);
  return {
    path: component.path ?? component.key,
    uncoveredLines: value("uncovered_lines"),
    linesToCover: value("lines_to_cover"),
    coverage: value("coverage"),
    cognitiveComplexity: value("cognitive_complexity"),
  };
}

/** "not-clover_TextBlob:src/textblob/_text.py" -> "src/textblob/_text.py" */
export function pathOfComponent(component: string): string {
  const colon = component.indexOf(":");
  return colon === -1 ? component : component.slice(colon + 1);
}

/** Turns Sonar's issue JSON into SonarIssues. Handles both the classic `type` and the newer `impacts` fields. */
export function toIssues(raw: RawIssue[]): SonarIssue[] {
  return raw.map((issue) => {
    const qualities = (issue.impacts ?? []).map((impact) => impact.softwareQuality);
    const type = issue.type ?? qualities[0] ?? "UNKNOWN";
    return {
      key: issue.key,
      rule: issue.rule,
      path: pathOfComponent(issue.component),
      line: issue.line ?? null,
      message: issue.message,
      severity: issue.severity ?? issue.impacts?.[0]?.severity ?? "UNKNOWN",
      type,
      reliabilityOrSecurity: ["BUG", "VULNERABILITY"].includes(type) || qualities.includes("RELIABILITY") || qualities.includes("SECURITY"),
    };
  });
}

/** Coverage for the whole project. */
export async function fetchProjectCoverage(): Promise<CoverageMetrics> {
  const data = await sonarGet<ComponentResponse>("measures/component", { component: config.sonarProject, metricKeys: METRICS });
  return toMetrics(data.component);
}

/** Coverage for every source file. Sonar returns at most 500 per page. */
export async function fetchFileCoverage(): Promise<CoverageMetrics[]> {
  const pageSize = 500;
  const fetchPage = (page: number) =>
    sonarGet<ComponentTreeResponse>("measures/component_tree", {
      component: config.sonarProject,
      metricKeys: METRICS,
      qualifiers: "FIL",
      ps: String(pageSize),
      p: String(page),
    });
  const firstPage = await fetchPage(1);
  const pageCount = Math.ceil(firstPage.paging.total / pageSize);
  const otherPages = await Promise.all(Array.from({ length: Math.max(pageCount - 1, 0) }, (_, i) => fetchPage(i + 2)));
  return [firstPage, ...otherPages].flatMap((data) => data.components.map(toMetrics));
}

/** Open issues on the main branch, or on one pull request (Sonar shows a PR's NEW issues). */
export async function fetchOpenIssues(pullRequest?: string): Promise<SonarIssue[]> {
  const pageSize = 500;
  const params: Record<string, string> = { componentKeys: config.sonarProject, resolved: "false", ps: String(pageSize) };
  if (pullRequest) params.pullRequest = pullRequest;
  const issues: RawIssue[] = [];
  for (let page = 1; page <= 20; page++) {
    const data = await sonarGet<IssuesResponse>("issues/search", { ...params, p: String(page) });
    issues.push(...data.issues);
    const total = data.paging?.total ?? data.total ?? issues.length;
    if (issues.length >= total || data.issues.length === 0) break;
  }
  return toIssues(issues);
}

/**
 * True if Sonar's analysis is of the code we pushed: the same commit when Sonar reports one, otherwise an
 * analysis made after the push (a force-pushed PR still shows the previous analysis until the new one is done).
 */
export function isAnalysisOfPush(analysisDate: string | undefined, analysedCommit?: string, commitSha?: string, pushedAt?: string): boolean {
  if (!analysisDate) return false;
  if (analysedCommit && commitSha) return analysedCommit === commitSha;
  if (pushedAt) return Date.parse(analysisDate) >= Date.parse(pushedAt);
  return true;
}

/**
 * The quality gate of a pull request, but only once Sonar has analysed `commitSha` (the commit we pushed at `pushedAt`).
 * Without either, any finished analysis counts (used by npm run sonar-check).
 */
export async function fetchPullRequestGate(pullRequest: string, commitSha?: string, pushedAt?: string): Promise<PullRequestGate & { analysedCommit?: string }> {
  const list = await sonarGet<PullRequestsResponse>("project_pull_requests/list", { project: config.sonarProject });
  const pr = list.pullRequests.find((item) => item.key === pullRequest);
  const analysedCommit = pr?.commit?.sha;
  if (!pr || !isAnalysisOfPush(pr.analysisDate, analysedCommit, commitSha, pushedAt)) {
    return { analysed: false, status: "PENDING", failedConditions: [] };
  }
  const gate = await sonarGet<GateResponse>("qualitygates/project_status", { projectKey: config.sonarProject, pullRequest });
  const failedConditions = (gate.projectStatus.conditions ?? [])
    .filter((condition) => condition.status === "ERROR")
    .map((condition) => `${condition.metricKey} is ${condition.actualValue ?? "?"} (limit ${condition.errorThreshold ?? "?"})`);
  return { analysed: true, status: gate.projectStatus.status, failedConditions, analysisDate: pr.analysisDate, analysedCommit };
}

/** Link to a pull request's analysis in SonarQube Cloud. */
export const sonarPullRequestUrl = (pullRequest: string) =>
  `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(config.sonarProject)}&pullRequest=${pullRequest}`;
