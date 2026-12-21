// DASHBOARD: renders a night's Morning Report as one HTML page (docs/index.html for the latest night,
// docs/nights/<night-id>.html for every night). All markup and styling live in templates/dashboard.html;
// this file only turns saved report data into escaped values and small HTML snippets for the template.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TimelineRow } from "./outcomes.js";

export interface DashboardBugPin {
  testFile: string;
  taskIds: string[];
}

export type DashboardPossibleBug =
  | { kind: "sonar"; path: string; line: number; rule: string; message: string; pins: DashboardBugPin[] }
  | { kind: "reviewer"; test: string; testFile: string; reason: string };

export interface DashboardModel {
  nightId: string;
  coverageBefore: number;
  coverageAfter: number;
  testsBefore: number;
  testsAfter: number;
  accepted: number;
  rejected: number;
  sonarGate: string;
  hours: string;
  cost: string;
  bugOfTheNight: { test: string; testFile: string; reason: string } | null;
  possibleBugs: DashboardPossibleBug[];
  timeline: TimelineRow[];
  rejectedTasks: { task: string; reason: string }[];
  plantedBugsMissed: string[];
  lessons: string[];
  prUrl: string | null;
  sonarUrl: string | null;
  reportHref: string;
}

const templatePath = fileURLToPath(new URL("./templates/dashboard.html", import.meta.url));
const readTemplate = () => readFileSync(templatePath, "utf8");

/** Escape text from saved data before it goes into HTML (text nodes and attribute values). */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Replace the template's {placeholders}; values are already escaped HTML. */
function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (placeholder, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : placeholder,
  );
}

const empty = "<p>&mdash;</p>";
const code = (text: string) => `<code>${escapeHtml(text)}</code>`;
const list = (items: string[]) => (items.length > 0 ? `<ul>\n${items.map((item) => `<li>${item}</li>`).join("\n")}\n</ul>` : empty);

// A coloured label: "Sonar" or "Reviewer" (styled by .tag-sonar / .tag-reviewer in the template).
const tag = (kind: "sonar" | "reviewer") =>
  `<span class="tag tag-${kind}">${kind === "sonar" ? "Sonar" : "Reviewer"}</span>`;
// "src/textblob/_text.py" -> "_text.py": the full path is too long for a small screen.
const fileName = (path: string) => path.split("/").pop() ?? path;

function renderPossibleBug(bug: DashboardPossibleBug): string {
  if (bug.kind === "reviewer") {
    return `<div class="row">${tag("reviewer")}<div><strong>${escapeHtml(bug.test)}</strong><p>${escapeHtml(bug.reason)}</p></div><span class="meta">${escapeHtml(fileName(bug.testFile))}</span></div>`;
  }
  const tests = bug.pins.length === 1 ? "1 test" : `${bug.pins.length} tests`;
  return `<div class="row">${tag("sonar")}<div><strong>${escapeHtml(fileName(bug.path))} · line ${bug.line}</strong><p>${escapeHtml(bug.message.trim())}</p></div><span class="meta">${escapeHtml(bug.rule)}<br>pinned by ${tests}</span></div>`;
}

/** Bug of the night, short: the test's name and why it looks suspicious. */
function renderBugOfTheNight(bug: DashboardModel["bugOfTheNight"]): string {
  if (!bug) return empty;
  return `<p class="bug-title">${escapeHtml(bug.test)}</p><p class="bug-reason">${escapeHtml(bug.reason)}</p>`;
}

/**
 * Hour by hour as vertical bars: one column per hour, with accepted, rejected and mutant hunts
 * stacked from the bottom, each as tall as its share of the busiest hour.
 */
function renderTimeline(rows: TimelineRow[]): string {
  if (rows.length === 0) return empty;
  const max = Math.max(1, ...rows.map((row) => row.accepted + row.rejected + row.hunts));
  const pct = (count: number) => `${Math.round((count / max) * 100)}%`;
  return rows
    .map((row) => {
      const total = row.accepted + row.rejected + row.hunts;
      return `<div class="col" title="${row.accepted} accepted, ${row.rejected} rejected, ${row.hunts} mutant hunts"><span class="num">${total}</span><div class="stack"><span class="hunts" style="height:${pct(row.hunts)}"></span><span class="rejected" style="height:${pct(row.rejected)}"></span><span class="accepted" style="height:${pct(row.accepted)}"></span></div><span class="hr">h${row.hour + 1}</span></div>`;
    })
    .join("\n");
}

function renderLinks(model: DashboardModel): string {
  const links: string[] = [];
  if (model.prUrl) links.push(`<a href="${escapeHtml(model.prUrl)}">Pull request</a>`);
  if (model.sonarUrl) links.push(`<a href="${escapeHtml(model.sonarUrl)}">Sonar analysis</a>`);
  links.push(`<a href="${escapeHtml(model.reportHref)}">Full Markdown report</a>`);
  return list(links);
}

/** One complete HTML document for one night. */
export function renderDashboard(model: DashboardModel): string {
  return fill(readTemplate(), {
    nightId: escapeHtml(model.nightId),
    coverageBefore: String(model.coverageBefore),
    coverageAfter: String(model.coverageAfter),
    coverageDelta: (model.coverageAfter - model.coverageBefore).toFixed(1),
    meter: `<span class="after" style="width:${model.coverageAfter}%"></span><span class="before" style="width:${model.coverageBefore}%"></span>`,
    testsBefore: String(model.testsBefore),
    testsAfter: String(model.testsAfter),
    accepted: String(model.accepted),
    rejected: String(model.rejected),
    sonarGate: escapeHtml(model.sonarGate),
    hours: escapeHtml(model.hours),
    cost: escapeHtml(model.cost),
    bugOfTheNight: renderBugOfTheNight(model.bugOfTheNight),
    possibleBugs: list(model.possibleBugs.map(renderPossibleBug)),
    possibleBugCount: String(model.possibleBugs.length),
    timeline: renderTimeline(model.timeline),
    rejectedTasks: list(model.rejectedTasks.map((item) => `${code(item.task)}: ${escapeHtml(item.reason)}`)),
    plantedBugsMissed: list(model.plantedBugsMissed.map((item) => escapeHtml(item))),
    plantedMissedCount: String(model.plantedBugsMissed.length),
    lessons: list(model.lessons.map((lesson) => escapeHtml(lesson))),
    lessonCount: String(model.lessons.length),
    links: renderLinks(model),
    prUrl: escapeHtml(model.prUrl ?? "#"),
    sonarUrl: escapeHtml(model.sonarUrl ?? "#"),
    reportFile: escapeHtml(basename(model.reportHref)),
  });
}

/** Writes docs/nights/<night-id>.html, plus docs/index.html when this is the latest night. */
export function writeDashboardPages(model: Omit<DashboardModel, "reportHref">, reportPath: string, isLatest: boolean): string[] {
  const safeNightId = model.nightId.replace(/[^A-Za-z0-9._-]/g, "_");
  const pages = [`docs/nights/${safeNightId}.html`, ...(isLatest ? ["docs/index.html"] : [])];
  const written: string[] = [];
  for (const page of pages) {
    const reportHref = relative(dirname(page), reportPath).replaceAll("\\", "/");
    mkdirSync(dirname(page), { recursive: true });
    writeFileSync(page, renderDashboard({ ...model, reportHref }), "utf8");
    written.push(resolve(page));
  }
  return written;
}
