import type { Connector, ConnectorConfig, Message } from "../types.ts";
import { header, mentions, type Obj, obj, postJson, RecentIds, required, str, verifyHmac } from "./util.ts";

export interface GithubOptions {
  /** The bot account's login: its mentions address the bot, its own comments are ignored, review requests to it start a review. */
  login?: string;
  /** Bot that investigates failed workflow runs. */
  ciBot?: string;
  bots: string[];
}

/**
 * GitHub webhooks (`X-Hub-Signature-256`). Starts jobs on comments that mention a bot or `login`,
 * `bot:<name>` labels, review requests to `login`, and failed workflow runs when `ciBot` is set.
 * Replies are issue / pull request comments.
 */
export default function github(config: ConnectorConfig): Connector {
  const secret = required(config, "secret", "github");
  const token = required(config, "token", "github");
  const apiUrl = str(config.apiUrl) || "https://api.github.com";
  const deliveries = new RecentIds();
  const ownComments = new RecentIds();
  // Bodies are recorded before posting: the webhook can beat the API response that carries the id.
  const ownBodies = new RecentIds();
  return {
    async start(ctx) {
      ctx.route(async (req) => {
        if (!verifyHmac(secret, req.body, header(req, "x-hub-signature-256"), "sha256=")) return { status: 401, body: { error: "bad signature" } };
        const event = header(req, "x-github-event");
        if (event === "ping") return { status: 200, body: { ok: true } };
        const delivery = header(req, "x-github-delivery");
        if (deliveries.has(delivery)) return { status: 200, body: { duplicate: true } };
        const payload = obj(JSON.parse(req.body.toString("utf8")));
        // Our own comments come back as webhooks; with a personal token they look like the owner's.
        const comment = obj(payload.comment);
        if (ownComments.has(str(comment.id)) || ownBodies.has(str(comment.body).trim())) return { status: 200, body: { own: true } };
        const msg = toMessage(event, payload, { login: str(config.login) || undefined, ciBot: str(config.ciBot) || undefined, bots: ctx.bots() });
        const job = msg ? await ctx.emit(msg) : undefined;
        // Only after emit succeeds, so GitHub's redelivery of a failed attempt is not dropped.
        deliveries.add(delivery);
        return { status: 202, body: { job: job ?? null } };
      });
    },
    async post(address, text) {
      ownBodies.add(text.trim());
      const r = await postJson(`${apiUrl}/repos/${str(address.repo)}/issues/${str(address.number)}/comments`, { body: text }, {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "rexbot",
      });
      ownComments.add(str(r.id));
    },
  };
}

function addressed(text: string, o: GithubOptions): boolean {
  const names = o.login ? [o.login, ...o.bots] : o.bots;
  return names.some((n) => mentions(text, n));
}

/** Map a GitHub webhook delivery to a message, or null when it does not address a bot. */
export function toMessage(event: string, p: Obj, o: GithubOptions): Message | null {
  const repo = str(obj(p.repository).full_name);
  const sender = obj(p.sender);
  const action = str(p.action);
  const thread = (n: unknown) => `${repo}#${str(n)}`;

  if ((event === "issue_comment" || event === "pull_request_review_comment") && action === "created") {
    const comment = obj(p.comment);
    const author = obj(comment.user);
    if (author.type === "Bot" || (o.login && str(author.login).toLowerCase() === o.login.toLowerCase())) return null;
    const item = obj(event === "issue_comment" ? p.issue : p.pull_request);
    const text = str(comment.body);
    const msg: Message = { user: { id: str(author.login) }, text, thread: thread(item.number), replyTo: { repo, number: str(item.number) }, title: `${repo}#${str(item.number)} ${str(item.title)}`, url: str(comment.html_url) };
    // Without a mention a comment can still answer or steer the thread's job, but never starts one.
    return addressed(text, o) ? msg : { ...msg, followUpOnly: true };
  }

  if (event === "issues" && (action === "labeled" || action === "opened")) {
    const issue = obj(p.issue);
    const labels = action === "labeled" ? [str(obj(p.label).name)] : (Array.isArray(issue.labels) ? issue.labels : []).map((l) => str(obj(l).name));
    const botLabels = labels.filter((l) => /^bot:/i.test(l));
    if (!botLabels.length) return null;
    return {
      user: { id: str(sender.login) },
      text: `${str(issue.title)}\n\n${str(issue.body)}`.trim(),
      thread: thread(issue.number),
      replyTo: { repo, number: str(issue.number) },
      labels: botLabels,
      title: `${repo}#${str(issue.number)} ${str(issue.title)}`,
      url: str(issue.html_url),
    };
  }

  if (event === "pull_request" && action === "review_requested" && o.login && str(obj(p.requested_reviewer).login).toLowerCase() === o.login.toLowerCase()) {
    const pr = obj(p.pull_request);
    return {
      user: { id: str(sender.login) },
      text: `Review pull request ${repo}#${str(pr.number)}: ${str(pr.title)}\n\n${str(pr.body)}`.trim(),
      thread: thread(pr.number),
      replyTo: { repo, number: str(pr.number) },
      title: `${repo}#${str(pr.number)} ${str(pr.title)}`,
      url: str(pr.html_url),
    };
  }

  if (event === "workflow_run" && action === "completed" && o.ciBot) {
    const run = obj(p.workflow_run);
    if (run.conclusion !== "failure") return null;
    const pr = Array.isArray(run.pull_requests) ? obj(run.pull_requests[0]) : {};
    return {
      user: { id: "github-actions" },
      bot: o.ciBot,
      // Fork runs carry attacker-chosen branch and workflow names into the prompt.
      trusted: str(obj(run.head_repository).full_name) === repo,
      text: `CI workflow "${str(run.name)}" failed on ${repo} branch ${str(run.head_branch)} (commit ${str(run.head_sha).slice(0, 7)}): ${str(run.html_url)}\nFind out why, and say whether it is flaky or a real failure.`,
      thread: `${repo}:run:${str(run.id)}`,
      replyTo: pr.number ? { repo, number: str(pr.number) } : null,
      title: `CI ${str(run.name)} failed`,
      url: str(run.html_url),
    };
  }
  return null;
}
