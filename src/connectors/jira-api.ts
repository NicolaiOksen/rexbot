import type { ConnectorConfig } from "../types.ts";
import { type Obj, obj, required } from "./util.ts";

const ISSUE_ID = /^[1-9]\d*$/;
const PROJECT = /^[A-Z][A-Z0-9_]*$/;
const KEY = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/i;
const EDIT_FIELDS = new Set(["summary", "description", "labels", "priority"]);
const READ_FIELDS = "project,summary,description,status,assignee,labels,priority";
const BLOCKS = new Set(["paragraph", "heading", "codeBlock", "rule"]);

function record(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

/** Flatten Jira's Atlassian Document Format, or pass through legacy plain text. */
export function jiraText(value: unknown): string {
  if (typeof value === "string") return value;
  function read(value: unknown, depth: number): string {
    if (depth > 64) return "";
    const node = obj(value);
    const attrs = obj(node.attrs);
    if (typeof node.text === "string") return node.text;
    if (node.type === "hardBreak") return "\n";
    if (node.type === "mention" || node.type === "emoji") {
      return typeof attrs.text === "string" ? attrs.text : typeof attrs.shortName === "string" ? attrs.shortName : "";
    }
    if (node.type === "inlineCard" && typeof attrs.url === "string") return attrs.url;
    const text = Array.isArray(node.content) ? node.content.map((child) => read(child, depth + 1)).join("") : "";
    return typeof node.type === "string" && BLOCKS.has(node.type) ? text + "\n" : text;
  }
  return read(value, 0).trimEnd();
}

function adf(text: string): Obj {
  return {
    type: "doc", version: 1,
    content: text.split(/\r\n?|\n/).map((line) => ({
      type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}),
    })),
  };
}

function allowlist(config: ConnectorConfig, name: string, valid: (v: string) => boolean, optional = false): string[] {
  const value = config[name];
  if (value === undefined && optional) return [];
  if (!Array.isArray(value) || (!optional && !value.length) || !value.every((v) => typeof v === "string" && valid(v))) {
    throw new Error(`jira: invalid ${name} allowlist`);
  }
  return [...new Set<string>(value)];
}

function siteOrigin(config: ConnectorConfig): string {
  const site = required(config, "site", "jira");
  const url = URL.parse(site);
  if (!url || !/^https?:\/\/[^/?#\\@%\s]+\/?$/i.test(site) ||
    (url.protocol !== "https:" && !/^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/i.test(site))) {
    throw new Error("jira: site must be an HTTPS origin (HTTP is only allowed on 127.0.0.1)");
  }
  return url.origin;
}

function editPayload(value: unknown, allowed: Set<string>): Obj {
  if (!record(value) || !Object.keys(value).length) throw new Error("jira: edit requires a non-empty fields object");
  const fields: Obj = {};
  for (const [field, v] of Object.entries(value)) {
    if (!allowed.has(field)) throw new Error("jira: edit field is not allowed");
    if (field === "description" && typeof v === "string") fields.description = v ? adf(v) : null;
    else if (field === "summary" && typeof v === "string" && v.trim()) fields.summary = v;
    else if (field === "labels" && Array.isArray(v) && v.every((label) => matches(label, /^\S+$/))) fields.labels = v;
    else if (field === "priority" && record(v) && Object.keys(v).length === 1 && Object.hasOwn(v, "id") && matches(v.id, ISSUE_ID)) fields.priority = { id: v.id };
    else throw new Error(`jira: invalid ${field} value`);
  }
  return fields;
}

export function jiraApi(config: ConnectorConfig) {
  const site = siteOrigin(config);
  const projects = allowlist(config, "projects", (v) => PROJECT.test(v));
  const allowedProjects = new Set(projects);
  const editFields = new Set(allowlist(config, "editFields", (v) => EDIT_FIELDS.has(v), true));
  const transitionIds = new Set(allowlist(config, "transitions", (v) => ISSUE_ID.test(v), true));
  const email = required(config, "email", "jira");
  const apiToken = required(config, "apiToken", "jira");
  if (/[:\s]/.test(email) || /\s/.test(apiToken)) throw new Error("jira: invalid Basic auth credentials");
  const authorization = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;

  async function rest(method: "GET" | "POST" | "PUT", path: string, body?: Obj): Promise<Obj> {
    const signal = AbortSignal.timeout(10_000);
    let res: Response;
    try {
      res = await fetch(`${site}/rest/api/3/issue/${path}`, {
        method, signal, redirect: "manual",
        headers: { authorization, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        body: body && JSON.stringify(body),
      });
    } catch {
      throw new Error(signal.aborted ? "jira: REST request timed out" : "jira: REST request failed");
    }
    if (!res.ok || method !== "GET") await res.body?.cancel().catch(() => {});
    if (res.status >= 300 && res.status < 400) throw new Error(`jira: refusing REST redirect (HTTP ${res.status})`);
    if (!res.ok) throw new Error(`jira: ${method} failed (HTTP ${res.status})`);
    if (method !== "GET") return {};
    const result: unknown = await res.json().catch(() => undefined);
    if (signal.aborted) throw new Error("jira: REST request timed out");
    if (!record(result)) throw new Error("jira: invalid REST response");
    return result;
  }

  async function lookup(ref: string, byId: boolean, fields: string): Promise<Obj> {
    const issue = await rest("GET", `${encodeURIComponent(ref)}?fields=${fields}`);
    const id = Number.isSafeInteger(issue.id) ? String(issue.id) : issue.id;
    const project = obj(obj(issue.fields).project).key;
    if (typeof project !== "string" || !allowedProjects.has(project)) throw new Error("jira: issue project is not allowed");
    if (!matches(id, ISSUE_ID) || (byId ? id !== ref : issue.key !== ref) ||
      (typeof issue.key === "string" && KEY.exec(issue.key)?.[1] !== project)) {
      throw new Error("jira: issue identity did not match");
    }
    return issue;
  }

  function sourceIssueId(issueId: string | undefined): string {
    if (!matches(issueId, ISSUE_ID)) throw new Error("jira: a numeric source issue ID is required");
    return issueId;
  }

  async function checkedSource(issueId: string | undefined): Promise<string> {
    const id = sourceIssueId(issueId);
    await lookup(id, true, "project");
    return id;
  }

  async function available(issueId: string): Promise<Obj[]> {
    if (!transitionIds.size) return [];
    const { transitions } = await rest("GET", `${issueId}/transitions`);
    if (!Array.isArray(transitions)) throw new Error("jira: invalid transitions response");
    return transitions.filter((t) => record(t) && typeof t.id === "string" && transitionIds.has(t.id) && t.isAvailable !== false);
  }

  return {
    site, projects,
    async comment(issueId: string, text: string): Promise<void> {
      if (typeof text !== "string" || !text.trim()) throw new Error("jira: comment text is required");
      await rest("POST", `${await checkedSource(issueId)}/comment`, { body: adf(text) });
    },
    async action(sourceId: string | undefined, request: Obj): Promise<unknown> {
      if (!record(request)) throw new Error("jira: an action object is required");
      const { action, key, fields, id } = request;
      function checkKeys(...keys: string[]): void {
        if (Object.keys(request).some((k) => k !== "action" && !keys.includes(k))) throw new Error("jira: unexpected action argument");
      }
      switch (action) {
        case "get": {
          checkKeys("key");
          if (!Object.hasOwn(request, "key")) return lookup(sourceIssueId(sourceId), true, READ_FIELDS);
          const parsed = matches(key, KEY) ? KEY.exec(key) : null;
          if (!parsed) throw new Error("jira: invalid issue key");
          if (!allowedProjects.has(parsed[1].toUpperCase())) throw new Error("jira: issue project is not allowed");
          return lookup(parsed[0].toUpperCase(), false, READ_FIELDS);
        }
        case "edit": {
          checkKeys("fields");
          const payload = editPayload(fields, editFields);
          await rest("PUT", await checkedSource(sourceId), { fields: payload });
          return { ok: true };
        }
        case "transitions":
          checkKeys();
          return { transitions: await available(await checkedSource(sourceId)) };
        case "transition": {
          checkKeys("id");
          if (!matches(id, ISSUE_ID)) throw new Error("jira: invalid transition ID");
          if (!transitionIds.has(id)) throw new Error("jira: transition is not allowed");
          const issueId = await checkedSource(sourceId);
          if (!(await available(issueId)).some((t) => t.id === id)) throw new Error("jira: transition is not available");
          await rest("POST", `${issueId}/transitions`, { transition: { id } });
          return { ok: true };
        }
        default:
          throw new Error("jira: unknown action");
      }
    },
  };
}
