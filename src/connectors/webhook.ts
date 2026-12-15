import { randomUUID } from "node:crypto";
import { safeEqual } from "../http.ts";
import type { Connector, ConnectorConfig } from "../types.ts";
import { header, obj, postJson, required, str } from "./util.ts";

/**
 * Generic inbound webhook: `POST /hooks/<name>` with `Authorization: Bearer <token>` and
 * `{text, bot?, user?, thread?, title?, url?, labels?, callbackUrl?}`. Replies go to `callbackUrl`.
 */
export default function webhook(config: ConnectorConfig): Connector {
  const token = required(config, "token", "webhook");
  return {
    async start(ctx) {
      ctx.route(async (req) => {
        if (!safeEqual(header(req, "authorization"), `Bearer ${token}`)) return { status: 401, body: { error: "bad token" } };
        let b: Record<string, unknown>;
        try {
          b = obj(JSON.parse(req.body.toString("utf8")));
        } catch {
          return { status: 400, body: { error: "JSON body required" } };
        }
        const text = str(b.text);
        if (!text) return { status: 400, body: { error: "text required" } };
        const thread = str(b.thread) || randomUUID();
        const callbackUrl = str(b.callbackUrl);
        const user = obj(b.user);
        const job = await ctx.emit({
          text,
          thread,
          bot: str(b.bot) || undefined,
          user: { id: str(user.id) || "webhook", name: str(user.name) || undefined },
          title: str(b.title) || undefined,
          url: str(b.url) || undefined,
          labels: Array.isArray(b.labels) ? b.labels.map(str) : undefined,
          replyTo: callbackUrl ? { url: callbackUrl, thread } : null,
          trusted: true,
        });
        return { status: 202, body: { thread, job: job ?? null } };
      });
    },
    async post(address, text) {
      await postJson(str(address.url), { thread: address.thread, text }, {});
    },
  };
}
