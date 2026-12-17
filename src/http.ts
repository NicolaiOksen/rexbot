import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Hub } from "./hub.ts";
import { ACTIVE, FINISHED } from "./jobs.ts";
import type { HttpHandler, HttpRequest, HttpResponse, Json } from "./types.ts";

const MAX_BODY = 1024 * 1024;

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: HttpRequest): string {
  const h = req.headers.authorization;
  return typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7) : "";
}

function jsonBody(req: HttpRequest): Record<string, unknown> {
  try {
    const v = JSON.parse(req.body.toString("utf8") || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY) {
      reject(new Error("body too large"));
      req.destroy();
    } else chunks.push(c);
  });
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
  return promise;
}

/** The daemon's single HTTP surface: webhooks for connectors, the admin API, and agent callbacks. */
export function createApi(hub: Hub, adminToken: string, hooks: Map<string, HttpHandler>): Server {
  const handle = async (req: HttpRequest): Promise<HttpResponse> => {
    const parts = req.url.pathname.split("/").filter(Boolean);

    if (parts[0] === "hooks" && parts.length === 2 && req.method === "POST") {
      const h = hooks.get(parts[1]);
      return h ? h(req) : { status: 404, body: { error: "no such connector" } };
    }
    if (parts[0] !== "api") return { status: 404, body: { error: "not found" } };

    const job = parts[1] === "jobs" && parts[2] ? hub.store.jobs.get(parts[2]) : undefined;
    const isAdmin = safeEqual(bearer(req), adminToken);

    // Agent callbacks: authorized by the job's own token (or the admin token).
    if (job && parts.length >= 4 && parts[3] !== "cancel") {
      if (!isAdmin && !safeEqual(bearer(req), hub.store.token(job.id))) return { status: 401, body: { error: "bad token" } };
      const b = jsonBody(req);
      const text = typeof b.text === "string" ? b.text : "";
      // An agent outliving its job (or a stray one) must not keep talking in the thread.
      if (FINISHED.has(job.state) && parts[3] !== "done" && parts[3] !== "asks") return { status: 409, body: { error: `job is ${job.state}` } };
      switch (`${req.method} ${parts[3]}`) {
        case "POST reply":
          if (!text) return { status: 400, body: { error: "text required" } };
          await hub.reply(job, text);
          return { status: 200, body: { ok: true } };
        case "POST ask": {
          if (!text) return { status: 400, body: { error: "text required" } };
          const options = Array.isArray(b.options) ? b.options.filter((o): o is string => typeof o === "string") : undefined;
          return { status: 200, body: { ask: await hub.ask(job, text, options) } };
        }
        case "GET asks": {
          const wait = Math.min(Number(req.url.searchParams.get("wait")) || 25, 55) * 1000;
          const answer = await hub.answer(job, parts[4] ?? "", wait).catch(() => null);
          if (answer === null) return { status: 404, body: { error: "no such question" } };
          return answer === undefined ? { status: 202, body: { pending: true } } : { status: 200, body: { answer } };
        }
        case "POST done":
          await hub.done(job, text || undefined, b.failed === true);
          return { status: 200, body: { ok: true } };
        case "POST jira": {
          if (!ACTIVE.has(job.state)) return { status: 409, body: { error: "job is not active" } };
          const sites = hub.jiraConnectors(job.bot);
          const source = job.source;
          const { connector: selected, ...action } = b;
          const name = selected ?? (sites.includes(source.connector) ? source.connector : sites.length === 1 ? sites[0] : undefined);
          if (!name && sites.length > 1) return { status: 400, body: { error: "select a Jira site with --connector" } };
          if (typeof name !== "string" || !sites.includes(name)) return { status: 403, body: { error: "Jira connector not allowed for this bot" } };
          const connector = hub.o.connectors.get(name);
          if (!connector?.jira) return { status: 403, body: { error: "Jira unavailable" } };
          // Scheduled reports can have a Jira address but are not Jira-originated jobs.
          const address = source.connector === name && !source.thread.startsWith("schedule:") ? source.replyTo : null;
          if (!address && action.action !== "get") return { status: 403, body: { error: "only the originating Jira issue can be changed" } };
          try {
            const result = await connector.jira(address, action);
            if (action.action === "edit" || action.action === "transition") {
              const what = action.action === "edit" ? `edit ${Object.keys(action.fields as object).join(", ")}` : `transition ${action.id}`;
              hub.store.event(job, "jira", `${name} issue ${address?.issueId}: ${what}`);
            }
            return { status: 200, body: result ?? { ok: true } };
          } catch (e) {
            return { status: 400, body: { error: (e as Error).message } };
          }
        }
        case "POST post": {
          if (typeof b.connector !== "string" || !b.address || typeof b.address !== "object" || !text) {
            return { status: 400, body: { error: "connector, address and text required" } };
          }
          if (hub.o.connectorConfigs[b.connector]?.type === "jira") return { status: 403, body: { error: "use reply on the originating Jira issue" } };
          if (!hub.bots.get(job.bot)?.postTo.includes(b.connector)) return { status: 403, body: { error: `bot ${job.bot} may not post to "${b.connector}" (add it to postTo)` } };
          await hub.postTo(b.connector, b.address as Record<string, Json>, text);
          return { status: 200, body: { ok: true } };
        }
      }
      return { status: 404, body: { error: "not found" } };
    }

    if (!isAdmin) return { status: 401, body: { error: "bad token" } };
    if (req.method === "GET" && parts[1] === "jobs" && parts.length === 2) {
      const all = req.url.searchParams.has("all");
      return { status: 200, body: hub.store.list().filter((j) => all || !FINISHED.has(j.state)).map(({ events: _, ...j }) => j) };
    }
    if (req.method === "GET" && job && parts.length === 3) return { status: 200, body: job };
    if (req.method === "POST" && job && parts[3] === "cancel") {
      await hub.cancel(job);
      return { status: 200, body: job };
    }
    if (req.method === "POST" && parts[1] === "messages") {
      const b = jsonBody(req);
      if (typeof b.bot !== "string" || typeof b.text !== "string" || !b.text) return { status: 400, body: { error: "bot and text required" } };
      if (!hub.bots.has(b.bot)) return { status: 404, body: { error: `no bot "${b.bot}"` } };
      const created = await hub.handle({
        connector: "cli",
        bot: b.bot,
        text: b.text,
        thread: typeof b.thread === "string" ? b.thread : `cli:${Date.now()}:${Math.random()}`,
        replyTo: null,
        user: { id: process.env.USER ?? "cli" },
        trusted: true,
      });
      return { status: 200, body: created ?? null };
    }
    return { status: 404, body: { error: "not found" } };
  };

  return createServer(async (req, res) => {
    let out: HttpResponse;
    try {
      const body = await readBody(req);
      out = await handle({ method: req.method ?? "GET", url: new URL(req.url ?? "/", "http://localhost"), headers: req.headers, body });
    } catch (e) {
      hub.log("http:", e);
      out = { status: 500, body: { error: (e as Error).message } };
    }
    const text = typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {});
    res.writeHead(out.status, { "content-type": typeof out.body === "string" ? "text/plain" : "application/json" });
    res.end(text);
  });
}
