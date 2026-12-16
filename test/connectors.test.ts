import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createConnector } from "../src/connectors/index.ts";
import { toMessage as githubMessage } from "../src/connectors/github.ts";
import { toMessage as linearMessage } from "../src/connectors/linear.ts";
import { toMessage as slackMessage } from "../src/connectors/slack.ts";
import type { ConnectorContext, HttpHandler, HttpRequest, Message } from "../src/types.ts";

function harness(bots = ["alice"]) {
  const emitted: Message[] = [];
  const logs: unknown[][] = [];
  let handler: HttpHandler | undefined;
  const ctx: ConnectorContext = {
    name: "c",
    emit: async (m) => (emitted.push(m), "job-1"),
    route: (h) => void (handler = h),
    log: (...a) => void logs.push(a),
    bots: () => bots,
  };
  const call = (body: string, headers: Record<string, string> = {}): ReturnType<HttpHandler> =>
    handler!({ method: "POST", url: new URL("http://x/hooks/c"), headers, body: Buffer.from(body) } satisfies HttpRequest);
  return { ctx, emitted, logs, call };
}

const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

/** A local stand-in for a vendor API that answers every POST with `reply` and records the bodies. */
async function fakeApi(reply: unknown) {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => server.close() };
}

test("github and linear drop their own comments and redelivered webhooks", async (t) => {
  const gh = await fakeApi({ id: 555 });
  t.after(gh.close);
  const g = await createConnector({ type: "github", secret: "s", token: "t", apiUrl: gh.url }, "/");
  const hg = harness();
  await g.start(hg.ctx);
  await g.post({ repo: "a/b", number: "1" }, "Done, @alice was mentioned");
  assert.deepEqual(gh.bodies, [{ body: "Done, @alice was mentioned" }]);
  const comment = (id: number) => JSON.stringify({ action: "created", repository: { full_name: "a/b" }, issue: { number: 1 }, comment: { id, body: id === 557 ? "Done, @alice was mentioned" : "@alice again", user: { login: "owner", type: "User" } } });
  const deliver = (body: string, delivery: string) => hg.call(body, { "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${sign("s", body)}` });
  assert.deepEqual((await deliver(comment(555), "d1")).body, { own: true });
  assert.deepEqual((await deliver(comment(557), "d3")).body, { own: true }, "echo that beats the post response is dropped by body");
  assert.equal((await deliver(comment(556), "d2")).status, 202);
  assert.deepEqual((await deliver(comment(556), "d2")).body, { duplicate: true });
  assert.equal(hg.emitted.length, 1);

  const lin = await fakeApi({ data: { commentCreate: { success: true, comment: { id: "c-own" } } } });
  t.after(lin.close);
  const l = await createConnector({ type: "linear", secret: "s", apiKey: "k", apiUrl: lin.url }, "/");
  const hl = harness();
  await l.start(hl.ctx);
  await l.post({ issueId: "i1", parentId: "c0" }, "@alice done");
  const lc = (id: string) => JSON.stringify({ type: "Comment", action: "create", data: { id, issueId: "i1", body: id === "c-early" ? "@alice done" : "@alice again" } });
  const ldeliver = (body: string, delivery: string) => hl.call(body, { "linear-delivery": delivery, "linear-signature": sign("s", body) });
  assert.deepEqual((await ldeliver(lc("c-own"), "x1")).body, { own: true });
  assert.deepEqual((await ldeliver(lc("c-early"), "x3")).body, { own: true }, "echo that beats the post response is dropped by body");
  assert.equal((await ldeliver(lc("c-other"), "x2")).status, 202);
  assert.deepEqual((await ldeliver(lc("c-other"), "x2")).body, { duplicate: true });
  assert.equal(hl.emitted.length, 1);
});

test("slack: mentions and DMs start, thread replies only follow up, bots and edits are ignored", () => {
  const mention = slackMessage({ type: "app_mention", user: "U1", channel: "C1", ts: "1.1", text: "<@UBOT> fix the build" }, "UBOT")!;
  assert.equal(mention.text, "fix the build");
  assert.equal(mention.thread, "C1:1.1");
  assert.deepEqual(mention.replyTo, { channel: "C1", thread_ts: "1.1" });
  assert.equal(mention.followUpOnly, undefined);

  const inThread = slackMessage({ type: "app_mention", user: "U1", channel: "C1", ts: "2.2", thread_ts: "1.1", text: "<@UBOT> more" }, "UBOT")!;
  assert.equal(inThread.thread, "C1:1.1");

  assert.equal(slackMessage({ type: "message", channel_type: "im", user: "U1", channel: "D1", ts: "3", text: "hi" }, "UBOT")?.thread, "D1:3");
  assert.equal(slackMessage({ type: "message", channel_type: "channel", user: "U1", channel: "C1", ts: "4", thread_ts: "1.1", text: "ok" }, "UBOT")?.followUpOnly, true);
  // The app_mention event already covers a mention inside a thread.
  assert.equal(slackMessage({ type: "message", channel_type: "channel", user: "U1", channel: "C1", ts: "4", thread_ts: "1.1", text: "<@UBOT> ok" }, "UBOT"), null);
  assert.equal(slackMessage({ type: "message", channel_type: "channel", user: "U1", channel: "C1", ts: "5", text: "chatter" }, "UBOT"), null);
  assert.equal(slackMessage({ type: "message", channel_type: "im", bot_id: "B1", user: "U1", channel: "D1", ts: "6", text: "x" }, "UBOT"), null);
  assert.equal(slackMessage({ type: "message", channel_type: "im", subtype: "message_changed", channel: "D1", ts: "7" }, "UBOT"), null);
  assert.equal(slackMessage({ type: "message", channel_type: "im", user: "UBOT", channel: "D1", ts: "8", text: "me" }, "UBOT"), null);
});

test("github: signature check, mention comments, bot labels, review requests, failed CI", async () => {
  const c = await createConnector({ type: "github", secret: "s3", token: "t", login: "rexbot", ciBot: "ci" }, "/");
  const h = harness(["alice", "ci"]);
  await c.start(h.ctx);
  const body = JSON.stringify({
    action: "created",
    repository: { full_name: "acme/web" },
    issue: { number: 7, title: "Broken" },
    comment: { body: "@alice please look", user: { login: "octo", type: "User" }, html_url: "https://gh/c1" },
  });
  assert.equal((await h.call(body, { "x-github-event": "issue_comment", "x-hub-signature-256": "sha256=bad" })).status, 401);
  assert.equal((await h.call(body, { "x-github-event": "issue_comment" })).status, 401);
  const ok = await h.call(body, { "x-github-event": "issue_comment", "x-hub-signature-256": `sha256=${sign("s3", body)}` });
  assert.deepEqual(ok, { status: 202, body: {} });
  assert.deepEqual(h.emitted[0].replyTo, { repo: "acme/web", number: "7" });
  assert.equal(h.emitted[0].thread, "acme/web#7");
  assert.equal(h.emitted[0].user.id, "octo");

  const o = { login: "rexbot", ciBot: "ci", bots: ["alice", "ci"] };
  const comment = (text: string, user = { login: "octo", type: "User" }) =>
    githubMessage("issue_comment", { action: "created", repository: { full_name: "a/b" }, issue: { number: 1 }, comment: { body: text, user } }, o);
  assert.ok(comment("@rexbot hi"));
  assert.equal(comment("no mention")?.followUpOnly, true, "unmentioned comments only follow up");
  assert.equal(comment("@alice hi")?.followUpOnly, undefined);
  assert.equal(comment("email alice@x.com")?.followUpOnly, true);
  assert.equal(comment("@alice hi", { login: "rexbot", type: "User" }), null, "own comments ignored");
  assert.equal(comment("@alice hi", { login: "dependabot", type: "Bot" }), null);

  const labeled = githubMessage("issues", { action: "labeled", repository: { full_name: "a/b" }, issue: { number: 2, title: "T", body: "B", labels: [] }, label: { name: "bot:alice" }, sender: { login: "o" } }, o)!;
  assert.deepEqual(labeled.labels, ["bot:alice"]);
  assert.equal(labeled.text, "T\n\nB");
  assert.equal(githubMessage("issues", { action: "labeled", repository: { full_name: "a/b" }, issue: { number: 2 }, label: { name: "bug" } }, o), null);
  const opened = { action: "opened", repository: { full_name: "a/b" }, issue: { number: 2, labels: [{ name: "bot:alice" }] }, sender: { login: "o" } };
  assert.equal(githubMessage("issues", opened, o), null, "the labeled delivery that follows starts the job, once");

  const review = githubMessage("pull_request", { action: "review_requested", repository: { full_name: "a/b" }, pull_request: { number: 3, title: "Feat" }, requested_reviewer: { login: "RexBot" }, sender: { login: "o" } }, o)!;
  assert.match(review.text, /^Review pull request a\/b#3/);
  assert.equal(githubMessage("pull_request", { action: "review_requested", pull_request: { number: 3 }, requested_reviewer: { login: "someone" } }, o), null);

  const run = (conclusion: string, head = "a/b") =>
    githubMessage("workflow_run", { action: "completed", repository: { full_name: "a/b" }, workflow_run: { id: 9, name: "CI", conclusion, head_branch: "main", head_sha: "abcdef123", head_repository: { full_name: head }, pull_requests: [{ number: 4 }] } }, o);
  const failed = run("failure")!;
  assert.equal(failed.bot, "ci");
  assert.equal(failed.trusted, true);
  assert.equal(run("failure", "evil/b")!.trusted, false, "fork runs go through the allow list");
  assert.deepEqual(failed.replyTo, { repo: "a/b", number: "4" });
  assert.equal(run("success"), null);
  assert.equal(githubMessage("workflow_run", { action: "completed", workflow_run: { conclusion: "failure" } }, { bots: [] }), null, "no ciBot, no CI jobs");
});

test("linear: signature and freshness, mention comments thread under the comment, only newly added bot labels", async () => {
  const c = await createConnector({ type: "linear", secret: "lin", apiKey: "k" }, "/");
  const h = harness();
  await c.start(h.ctx);
  const payload = (ts: number) => JSON.stringify({ type: "Comment", action: "create", webhookTimestamp: ts, actor: { id: "u1", name: "Ann" }, data: { id: "c1", issueId: "i1", body: "@alice do it" } });
  const fresh = payload(Date.now());
  assert.equal((await h.call(fresh, { "linear-signature": "00" })).status, 401);
  const stale = payload(Date.now() - 10 * 60_000);
  assert.equal((await h.call(stale, { "linear-signature": sign("lin", stale) })).status, 401);
  assert.equal((await h.call(fresh, { "linear-signature": sign("lin", fresh) })).status, 202);
  assert.deepEqual(h.emitted[0].replyTo, { issueId: "i1", parentId: "c1" });
  assert.equal(h.emitted[0].user.name, "Ann");

  const issue = (action: string, labels: { id: string; name: string }[], before?: string[]) =>
    linearMessage({ type: "Issue", action, data: { id: "i2", identifier: "ENG-2", title: "T", labels }, ...(before ? { updatedFrom: { labelIds: before } } : {}) }, ["alice"]);
  assert.deepEqual(issue("create", [{ id: "l1", name: "bot:alice" }])?.labels, ["bot:alice"]);
  assert.deepEqual(issue("update", [{ id: "l1", name: "bot:alice" }], [])?.labels, ["bot:alice"]);
  assert.equal(issue("update", [{ id: "l1", name: "bot:alice" }], ["l1"]), null, "label already present");
  assert.equal(issue("update", [{ id: "l1", name: "bot:alice" }]), null, "update without label change");
  assert.equal(linearMessage({ type: "Comment", action: "create", data: { body: "no mention", issueId: "i" } }, ["alice"])?.followUpOnly, true);
});

test("webhook: bearer token, defaults, callback replies", async () => {
  const c = await createConnector({ type: "webhook", token: "tok" }, "/");
  const h = harness();
  await c.start(h.ctx);
  assert.equal((await h.call("{}", { authorization: "Bearer nope" })).status, 401);
  assert.equal((await h.call("not json", { authorization: "Bearer tok" })).status, 400);
  assert.equal((await h.call("{}", { authorization: "Bearer tok" })).status, 400);
  const r = await h.call(JSON.stringify({ text: "go", bot: "alice", thread: "T", callbackUrl: "http://cb" }), { authorization: "Bearer tok" });
  assert.deepEqual(r, { status: 202, body: { thread: "T", job: "job-1" } });
  assert.deepEqual(h.emitted[0], { text: "go", thread: "T", bot: "alice", user: { id: "webhook", name: undefined }, title: undefined, url: undefined, labels: undefined, replyTo: { url: "http://cb", thread: "T" }, trusted: true });
});

test("connector registry rejects unknown types and missing settings, loads module connectors", async () => {
  await assert.rejects(createConnector({ type: "nope" }, "/"), /unknown connector type "nope"/);
  await assert.rejects(createConnector({ type: "slack", appToken: "x" }, "/"), /needs "botToken"/);
  const dir = mkdtempSync(join(tmpdir(), "rexbot-mod-"));
  writeFileSync(join(dir, "custom.ts"), `export default (config) => ({ async start(ctx) { await ctx.emit({ text: config.greeting, thread: "m", user: { id: "x" }, replyTo: null }); }, async post() {} });\n`);
  const c = await createConnector({ type: "module", path: "./custom.ts", greeting: "hello" }, dir);
  const h = harness();
  await c.start(h.ctx);
  assert.equal(h.emitted[0].text, "hello");
});

test("exec: start line, inbound messages, post confirmation and errors, restart after exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rexbot-exec-"));
  const script = join(dir, "conn.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "start") { out({ type: "log", message: "started " + m.name + " " + m.config.k + " " + m.bots.join(",") }); out({ type: "message", text: "@alice hi", thread: "x1", user: { id: "u" }, replyTo: { to: "u" } }); }
  if (m.type === "post" && m.text === "fail") out({ type: "posted", id: m.id, error: "nope" });
  else if (m.type === "post" && m.text === "exit") process.exit(1);
  else if (m.type === "post") out({ type: "posted", id: m.id });
});
`,
  );
  chmodSync(script, 0o755);
  const c = await createConnector({ type: "exec", command: ["./conn.mjs"], config: { k: "v" } }, dir);
  const h = harness();
  await c.start(h.ctx);
  // Waits on a real child process's output; there is no event to await on the connector side.
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(f());
  };
  await until(() => h.emitted.length === 1);
  assert.deepEqual(h.logs[0], ["started c v alice"]);
  assert.deepEqual(h.emitted[0].replyTo, { to: "u" });
  await c.post({ to: "u" }, "hello");
  await assert.rejects(c.post({}, "fail"), /nope/);
  await assert.rejects(c.post({}, "exit"), /exited/);
  await until(() => h.emitted.length === 2);
  await c.post({}, "after restart");
  await c.stop!();
});
