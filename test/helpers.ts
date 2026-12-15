import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBots } from "../src/config.ts";
import { Hub } from "../src/hub.ts";
import { JobStore } from "../src/jobs.ts";
import type { Address, Connector, ConnectorConfig, Inbound } from "../src/types.ts";
import { FakeRex } from "./fake-rex.ts";

export class RecordingConnector implements Connector {
  posts: { address: Address; text: string }[] = [];
  async start() {}
  async post(address: Address, text: string) {
    this.posts.push({ address, text });
  }
  texts(): string[] {
    return this.posts.map((p) => p.text);
  }
}

export function tempHome(bots: Record<string, object> = { alice: {} }, extra: { config?: object } = {}): string {
  const home = mkdtempSync(join(tmpdir(), "rexbot-test-"));
  for (const [name, cfg] of Object.entries(bots)) {
    mkdirSync(join(home, "bots", name), { recursive: true });
    writeFileSync(join(home, "bots", name, "bot.json"), JSON.stringify({ agent: { command: ["agent", "{promptFile}"] }, ...cfg }));
    writeFileSync(join(home, "bots", name, "SOUL.md"), `I am ${name}.`);
  }
  writeFileSync(join(home, "admin.token"), "admin-secret");
  if (extra.config) writeFileSync(join(home, "config.json"), JSON.stringify(extra.config));
  return home;
}

export function makeHub(bots: Record<string, object> = { alice: {} }, connectorConfigs: Record<string, ConnectorConfig> = { chat: { type: "test" } }) {
  const home = tempHome(bots);
  const rex = new FakeRex();
  const chat = new RecordingConnector();
  const hub = new Hub({
    home,
    bots: loadBots(home),
    rex,
    store: new JobStore(home),
    connectors: new Map([["chat", chat]]),
    connectorConfigs,
    rexbotBin: "/bin/rexbot",
    url: "http://127.0.0.1:1",
    log: () => {},
  });
  rex.handler = (e) => hub.onRexEvent(e);
  return { home, rex, chat, hub };
}

export function msg(text: string, over: Partial<Inbound> = {}): Inbound {
  return { connector: "chat", text, thread: "t1", user: { id: "u1" }, replyTo: { room: "r1" }, trusted: true, ...over };
}
