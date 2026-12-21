// DASHBOARD: renders a night's Morning Report as one self-contained HTML page (docs/index.html for the
// latest night, docs/nights/<night-id>.html for every night). All markup and styling live in
// templates/dashboard.html; this file only turns saved report data into escaped HTML snippets.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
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

function renderPossibleBug(bug: DashboardPossibleBug): string {
  if (bug.kind === "reviewer") {
    return `${code(bug.test)} in ${code(bug.testFile)}: ${escapeHtml(bug.reason)}`;
  }
  const pins = bug.pins
    .map((pin) => `${code(pin.testFile)} (${pin.taskIds.map((id) => code(id)).join(", ")})`)
    .join(", ");
  const message = bug.message.trim();
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return `${code(bug.path)} line ${bug.line}: Sonar [${code(bug.rule)}] ${escapeHtml(sentence)} Pinned by ${pins || "&mdash;"}.`;
}

function renderBugOfTheNight(bug: DashboardModel["bugOfTheNight"]): string {
  if (!bug) return empty;
  return `<p>${code(bug.test)} in ${code(bug.testFile)}: ${escapeHtml(bug.reason)}</p>`;
}

function renderTimeline(rows: TimelineRow[]): string {
  if (rows.length === 0) return empty;
  const max = Math.max(1, ...rows.map((row) => row.accepted + row.rejected + row.hunts));
  const width = (count: number) => `${Math.round((count / max) * 100)}%`;
  return rows
    .map((row) => {
      const restarts = row.restarts > 0 ? ` +${row.restarts}` : "";
      return `<div class="hour"><span>${row.hour + 1}</span><div class="bar"><span class="accepted" style="width:${width(row.accepted)}"></span><span class="rejected" style="width:${width(row.rejected)}"></span><span class="hunts" style="width:${width(row.hunts)}"></span></div><span>${row.accepted}/${row.rejected}/${row.hunts}${restarts}</span></div>`;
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
    testsBefore: String(model.testsBefore),
    testsAfter: String(model.testsAfter),
    accepted: String(model.accepted),
    rejected: String(model.rejected),
    sonarGate: escapeHtml(model.sonarGate),
    hours: escapeHtml(model.hours),
    cost: escapeHtml(model.cost),
    bugOfTheNight: renderBugOfTheNight(model.bugOfTheNight),
    possibleBugs: list(model.possibleBugs.map(renderPossibleBug)),
    timeline: renderTimeline(model.timeline),
    rejectedTasks: list(model.rejectedTasks.map((item) => `${code(item.task)}: ${escapeHtml(item.reason)}`)),
    plantedBugsMissed: list(model.plantedBugsMissed.map((item) => escapeHtml(item))),
    lessons: list(model.lessons.map((lesson) => escapeHtml(lesson))),
    links: renderLinks(model),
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
