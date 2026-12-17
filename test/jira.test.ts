import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tempHome } from "./helpers.ts";
import jira from "../src/connectors/jira.ts";
import type { HttpHandler, Message } from "../src/types.ts";

const config = {
  type: "jira",
  site: "https://example.atlassian.net",
  email: "bot@example.com",
  apiToken: "token",
  secret: "hook-secret",
  accountId: "712020:bot-id",
  bot: "alice",
  projects: ["ENG"],
};
const user = { accountId: "712020:human-id", displayName: "Jordan" };
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const issue = {
  id: "10023",
  key: "ENG-8",
  fields: {
    project: { key: "ENG" },
    summary: "Fix flaky build",
    description: adf("The nightly build is flaky."),
    assignee: { accountId: config.accountId },
    labels: ["bot:other"],
  },
};
const created = { webhookEvent: "jira:issue_created", user, issue };
const updated = {
  webhookEvent: "jira:issue_updated",
  issue_event_type_name: "issue_assigned",
  user,
  issue,
  changelog: {
    id: "101",
    items: [{ field: "assignee", fieldId: "assignee", from: null, to: config.accountId, toString: "Alice" }],
  },
};
const commented = {
  webhookEvent: "comment_created",
  issue,
  comment: { id: "12001", author: user, body: adf("@alice Please try again.") },
};

const signature = (body: string) => `sha256=${createHmac("sha256", config.secret).update(body).digest("hex")}`;

async function harness(home?: string, accept?: (msg: Message) => Promise<string>) {
  const connector = jira(config, home);
  const emitted: Message[] = [];
  let hook: HttpHandler | undefined;
  await connector.start({
    name: "jira",
    emit: accept ?? (async (message) => (emitted.push(message), "job-1")),
    route: (handler) => void (hook = handler),
    log: () => {},
    bots: () => ["alice", "other"],
  });
  assert.ok(hook);
  const call = (body: string, headers: Record<string, string> = {}) =>
    hook!({ method: "POST", url: new URL("http://localhost/hooks/jira"), headers, body: Buffer.from(body) });
  const deliver = (payload: unknown, headers: Record<string, string> = {}) => {
    const body = JSON.stringify(payload);
    return call(body, { "x-hub-signature": signature(body), ...headers });
  };
  return { emitted, call, deliver };
}

test("jira: validates connector settings", () => {
  for (const [field, value] of [["bot", ""], ["bot", "Bad Bot"], ["accountId", "a b"], ["secret", " "]] as const) {
    assert.throws(() => jira({ ...config, [field]: value }), new RegExp(field));
  }
  assert.throws(() => jira({ ...config, trusted: true }), /trusted/);
});

test("jira: authenticates the raw webhook before parsing", async () => {
  const { call, emitted } = await harness();
  const body = JSON.stringify(created);
  assert.equal((await call(body)).status, 401);
  assert.equal((await call(body, { "x-hub-signature-256": signature(body) })).status, 401);
  assert.equal((await call(body, { "x-hub-signature": signature(body).slice(7) })).status, 401);
  assert.equal((await call(`${body}\n`, { "x-hub-signature": signature(body) })).status, 401);
  assert.equal((await call("{broken", { "x-hub-signature": signature("{broken") })).status, 400);
  assert.equal((await call("[]", { "x-hub-signature": signature("[]") })).status, 400);
  assert.deepEqual(emitted, []);
  assert.equal((await call(body, { "x-hub-signature": signature(body) })).status, 202);
  assert.equal(emitted.length, 1);
});

test("jira: a new assignment routes to the configured bot and a stable issue thread", async () => {
  const { deliver, emitted } = await harness();
  assert.equal((await deliver(created)).status, 202);
  assert.deepEqual(emitted[0], {
    bot: "alice",
    user: { id: user.accountId, name: user.displayName },
    thread: `${config.site}#10023`,
    replyTo: { site: config.site, issueId: "10023" },
    title: "ENG-8 Fix flaky build",
    url: `${config.site}/browse/ENG-8`,
    text: "Fix flaky build\n\nThe nightly build is flaky.",
  });
  assert.equal((await deliver(updated)).status, 202);
  assert.deepEqual(emitted[1], emitted[0]);
  const change = { field: "assignee", fieldtype: "jira", from: user.accountId, to: config.accountId };
  const next = { ...updated, issue: { ...issue, id: 10024, fields: { ...issue.fields, description: "Plain-text webhook" } }, changelog: { id: 102, items: [change] } };
  assert.equal((await deliver(next)).status, 202);
  assert.equal(emitted[2].thread, `${config.site}#10024`);
  assert.match(emitted[2].text, /Plain-text webhook$/);
  await deliver({ ...updated, issue: { ...issue, fields: { ...issue.fields, assignee: undefined } }, changelog: { ...updated.changelog, id: "103" } });
  assert.deepEqual(emitted[3], emitted[0], "the signed changelog proves the assignment even without an assignee snapshot");
});

test("jira: ignores other projects, labels, unchanged assignments and unidentified/own actors", async () => {
  const { deliver, emitted } = await harness();
  const wrongAssignee = { ...issue, fields: { ...issue.fields, assignee: { accountId: user.accountId } } };
  const change = updated.changelog.items[0];
  const changeTo = (item: unknown) => ({ ...updated, changelog: { items: [item] } });
  const cases = [
    { ...created, issue: wrongAssignee },
    { ...created, issue: { ...issue, key: "OTHER-8", fields: { ...issue.fields, project: { key: "OTHER" } } } },
    { ...created, issue: { ...issue, fields: { ...issue.fields, project: { key: "OTHER" } } } },
    { ...created, issue: { ...issue, id: "ENG-8" } },
    { ...created, issue: { ...issue, id: 9007199254740992 } },
    { ...created, user: { key: user.accountId, name: "legacy" } },
    { ...created, user: { accountId: config.accountId } },
    { ...updated, user: { accountId: config.accountId } },
    { ...updated, issue: wrongAssignee },
    { ...updated, changelog: undefined },
    changeTo({ field: "labels", to: "bot:alice" }),
    changeTo({ ...change, from: config.accountId }),
    changeTo({ ...change, to: user.accountId }),
    changeTo({ ...change, to: "alice", toString: config.accountId }),
    changeTo({ ...change, fieldId: "customfield_10" }),
    changeTo({ field: "assignee", fieldtype: "custom", to: config.accountId }),
    { ...updated, webhookEvent: "jira:issue_deleted" },
  ];
  for (const payload of cases) assert.equal((await deliver(payload)).status, 202);
  assert.deepEqual(emitted, []);
});

test("jira: comments are follow-up only; restricted, own and non-created comments are ignored", async () => {
  const { deliver, emitted } = await harness();
  for (const comment of [
    { ...commented.comment, visibility: { type: "role", value: "Administrators" } },
    { ...commented.comment, visibility: { type: "group", value: "staff" } },
    { ...commented.comment, jsdPublic: false },
    { ...commented.comment, properties: [{ key: "sd.public.comment", value: { internal: true } }] },
    { ...commented.comment, author: { accountId: config.accountId } },
    { ...commented.comment, author: undefined },
  ]) assert.equal((await deliver({ ...commented, comment })).status, 202);
  assert.equal((await deliver({ ...commented, user: { accountId: config.accountId } })).status, 202);
  assert.equal((await deliver({ ...commented, issue: { ...issue, key: "OTHER-8" } })).status, 202);
  assert.equal((await deliver({ ...commented, webhookEvent: "comment_updated" })).status, 202);
  assert.equal((await deliver({ ...commented, webhookEvent: "comment_deleted" })).status, 202);
  assert.equal(emitted.length, 0);
  assert.equal((await deliver({ ...commented, comment: { ...commented.comment, visibility: null } })).status, 202);
  assert.deepEqual(emitted, [{
    bot: "alice",
    user: { id: user.accountId, name: user.displayName },
    thread: `${config.site}#10023`,
    replyTo: { site: config.site, issueId: "10023" },
    title: "ENG-8 Fix flaky build",
    url: `${config.site}/browse/ENG-8`,
    text: "@alice Please try again.",
    followUpOnly: true,
  }]);
  await deliver({
    ...commented,
    issue: { ...issue, fields: { ...issue.fields, assignee: null } },
    comment: { ...commented.comment, id: "12003", body: "Still broken." },
  });
  assert.equal(emitted[1].text, "Still broken.");
  assert.equal(emitted[1].followUpOnly, true);
});

test("jira: retries do not repeat assignments or comments, even without delivery headers", async () => {
  const { deliver, emitted } = await harness();
  for (const [i, payload] of [created, updated, commented].entries()) {
    const headers = { "x-atlassian-webhook-identifier": `delivery-${i}` };
    assert.equal((await deliver(payload, headers)).status, 202);
    assert.deepEqual((await deliver({ ...payload, timestamp: 1234 }, { ...headers, "x-atlassian-webhook-retry": "1" })).body, { duplicate: true });
    assert.deepEqual((await deliver(payload)).body, { duplicate: true });
  }
  const noId = { ...updated, changelog: { items: updated.changelog.items } };
  assert.equal((await deliver(noId)).status, 202);
  assert.deepEqual((await deliver(noId, { "x-atlassian-webhook-retry": "2" })).body, { duplicate: true });
  assert.equal(emitted.length, 4);
});

test("jira: failed deliveries can retry; successful ones survive daemon restarts", async () => {
  const home = tempHome();
  let attempts = 0;
  const first = await harness(home, async () => {
    if (++attempts === 1) throw new Error("Rex unavailable");
    return "job-1";
  });
  assert.equal((await first.deliver(updated)).status, 503);
  assert.equal((await first.deliver(updated)).status, 202);
  const restarted = await harness(home);
  assert.deepEqual((await restarted.deliver(updated)).body, { duplicate: true });
  assert.equal(restarted.emitted.length, 0);
});

test("jira: reply posts a comment to the numeric issue ID", async (t) => {
  const posts: { path: string | undefined; auth: string | undefined; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end(JSON.stringify(issue));
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(201).end(JSON.stringify({ id: "12002" }));
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const connector = jira({ ...config, site });
  const old = { site: config.site, issueId: "10023" };
  await assert.rejects(connector.post(old, "not posted"), /different site/);
  await assert.rejects(connector.jira!(old, { action: "transition", id: "31" }), /different site/);
  await assert.rejects(connector.post({ issueId: "../issue" }, "not posted"), /issueId/);
  await connector.post({ site, issueId: "10023" }, "Fixed it.");
  assert.deepEqual(posts, [{
    path: "/rest/api/3/issue/10023/comment",
    auth: `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString("base64")}`,
    body: { body: adf("Fixed it.") },
  }]);
});
