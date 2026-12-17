import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { jiraApi, jiraText } from "../src/connectors/jira-api.ts";

const config = {
  type: "jira", site: "https://example.atlassian.net/", email: "bot@example.com", apiToken: "private-token",
  projects: ["ENG", "DOC"], editFields: ["summary", "description", "labels", "priority"], transitions: ["31", "41"],
};
const issue = (id = "123", project = "ENG") => ({ id, key: `${project}-7`, fields: { project: { key: project }, summary: "Fix it" } });
const base = "/rest/api/3/issue/";

type Call = { method: string; path: string; fields: string | null; auth?: string; body: unknown };
async function fake(t: TestContext, respond: (call: Call) => { body?: unknown; status?: number; redirect?: string } | undefined) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url!, "http://127.0.0.1");
    const call = {
      method: req.method!, path: url.pathname, fields: url.searchParams.get("fields"), auth: req.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
    };
    calls.push(call);
    const reply = respond(call);
    if (!reply) return;
    if (reply.redirect) res.setHeader("location", reply.redirect);
    res.statusCode = reply.status ?? 200;
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { calls, site, api: jiraApi({ ...config, site }) };
}

const doc = (...lines: string[]) => ({
  type: "doc", version: 1,
  content: lines.map((text) => ({ type: "paragraph", ...(text ? { content: [{ type: "text", text }] } : {}) })),
});

test("Jira validates its site and allowlists", () => {
  const api = jiraApi(config);
  assert.equal(api.site, "https://example.atlassian.net");
  assert.deepEqual(api.projects, ["ENG", "DOC"]);
  for (const site of ["http://example.atlassian.net", "http://127.1", "https://e.test/path", "https://u:p@e.test", "https://e.test?", "https://e.test#"])
    assert.throws(() => jiraApi({ ...config, site }), /site must be an HTTPS origin/);
  assert.throws(() => jiraApi({ ...config, projects: [] }), /projects/);
  assert.throws(() => jiraApi({ ...config, editFields: ["project"] }), /editFields/);
  assert.throws(() => jiraApi({ ...config, transitions: [31] }), /transitions/);
});

test("Jira gets by source ID or an allowed project key, with narrow fields and Basic auth", async (t) => {
  const { api, calls } = await fake(t, ({ path }) => ({ body: path.endsWith("DOC-7") ? issue("234", "DOC") : issue() }));
  assert.deepEqual(await api.action("123", { action: "get" }), issue());
  assert.deepEqual(await api.action(undefined, { action: "get", key: "doc-7" }), issue("234", "DOC"));
  assert.deepEqual(calls.map(({ method, path, auth }) => [method, path, auth]), [
    ["GET", base + "123", `Basic ${Buffer.from("bot@example.com:private-token").toString("base64")}`],
    ["GET", base + "DOC-7", calls[0].auth],
  ]);
  assert.ok(calls.every(({ fields }) => fields?.includes("project") && fields.includes("description") && !fields.includes("*")));
  await assert.rejects(api.action(undefined, { action: "get", key: "OTHER-7" }), /project is not allowed/);
  await assert.rejects(api.action(undefined, { action: "get", key: "ENG-7/transitions" }), /invalid issue key/);
  await assert.rejects(api.action(undefined, { action: "get" }), /source issue ID/);
  assert.equal(calls.length, 2);
});

test("Jira edits, comments and transitions stay on the checked source ID", async (t) => {
  const { api, calls } = await fake(t, ({ method, path }) => {
    if (method !== "GET") return { status: 204 };
    return { body: path.endsWith("/transitions") ? { transitions: [
      { id: "31", name: "Start" }, { id: "41", name: "Close", isAvailable: false }, { id: "51", name: "Not allowed" },
    ] } : issue("123", "DOC") }; // The source moved to another allowed project.
  });
  const fields = { summary: "Updated", description: "one\n\ntwo", labels: ["done"], priority: { id: "2" } };
  assert.deepEqual(await api.action("123", { action: "edit", fields }), { ok: true });
  await api.comment("123", "first\r\nsecond");
  assert.deepEqual(await api.action("123", { action: "transitions" }), { transitions: [{ id: "31", name: "Start" }] });
  assert.deepEqual(await api.action("123", { action: "transition", id: "31" }), { ok: true });
  await assert.rejects(api.action("123", { action: "transition", id: "41" }), /not available/);
  await assert.rejects(api.action("123", { action: "transition", id: "51" }), /not allowed/);
  assert.deepEqual(calls.filter(({ path, method }) => path === base + "123" && method === "GET").map(({ fields }) => fields), Array(5).fill("project"));
  assert.deepEqual(calls.filter(({ method }) => method !== "GET").map(({ method, path, body }) => [method, path, body]), [
    ["PUT", base + "123", { fields: { ...fields, description: doc("one", "", "two") } }],
    ["POST", base + "123/comment", { body: doc("first", "second") }],
    ["POST", base + "123/transitions", { transition: { id: "31" } }],
  ]);
});

test("Jira rejects source ID mismatches and moved issues before writing", async (t) => {
  let current = issue("456");
  const { api, calls } = await fake(t, () => ({ body: current }));
  await assert.rejects(api.action("123", { action: "edit", fields: { summary: "No" } }), /identity did not match/);
  current = issue("123", "OTHER");
  await assert.rejects(api.action("123", { action: "edit", fields: { summary: "No" } }), /project is not allowed/);
  await assert.rejects(api.action("123", { action: "transition", id: "31" }), /project is not allowed/);
  await assert.rejects(api.comment("123", "No"), /project is not allowed/);
  // An old key can still resolve after an issue changes projects.
  await assert.rejects(api.action(undefined, { action: "get", key: "ENG-7" }), /project is not allowed/);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ...Array(4).fill(["GET", base + "123"]), ["GET", base + "ENG-7"],
  ]);
});

test("Jira denies unspecified permissions, extra targets and malformed write fields", async (t) => {
  const { api, calls, site } = await fake(t, () => ({ body: issue() }));
  const denied = jiraApi({ ...config, site, editFields: undefined, transitions: undefined });
  await assert.rejects(denied.action("123", { action: "edit", fields: { summary: "No" } }), /edit field is not allowed/);
  await assert.rejects(denied.action("123", { action: "transition", id: "31" }), /transition is not allowed/);
  for (const request of [
    { action: "edit", key: "ENG-7", fields: { summary: "No" } },
    { action: "transitions", key: "ENG-7" },
    { action: "transition", id: "31", key: "ENG-7" },
    { action: "edit", issueId: "456", fields: { summary: "No" } },
  ]) await assert.rejects(api.action("123", request), /unexpected action argument/);
  for (const fields of [{ summary: "" }, { labels: "done" }, { priority: { id: "2", name: "High" } }, { description: doc("No") }]) {
    await assert.rejects(api.action("123", { action: "edit", fields }), /invalid .* value/);
  }
  await assert.rejects(api.action("123", { action: "edit", fields: { assignee: { accountId: "other" } } }), /edit field is not allowed/);
  await assert.rejects(api.comment("123/comment", "No"), /source issue ID/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await denied.action("123", { action: "transitions" }), { transitions: [] });
  assert.equal(calls.length, 1);
});

test("Jira never follows redirects and doesn't expose HTTP response bodies in errors", async (t) => {
  const { api, calls } = await fake(t, ({ path, auth }) => path.endsWith("123")
    ? { status: 307, redirect: base + "456", body: { auth } }
    : { status: 401, body: { auth, apiToken: config.apiToken } });
  await assert.rejects(api.comment("123", "No"), { message: "jira: refusing REST redirect (HTTP 307)" });
  assert.deepEqual(calls.map(({ path }) => path), [base + "123"]);
  await assert.rejects(api.action("456", { action: "get" }), { message: "jira: GET failed (HTTP 401)" });
});

test("Jira REST requests time out", async (t) => {
  const { api } = await fake(t, () => undefined);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 10_000);
    return timeout(30);
  });
  await assert.rejects(api.action("123", { action: "get" }), /timed out/);
});

test("Jira rich text flattens nested blocks, hard breaks and mentions", () => {
  assert.equal(jiraText("Plain text\n"), "Plain text\n");
  assert.equal(jiraText(undefined), "");
  assert.equal(jiraText({ type: "doc", content: [
    { type: "heading", content: [{ type: "text", text: "Heading" }] },
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [
      { type: "mention", attrs: { id: "private-id", text: "@Alice" } }, { type: "hardBreak" }, { type: "text", text: "Details: " },
      { type: "inlineCard", attrs: { url: "https://example.com" } },
    ] }] }] },
  ] }), "Heading\n@Alice\nDetails: https://example.com");
});
