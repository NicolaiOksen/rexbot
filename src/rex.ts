import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { type Obj, obj, str } from "./connectors/util.ts";

export interface RexWindow {
  session: string;
  window: string;
  block: string;
}

export interface RexProcess {
  /** The block's program is still running. */
  alive: boolean;
  exitCode: number | null;
}

/** A block event from `rex events`, unwrapped. `closed` stands for the session's `block_closed`. */
export interface RexBlockEvent {
  block: string;
  name: string;
  payload: Record<string, unknown>;
}

export interface RexEventStream {
  stop(): void;
}

export interface NewWindow {
  sessionLabel: string;
  label: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
}

/** The subset of Rex that rexbot drives. `RexCli` implements it with the `rex` command. */
export interface Rex {
  /** Open a job window in the session labelled `sessionLabel`; a missing session is created around this window, so it has no blank shell tab. */
  newWindow(opts: NewWindow): Promise<RexWindow>;
  /** Type text into a terminal and press Return. */
  send(session: string, block: string, text: string): Promise<void>;
  capture(session: string, block: string): Promise<string>;
  /** null when the block no longer exists. */
  process(session: string, block: string): Promise<RexProcess | null>;
  closeWindow(session: string, window: string): Promise<void>;
  select(session: string, window: string, client?: string): Promise<void>;
  events(session: string, onEvent: (e: RexBlockEvent) => void): RexEventStream;
}

export class RexCli implements Rex {
  bin: string;
  constructor(bin = process.env.REXBOT_REX_BIN || "rex") {
    this.bin = bin;
  }

  run(args: string[], input?: string): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const child = execFile(this.bin, args, { maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`rex ${args.slice(0, 2).join(" ")}: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin!.end(input);
    return promise;
  }

  async json(args: string[]): Promise<Obj> {
    const dash = args.indexOf("--");
    const flagged = dash < 0 ? [...args, "--json"] : [...args.slice(0, dash), "--json", ...args.slice(dash)];
    return obj(JSON.parse(await this.run(flagged)));
  }

  async newWindow(o: NewWindow): Promise<RexWindow> {
    // `rex window new` has no --env flag (Rex 2275), so the environment travels as an `env K=V` prefix.
    const env = Object.entries(o.env).map(([k, v]) => `${k}=${v}`);
    const command = ["--", "env", ...env, ...o.argv];
    const sessions = (await this.json(["ls"])).sessions;
    const found = Array.isArray(sessions) ? sessions.map(obj).find((s) => s.label === o.sessionLabel) : undefined;
    if (!found) {
      // `rex new` always opens a first window: make it the job's, not a shell.
      const r = await this.json(["new", o.sessionLabel, "-c", o.cwd, "--window", o.label, "--keep-open", ...command]);
      const first = obj(Array.isArray(r.initial_windows) ? r.initial_windows[0] : undefined);
      const blocks = Array.isArray(first.block_ids) ? first.block_ids : [];
      return { session: str(r.session_id), window: str(first.window_id), block: str(blocks[0]) };
    }
    const session = str(found.session_id);
    const r = await this.json(["window", "new", o.label, "-s", session, "-c", o.cwd, "--keep-open", "--focus=false", ...command]);
    const blocks = Array.isArray(r.block_ids) ? r.block_ids : [];
    return { session, window: str(r.window_id), block: str(blocks[0]) };
  }

  async send(session: string, block: string, text: string): Promise<void> {
    await this.run(["send", "-s", session, "-b", block], text);
    // Agents treat a large paste as one input; let it land before pressing Return.
    await sleep(150);
    await this.run(["send-key", "-s", session, "-b", block, "enter"]);
  }

  capture(session: string, block: string): Promise<string> {
    return this.run(["capture", "-s", session, "-b", block, "--trim", "--unwrap"]);
  }

  async process(session: string, block: string): Promise<RexProcess | null> {
    let p: Obj;
    try {
      p = obj(JSON.parse(await this.run(["block", "call", "-s", session, "-b", block, "process"])));
    } catch (e) {
      if (/not found/.test((e as Error).message)) return null;
      throw e;
    }
    const lastExit = p.last_exit == null ? null : obj(p.last_exit);
    const code = lastExit?.exit_code;
    return { alive: lastExit === null && p.child != null, exitCode: typeof code === "number" ? code : null };
  }

  async closeWindow(session: string, window: string): Promise<void> {
    await this.run(["window", "close", "-s", session, window]);
  }

  async select(session: string, window: string, client?: string): Promise<void> {
    await this.run([...(client ? ["-C", client] : []), "do", "session.select", `session_id=${session}`, `window_id=${window}`]);
  }

  events(session: string, onEvent: (e: RexBlockEvent) => void): RexEventStream {
    let stopped = false;
    let child: ChildProcess | undefined;
    let backoff = 500;
    const start = () => {
      if (stopped) return;
      child = spawn(this.bin, ["events", "-s", session, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
      createInterface({ input: child.stdout! }).on("line", (line) => {
        backoff = 500;
        const e = parseEvent(line);
        if (e) onEvent(e);
      });
      let restarting = false;
      const restart = () => {
        if (stopped || restarting) return;
        restarting = true;
        setTimeout(start, backoff);
        backoff = Math.min(backoff * 2, 30_000);
      };
      // A failed spawn emits `error` (and maybe `exit`); unhandled, it would crash the daemon.
      child.on("error", restart);
      child.on("exit", restart);
    };
    start();
    return {
      stop() {
        stopped = true;
        child?.kill();
      },
    };
  }
}

/** Unwrap one `rex events --json` line into a block event, or null for anything else. */
export function parseEvent(line: string): RexBlockEvent | null {
  let ev: Obj;
  try {
    ev = obj(JSON.parse(line));
  } catch {
    return null;
  }
  if (ev.type !== "session_event") return null;
  const inner = obj(obj(ev.payload).event);
  const p = obj(inner.payload);
  if (inner.type === "block_event") return { block: str(p.block_id), name: str(p.name), payload: obj(p.payload) };
  if (inner.type === "block_closed") return { block: str(p.block_id), name: "closed", payload: p };
  return null;
}
