import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
