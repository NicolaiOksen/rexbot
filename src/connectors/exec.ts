import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Address, Connector, ConnectorConfig, ConnectorContext } from "../types.ts";
import { obj, str } from "./util.ts";

const POST_TIMEOUT_MS = 30_000;

/**
 * Any program speaking JSON lines: rexbot writes `start` and `post` lines to its stdin, it writes
 * `message`, `posted` and `log` lines to stdout. Restarted with backoff when it exits.
 */
export default function exec(config: ConnectorConfig, baseDir: string): Connector {
  const command = config.command;
  if (!Array.isArray(command) || !command.length || !command.every((c) => typeof c === "string")) {
    throw new Error('exec connector needs "command": an argv array');
  }
  const [bin, ...args] = command as string[];
  const program = bin.startsWith(".") ? resolve(baseDir, bin) : bin;
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  let child: ChildProcess | undefined;
  let stopped = false;
  let seq = 0;

  const run = async (ctx: ConnectorContext): Promise<void> => {
    let backoff = 1000;
    while (!stopped) {
      const started = Date.now();
      const exited = Promise.withResolvers<void>();
      child = spawn(program, args, { cwd: baseDir, stdio: ["pipe", "pipe", "inherit"] });
      child.on("error", (e) => {
        ctx.log("exec:", e.message);
        exited.resolve();
      });
      child.on("exit", () => exited.resolve());
      child.stdin?.on("error", () => {});
      createInterface({ input: child.stdout! }).on("line", (line) => {
        let m: Record<string, unknown>;
        try {
          m = obj(JSON.parse(line));
        } catch {
          return ctx.log("exec: not JSON:", line.slice(0, 200));
        }
        if (m.type === "log") ctx.log(str(m.message));
        else if (m.type === "posted") {
          const p = pending.get(str(m.id));
          pending.delete(str(m.id));
          if (m.error) p?.reject(new Error(str(m.error) || "post failed"));
          else p?.resolve();
        } else if (m.type === "message" && str(m.text) && str(m.thread)) {
          const user = obj(m.user);
          void ctx
            .emit({
              text: str(m.text),
              thread: str(m.thread),
              user: { id: str(user.id) || "unknown", name: str(user.name) || undefined },
              replyTo: m.replyTo && typeof m.replyTo === "object" ? (m.replyTo as Address) : null,
              bot: str(m.bot) || undefined,
              labels: Array.isArray(m.labels) ? m.labels.map(str) : undefined,
              title: str(m.title) || undefined,
              url: str(m.url) || undefined,
              followUpOnly: m.followUpOnly === true || undefined,
            })
            .catch((e) => ctx.log("emit:", e));
        }
      });
      child.stdin?.write(`${JSON.stringify({ type: "start", name: ctx.name, config: config.config ?? {}, bots: ctx.bots() })}\n`);
      await exited.promise;
      for (const p of pending.values()) p.reject(new Error("connector program exited"));
      pending.clear();
      if (stopped) return;
      if (Date.now() - started > 60_000) backoff = 1000;
      ctx.log(`exec: program exited, restarting in ${backoff / 1000}s`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  };

  return {
    async start(ctx) {
      void run(ctx);
    },
    post(address, text) {
      const { promise, resolve: ok, reject } = Promise.withResolvers<void>();
      if (!child?.stdin?.writable) {
        reject(new Error("connector program is not running"));
        return promise;
      }
      const id = String(++seq);
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error("connector program did not confirm the post"));
      }, POST_TIMEOUT_MS);
      pending.set(id, {
        resolve: () => (clearTimeout(t), ok()),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      child.stdin.write(`${JSON.stringify({ type: "post", id, address, text })}\n`);
      return promise;
    },
    async stop() {
      stopped = true;
      child?.kill();
    },
  };
}
