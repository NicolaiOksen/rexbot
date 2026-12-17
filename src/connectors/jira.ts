import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOT_NAME } from "../config.ts";
import type { Address, Connector, ConnectorConfig, Message } from "../types.ts";
import { jiraApi, jiraText } from "./jira-api.ts";
import { header, type Obj, obj, required, str, verifyHmac } from "./util.ts";

function account(user: Obj): string {
  return typeof user.accountId === "string" && /^\S+$/.test(user.accountId) ? user.accountId : "";
}

function issueId(value: unknown): string {
  const id = typeof value === "number" && !Number.isSafeInteger(value) ? "" : str(value);
  return /^[1-9]\d*$/.test(id) ? id : "";
}

function restricted(comment: Obj): boolean {
  if (comment.visibility != null || comment.jsdPublic === false || comment.public === false || comment.internal === true) return true;
  // Jira Service Management can mark internal comments through this comment property.
  const properties = comment.properties;
  return Array.isArray(properties) && properties.some((p) => obj(p).key === "sd.public.comment" && obj(obj(p).value).internal === true);
}

/** Jira Cloud webhooks start jobs on new assignments. Comments can only follow up. */
export default function jira(config: ConnectorConfig, baseDir?: string): Connector {
  const bot = required(config, "bot", "jira");
  const secret = required(config, "secret", "jira");
  const accountId = required(config, "accountId", "jira");
  if (!BOT_NAME.test(bot)) throw new Error('jira connector needs a valid "bot" name');
  if (!secret.trim()) throw new Error('jira connector needs "secret"');
  if (!account({ accountId })) throw new Error('jira connector needs a valid "accountId"');
  if (config.trusted === true) throw new Error('jira connector does not support "trusted"; use "allow" instead');
  const api = jiraApi(config);
  const projects = new Set(api.projects);
  function target(address: Address): string {
    const id = issueId(address.issueId);
    if (!id) throw new Error("jira: a numeric issueId is required");
    if (address.site !== api.site) throw new Error("jira: source belongs to a different site");
    return id;
  }
  return {
    async start(ctx) {
      // Keep IDs (not payloads) across restarts for Jira's retry window.
      const cache = baseDir && join(baseDir, `jira-${ctx.name}-deliveries.json`);
      const accepted = new Map<string, number>(cache && existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) : []);
      const pending = new Set<string>();
      ctx.route(async (req) => {
        if (!verifyHmac(secret, req.body, header(req, "x-hub-signature"), "sha256=")) return { status: 401, body: { error: "bad signature" } };
        let payload: Obj;
        try {
          const parsed = JSON.parse(req.body.toString("utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: 400, body: { error: "expected a JSON object" } };
          payload = parsed;
        } catch {
          return { status: 400, body: { error: "invalid JSON" } };
        }
        const mapped = toMessage(payload, bot, accountId, api.site, projects);
        if (!mapped) return { status: 202, body: {} };
        // Retry headers are not signed. Deduplicate using the signed event IDs, or the body if an ID is absent.
        const delivery = createHash("sha256").update(api.site).update(mapped.eventId ?? req.body).digest("hex");
        const cutoff = Date.now() - 2 * 60 * 60_000;
        for (const [id, at] of accepted) {
          if (at >= cutoff) break;
          accepted.delete(id);
        }
        if (accepted.has(delivery)) return { status: 200, body: { duplicate: true } };
        if (pending.has(delivery)) return { status: 503, body: { pending: true } };
        pending.add(delivery);
        try {
          if (await ctx.emit(mapped.message)) {
            accepted.set(delivery, Date.now());
            if (cache) {
              writeFileSync(cache + ".tmp", JSON.stringify([...accepted]), { mode: 0o600 });
              renameSync(cache + ".tmp", cache);
            }
          }
          return { status: 202, body: {} };
        } catch (e) {
          ctx.log("webhook:", e);
          return { status: 503, body: { error: "Jira delivery failed" } };
        } finally {
          pending.delete(delivery);
        }
      });
    },
    async post(address, text) {
      await api.comment(target(address), text);
    },
    async jira(source, request) {
      return api.action(source ? target(source) : undefined, request);
    },
  };
}

function toMessage(payload: Obj, bot: string, accountId: string, site: string, projects: Set<string>): { message: Message; eventId?: string } | undefined {
  const issue = obj(payload.issue);
  const fields = obj(issue.fields);
  const id = issueId(issue.id);
  const key = str(issue.key);
  const match = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/.exec(key);
  if (!id || !match || !projects.has(match[1])) return;
  const project = obj(fields.project).key;
  if (project != null && project !== match[1]) return;
  const summary = typeof fields.summary === "string" ? fields.summary : "";
  const source = { bot, thread: `${site}#${id}`, replyTo: { site, issueId: id }, title: `${key} ${summary}`.trim(), url: `${site}/browse/${key}` };
  const actor = obj(payload.user);
  if (account(actor) === accountId) return;

  const event = payload.webhookEvent;
  if (event === "comment_created") {
    const comment = obj(payload.comment);
    if (restricted(comment)) return;
    const author = obj(comment.author);
    const authorId = account(author);
    if (!authorId || authorId === accountId) return;
    const text = jiraText(comment.body).trim();
    if (!text) return;
    const commentId = str(comment.id);
    return {
      message: { ...source, user: { id: authorId, name: str(author.displayName) || undefined }, text, followUpOnly: true },
      eventId: commentId ? `comment:${id}:${commentId}` : undefined,
    };
  }

  const actorId = account(actor);
  if (!actorId) return;
  const assignee = account(obj(fields.assignee));
  const changelog = obj(payload.changelog);
  let eventId: string | undefined;
  if (event === "jira:issue_created") {
    if (assignee !== accountId) return;
    eventId = `created:${id}`;
  } else if (event === "jira:issue_updated") {
    if (Object.hasOwn(fields, "assignee") && assignee !== accountId) return;
    const items = Array.isArray(changelog.items) ? changelog.items.map(obj) : [];
    const assigned = items.some((item) => {
      const systemField = item.fieldId === "assignee" || (item.fieldId == null && item.fieldtype === "jira" && item.field === "assignee");
      return systemField && item.to === accountId && item.from !== accountId;
    });
    if (!assigned) return;
    const changeId = str(changelog.id);
    eventId = changeId ? `updated:${id}:${changeId}` : undefined;
  } else return;
  return {
    message: { ...source, user: { id: actorId, name: str(actor.displayName) || undefined }, text: `${summary}\n\n${jiraText(fields.description)}`.trim() },
    eventId,
  };
}
