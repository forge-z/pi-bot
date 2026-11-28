# Uncertain MCP outcomes

When a write is dispatched but no outcome is known (timeout, dropped connection, or lost session after dispatch), its row in `mcp_calls` becomes `uncertain`. An explicit tool error (`isError`) or a response that fails schema validation is `failed`: the model sees the error without a chat notice. SQLite preserves the state across restarts. The write is not resent. Uncertainty blocks further actions **on that server**, not on other servers in the conversation. Reads stay available and neither become uncertain nor clear the uncertainty.

Executor decides whether it needs approval; the bot forwards the pause. The read/write classification still governs uncertain outcomes, timeouts, and retries.

`/resume` marks all uncertain calls in the conversation `skipped`, logs the change, and warns that the original call may already have run. It also resumes a task parked after an interruption; when both conditions apply, it handles them in one reply. The verification card is sent only once, and `/status` only lists the state. The card shows the server and tool; **Details** shows the target and parameters. If the content had to be withheld, the card does not offer confirmation and points to `/resume`.

`/new` leaves uncertain MCP results on the conversation where the call was made.

## What counts as a read

The globs are in `config.default.yaml` (`mcp_servers.*.tools.read` and `tools.write`). Write globs win: `**.*create*`, `**.*send*`, `**.*delete*`, and `**.*update*` are writes even if the name also matches `**.get*` (e.g. `get_or_create`). A server with its own list must declare `search`, `describe`, and `skills` itself. Direct `call`, a `calls` batch, and an `execution` envelope share the path collector. A batch is read-only only if every path is a read.

An `execute` or `call` program counts as a read where name-based classification applies and every resolved call is a read. Direct calls such as `tools.a.b(...)` and `pick("...")`, simple `const`, `let`, and `var` aliases such as `X = tools.a.b` followed by `X.method(` or `X.c.method(`, and destructuring such as `const { getContent } = tools.github.repos` can be resolved. Bracket access such as `tools["a"]`, any unresolvable use, or a single write makes the program a write. Scheduled runs and subagents require reads declared by the server; these name-based rules alone do not authorize them. `resume` is never a read, and only a human decision through `decide` dispatches it.

If the globs do not match, a read verb that is its own camelCase word can make the leaf a read: `get`, `list`, `fetch`, `search`, `read`, `describe`, `extract`, `query`, `find`, `status`, `usage`, or `metrics`. A write verb takes precedence: `create`, `update`, `delete`, `send`, `post`, `publish`, `remove`, `exec`, `run`, `start`, `stop`, `upload`, `write`, `set`, `put`, `patch`, `merge`, `purge`, or `revoke`. A trailing HTTP `Post` next to a read verb (as in `v1ExtractPost` or `SearchPost`) is not a write. An explicit read glob still wins over name-based classification.

## What is not uncertain

`McpNotSentError` and `PolicyError` occur before dispatch and are recorded as `failed`. So are Executor `InputInvalid` or `UnknownTool` rejections (including HTTP 422) with no successful `toolCalls`; their notices say nothing was dispatched. A returned tool error or a response that fails schema validation is `failed`. A transport failure can retry a read, never a write.

Transport failures retry declared reads up to twice (after 40 ms and 80 ms).

On startup, old `mcp-stage:*` rows are removed. A `running` read becomes `failed`; a `running` write becomes `uncertain`.

## After approval

Approving or declining a chat card starts a system turn whose final text is delivered in that chat. An empty reply is not sent. The **Succeeded** / **Did not run** check does not resend the call. It sends only “Verification recorded. Nothing was resent.” and the system turn stays silent. The row keeps the original result and stores verification beside it. No generic read can verify the write on its own.

## Connect MCP servers

A stored MCP list that still has `cuaViewer` fails validation.

### There's an API or MCP for that

Steve Jobs closed the 2010 iPad event with "there's an app for that" ([CBS](https://www.cbsnews.com/news/steve-jobs-at-the-heavenly-gates-theres-an-app-for-that/)). Before adding a capability to the bot, connect an API or an MCP server that already does the job.

`npm run setup` attaches [Composio](https://composio.dev), [Executor](https://executor.sh), [Upsy](https://upsy.ai/connect), a self-hosted gateway, both (Executor plus Composio), or neither, and stores the choice on the volume. Upsy uses OAuth 2.1 with PKCE and has no API key. Self-hosted takes a URL and an optional token or header (`SELF_HOSTED_MCP_URL`, `SELF_HOSTED_TOKEN`, `SELF_HOSTED_HEADER`). Further servers go in an MCP list: a JSON file named by `MCP_CONFIG_FILE`, or the same JSON in `MCP_SERVERS_JSON`. That list replaces the aggregators that setup saved, so repeat Executor or Composio in it when you still want them. Each entry has `name`, `url`, and, when the server needs a key, `tokenEnv` (the environment variable that holds the raw key). Leave the key out of the file. The bot sends `Authorization: Bearer <key>` unless `tokenHeader` names another header. The env value is the raw key, with no `Bearer` prefix. A URL with a query string is rejected, so use the bare endpoint even when a provider's docs show `?login` or `?tools=`. Naming a `tokenEnv` variable that is unset stops startup. Executor decides which of its calls need approval; the bot only relays that pause. It does not add a second approval from the read/write lists. An interactive pause is the existing card. A scheduled run cannot wait: the call is still sent, and if Executor returns approval-required the tool fails with `needs approval; not available in scheduled runs` plus the tool path. No card is posted and resume is not called. A server with no `tools` list of its own uses Executor's lists and the same rule. Composio has its own list, so a write there is still refused in a scheduled run before it is sent. `sandbox_code_task` with `writes=true` still waits for its card.

`$DATA_DIR/config.yaml` does not connect servers. Its `mcp_servers` map classifies tools as read or write. Those lists still apply to uncertain results, timeouts, and retries. A server with no `tools` list of its own uses the executor globs in `config.default.yaml`. Write globs win, so `get_or_create` is a write. An `execute` program is a read only when every resolved call is a read: `tools.a.b(...)`, `pick("...")`, a simple alias (`const gh = tools.github.repos` then `gh.getContent(` or `gh.repos.getContent(`, or `const { getContent } = tools.github.repos`). Brackets (`tools["a"]`) and any use that does not resolve stay writes. One write call makes the program a write. A leaf is also a read when a read verb is its own word in the name (`inboxesMessagesList`, `v1ExtractPost`); a write verb in that leaf stays a write, except a trailing HTTP `Post` next to a read verb. The classification rules are detailed under [What counts as a read](#what-counts-as-a-read). There is no webhook ingress for async jobs. Upsy's access token is not copied onto the server entry; the sign-in flow attaches it only when the URL is Upsy's. Discovery rejects a resource or issuer that does not match the one that was requested.

| Service                                | What it adds                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [AgentMail](https://www.agentmail.to)  | an inbox as a tool: receive, reply, send                                                                                                           |
| [Browser Use](https://browser-use.com) | a real browser for pages that need clicking, not just reading                                                                                      |
| [Cal.com](https://cal.com)             | scheduling: availability and bookings as tools                                                                                                     |
| [Exa](https://exa.ai)                  | web search and content extraction. Hosted MCP `https://mcp.exa.ai/mcp` ([docs](https://exa.ai/docs/get-started/exa-mcp)). Key header: `x-api-key`  |
| [Firecrawl](https://www.firecrawl.dev) | crawl a whole site and extract it as clean text                                                                                                    |
| [Fish Audio](https://fish.audio)       | speech synthesis the assistant can call ([MCP](https://docs.fish.audio/overview/mcp))                                                              |
| [GitHub](https://github.com)           | repositories, issues and pull requests ([official MCP](https://github.com/github/github-mcp-server))                                               |
| [Instabox](https://instabox.sh)        | a Linux sandbox as a tool: real shell, browser and persistent disk — run code, build and publish artifacts                                         |
| [Parallel](https://parallel.ai)        | web search, page extraction, and research. Hosted MCP `https://mcp.parallel.ai/mcp` ([docs](https://docs.parallel.ai/integrations/mcp/quickstart)) |
| [TinyFish](https://www.tinyfish.ai)    | web search and page fetch                                                                                                                          |

A personal assistant usually needs them in this order: mail, web, voice, then scraping, browsing, calendar, code and compute. Voice here means the agent producing audio as a tool result: the bot still answers in text, and a voice bubble is not implemented.

Exa and Parallel use the same list as Executor and Composio. Point `MCP_CONFIG_FILE` at a file on the volume (for example `/app/data/mcp.json`) and set `EXA_API_KEY` and `PARALLEL_API_KEY` in the environment. Those names are placeholders for your own keys:

```json
[
  {
    "name": "exa",
    "url": "https://mcp.exa.ai/mcp",
    "tokenEnv": "EXA_API_KEY",
    "tokenHeader": "x-api-key"
  },
  {
    "name": "parallel",
    "url": "https://mcp.parallel.ai/mcp",
    "tokenEnv": "PARALLEL_API_KEY"
  }
]
```

Exa documents the key in `x-api-key` ([MCP docs](https://exa.ai/docs/get-started/exa-mcp)). Parallel accepts `Authorization: Bearer` (omit `tokenHeader`) or `x-api-key` ([MCP docs](https://docs.parallel.ai/integrations/mcp/quickstart), [programmatic use](https://docs.parallel.ai/integrations/mcp/programmatic-use)). With a key, Exa also lists `agent_run` and Parallel also lists `web_research`. Without `tokenEnv`, both stay on keyless search and fetch.

Executor and Composio use those same fields. The Executor v2 cloud URL in [docs/jobs.md](jobs.md) is `https://mcp.executor.sh/mcp` with `tokenEnv` set to `EXECUTOR_TOKEN`. Composio Connect is `https://connect.composio.dev/mcp` with `tokenEnv` set to `COMPOSIO_API_KEY` and `tokenHeader` set to `x-consumer-api-key`. Repeat the URL that `npm run setup` stored when it is different. Other Composio MCP hosts use `x-api-key` and a `userId`.

## Provider sign-in

### Upsy

Upsy (`https://upsy.ai/connect`) has no API key. Setup prints a sign-in link. Paste the final browser URL back, even if the page does not load. The redirect is `http://127.0.0.1:33418/callback` and nothing listens there. Tokens stay in the volume credential `mcp-upsy` and refresh on their own. The same paste works in Telegram or WhatsApp for the bound chat. On WhatsApp the sign-in notice goes to that chat. `--aggregators upsy` does not start a login; it selects Upsy only when a refresh token is already stored. `npm run login` stays ChatGPT/Codex and is not this flow.

### Executor

For **Executor** with limited tools, create a [scoped connection](https://executor.sh/docs/mcp#scoped-connections) in Executor. In `npm run setup`, choose **MCP platform → Executor → OAuth** and paste the HTTPS MCP URL from Executor (it can include `?connection=<id>`). Open the sign-in link and confirm the intended scoped connection. Choose **Automatic** to run tool calls without approval prompts: the scoped connection limits which tools the agent can use, but pi-bot does not ask before a write. Choose **Through your agent** or **In your client** to use Executor's approval prompts. Approve the connection and paste the final loopback URL back into setup even if the page does not load, then save and restart the gateway. Pi-bot checks the grant with Executor before enabling its tools and does not fall back to a token. OAuth credentials stay on the volume and refresh automatically. Choose **Token** instead to keep using a PAT or local key; `EXECUTOR_MCP_URL` and `EXECUTOR_TOKEN` apply to Token mode, not OAuth.

### Self-hosted

Self-hosted is one generic MCP URL, an optional token (credential `mcp-self-hosted`), and an optional header. An empty header sends `Authorization: Bearer`. Another name sends the raw token. An empty token sends no auth header. Optional overrides, none required: `SELF_HOSTED_MCP_URL`, `SELF_HOSTED_TOKEN`, `SELF_HOSTED_HEADER`. A set URL turns the server on even when the menu choice is something else. UsefulSoftwareCo/executor speaks Streamable HTTP at `<origin>/mcp` (local CLI `http://127.0.0.1:4312/mcp`, Docker `http://127.0.0.1:4400/mcp`) with a personal access token or local API key as `Authorization: Bearer`. The Executor menu item is still the one that keeps Executor's approval relay and jobs. runelay speaks Streamable HTTP at `<origin>/v1/mcp` (local app `http://127.0.0.1:4312/v1/mcp`) with a per-agent `rnl_…` key as `Authorization: Bearer`.
