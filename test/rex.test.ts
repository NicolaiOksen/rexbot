import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEvent, RexCli } from "../src/rex.ts";

test("parseEvent unwraps block events and closes, ignores the rest", () => {
  const wrap = (type: string, payload: object) => JSON.stringify({ type: "session_event", payload: { event: { type, payload } } });
  assert.deepEqual(parseEvent(wrap("block_event", { block_id: "b1", name: "child_exited", payload: { exit_code: 2 } })), {
    block: "b1",
    name: "child_exited",
    payload: { exit_code: 2 },
  });
  assert.equal(parseEvent(wrap("block_closed", { block_id: "b2" }))?.name, "closed");
  assert.equal(parseEvent(wrap("window_added", { block_id: "b3" })), null);
  assert.equal(parseEvent(JSON.stringify({ type: "hello" })), null);
  assert.equal(parseEvent("not json"), null);
});

test("RexCli.process: alive, exited with code, missing block, other errors", async () => {
  const bin = join(mkdtempSync(join(tmpdir(), "rexbot-rex-")), "rex");
  // argv: block call -s S -b BLOCK process
  writeFileSync(
    bin,
    `#!/bin/sh
case "$6" in
  alive) echo '{"child":{"pid":1},"last_exit":null}' ;;
  exited) echo '{"child":null,"last_exit":{"exit_code":3}}' ;;
  gone) echo 'block b9 not found' >&2; exit 1 ;;
  *) echo 'connection refused' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const rex = new RexCli(bin);
  assert.deepEqual(await rex.process("s", "alive"), { alive: true, exitCode: null });
  assert.deepEqual(await rex.process("s", "exited"), { alive: false, exitCode: 3 });
  assert.equal(await rex.process("s", "gone"), null);
  await assert.rejects(rex.process("s", "down"), /connection refused/);
});

test("RexCli.events retries a rex binary that cannot be spawned instead of crashing", async () => {
  const stream = new RexCli(join(tmpdir(), "rexbot-no-such-rex")).events("s", () => {});
  // Real time: the spawn failure and its 500 ms retry come from the OS; an unhandled `error` would crash the runner here.
  await sleep(700);
  stream.stop();
});

function fakeRex(sessions: string) {
  const dir = mkdtempSync(join(tmpdir(), "rexbot-rex-"));
  const bin = join(dir, "rex");
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/argv.$1"
case "$1" in
  ls) echo '${sessions}' ;;
  new) echo '{"session_id":"s9","initial_windows":[{"window_id":"w1","block_ids":["b1"]}]}' ;;
  *) echo '{"window_id":"w2","block_ids":["b2"]}' ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const argv = (cmd: string) => readFileSync(join(dir, `argv.${cmd}`), "utf8").trimEnd().split("\n");
  return { rex: new RexCli(bin), argv };
}
const job = { sessionLabel: "rexbot:a", label: "job", cwd: "/tmp", env: { A: "1", B: "x y" }, argv: ["agent", "--flag"] };

test("RexCli.newWindow passes the environment as an `env K=V` command prefix, not an --env flag", async () => {
  const { rex, argv } = fakeRex('{"sessions":[{"session_id":"s1","label":"rexbot:a"}]}');
  assert.deepEqual(await rex.newWindow(job), { session: "s1", window: "w2", block: "b2" });
  const a = argv("window");
  assert.ok(!a.includes("--env"));
  assert.deepEqual(a.slice(a.indexOf("--") + 1), ["env", "A=1", "B=x y", "agent", "--flag"]);
});

test("RexCli.newWindow creates a missing session around the job, with no extra shell window", async () => {
  const { rex, argv } = fakeRex('{"sessions":[]}');
  assert.deepEqual(await rex.newWindow(job), { session: "s9", window: "w1", block: "b1" });
  const a = argv("new");
  assert.deepEqual(a.slice(a.indexOf("--") + 1), ["env", "A=1", "B=x y", "agent", "--flag"]);
  assert.equal(a[a.indexOf("--window") + 1], "job");
  assert.ok(a.includes("--keep-open"));
});
