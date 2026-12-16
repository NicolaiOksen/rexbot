import type { Connector, ConnectorConfig, Message } from "../types.ts";
import { header, mentions, type Obj, obj, postJson, RecentIds, required, str, verifyHmac } from "./util.ts";

const MAX_SKEW_MS = 5 * 60_000;

/**
 * Linear webhooks (`Linear-Signature`). Starts jobs on comments that mention a bot (or `login`)
 * and on issues that gain a `bot:<name>` label. Replies are threaded comments.
 */
export default function linear(config: ConnectorConfig): Connector {
  const secret = required(config, "secret", "linear");
  const apiKey = required(config, "apiKey", "linear");
  const apiUrl = str(config.apiUrl) || "https://api.linear.app/graphql";
  const deliveries = new RecentIds();
  const ownComments = new RecentIds();
  // Bodies are recorded before posting: the webhook can beat the API response that carries the id.
  const ownBodies = new RecentIds();
  return {
    async start(ctx) {
      ctx.route(async (req) => {
        if (!verifyHmac(secret, req.body, header(req, "linear-signature"))) return { status: 401, body: { error: "bad signature" } };
        const p = obj(JSON.parse(req.body.toString("utf8")));
        if (typeof p.webhookTimestamp === "number" && Math.abs(Date.now() - p.webhookTimestamp) > MAX_SKEW_MS) return { status: 401, body: { error: "stale delivery" } };
        const delivery = header(req, "linear-delivery");
        if (deliveries.has(delivery)) return { status: 200, body: { duplicate: true } };
        // Comments posted with the API key come back authored by its owner, who is usually allowed.
        if (p.type === "Comment" && (ownComments.has(str(obj(p.data).id)) || ownBodies.has(str(obj(p.data).body).trim()))) return { status: 200, body: { own: true } };
        const msg = toMessage(p, ctx.bots(), str(config.login) || undefined);
        deliveries.add(delivery);
        // Linear fails a delivery that takes over 5 s, and starting a job can.
        if (msg) void ctx.emit(msg).catch((e) => ctx.log("emit:", e));
        return { status: 202, body: {} };
      });
    },
    async post(address, text) {
      ownBodies.add(text.trim());
      const r = await postJson(
        apiUrl,
        {
          query: "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }",
          variables: { input: { issueId: address.issueId, body: text, ...(address.parentId ? { parentId: address.parentId } : {}) } },
        },
        { authorization: apiKey },
      );
      if (Array.isArray(r.errors) && r.errors.length) throw new Error(`linear: ${str(obj(r.errors[0]).message)}`);
      ownComments.add(str(obj(obj(obj(r.data).commentCreate).comment).id));
    },
  };
}

/** Map a Linear webhook payload to a message, or null when it does not address a bot. */
export function toMessage(p: Obj, bots: string[], login?: string): Message | null {
  const data = obj(p.data);
  const actor = obj(p.actor);
  const user = { id: str(actor.id) || str(data.userId), name: str(actor.name) || undefined };

  if (p.type === "Comment" && p.action === "create") {
    const text = str(data.body);
    const issueId = str(data.issueId);
    const msg: Message = { user, text, thread: issueId, replyTo: { issueId, parentId: str(data.parentId) || str(data.id) }, url: str(p.url) || undefined };
    return [...bots, ...(login ? [login] : [])].some((n) => mentions(text, n)) ? msg : { ...msg, followUpOnly: true };
  }

  if (p.type === "Issue" && (p.action === "create" || p.action === "update")) {
    const labels = (Array.isArray(data.labels) ? data.labels : []).map(obj);
    const before = obj(p.updatedFrom).labelIds;
    // On update, only labels added by this change count.
    const added = labels.filter((l) => /^bot:/i.test(str(l.name)) && (p.action === "create" || (Array.isArray(before) && !before.includes(l.id))));
    if (!added.length) return null;
    const id = str(data.id);
    return {
      user,
      text: `${str(data.title)}\n\n${str(data.description)}`.trim(),
      thread: id,
      replyTo: { issueId: id },
      labels: added.map((l) => str(l.name)),
      title: `${str(data.identifier)} ${str(data.title)}`.trim(),
      url: str(p.url) || undefined,
    };
  }
  return null;
}
