import type { NewWindow, Rex, RexBlockEvent, RexProcess, RexWindow } from "../src/rex.ts";

/** In-memory Rex: records windows and input, and lets tests emit block events. */
export class FakeRex implements Rex {
  windows: (NewWindow & RexWindow)[] = [];
  sent: { block: string; text: string }[] = [];
  closed: string[] = [];
  selected: string[] = [];
  procs = new Map<string, RexProcess | null>();
  screen = new Map<string, string>();
  listeners = new Map<string, (e: RexBlockEvent) => void>();
  /** The hub's awaitable event handler, so tests settle on the handler itself rather than a delay. */
  handler?: (e: RexBlockEvent) => Promise<void>;

  async ensureSession(label: string): Promise<string> {
    return `s-${label}`;
  }
  async newWindow(o: NewWindow): Promise<RexWindow> {
    const n = this.windows.length + 1;
    const w = { window: `w${n}`, block: `b${n}` };
    this.windows.push({ ...o, ...w });
    this.procs.set(w.block, { alive: true, exitCode: null });
    return w;
  }
  async send(_session: string, block: string, text: string): Promise<void> {
    this.sent.push({ block, text });
  }
  async capture(_session: string, block: string): Promise<string> {
    return this.screen.get(block) ?? "";
  }
  async process(_session: string, block: string): Promise<RexProcess | null> {
    return this.procs.get(block) ?? null;
  }
  async closeWindow(_session: string, window: string): Promise<void> {
    this.closed.push(window);
  }
  async select(_session: string, window: string): Promise<void> {
    this.selected.push(window);
  }
  events(session: string, onEvent: (e: RexBlockEvent) => void) {
    this.listeners.set(session, onEvent);
    return { stop: () => void this.listeners.delete(session) };
  }

  /** Deliver an event to a watched session and wait for the hub to handle it. */
  async emit(block: string, name: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.listeners.size) throw new Error("no session is being watched");
    await this.handler!({ block, name, payload });
  }
  status(block: string, state: string, msg = "") {
    return this.emit(block, "program_status_changed", { id: "", record: { state, msg } });
  }
  exit(block: string, code: number) {
    this.procs.set(block, { alive: false, exitCode: code });
    return this.emit(block, "child_exited", { exit_code: code });
  }
}
