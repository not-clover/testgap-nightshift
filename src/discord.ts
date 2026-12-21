// DISCORD: one short message after the Morning Report, pointing at the dashboard (which links the PR,
// Sonar analysis and full report). The webhook URL is a secret: it is never logged.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { log } from "./log.js";

const templatePath = fileURLToPath(new URL("./templates/discord.txt", import.meta.url));
const oneLine = (text: string) =>
  text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).join(" ");
const redact = (text: string, secret: string) => (secret ? text.split(secret).join("<webhook>") : text);

/** The message body, from templates/discord.txt. */
export function discordMessage(nightId: string, dashboardUrl: string): string {
  const values: Record<string, string> = { nightId, dashboardUrl };
  const filled = readFileSync(templatePath, "utf8").replace(/\{([A-Za-z0-9_]+)\}/g, (placeholder, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : placeholder,
  );
  return oneLine(filled);
}

/**
 * Posts one line to Discord when DISCORD_WEBHOOK_URL is set. A missing dashboard URL or a failed post
 * only logs a warning: the report itself is already written and must not fail because of Discord.
 */
export async function sendDiscordNotification(nightId: string): Promise<void> {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;
  const dashboardUrl = process.env.DASHBOARD_URL?.trim();
  if (!dashboardUrl) {
    log("reporter", "WARNING: DISCORD_WEBHOOK_URL is set but DASHBOARD_URL is not; skipping the Discord post");
    return;
  }
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: discordMessage(nightId, dashboardUrl) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) log("reporter", `WARNING: Discord post failed (HTTP ${response.status}); the report is still complete`);
  } catch (error) {
    const message = redact((error as Error).message, webhookUrl);
    log("reporter", `WARNING: Discord post failed (${message}); the report is still complete`);
  }
}
