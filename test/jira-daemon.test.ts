import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { REXBOT_BIN, serve } from "../src/server.ts";
import { FakeRex } from "./fake-rex.ts";
import { tempHome } from "./helpers.ts";

const run = promisify(execFile);

test("Jira rejects unknown bots and non-source scheduled reports before listening", async () => {
  const jira = {
    type: "jira", site: "https://example.atlassian.net", email: "bot@example.com", apiToken: "test-token",
    secret: "test-secret", bot: "alice", accountId: "robot", projects: ["ENG"],
  };
  const options = { config: { connectors: { jira } } };
  const start = (bots: Record<string, object>) => serve(tempHome(bots, options), { rex: new FakeRex(), port: 0 });
  await assert.rejects(start({ bob: {} }), /unknown bot "alice"/);
  const report = { name: "test", schedule: "* * * * *", prompt: "report", reportTo: { connector: "jira", address: { issueId: "102" } } };
  await assert.rejects(start({ alice: { automations: [report] } }), /scheduled report target/);
});

test("Jira assignment → job CLI → source-only changes and a conversation on the issue", { timeout: 15000 }, async (t) => {
  const writes: { path: string; body: unknown }[] = [];
  const ack = Promise.withResolvers<void>();
  const issue = { id: "101", key: "ENG-1", fields: { project: { key: "ENG" }, assignee: { accountId: "robot" }, summary: "Fix login" } };
  const jira = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      if (path.endsWith("/transitions")) return res.end(JSON.stringify({ transitions: [{ id: "31", name: "Start" }] }));
      const other = { ...issue, id: "102", key: "ENG-2" };
      return res.end(JSON.stringify(path.endsWith("/ENG-2") ? other : issue));
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    writes.push({ path, body: JSON.parse(body) });
    if (path.endsWith("/comment")) {
      res.writeHead(201).end(JSON.stringify({ id: String(writes.length) }));
      ack.resolve();
    } else res.writeHead(204).end();
  });
  jira.listen(0, "127.0.0.1");
  await once(jira, "listening");
  t.after(() => { jira.close(); });
  const config = {
    type: "jira", site: `http://127.0.0.1:${(jira.address() as AddressInfo).port}`, email: "bot@example.com", apiToken: "test-token",
    secret: "test-secret", bot: "alice", accountId: "robot", allow: ["jira:human"], projects: ["ENG"], editFields: ["summary"], transitions: ["31"],
  };
  const home = tempHome({ alice: { postTo: ["jira"] }, bob: {} }, { config: { connectors: { jira: config } } });
  const rex = new FakeRex();
  const d = await serve(home, { rex, port: 0, log: () => {} });
  t.after(() => d.stop());
  const cli = (id: string, ...args: string[]) => run(REXBOT_BIN, args, { env: { ...process.env, REXBOT_HOME: home, REXBOT_URL: d.url, REXBOT_JOB: id } });
  const user = { accountId: "human", displayName: "Sam" };
  const send = async (event: object) => {
    const body = JSON.stringify({ issue, user, timestamp: Date.now(), ...event });
    const signature = createHmac("sha256", config.secret).update(body).digest("hex");
    const res = await fetch(`${d.url}/hooks/jira`, { method: "POST", body, headers: { "x-hub-signature": `sha256=${signature}` } });
    assert.ok(res.ok, await res.text());
  };
  const assigned = { webhookEvent: "jira:issue_updated", changelog: { id: "54", items: [{ field: "assignee", fieldId: "assignee", from: null, to: "robot" }] } };
  await send({ ...assigned, user: { accountId: "outsider" }, changelog: { ...assigned.changelog, id: "53" } });
  assert.equal(d.hub.store.list().length, 0);
  assert.equal(writes.length, 0);
  await send(assigned);
  await ack.promise;
  const job = d.hub.store.forThread("jira", `${config.site}#101`)!;
  assert.equal(job.bot, "alice");
  const prompt = readFileSync(join(home, "jobs", job.id, "prompt.md"), "utf8");
  assert.match(prompt, /rexbot jira get/);
  assert.doesNotMatch(prompt, /test-token|test-secret/);
  const command = (...args: string[]) => cli(job.id, ...args);
  assert.match((await command("jira", "get")).stdout, /ENG-1/);
  assert.match((await command("jira", "get", "ENG-2", "--connector", "jira")).stdout, /ENG-2/);
  assert.match((await command("jira", "transitions")).stdout, /31/);
  await command("jira", "edit", '{"summary":"Fixed login"}');
  await command("jira", "transition", "31");
  await command("reply", "Testing login");
  assert.deepEqual(writes.slice(-3).map((w) => w.path), ["/rest/api/3/issue/101", "/rest/api/3/issue/101/transitions", "/rest/api/3/issue/101/comment"]);
  assert.deepEqual(writes.at(-3)!.body, { fields: { summary: "Fixed login" } });
  assert.match(JSON.stringify(writes.at(-1)!.body), /Testing login/);

  assert.deepEqual(job.events.filter((e) => e.kind === "jira").map((e) => e.text), ["jira issue 101: edit summary", "jira issue 101: transition 31"]);
  const before = writes.length;
  const callback = (token: string, body: object) => fetch(`${d.url}/api/jobs/${job.id}/jira`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const edit = { action: "edit", fields: { summary: "No" } };
  assert.equal((await callback("wrong", edit)).status, 401);
  assert.ok(!(await callback(d.hub.store.token(job.id), { ...edit, key: "ENG-2" })).ok);
  await assert.rejects(command("post", "--connector", "jira", "--address", '{"issueId":"102"}', "No"), /originating Jira issue/);
  for (const bot of ["alice", "bob"]) {
    const other = await d.hub.handle({ bot, connector: "cli", user: { id: "op" }, thread: bot, text: "hello", replyTo: null, trusted: true });
    if (bot === "alice") assert.match((await cli(other!.id, "jira", "get", "ENG-2")).stdout, /ENG-2/);
    else await assert.rejects(cli(other!.id, "jira", "get", "ENG-2"), /not allowed/);
    await assert.rejects(cli(other!.id, "jira", "transition", "31"), /originating Jira issue|not allowed/);
  }
  assert.equal(writes.length, before);
  const ask = await d.hub.ask(job, "Deploy?");
  await send({ webhookEvent: "comment_created", comment: { id: "400", author: user, body: "Not yet" } });
  assert.equal(await d.hub.answer(job, ask, 1000), "Not yet");
  await command("done", "Fixed");
  assert.match(JSON.stringify(writes.at(-1)!.body), /Fixed/);
  assert.equal((await callback(d.hub.store.token(job.id), edit)).status, 409);
});
