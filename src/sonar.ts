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

// The shapes of Sonar's JSON answers (only the parts we use).
interface Measure { metric: string; value?: string }
interface Component { key: string; path?: string; measures: Measure[] }
interface ComponentTreeResponse { paging: { total: number }; components: Component[] }
interface ComponentResponse { component: Component }

/** One GET request to Sonar, retried on rate limits, server errors and network problems. */
async function sonarGet<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  const url = `${SONAR_API}/${endpoint}?${new URLSearchParams(params).toString()}`;
  return withRetry(`Sonar ${endpoint}`, async () => {
    let response: Response;
    try {
      // AbortSignal.timeout: give up on this attempt after 30s instead of waiting forever.
      response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new RetryableError(`network error: ${(error as Error).message}`);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new RetryableError(`HTTP ${response.status}`); // busy or broken server: try again later
    }
    if (!response.ok) {
      throw new Error(`Sonar ${endpoint} returned HTTP ${response.status}: ${await response.text()}`);
    }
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

/** Coverage for the whole project: the "before" and "after" numbers in the Morning Report. */
export async function fetchProjectCoverage(): Promise<CoverageMetrics> {
  const data = await sonarGet<ComponentResponse>("measures/component", {
    component: config.sonarProject,
    metricKeys: METRICS,
  });
  return toMetrics(data.component);
}

/** Coverage for every source file. Sonar returns at most 500 per page. */
export async function fetchFileCoverage(): Promise<CoverageMetrics[]> {
  const pageSize = 500;
  const fetchPage = (page: number) =>
    sonarGet<ComponentTreeResponse>("measures/component_tree", {
      component: config.sonarProject,
      metricKeys: METRICS,
      qualifiers: "FIL", // files only, not folders
      ps: String(pageSize),
      p: String(page),
    });

  // Page 1 tells us how many files exist in total, and so how many pages there are.
  const firstPage = await fetchPage(1);
  const pageCount = Math.ceil(firstPage.paging.total / pageSize);

  // Fetch any remaining pages all at once (in parallel) instead of one after another.
  const remainingPageNumbers = Array.from({ length: Math.max(pageCount - 1, 0) }, (_, i) => i + 2);
  const otherPages = await Promise.all(remainingPageNumbers.map(fetchPage));

  // Combine every page's files into one flat list.
  return [firstPage, ...otherPages].flatMap((data) => data.components.map(toMetrics));
}
