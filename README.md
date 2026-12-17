# rexbot

Bots for Rex: message a coding agent from Slack, GitHub, Linear, Jira, a webhook or a
schedule, and it works in a Rex window you can open and take over at any time. Modeled on
[Orca Bots](https://orca.dev/bots). Design and contracts: [SPEC.md](SPEC.md).

- Any agent: `claude`, `codex`, or any command (`{prompt}`, `{promptFile}`, `{workdir}`, `{jobId}`, `{bot}` placeholders).
- Any tool: built-in `slack`, `github`, `linear`, `jira`, `webhook` connectors, plus `exec` (a program in any
  language speaking JSON lines) and `module` (a JS/TS file) for everything else.
- One Rex session per bot (`rexbot:<name>`), one window per job, one git worktree per job when the bot has a repo.
- No runtime dependencies. Node 24+.

## Quick start

```sh
npm link                       # puts `rexbot` on your PATH
rexbot init                    # ~/.rexbot: config.json, admin.token, bots/
rexbot bot new fixer --repo ~/src/acme --purpose "You fix failing tests in acme."
rexbot serve &                 # daemon on 127.0.0.1:7717
rexbot send fixer "make the date parser tests pass" --wait
rexbot jobs                    # running jobs
rexbot open <job>              # show its window in Rex; type into it to steer
```

Inside a job, the agent reports back with:

```sh
rexbot reply "Found it: timezone handling in parse.ts"
rexbot ask "Push the fix to main?" --option yes --option no   # blocks, prints the answer
rexbot done "Fixed in rexbot/fixer/<job>"                      # or --failed
```

A reply in the thread a job came from answers its pending `ask`, or is typed into its terminal
while the agent runs, or starts a follow-up job in the same worktree once it has exited. Agents
that report status through OSC 7501 (blocked, done, error) are tracked too: a blocked agent posts
"Needs you" to its thread.

> [!NOTE]
> Claude Code asks once per untrusted folder before it starts, and each job runs in a new worktree
> under `~/.rexbot`. Folders inherit trust from a trusted parent, so run `claude` once in `~/.rexbot`
> and choose "Yes, I trust this folder". Until then each job stops at that menu with "Needs you";
> step in at its Rex window (`rexbot open <job>`) to answer.

## Bots

`~/.rexbot/bots/<name>/`:

| File | Purpose |
| --- | --- |
| `bot.json` | Agent, repo or workdir, who may ask, concurrency, automations |
| `SOUL.md` | Who the bot is; included in every prompt |
| `MEMORY.md` | What it learned; the agent reads and appends to it |

```json
{
  "agent": { "preset": "claude", "args": ["--model", "opus"] },
  "repo": "~/src/acme",
  "allow": ["slack:U024BE7LH", "github:octocat", "linear:*"],
  "postTo": ["slack"],
  "maxConcurrent": 2,
  "cleanupDays": 7,
  "automations": [
    { "name": "digest", "schedule": "0 9 * * 1-5", "prompt": "Summarize yesterday's merged PRs.",
      "reportTo": { "connector": "slack", "address": { "channel": "C0123" } } }
  ]
}
```

A message reaches a bot by, in order: its thread's existing job, the connector's `bot`, an explicit
`bot` field, an `@<name>` mention, a `bot:<name>` label, the connector's `defaultBot`. Senders must be
in the bot's or connector's `allow` (`<connector>:<user id>`, `<connector>:*`, `*`) unless the
connector is trusted (CLI, schedules, token-checked webhooks, `"trusted": true`). `rexbot post`
(posting outside the job's own thread) only reaches connectors in the bot's `postTo`. The `claude`
preset adds `--allowedTools=Bash(rexbot:*)` so callbacks never stop at a permission prompt.

## Connectors

`~/.rexbot/config.json`; `env:NAME` and `file:PATH` values are resolved at load.

```json
{
  "http": { "host": "127.0.0.1", "port": 7717 },
  "connectors": {
    "slack":  { "type": "slack", "appToken": "env:SLACK_APP_TOKEN", "botToken": "env:SLACK_BOT_TOKEN", "defaultBot": "fixer", "allow": ["slack:*"] },
    "github": { "type": "github", "secret": "env:GH_HOOK_SECRET", "token": "env:GH_TOKEN", "login": "acme-bot", "ciBot": "fixer" },
    "linear": { "type": "linear", "secret": "env:LINEAR_HOOK_SECRET", "apiKey": "env:LINEAR_API_KEY" },
    "jira":   { "type": "jira", "site": "https://example.atlassian.net", "email": "env:JIRA_EMAIL", "apiToken": "env:JIRA_API_TOKEN", "secret": "env:JIRA_HOOK_SECRET", "accountId": "jira-account-id", "bot": "fixer", "projects": ["ENG"], "editFields": ["summary", "description", "labels", "priority"], "transitions": ["31"], "allow": ["jira:USER_ID"] },
    "hook":   { "type": "webhook", "token": "file:~/.rexbot/hook.token" },
    "gmail":  { "type": "exec", "command": ["./connectors/gmail.py"], "config": { "label": "bots" } },
    "custom": { "type": "module", "path": "./connectors/custom.ts" }
  }
}
```

| Type | Starts jobs on | Replies with |
| --- | --- | --- |
| `slack` | Mentions and DMs over Socket Mode (no open port); unmentioned thread replies steer the thread's unfinished job | Thread message |
| `github` | Comments mentioning a bot or `login`, `bot:<name>` labels, review requests to `login`, failed workflow runs (`ciBot`); unmentioned comments steer the thread's unfinished job | Issue / PR comment |
| `linear` | Comments mentioning a bot, newly added `bot:<name>` labels; unmentioned comments steer the thread's unfinished job | Threaded comment |
| `jira` | Newly assigned issues on issue create/update events; only when assigned to `accountId` | Issue comment; human replies steer unfinished jobs |
| `webhook` | `POST /hooks/<name>` with `Authorization: Bearer <token>` and `{text, bot?, thread?, user?, callbackUrl?}` | `POST {thread, text}` to `callbackUrl` |

Webhook-based connectors receive at `http://<host>:<port>/hooks/<connector name>`; expose the port
with a tunnel for GitHub and Linear. Rexbot receives signed Jira requests at `/hooks/jira`; expose only this route over HTTPS.

### Jira Cloud

1. Use a dedicated Jira Cloud account. Give it **Browse Projects** and **Add Comments** in the intended projects, plus **Edit Issues** and **Transition Issues** as needed. Ensure the account can be assigned issues. Create an unscoped user API token for site access. Set `JIRA_EMAIL`, `JIRA_API_TOKEN` and a separate random `JIRA_HOOK_SECRET` for the daemon.
2. Copy the `jira` entry above into `~/.rexbot/config.json`. Set `site` to the HTTPS origin, `accountId` to the token owner's Jira account ID, `bot` to an existing Rex bot and `projects` to the allowed project keys. Replace `USER_ID` in `allow` with the Jira account ID of each human allowed to assign work or reply. The connector and bot allowlists are combined. Do not use `trusted`.
3. Run `rexbot serve` on Node 24+. Expose **only** `POST /hooks/jira` over HTTPS (use the actual connector name). In Jira's [admin webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/), select **Issue created**, **Issue updated** and **Comment created**. Include the body and set the matching secret. Rexbot verifies `X-Hub-Signature` against the raw body.
4. In a test project, assign one ticket to the bot. Expect a single job and an acknowledgment on that ticket. Add a public comment to steer the running job. Comments, mentions, labels and unrelated edits never start jobs.

Inside a job:

```sh
rexbot jira get                       # originating issue
rexbot jira get ENG-123               # by key in an allowed project
rexbot jira edit '{"summary":"Updated summary"}'
rexbot jira transitions               # currently available, permitted transitions
rexbot jira transition 31
rexbot reply "I updated the issue"    # comment on the originating issue
```

- **Reads:** All jobs of the configured bot can look up issues by key, including jobs started outside Jira. With multiple Jira sites, the source site is the default; use `--connector NAME` to select one.
- **Writes:** Edits and transitions run without an approval step, only on the originating issue. Both lists default to empty. `editFields` supports `summary` and `description` (strings), `labels` (replacement string array), and `priority` (e.g. `{"id":"2"}`). Use workflow transition IDs as strings in `transitions`, not status IDs. Transitions requiring extra fields are not supported. `rexbot job ID` shows successful edits and transitions.
- **Comments:** `reply`, `ask` and `done` use the originating issue. `rexbot post` cannot target Jira. Replies are ordinary issue comments, not private notes.
- **Trust:** The daemon uses Basic authentication with Jira REST v3. Rexbot's command checks do not isolate shell agents sharing the daemon's OS account. Use trusted agents and limit the Jira account's permissions.

Slack app scopes: app-level token with `connections:write`; bot token with `app_mentions:read`,
`chat:write`, `im:history`, `channels:history`; subscribe to `app_mention`, `message.im`, `message.channels`.

### Your own connector

An `exec` connector is any program that reads and writes JSON lines; rexbot restarts it if it exits.

```
rexbot → program  {"type":"start","name":"gmail","config":{...},"bots":["fixer"]}
                  {"type":"post","id":"7","address":{...},"text":"Done."}
program → rexbot  {"type":"message","text":"@fixer ...","user":{"id":"ann@acme.com"},"thread":"msg-123","replyTo":{"to":"ann@acme.com"}}
                  {"type":"posted","id":"7"}            (or "error": "...")
                  {"type":"log","message":"polling"}
```

A `module` connector default-exports `(config, baseDir) => Connector`, the interface the built-ins
implement (`src/types.ts`): `start(ctx)` with `ctx.emit(message)`, `ctx.route(httpHandler)` for
`/hooks/<name>`, `ctx.log`, `ctx.bots()`; `post(address, text)`; optional `stop()`.

## Development

```sh
npm install
npm run check    # tsc
npm test         # unit + daemon tests against a fake Rex
npm run e2e      # real Rex: scripted agent, callbacks, ask/answer, typed follow-up, exit tail
npm run e2e:claude  # real Rex + real Claude (haiku, uses tokens): prompt, callbacks, typed follow-up
```
