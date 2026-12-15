import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { loadBots, loadConfig } from "./config.ts";
import { createConnector } from "./connectors/index.ts";
import { createApi } from "./http.ts";
import { Hub } from "./hub.ts";
import { JobStore } from "./jobs.ts";
import { type Rex, RexCli } from "./rex.ts";
import type { Connector, HttpHandler } from "./types.ts";

export const REXBOT_BIN = join(import.meta.dirname, "..", "bin", "rexbot");

export interface Daemon {
  hub: Hub;
  url: string;
  stop(): Promise<void>;
}

export function adminToken(home: string): string {
  const path = join(home, "admin.token");
  if (!existsSync(path)) throw new Error(`${path} is missing; run \`rexbot init\``);
  return readFileSync(path, "utf8").trim();
}

/** Start the daemon: connectors, HTTP API, Rex event watching and the automation scheduler. */
export async function serve(home: string, opts: { rex?: Rex; port?: number; log?: (...a: unknown[]) => void } = {}): Promise<Daemon> {
  const config = loadConfig(home);
  const bots = loadBots(home);
  const token = adminToken(home);
  const log = opts.log ?? ((...a: unknown[]) => console.error(new Date().toISOString(), ...a));

  const connectors = new Map<string, Connector>();
  for (const [name, c] of Object.entries(config.connectors)) connectors.set(name, await createConnector(c, home));

  const hooks = new Map<string, HttpHandler>();
  const host = config.http.host;
  const port = opts.port ?? config.http.port;
  // Agents call back on loopback even when the daemon listens on all interfaces.
  const agentHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const hub = new Hub({ home, bots, rex: opts.rex ?? new RexCli(), store: new JobStore(home), connectors, connectorConfigs: config.connectors, rexbotBin: REXBOT_BIN, url: "", log });

  const server = createApi(hub, token, hooks);
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(port, host, () => listening.resolve());
  await listening.promise;
  const actual = (server.address() as AddressInfo).port;
  hub.o.url = `http://${agentHost.includes(":") ? `[${agentHost}]` : agentHost}:${actual}`;

  for (const [name, c] of connectors) {
    await c.start({
      name,
      emit: async (msg) => (await hub.handle({ ...msg, connector: name }))?.id,
      route: (h) => void hooks.set(name, h),
      log: (...a) => log(`[${name}]`, ...a),
      bots: () => [...hub.bots.keys()],
    });
  }
  await hub.reconcile();
  hub.startScheduler();
  log(`rexbot listening on ${hub.o.url} with ${bots.length} bot(s): ${bots.map((b) => b.name).join(", ") || "none"}; connectors: ${[...connectors.keys()].join(", ") || "none"}`);

  return {
    hub,
    url: hub.o.url,
    async stop() {
      hub.stop();
      for (const c of connectors.values()) await c.stop?.().catch(() => {});
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
