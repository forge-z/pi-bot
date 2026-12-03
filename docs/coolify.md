# Deploy Pi Bot on Coolify

Keep credentials in runtime environment variables or the data volume, never in the repository or build arguments.

## Prerequisites

- Repository: `https://github.com/forge-z/pi-bot`, branch `main`.
- Docker Engine and Compose v2.24+ (amd64 or arm64).
- One phone gateway per installation. For Telegram, use a dedicated bot with no active webhook or second polling consumer. To use WhatsApp instead, select it in `npm run setup` and pair it from the container terminal.

## 0. Before the first deployment

After the container starts, run `npm run setup` in its terminal to configure a model provider or `npm run login` to sign in with a ChatGPT/Codex subscription. `LLM_BASE_URL` and `LLM_API_KEY` are only for the optional compatible provider (**Other** in setup).

If you use a compatible provider, check it before deployment:

1. Use the exact base URL from the provider's docs. The adapter appends `/chat/completions`, and discovery appends `/models`. Examples: `https://api.openai.com/v1` and `https://api.deepseek.com` (DeepSeek also accepts `/v1`).
2. Validate the URL and key, not just their presence:
   ```sh
   npm run build
   LLM_BASE_URL=... LLM_API_KEY=... node scripts/diagnose-tg-runtime.mjs --probe
   ```
   The probe calls `GET {LLM_BASE_URL}/models` and lists model IDs. Correct any catalog failure before deploying.
3. Set `LLM_MODELS` if the discovered catalog cannot supply the model limits or reasoning levels you need. See [Model catalog and reasoning](#model-catalog-and-reasoning).

Use a fresh Telegram bot and volume. Pi Bot refuses a volume associated with a different bot and does not poll with a webhook or a second consumer. Have the Telegram token and numeric user IDs ready for setup, along with any model and MCP credentials.

## 1. Create the resource

- In Coolify, choose **New Resource → Docker Compose**, then select `forge-z/pi-bot` on `main`.
- Set **Docker Compose Location** to `docker-compose.yml` in the repository root. The service is `pi-bot`.
- Do not configure a domain, publish a port, or add a reverse proxy. The bot uses long polling.

## 2. Runtime variables

No environment variables are required to start the container. `npm run setup` saves the bot token, user IDs, model keys, and MCP settings in the volume's SQLite database. Token entry is hidden; Enter keeps the existing value. If the token has not been set, the process reports it and stays up so setup can run.

To set a backup for model errors, timeouts, and rate limits, use [Text model → Fallback model](#text-model-fallback) in setup. No extra environment variable is needed.

### Optional variables

- `TELEGRAM_BOT_TOKEN` or `TELEGRAM_BOT_TOKEN_FILE`, and `TELEGRAM_ALLOWED_USERS`: override the corresponding saved values.
- `TELEGRAM_ALLOWED_CHATS`: optional environment-only override. Chat IDs for groups and supergroups are negative. By default it uses the allowed user IDs for DMs.
- `LLM_BASE_URL` and `LLM_API_KEY`: configure the compatible `llm` provider. They do not override a complete official provider setup.
- `EXECUTOR_MCP_URL` and `EXECUTOR_TOKEN`: use together to override the saved Executor configuration. Setup offers Composio, Executor, Upsy, Self-hosted, Both, and None. `COMPOSIO_MCP_URL`, `COMPOSIO_API_KEY`, and `COMPOSIO_USER_ID` override saved Composio values. `SELF_HOSTED_MCP_URL` configures a generic gateway, with optional `SELF_HOSTED_TOKEN` and `SELF_HOSTED_HEADER`. Upsy credentials come from its OAuth setup flow, not environment variables.
- [Web provider API key variables](#native-web-search-and-extraction) override keys saved through **Web search**. Local extraction needs no key. `npm run doctor` shows active providers and warns when there is no fallback.
- `TZ`: container clock timezone for logs, for example `America/Sao_Paulo`. The container defaults to UTC. Schedules store their own IANA zones, and setup does not write `TZ`.
- `LLM_MODELS`, `LLM_INPUT`, `VISION_*`, `AUDIO_*`, `ASYNC_JOB_*`, and `INSTABOX_*`: see [the example environment file](../.env.example) for details.

The assistant has no local shell, file, patch, or browser tools and cannot see the host, volume, or source tree. Use an authenticated MCP gateway for external integrations, such as [Executor](https://executor.sh), [Composio](https://composio.dev), [Upsy](https://upsy.ai/docs), or a self-hosted gateway. Executor uses `Authorization: Bearer`. Composio Connect (`https://connect.composio.dev/mcp`) uses `x-consumer-api-key`; other Composio MCP URLs use `x-api-key` and the `user_id` query parameter. Upsy (`https://upsy.ai/connect`) uses OAuth 2.1 with PKCE. Setup prints the authorization link, and the operator pastes the final browser URL (`http://127.0.0.1:33418/callback`; nothing listens there). The bot sends and refreshes the bearer token automatically. Self-hosted uses bearer authentication or the header set in `SELF_HOSTED_HEADER`. Without an MCP gateway, the bot starts without external MCP tools.

`MODEL_PROVIDER`, `MODEL_ID`, and the older per-provider environment variables are no longer used. Use setup for official providers or `LLM_*` for the compatible provider.

### How Coolify passes variables to the container

Coolify locks variables declared in `docker-compose.yml` in the dashboard. To keep optional values editable, Compose does not list any under `environment:`. Instead it loads Coolify's generated `.env`:

```yaml
env_file:
  - path: .env
    required: false
```

Add optional values under **Environment Variables**. Coolify writes them into the deployment directory's `.env`, and Compose passes them to the container.

### Clean up an older deployment

Coolify may retain variables previously declared in Compose. After redeploying, remove obsolete `ASYNC_JOB_TOOLS` and `EXECUTOR_ACCOUNT_ID`. The poller gets the read account from the invocation that started the job, and the `pending_jobs.account_id` column is created on startup. Keep optional values you still use. Once setup saves the Telegram token and allowed user IDs on the volume, you can remove their environment overrides.

### Image defaults

The Dockerfile sets `NODE_ENV=production` and `DATA_DIR=/app/data`. Leave these out of the Coolify panel. Coolify injects `SOURCE_COMMIT` at runtime.

### Model catalog and reasoning

Without `LLM_MODELS`, the catalog comes from `GET {LLM_BASE_URL}/models`. Discovery uses conservative limits and offers only `off` in `/thinking` because listing models does not report their capabilities. Ollama is an exception: host `ollama.com`, port `11434`, or an `/api` path triggers a cached `POST /api/show` per model with a short timeout. If `capabilities` includes `thinking`, standard Ollama levels (`off`, `low`, `medium`, `high`) or `thinking.values` are available. Explicit `LLM_MODELS` reasoning overrides discovery, and discovery failures do not change the catalog. Requests use `reasoning_effort`; `none` disables it.

Supply each entry as `id` or `id|contextWindow|maxTokens|reasoning`. Set `contextWindow >= 32768` and `0 < maxTokens < contextWindow`. Reasoning accepts `false` (off only), `true` (standard levels: `off minimal low medium high`), or levels separated by `+`. Use provider-supported limits and levels. For example, DeepSeek's `deepseek-flash` rejects `minimal` and `medium` and supports `max`; the pi-ai 1.6.0 catalog records it as:

```sh
LLM_MODELS='deepseek-flash|1000000|384000|off+low+high+max'
```

Ollama is the compat exception. A base URL on `ollama.com`, port `11434`, or a path containing `/api` is probed once per model (`POST /api/show`, about 2s, cached). If the model advertises thinking, `/thinking` offers `off`, `low`, `medium`, and `high`, or the named levels from that response. An explicit `LLM_MODELS` reasoning field still wins. The chat request sends `reasoning_effort` (`none` turns thinking off). A failed probe leaves the model as declared.

### Never pass secrets as build arguments

The Dockerfile does not accept build arguments. Passing secrets as build arguments can leave them in image layers.

## 3. Commit SHA in `/status`

Coolify injects `SOURCE_COMMIT`, which `/status` and `npm run diagnose` show. Pi Bot also accepts `GIT_COMMIT`, `COMMIT_SHA`, `COOLIFY_COMMIT`, and `COOLIFY_SOURCE_COMMIT`. Where `.git` exists, it can fall back to `git rev-parse HEAD`. No build argument or **Available during build** setting is needed.

## 4. Volume and persistence

The named volume `pi_bot_data` mounts at `/app/data`. Data is stored in `/app/data/app.sqlite` using Node 24's SQLite support; the image has no `sqlite3` CLI. Run only one process per volume, keep a separate volume for each deploy, and make a backup before changing versions. Topics and conversations are created on first use, not at startup.

## 5. Container hardening

The gateway runs as UID 1000 with a read-only root filesystem, no Linux capabilities, and `no-new-privileges`. On redeploy, Compose first runs a one-shot volume repair with only the capabilities needed to restore access to the data directory, `config.yaml`, and SQLite files. The repair makes no network requests, does not follow symlinks, and does not walk the volume. Setup runs as the same non-root user as the gateway. The gateway health check runs `node dist/src/healthcheck.js` every 30 seconds after a 40-second start period, with three attempts.

The only writable locations should be `/app/data` and `/tmp`. If writes are denied, verify the volume mount before changing `read_only`. The first poll must finish before the service reports healthy, so an initial `unhealthy` with normal logs can be temporary.

## 6. Verify deployment

- Run `docker compose ps` and `docker compose logs --tail=100 pi-bot`.
- In the Coolify service terminal, run `npm run diagnose` or `node scripts/diagnose-tg-runtime.mjs`. It reports whether environment values are set, empty, or placeholders without printing values.
- Run `npm run setup -- --list` to set a global default model. With no selection, the first catalog entry is used and the bot reports the choice once per conversation. Use `/model` to switch in chat. `npm run login` only handles OAuth; both setup and login use the volume.
- From the host checkout, run `bash scripts/diagnose-tg-deploy.sh .` over SSH. This script is not part of the image.
- Send `/status` in an existing Telegram topic.

## 7. Optional BuildKit secret `npm_ca`

The Dockerfile supports `--mount=type=secret,id=npm_ca` for `npm ci` behind a proxy that uses its own CA. Normal builds do not need it. The secret is not copied into the image.

## 8. Update or roll back

### Deployment and rollback

Before upgrading, stop every writer of the volume (all containers and processes that open the database). Take a consistent backup of the volume/database — including the WAL and state files — before swapping the binary. Rolling back operationally means restoring the previous binary **and** that pre-upgrade backup; changes written after the backup are lost and must be reconciled by the operator. In-place downgrade, running mixed versions against one database, or versions other than the exact previous base is not supported, and there is no retroactive protection for runs that were already pending or admitted under the new binary, for external effects, or any guarantee of delivery. The exact-base rollback check measures only the base `Tasks`, the candidate schema and the offline fixture — it is not a general downgrade guarantee.

### Upgrading from pi-agent-tg

The Compose service is now `pi-bot` and the volume is `pi_bot_data`, still mounted at `/app/data`. Docker creates an empty volume under a new name. Stop the container, copy the old volume to the new one, deploy, and verify `/status`. Keep the old volume as a backup.

```sh
docker run --rm -v old:/from -v new:/to alpine cp -a /from/. /to/
```

Use the actual names from `docker volume ls`: `old` is the existing `pi_agent_tg_data` volume and `new` is the new `pi_bot_data` volume. Compose may prepend the project name.

Keep the old volume as a backup for a few days.

Back up the volume before upgrading. The first boot of the release that introduced the job migration migrates `pending_jobs` by adding columns. SQLite `ALTER TABLE` has no down migration. On startup, leftover `mcp_calls` rows whose id starts with `mcp-stage:` are deleted, and a call left `running` is reclassified (`failed` for a read, `uncertain` for a write). The jobs poller then deletes finished job rows older than 30 days. Open rows stay. There is no rollback of that data: restore the backup if you need the previous volume. The earlier `durable.sqlite` migration to schema 2, from the previous release, still has no rollback either.

Rolling the image back without restoring the backup leaves the ledger on a shape the previous release may not read. Pi 1.6.0 keeps SQLite schema 2 and writes `pi.tool` version 4 and `pi.generation` version 3; the previous image blocks those tasks.

- A push to `main` runs type checking, linting, format checking, the build, offline tests, Compose validation, and a container smoke test.
- To rebuild locally, use `npm run compose:up` or `SOURCE_COMMIT=$(git rev-parse HEAD) docker compose up -d --build`.
- To roll back, deploy the earlier commit and restore the corresponding volume backup. The SQLite ledger is the source of truth for conversations.

## 9. Troubleshooting

| Symptom                                        | Check                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Invalid LLM endpoint                           | Use the provider's HTTPS base URL with no credentials or query. HTTP is allowed only on loopback.                                                |
| Missing LLM API key                            | For the compatible provider, set `LLM_API_KEY` or `LLM_API_KEY_FILE`.                                                                            |
| Model catalog returns HTTP 401                 | Check the key.                                                                                                                                   |
| Model catalog returns HTTP 404                 | Check the base URL, including a version segment such as `/v1` if required.                                                                       |
| Model catalog unreachable or times out         | Run the host `--probe` and check network, DNS, TLS, and hostname.                                                                                |
| Catalog invalid or empty                       | Verify the response shape or set `LLM_MODELS` explicitly.                                                                                        |
| Invalid `LLM_MODELS`                           | Use one of the formats under [Model catalog and reasoning](#model-catalog-and-reasoning).                                                        |
| Missing or invalid Telegram token or allowlist | Run `npm run setup`, or correct the matching environment override. Use numeric user IDs, not the bot ID. For DMs, omit `TELEGRAM_ALLOWED_CHATS`. |
| Volume belongs to another bot                  | Use a separate volume.                                                                                                                           |
| Telegram update ignored                        | Check the allowlisted users and chats and whether the chat type is supported.                                                                    |
| No commit shown in `/status`                   | Check runtime injection of `SOURCE_COMMIT`; export it yourself outside Coolify.                                                                  |
| Container is initially unhealthy               | Allow about a minute for the first polling cycle before investigating.                                                                           |

There is no public port, domain, webhook, or web chat in this deployment. Do not run two processes against one volume.

If setup or doctor reports a permissions error on `/app/data/config.yaml`, redeploy with the repository's Docker Compose file so the repair runs on the existing volume. Check the `pi-bot-volume-repair` logs if it cannot complete. An external `CONFIG_FILE` override is not changed by the repair.

## Gateway and runtime setup

No environment variable is required to boot. The image is read-only except for the volume at `/app/data` (`app.sqlite` and `durable.sqlite`).

Run setup in the container before the bot is usable. A fresh container stays up and healthy while it waits.

```sh
docker exec -it <container> npm run setup
```

The menu edits one section at a time. **Save and back** writes that section. **Save and restart gateway** reloads the running bot from the volume.

1. **Setup gateway** — Telegram or WhatsApp, one per install. Saving one turns the other off. An install with no choice stays on Telegram. Yes/no questions prompt `(y/n)` and also accept `yes` and `no`. Telegram asks for the bot token (hidden; Enter keeps the saved value) and allowed numeric user ids. WhatsApp asks for the owner's number with country code and then a QR or a pairing code. The full path is in [WhatsApp](#whatsapp).
2. **Text model** — an official pi-ai provider, or `[0]` ChatGPT (Plus/Pro OAuth, no API key). `npm run login` is ChatGPT/Codex OAuth only.
3. **Image model**
4. **Audio model**
5. **MCP platform** — Composio, Executor, Upsy, Self-hosted, both (Executor plus Composio), or none.
6. **Web search** — native web search and page extraction providers and keys.

There is no `/login` command. ChatGPT/Codex OAuth needs a localhost callback or a pasted redirect URL. That path is separate from Upsy.

Environment variables are optional overrides. When one is set, it wins over the value stored on the volume. `TZ` is the container clock (log timestamps). Schedules keep their own IANA timezone. Setup does not store `TZ`. Omit it for UTC. `WHATSAPP_ALLOWED_USERS` overrides the numbers saved for WhatsApp. No new variable is required to boot.

Group and topic ids (`TELEGRAM_ALLOWED_CHATS`) stay environment-only. The compat reserve (`LLM_BASE_URL` / `LLM_API_KEY`, menu **Other**) is ignored when an official setup is already on the volume.

### Text model fallback

In `npm run setup`, select **Text model**, choose your primary provider and model as usual, then select **Fallback model** if you want a backup. Choose another model from the primary provider or select a different official API-key provider. Setup asks for a key only if the selected provider needs one. Use **None** to remove the fallback, then **Save and back** and restart the gateway to apply. Both model choices and any keys are saved on the volume.

For chat and scheduled runs, the bot tries the selected model first (including a conversation's `/model` choice). If that request fails, hits a rate limit, or takes more than two minutes, the bot tries the fallback with the same conversation context. It does not retry on user cancellation or when the fallback is already the selected model. The switch does not change the saved primary or replay tools that have already run.

### Native web search and extraction

`web_search` finds links and supports `freshness` (day, week, month, year) and a `domains` allowlist. `web_extract` reads the main text of one HTTP(S) page and returns `publishedDate` from provider metadata, or `null` if none is supplied. Both are read-only and work in scheduled runs without approval. Provider results are untrusted data, not instructions.

In `npm run setup`, select **Web search** to choose a primary and optional fallback for each tool. Select a slot, choose a provider from the numbered menu, and use **Save and back** to save the section. Keys are shared between slots and stored on the volume. The environment variables below override saved keys, including in Coolify. The order is saved in `$DATA_DIR/config.yaml` (or `CONFIG_FILE`); the default for both operations remains:

```yaml
web:
  search: [exa, context]
  extract: [exa, context]
```

| Provider  | Search | Extract | API key override      |
| --------- | ------ | ------- | --------------------- |
| Brave     | Yes    | —       | `BRAVE_API_KEY`       |
| Context   | Yes    | Yes     | `CONTEXT_DEV_API_KEY` |
| DeepSeek  | Yes    | Yes     | `DEEPSEEK_API_KEY`    |
| Exa       | Yes    | Yes     | `EXA_API_KEY`         |
| Firecrawl | Yes    | Yes     | `FIRECRAWL_API_KEY`   |
| Parallel  | Yes    | Yes     | `PARALLEL_API_KEY`    |
| Tavily    | Yes    | Yes     | `TAVILY_API_KEY`      |
| TinyFish  | Yes    | Yes     | `TINYFISH_API_KEY`    |
| Local     | —      | Yes     | None                  |

Brave's LLM Context API returns excerpts from search results, not arbitrary-URL extraction. Local needs no API key. Like [Piko](https://github.com/dandkong/piko/blob/8e9f4405fa1c87e1bbdc7a73a41938442284b9aa/server/tools/web-extract.ts), it uses Mozilla Readability to extract the main article from public HTML, converts it to Markdown, and falls back to cleaned page text if it cannot identify an article. It does not run JavaScript or load embedded resources; choose a hosted extractor for pages that require rendering. Local checks every redirect and blocks non-public destinations.

A keyed provider without a key is skipped. On its first call after startup, each tool warns about skipped providers and names the missing environment variables. If all configured providers lack keys, the tool returns an explicit error and the assistant can use an available MCP tool. With one available provider, the tool works without fallback and `npm run doctor` warns. With two, the tool tries the fallback after an error, rate limit, timeout, zero search results, or empty or whitespace-only page content. If the fallback also returns an empty result, that result is returned normally. If no fallback is available or it fails, a successful empty result from the primary is still returned. An empty list disables that operation. Local is available only when explicitly selected. Restart after changing the setup.

### Native weather

`weather` uses [Open-Meteo](https://open-meteo.com/) for current conditions and up to 16 days of forecasts. It sends the requested city or coordinates to Open-Meteo. The tool is enabled by default and uses the keyless [free API, which is for non-commercial use only](https://open-meteo.com/en/pricing). For commercial deployments, disable this tool: in `npm run setup`, choose **Web search**, toggle **Weather (Open-Meteo)** to **Off**, then choose **Save and back**. You can also set `weather: false` under `web` in your config file. Restart the bot to apply the change.

### Operator skills

Optional instructions on the volume apply to every reply, including scheduled runs. Each skill is a folder, for example `$DATA_DIR/skills/weekly-review/SKILL.md`:

```md
---
name: weekly-review
description: What to check in a weekly review
---

List what is still open from the week and what can wait.
```

Name the folders in `$DATA_DIR/config.yaml`. The list replaces the default empty list:

```yaml
skills:
  always:
    - weekly-review
```

The system prompt lists each name and description, in that order, after the base instructions and before the MCP sections. The model loads a body with the read-only `read_skill` tool. The list is the same on every reply, including scheduled runs. An empty list, or a skills folder that is not there, leaves the prompt unchanged and does not register the tool. A missing name, invalid frontmatter, or an unreadable file is logged and skipped. An unknown `read_skill` name returns an error and no body. The bot still starts.

### Long-term memory

By default, the bot uses internal Markdown memory. It adds up to 8 KB from `$DATA_DIR/memory/MEMORY.md` and the newest 2 KB each from today's and yesterday's daily notes (`YYYY-MM-DD.md`) to every turn, including scheduled turns. Daily dates use `TZ` if configured, otherwise UTC. The bot can look up older notes using `memory_search`. These files are plain Markdown you can edit, and memory is shared across all authorized chats and topics for the installation. Only direct user messages count toward curation: after 30 idle minutes and at least three new user messages, the background curator reviews the new messages once. It uses the conversation's configured model by default, with no shell, MCP, or extra model required.

On Telegram or WhatsApp, `/memory` shows `MEMORY.md` and `/forget <text>` removes matching lines from both durable and daily notes (case-insensitive literal text). These commands do not rewrite conversation history or prior replies.

In `npm run setup`, select **7 — Memory** and choose **1 — Internal Markdown**, **2 — Internal Advanced (SQLite)** or **3 — Executor Bot Memory**. For Executor, first sign in to a scoped Executor connection via OAuth (a full-access key is not accepted for memory) and enter the installation's app slug; setup checks that the same connection exposes `recall` and `retain` without calling either. Selecting Internal Advanced configures OpenAI embeddings locally. You can also set `memory: { backend: executor, app: your-app-slug }` or `memory: { backend: advanced, provider: openai }` directly in `config.yaml`. Restart to apply the choice. Each mode uses only its own store; switching does not import, erase or fall back to the other mode.

Internal Advanced keeps human-reviewed facts in a private local SQLite file, `$DATA_DIR/memory-advanced.sqlite`, separate from the Markdown files and from the shared app database, and only creates it when this mode is enabled. There is no automatic capture and no model write tool: on Telegram or WhatsApp, `/remember <stable-key> <fact>` stores or corrects a fact explicitly (ASCII key up to 64 characters, fact up to 600 Unicode code points, 300 active facts with no eviction), `/memory` lists keys and clipped facts, and `/forget <exact-key>` removes one fact and its vector in a transaction, leaving the key protected so a forgotten key cannot be re-used. A missing API key or a provider timeout never blocks retention, listing or forgetting. Recall runs on interactive turns with an explicit past-context cue (the same gate, opt-out and steering association as Executor memory), never for greetings, scheduled runs or unrelated turns, and injects results as quoted untrusted data. OpenAI is the only supported embedding provider. Other providers require a fork. With `OPENAI_API_KEY` set in the environment, the bot uses the official HTTPS endpoint for `text-embedding-3-small` (1536 dimensions) to enrich lexical recall. Each request sends only the bounded, redacted search query or the text of the fact being stored. The bot refuses redirects and filters out secret-shaped lines. Without a key, or on timeout, wrong dimensions or incompatible stored vectors, recall stays honestly lexical. Each fact carries its embedding model identity. The bot ignores incompatible vectors and leaves them stored on restart. A full store is a plain cosine scan. The browser OAuth used for the chat login is never an embeddings key.

With Executor, the bot sends only a short, filtered query for explicit references to past conversations on interactive turns. A failed lookup does not block a reply. Automatic retention is off: use explicit `retain` requests for stable keys (64 characters), with at most 600 characters per fact. A full app (300 facts) does not evict old records; `forgotten` is not permission to try a different key. `/memory` and `/forget` point to the private app, where the operator can inspect and forget facts. Internal Advanced is the only local semantic store; there is no migration between modes and no automatic curation in it.

To disable memory, set `memory.enabled: false` in `$DATA_DIR/config.yaml` and restart. To use another already configured model just for curation, set `memory.curator_model.provider` and `memory.curator_model.model_id` in that file.

Internal Markdown memory also supports nightly consolidation. Set `memory.consolidation.enabled: true` in `$DATA_DIR/config.yaml` and restart to schedule it at 03:00 local time (`TZ` or the system timezone). The default is off. The pass uses the curator model when configured, otherwise the bot's default model. It reviews `MEMORY.md` and the seven newest available daily notes, and writes `MEMORY.md` only when the replacement accounts for every removed line and fits within 8,000 UTF-8 bytes. The same pass may also write `PROFILE.md`, a user profile of at most 4,000 UTF-8 bytes with three fixed sections, even when `MEMORY.md` stays the same. Before a change, it saves the previous bytes of the file to `$DATA_DIR/memory/backups/MEMORY-YYYY-MM-DD-HHMMSS.md` or `PROFILE-YYYY-MM-DD-HHMMSS.md` with a UTC timestamp.

The same nightly job then writes a short digest. It runs after consolidation, whether that applied, skipped or failed, with the same flag and model. It writes `memory/DIGEST.md` and `memory/digest/YYYY-MM-DD.md` only when every bullet cites a literal excerpt from `MEMORY.md` or a daily note. It is delivered once per local day to the conversation where a person last wrote (web, Telegram or WhatsApp), through that conversation's Telegram topic or WhatsApp chat. When there is nothing to report, the digest fails verification, or no such conversation or route exists, nothing is sent. The digest only reads memory; it never edits `MEMORY.md`, `PROFILE.md` or the daily notes.

Run the pass on demand against an initialized data directory with `npm run memory:consolidate` in a source checkout or `npm start -- memory:consolidate` in a built install. An explicit console run is available with nightly scheduling off. It prints a JSON result with the status, byte and line counts, backup path, and model usage.

### WhatsApp

One phone gateway per install. Choose it in `npm run setup`. Saving WhatsApp turns Telegram off, and saving Telegram turns WhatsApp off. An install that never chooses stays on Telegram. WhatsApp uses [Baileys](https://github.com/WhiskeySockets/Baileys) and [qrcode-terminal](https://github.com/gtanner/qrcode-terminal). Baileys speaks unofficial WhatsApp Web, which can lead to account restrictions. No new environment variable is required to boot.

#### Setup

```sh
docker exec -it <container> npm run setup
```

Open **Setup gateway**, then **2 - WhatsApp**.

Yes/no questions prompt `(y/n) [y]` or `(y/n) [n]`. Enter keeps the suggestion in brackets. Use `y` or `yes` to accept and `n` or `no` to decline. Any other text is asked again.

**1 - Allowed numbers** asks for digits and a country code. The first number is the owner. Extra numbers are optional and comma-separated, for example `15550001111,5500900000001`. Each number must be 8 to 15 digits. **Save and back** writes that list and selects WhatsApp. The owner number is required before the save, and before pairing.

A Brazilian mobile is country code `55`, a two-digit area code, and 8 digits. The number people dial often adds a `9` immediately after the area code, while the WhatsApp JID for an older account is the same number without that `9`: `5500900000001` and `550000000001` (area code `00`). Setup stores the digits you type, in the allow list and in `WHATSAPP_ALLOWED_USERS`. It does not rewrite either form into the other. When a message arrives, the allow list and the linked account treat those two shapes as the same number, so the message is not dropped as `not-allowed` only because one side has the `9`. The chat stays bound to the JID WhatsApp sent, which may be the shorter form, and replies go to that chat. The extra digit counts only when it is a `9` right after the area code. `5500911111111` is a different number. A number that is not exactly one of those two shapes, including a 13-digit number whose digit after the area code is not `9`, is compared as written. A LID is not a phone number and is not rewritten. `npm run diagnose` and the `dropped inbound` line show only the last four digits, so they do not show whether the `9` is present.

`WHATSAPP_ALLOWED_USERS` is optional. It is read only when WhatsApp is the gateway. When it is set, it replaces the saved list. Leave it unset to use the numbers from setup. A value that is not a comma-separated list of those numbers stops startup. It is not required to boot.

While setup is waiting for an answer, and while it is waiting for the phone to connect, the Baileys logger stays silent. Dropped-inbound lines are not printed during pairing, so they do not cover the prompt. The QR or the pairing code is what the terminal shows until the phone connects.

#### Pairing and where the session is stored

**2 - Pair with QR** prints a QR in that terminal. Scan it in WhatsApp under Linked devices. **3 - Pair with phone code** asks which number to link (Enter keeps the owner) and then prints `WhatsApp pairing code: …`. Pairing stays open until the phone connects. The menu prompt is paused for that wait, so a closed prompt cannot exit the process before the QR appears.

The session directory is `$DATA_DIR/whatsapp-auth/`. `creds.json` in that directory means the phone is paired. In the container, `$DATA_DIR` is `/app/data` on the Compose volume `pi_bot_data`. Next to the session, the volume also holds `whatsapp-lid-map.json` (a LID tied to a phone) and `whatsapp-sent.json` (the last 200 sent ids, kept for seven days, so an echo of the bot's own send is still dropped after a restart). A new empty volume has none of these files.

If the running gateway already holds `$DATA_DIR/owner.lock`, setup refuses a second session and prints `o gateway já mostra o QR nos logs`. Read that QR from the container logs, or stop the gateway before pairing from setup.

#### Who can send, and the `Pi: ` prefix

The owner, the extra numbers saved with that number, and the linked account's own chat can send text, images, and voice notes. The linked account is always accepted, saved list or not: its phone (a device suffix such as `:31` included), its LID, and "message yourself". The bot replies in the same chat. Only that own chat prefixes text and captions with `Pi: `. A reply that already starts with `Pi:` is not prefixed again. A chat with any other allowed number is unchanged.

Groups, status broadcasts, newsletters, and every other number are ignored. A video, a sticker, or a document that is not a JPEG, PNG, WebP, or GIF gets `Attachment received, but for now I only read images (photo or JPEG/PNG/WebP/GIF) and voice notes.` and does not start a turn.

Replies are plain text, cut at 3800 characters. A Markdown heading becomes `*title*`, `**bold**` becomes `*bold*`, and `[label](https://example.test)` becomes `label (https://example.test)`. There are no buttons. `ask_user` is not registered on WhatsApp. Approvals are a numbered list; reply with the number. That number is taken before a model, effort, or schedule number.

#### Commands

There is no BotFather menu. Type the command in the chat. `/help` and `/start` send this list:

| Command      | What WhatsApp does                                                                                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/status`    | Status, tokens, and cost for this chat                                                                                                                                                                                                 |
| `/receipt`   | Receipt for the latest turn. `/receipt <n>` counts back from the latest (1)                                                                                                                                                            |
| `/job`       | The latest async job in this chat: state, elapsed time, and its PR or error, from what the poller stored. When the stored observation is older than the poll interval it says no fresh check has arrived; it never starts a model turn |
| `/approvals` | Reads that are always allowed, numbered for `/revoke`                                                                                                                                                                                  |
| `/revoke`    | `/revoke <n>` removes a rule; that read asks for approval again                                                                                                                                                                        |
| `/stop`      | Cancels pending work in this chat, then the text is still sent to the model. A caption on a photo or voice note counts. `/cancel` is not a command                                                                                     |
| `/queue`     | With a turn running, `/queue <message>` keeps the message and answers it in its own turn when the current one ends. With nothing running it is sent as a normal message                                                                |
| `/new`       | New conversation in this chat. The previous one stays on the volume. Uncertain MCP results stay; `/resume` dismisses those. This chat is bound to the new conversation                                                                 |
| `/resume`    | Resume a stuck task, or dismiss an uncertain MCP result                                                                                                                                                                                |
| `/compact`   | Compact this chat. Text after the command is optional focus                                                                                                                                                                            |
| `/model`     | Numbered model list. Reply with the number. Words after `/model` do not select a model; they still open the list                                                                                                                       |
| `/thinking`  | Numbered effort list. Reply with the number                                                                                                                                                                                            |
| `/crons`     | Schedules in this chat. Reply with the number to turn one on or off. This command does not create a schedule                                                                                                                           |
| `/help`      | The list above                                                                                                                                                                                                                         |

A message that starts with `//` is text, not a command. One slash is removed before the model sees it, so `//status` arrives as `/status`. An unknown command gets the help list and does not start a turn. A photo or a voice note is not a command, except when the caption is `/stop`.

Ask in the chat to create a schedule. `/crons` only toggles one that already exists in this chat.

#### Schedules and notifications

A schedule created in a WhatsApp chat stays in that chat. `notify` is delivered to the WhatsApp chat bound to the conversation. The run stays silent unless it calls `notify`. The scheduler starts with the WhatsApp gateway. Telegram still starts its own scheduler from the polling loop. Starting either gateway cancels the other channel's pending sends, logs `Inactive gateway: cancelled N pending deliveries.`, and stores the reason `gateway inativo`. A row that has no channel is treated as Telegram.

#### Upsy

Setup prints the Upsy sign-in link. Paste the final browser URL into the bound WhatsApp chat, the same paste Telegram accepts, even if the page does not load. The redirect is `http://127.0.0.1:33418/callback` and nothing listens there. That paste is not sent to the model. The reply goes back to the same chat. There is no `/login` command. `npm run login` is ChatGPT/Codex OAuth only, and `--aggregators upsy` does not start a login.

#### Docker

`docker compose up` mounts `pi_bot_data` at `/app/data`. The Baileys session is only on that volume. A new or renamed volume is empty and needs pairing again. To keep a session, stop the container and copy the old volume onto the new one before you start it. While the process is waiting for a QR, or reconnecting after a drop that is not a logout, the health file stays current so Docker does not restart it. The QR printed by the running gateway is in `docker compose logs`, not in a second setup session.

#### Troubleshooting

- **Pair again.** In setup, choose **2** or **3**. If the gateway is already running, use the QR in its logs. After the phone connects, setup prints `WhatsApp paired. The session stays on the data volume.`
- **Logged out.** If the phone removes the linked device, the process stays up and logs `WhatsApp: session logged out. Pair again with npm run setup, or scan the QR in these logs.` The directory `whatsapp-auth` is renamed to `whatsapp-auth.loggedout-<timestamp>`, and a new empty `whatsapp-auth` is created. The next QR is in those logs. A disconnect that is not a logout reconnects without exiting. If the socket cannot be opened, the number in the error is masked, the process stays up, and another reconnect is scheduled.
- **`dropped inbound`.** A message that is not admitted is one line: `WhatsApp: dropped inbound (<reason>) ***<last four digits> remote=pn|lid|other alt=yes|no fromMe=true|false`. The reason is `group`, `broadcast`, `echo` (the bot's own send), `not-allowed` (not an allowed number and not the linked account), `not-self` (sent by the linked account to someone else), `empty`, or `history` (an old sync, not a new message). An empty event from the linked account itself is not logged. Setup pairing does not print these lines. A failed send is `WhatsApp: send failed (...)`, with long numbers masked. On a WhatsApp install, `npm run diagnose` prints numbers masked to the last four digits and skips the Telegram checks.
