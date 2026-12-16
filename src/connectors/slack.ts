import { setTimeout as sleep } from "node:timers/promises";
import type { Connector, ConnectorConfig, ConnectorContext, Message } from "../types.ts";
import { type Obj, obj, postJson, RecentIds, required, str } from "./util.ts";

/**
 * Slack app over Socket Mode (no public port). Mentions and DMs start jobs; replies in a bot
 * thread continue it. Needs an app-level token (`connections:write`) and a bot token
 * (`app_mentions:read`, `chat:write`, `im:history`, and `channels:history` for thread replies).
 */
export default function slack(config: ConnectorConfig): Connector {
  const appToken = required(config, "appToken", "slack");
  const botToken = required(config, "botToken", "slack");
  const apiUrl = str(config.apiUrl) || "https://slack.com/api";
  let stopped = false;
  let socket: WebSocket | undefined;
  let botUser = "";
  const events = new RecentIds();

  const api = async (method: string, token: string, body: Obj = {}): Promise<Obj> => {
    const r = await postJson(`${apiUrl}/${method}`, body, { authorization: `Bearer ${token}` });
    if (r.ok !== true) throw new Error(`slack ${method}: ${str(r.error) || "failed"}`);
    return r;
  };

  const connect = async (ctx: ConnectorContext): Promise<void> => {
    let backoff = 1000;
    while (!stopped) {
      try {
        // Inside the retry loop: a network error at boot must not stop the daemon.
        botUser ||= str((await api("auth.test", botToken)).user_id);
        const { url } = await api("apps.connections.open", appToken);
        const closed = Promise.withResolvers<void>();
        socket = new WebSocket(str(url));
        socket.addEventListener("message", (ev) => {
          let env: Obj;
          try {
            env = obj(JSON.parse(String(ev.data)));
          } catch {
            return ctx.log("socket mode: not JSON:", String(ev.data).slice(0, 200));
          }
          if (env.envelope_id) socket?.send(JSON.stringify({ envelope_id: env.envelope_id }));
          if (env.type === "hello") backoff = 1000;
          if (env.type === "disconnect") socket?.close();
          if (env.type === "events_api") {
            const eventId = str(obj(env.payload).event_id);
            if (events.has(eventId)) return;
            events.add(eventId);
            const msg = toMessage(obj(obj(env.payload).event), botUser);
            if (msg) void ctx.emit(msg).catch((e) => ctx.log("emit:", e));
          }
        });
        socket.addEventListener("close", () => closed.resolve());
        socket.addEventListener("error", () => closed.resolve());
        await closed.promise;
      } catch (e) {
        ctx.log("socket mode:", (e as Error).message);
      }
      if (stopped) return;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  };

  return {
    async start(ctx) {
      void connect(ctx);
    },
    async post(address, text) {
      await api("chat.postMessage", botToken, { channel: address.channel, thread_ts: address.thread_ts ?? undefined, text });
    },
    async stop() {
      stopped = true;
      socket?.close();
    },
  };
}

/** Map a Slack Events API event to a message, or null when the bot should not hear it. */
export function toMessage(ev: Obj, botUser: string): Message | null {
  if (ev.bot_id || ev.subtype || !ev.user || ev.user === botUser) return null;
  const channel = str(ev.channel);
  const root = str(ev.thread_ts) || str(ev.ts);
  const raw = str(ev.text);
  const mention = botUser ? `<@${botUser}>` : "";
  const base = {
    user: { id: str(ev.user) },
    text: (mention ? raw.replaceAll(mention, "") : raw).trim(),
    thread: `${channel}:${root}`,
    replyTo: { channel, thread_ts: root },
  };
  if (ev.type === "app_mention") return base;
  if (ev.type !== "message") return null;
  if (ev.channel_type === "im") return base;
  // A channel message in a thread without a mention: only a follow-up (app_mention covers mentions).
  if (ev.thread_ts && !(mention && raw.includes(mention))) return { ...base, followUpOnly: true };
  return null;
}
