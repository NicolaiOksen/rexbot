import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Connector, ConnectorConfig, ConnectorFactory } from "../types.ts";
import exec from "./exec.ts";
import github from "./github.ts";
import jira from "./jira.ts";
import linear from "./linear.ts";
import slack from "./slack.ts";
import webhook from "./webhook.ts";

export const builtins: Record<string, ConnectorFactory> = { slack, github, jira, linear, webhook, exec };

/** Instantiate a connector from its config. `module` loads `path` (relative to `baseDir`) and calls its default export. */
export async function createConnector(config: ConnectorConfig, baseDir: string): Promise<Connector> {
  if (config.type === "module") {
    if (typeof config.path !== "string") throw new Error('module connector needs "path"');
    // User plugin: the path comes from config.json, so it cannot be a static import.
    const mod = await import(pathToFileURL(resolve(baseDir, config.path)).href);
    if (typeof mod.default !== "function") throw new Error(`${config.path}: default export must be a connector factory`);
    return (mod.default as ConnectorFactory)(config, baseDir);
  }
  const factory = builtins[config.type];
  if (!factory) throw new Error(`unknown connector type "${config.type}" (known: ${[...Object.keys(builtins), "module"].join(", ")})`);
  return factory(config, baseDir);
}
