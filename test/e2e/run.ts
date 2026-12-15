// End-to-end check against the local Rex server: real windows, real agent processes, real callbacks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "../../src/server.ts";
import type { Job } from "../../src/jobs.ts";

const bot = `e2e${process.pid}`;
const home = mkdtempSync(join(tmpdir(), "rexbot-e2e-"));

// A scripted agent with three behaviors; it finds `rexbot` on the PATH the daemon gives jobs.
const scripted = join(home, "scripted.sh");
writeFileSync(
  scripted,
  `#!/bin/sh
set -e
case "$(grep -o 'MODE=[a-z]*' "$1" | head -1 | cut -d= -f2)" in
  callbacks)
    rexbot reply "hello from $REXBOT_JOB"
    answer=$(rexbot ask "Pick one" --option red --option blue)
    rexbot done "picked $answer"
    ;;
  interactive)
    printf 'waiting for input\\n'
    read line
    rexbot reply "you said: $line"
    ;;
  silent)
    echo "silent output line"
    exit 4
    ;;
esac
`,
);
chmodSync(scripted, 0o755);
mkdirSync(join(home, "bots", bot), { recursive: true });
// `MODE=<name>` in the request picks the script's behavior.
writeFileSync(join(home, "bots", bot, "bot.json"), JSON.stringify({ agent: { command: [scripted, "{promptFile}"] } }));
writeFileSync(join(home, "admin.token"), "e2e-admin");
writeFileSync(join(home, "config.json"), JSON.stringify({ http: { port: 0 }, connectors: { hook: { type: "webhook", token: "e2e-hook" } } }));

const received: { thread: string; text: string }[] = [];
const waiters: { match: (p: { thread: string; text: string }) => boolean; resolve: () => void }[] = [];
const cb = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const p = JSON.parse(body);
    received.push(p);
    console.log(`  [${p.thread}] ${p.text.split("\n")[0]}`);
    for (const w of waiters.splice(0)) (w.match(p) ? w.resolve() : waiters.push(w));
    res.end("{}");
  });
});
cb.listen(0, "127.0.0.1");
await once(cb, "listening");
const callbackUrl = `http://127.0.0.1:${(cb.address() as AddressInfo).port}/`;

function postMatching(thread: string, re: RegExp, ms = 20_000): Promise<void> {
  if (received.some((p) => p.thread === thread && re.test(p.text))) return Promise.resolve();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const t = setTimeout(() => reject(new Error(`timed out waiting for ${re} on ${thread}; got ${JSON.stringify(received)}`)), ms);
  waiters.push({ match: (p) => p.thread === thread && re.test(p.text), resolve: () => (clearTimeout(t), resolve()) });
  return promise;
}

const d = await serve(home, { log: (...a) => console.log("  daemon:", ...a) });
const hook = (thread: string, text: string) =>
  fetch(`${d.url}/hooks/hook`, { method: "POST", headers: { authorization: "Bearer e2e-hook" }, body: JSON.stringify({ text, thread, bot, callbackUrl }) }).then((r) => r.json() as Promise<{ job: string | null }>);
const job = (id: string) => d.hub.store.jobs.get(id) as Job;

let failed = false;
try {
  console.log("callbacks: reply, ask/answer, done");
  const a = await hook("A", "MODE=callbacks run the round trip");
  assert.ok(a.job);
  await postMatching("A", /^On it\./);
  await postMatching("A", new RegExp(`^hello from ${a.job}$`));
  await postMatching("A", /^Question: Pick one\nOptions: red \/ blue/);
  assert.equal(job(a.job).state, "needs_you");
  await hook("A", "blue");
  await postMatching("A", /^picked blue$/);
  assert.equal(job(a.job).state, "done");

  console.log("interactive: a thread reply is typed into the running terminal");
  const b = await hook("B", "MODE=interactive wait for me");
  await postMatching("B", /^On it\./);
  const jb = job(b.job!);
  for (let i = 0; i < 50 && !(await d.hub.o.rex.capture(jb.rex!.session, jb.rex!.block)).includes("waiting for input"); i++) await new Promise((r) => setTimeout(r, 100));
  await hook("B", "ship it");
  await postMatching("B", /^you said: ship it$/);

  console.log("silent: exit without replies posts the terminal tail");
  const c = await hook("C", "MODE=silent fail quietly");
  await postMatching("C", /^Failed \(exit 4\)\. Last output:[\s\S]*silent output line/);
  assert.equal(job(c.job!).state, "failed");
  for (let i = 0; i < 50 && job(b.job!).state === "running"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(job(b.job!).state, "done", "interactive job finishes when its program exits");
  console.log("e2e: ok");
} catch (e) {
  failed = true;
  console.error("e2e: FAILED", e);
} finally {
  await d.stop();
  cb.close();
  try {
    execFileSync(process.env.REXBOT_REX_BIN || "rex", ["kill", `rexbot:${bot}`], { stdio: "ignore" });
  } catch {}
  process.exitCode = failed ? 1 : 0;
}
