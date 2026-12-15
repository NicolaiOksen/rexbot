// Live check with the real `claude` preset: the prompt arrives, callbacks run without a permission
// prompt, and a thread follow-up typed into the running session reaches Claude. Uses the model (costs tokens).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "../../src/server.ts";
import type { Job } from "../../src/jobs.ts";

const bot = `claude${process.pid}`;
const home = mkdtempSync(join(tmpdir(), "rexbot-claude-"));
const workdir = join(home, "work");
mkdirSync(workdir);
mkdirSync(join(home, "bots", bot), { recursive: true });
writeFileSync(join(home, "bots", bot, "bot.json"), JSON.stringify({ agent: { preset: "claude", args: ["--model", "haiku"] }, workdir }));
writeFileSync(join(home, "admin.token"), "e2e-admin");
writeFileSync(join(home, "config.json"), JSON.stringify({ http: { port: 0 }, connectors: { hook: { type: "webhook", token: "e2e-hook" } } }));

const received: string[] = [];
const waiters: { re: RegExp; resolve: () => void }[] = [];
const cb = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { text } = JSON.parse(body) as { text: string };
    received.push(text);
    console.log(`  [post] ${text.split("\n")[0]}`);
    for (const w of waiters.splice(0)) (w.re.test(text) ? w.resolve() : waiters.push(w));
    res.end("{}");
  });
});
cb.listen(0, "127.0.0.1");
await once(cb, "listening");
const callbackUrl = `http://127.0.0.1:${(cb.address() as AddressInfo).port}/`;

const d = await serve(home, { log: (...a) => console.log("  daemon:", ...a) });
const hook = (text: string) =>
  fetch(`${d.url}/hooks/hook`, { method: "POST", headers: { authorization: "Bearer e2e-hook" }, body: JSON.stringify({ text, thread: "T", bot, callbackUrl }) }).then((r) => r.json() as Promise<{ job: string | null }>);

let job: Job | undefined;
const screen = () => (job?.rex ? d.hub.o.rex.capture(job.rex.session, job.rex.block).catch(() => "(no screen)") : Promise.resolve("(no job)"));
async function posted(re: RegExp, ms = 180_000): Promise<void> {
  if (received.some((t) => re.test(t))) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const t = setTimeout(async () => reject(new Error(`timed out waiting for ${re}; posts ${JSON.stringify(received)}\n--- screen ---\n${await screen()}`)), ms);
  waiters.push({ re, resolve: () => (clearTimeout(t), resolve()) });
  return promise;
}

let failed = false;
try {
  const a = await hook("Use `rexbot reply` to post exactly the text PONG-ONE. Then stop and wait for my next message; do not call rexbot done yet.");
  job = d.hub.store.jobs.get(a.job!) as Job;
  await posted(/^On it\./);
  // A new folder gets Claude's trust dialog (it is a menu, so a person steps in at the Rex window).
  const pong = posted(/PONG-ONE/, 300_000);
  const trust = posted(/^Needs you: trust this folder/).then(() => "trust", () => "");
  if ((await Promise.race([pong.then(() => "replied"), trust])) === "trust") {
    console.log("stepping in at the Rex window to trust the folder");
    // Keys sent while the menu is still mounting, or in one burst, are dropped.
    const key = async (k: string) => {
      await new Promise((r) => setTimeout(r, 1500));
      execFileSync(process.env.REXBOT_REX_BIN || "rex", ["send-key", "-s", job!.rex!.session, "-b", job!.rex!.block, k]);
    };
    await key("down");
    await key("enter");
  }
  await pong;
  console.log("claude got the prompt and replied without a permission prompt");
  // Let Claude settle back to its input box before typing the follow-up.
  for (let i = 0; i < 60 && job.state === "running"; i++) await new Promise((r) => setTimeout(r, 1000));
  await hook("Now use `rexbot done` with the summary PONG-TWO.");
  await posted(/PONG-TWO/);
  for (let i = 0; i < 20 && job.state !== "done"; i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal(job.state, "done");
  console.log("e2e claude: ok");
} catch (e) {
  failed = true;
  console.error("e2e claude: FAILED", e);
} finally {
  await d.stop();
  cb.close();
  try {
    execFileSync(process.env.REXBOT_REX_BIN || "rex", ["kill", `rexbot:${bot}`], { stdio: "ignore" });
  } catch {}
  process.exitCode = failed ? 1 : 0;
}
