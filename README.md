English | [Português (BR)](README.pt-BR.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/c-wordmark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo/c-wordmark-on-light.svg">
    <img alt="Pi Bot" src="assets/logo/c-wordmark-on-light.svg" width="360">
  </picture>
</p>

# Pi Bot

Pi Bot is a personal AI assistant for Telegram or WhatsApp. It runs headless on Node.js and SQLite, with the [Pi](https://pi.dev) harness and `@earendil-works/pi-durable` for conversation history and execution. A Docker deployment uses one bot container and one data volume.

**Beta.** Ready for day-to-day use. Configuration and commands may change between releases. [Project site](https://forge-z.github.io/pi-bot/).

## Requirements

- Node.js 24 or newer for a bare Node install, or Docker Engine with Compose v2.24+.
- A Telegram bot token and allowed numeric user IDs, or a phone to pair with WhatsApp. Choose one gateway per installation.
- Credentials for a supported text model, or ChatGPT Plus/Pro for ChatGPT/Codex OAuth.
- A writable, persistent `DATA_DIR`. Keep the whole directory across restarts and upgrades, including `app.sqlite`, `durable.sqlite`, SQLite sidecar files, configuration, credentials, WhatsApp session files, memory, skills, and task artifacts.

## Quick start

Clone the repository.

```sh
git clone https://github.com/forge-z/pi-bot.git
cd pi-bot
```

### Docker Compose

```sh
cp .env.example .env
docker compose up -d --build
docker compose exec pi-bot npm run setup
```

Compose mounts the named volume `pi_bot_data` at `/app/data` (`DATA_DIR`). The container can start before setup, and every entry in `.env` is optional. Choose **Save and restart gateway** after setup.

### Bare Node

```sh
npm ci
export DATA_DIR="$PWD/data"
mkdir -p "$DATA_DIR"
npm run build
npm run setup
npm start
```

Use the same `DATA_DIR` each time you start the bot. In either install, choose **Setup gateway** and **Text model** in setup, then send `/status` in an allowed chat to verify the connection.

## Configuration

Pi Bot loads [config.default.yaml](config.default.yaml) and overlays `$DATA_DIR/config.yaml` (or the path set in `CONFIG_FILE`). Dictionaries merge recursively, lists replace the entire default list, and `null` removes a key. The usual path is `/app/data/config.yaml` in Docker or `./data/config.yaml` in the bare Node setup above.

Rebuild after code changes (`docker compose up -d --build` or `npm run build`). Restart the gateway after configuration changes. Environment overrides take precedence over saved values. See [.env.example](.env.example).

Setup also configures image and audio models, MCP, and web tools. See [gateway and runtime setup](docs/coolify.md#gateway-and-runtime-setup) for model fallback, web search, weather, skills and memory, and [WhatsApp setup and troubleshooting](docs/coolify.md#whatsapp) for pairing and chat behavior.

See [model catalog and reasoning](docs/coolify.md#model-catalog-and-reasoning) for provider-specific settings, including Ollama.

### WhatsApp Agent Platform (optional)

WhatsApp's official third-party agent API is a separate, optional channel; it is off by default. To use it:

1. In WhatsApp, open **Settings > Agents** and create an agent.
2. In the agent's chat, open **Chat info > API key** and copy the key.
3. Run `npm run setup`, open **Setup gateway** and choose **3 - WhatsApp via API (official agent platform)**.
4. Paste the key. The wizard checks it with one request, saves it on the volume only if the platform accepts it, then **Save and restart gateway**.

If `WA_AGENT_TOKEN` (or `WA_AGENT_TOKEN_FILE`) is set, the wizard offers to use it, and it overrides the saved key at boot. Choosing Telegram or WhatsApp (Baileys) again switches back and leaves the agent key and state on the volume. Advanced: you can instead set `WA_AGENT_TOKEN` and `whatsapp_agent.enabled: true` in `$DATA_DIR/config.yaml` by hand.

Limitations: the agent can only talk to the WhatsApp account that created it (no groups, no other chats). Agents are available only in some countries. These conversations are **not end-to-end encrypted**: they pass through Meta and are processed by the model provider, so do not use the channel for data that requires E2EE. See [WhatsApp Agent Platform channel](docs/whatsapp-agent.md).

## Commands

Telegram registers its command menu automatically. On WhatsApp, type commands into the chat.

| Command                | What it does                                                           |
| ---------------------- | ---------------------------------------------------------------------- |
| `/model`               | Choose a model for this conversation.                                  |
| `/thinking`            | Choose the model's reasoning effort.                                   |
| `/crons`               | Manage schedules on Telegram or toggle existing schedules on WhatsApp. |
| `/goal`                | Watch for a condition or PR merge on Telegram.                         |
| `/new`                 | Start a new conversation and retain the previous one.                  |
| `/resume`              | Resume work parked after a crash or dismiss an uncertain MCP outcome.  |
| `/stop`                | Cancel current work.                                                   |
| `/queue <message>`     | Hold a message for the next turn if the bot is busy.                   |
| `/compact [focus]`     | Compact conversation history, optionally with a focus.                 |
| `/status`              | Show model, usage, MCP servers, current run, and version.              |
| `/receipt [n]`         | Show a turn receipt, counting back from the latest.                    |
| `/telemetry [hours]`   | Show turn latency and token telemetry for the given hour window.       |
| `/proactivity on\|off` | Pause or resume proactive announcements and scheduled alerts.          |
| `/job`                 | Show the latest async job's state, elapsed time, and PR or error.      |
| `/approvals`           | List reads you have always allowed.                                    |
| `/revoke <n>`          | Remove an always-allow rule.                                           |
| `/memory`              | Show saved memory.                                                     |
| `/forget <text>`       | Remove matching lines from the Markdown memory.                        |
| `/help`                | Show chat help.                                                        |
| `/start`               | Show chat help.                                                        |

See [chat commands and active turns](docs/durable-tasks.md#chat-commands-and-active-turns) and [persistent goals](docs/durable-tasks.md#persistent-goals) for behavior and examples.

## MCP

Use **MCP platform** in setup to connect Executor, Composio, Upsy, or a self-hosted gateway.
For a custom server list, set `MCP_CONFIG_FILE` or `MCP_SERVERS_JSON`. That list replaces the servers selected in setup.
An entry in that list may set `mode` to `direct` or `deferred`. A deferred server keeps its tool schemas out of the prompt until the model loads them with `tool_search`; tools named in `alwaysLoad` stay offered. An entry without `mode` is deferred when its tool schemas outside `alwaysLoad` exceed `mcp_defer_above_bytes` in `config.yaml` (default `16000` bytes, `0` turns this off); otherwise it stays direct. An explicit `mode` is never overridden. Servers chosen in setup follow the same rule. The limit is read at startup.
See [MCP configuration and sign-in](docs/mcp-uncertain.md#connect-mcp-servers) for credentials, server examples, and tool classification.

## Subagents

Set `subagents.enabled: true` in `$DATA_DIR/config.yaml` and restart to enable delegation.
Subagents use the same model for read-only MCP work and return their final text. `/stop` stops them.
See [subagent setup and limits](docs/subagents.md).

## Async jobs

Registered async jobs run beyond the chat turn. A poller reports state and delivers results to the originating chat or topic.
Use `/job` for the latest stored observation.
See [job manifests and sandbox setup](docs/jobs.md).

## Durable tasks

Ask in chat to create a durable task with a goal, or to steer a running task by ID.
Review the Markdown artifact and accept its current version, or reject it with a reason to request another attempt.
An interrupted task can be rejected the same way to run it again.
Code jobs dispatched from a task report back to its original chat. See [durable task workflows](docs/durable-tasks.md).

## Security

- Approval decisions come from the user. Pi Bot never accepts an approval on the user's behalf.
- Protect the host and data volume, which contain chat history, credentials, and ledgers. Treat MCP output as untrusted data. See [verification and runtime limits](docs/verification.md).
- The optional [WhatsApp Agent Platform channel](docs/whatsapp-agent.md) is not end-to-end encrypted. Do not use it for data that requires E2EE.
- The repository runs Gitleaks secret scanning. See [secret scanning](docs/secret-scanning.md) for the workflow and local command, and [uncertain MCP outcomes](docs/mcp-uncertain.md) for handling writes with an unknown result.

## Upgrade and rollback

Stop every writer before upgrading. Take a consistent backup of the entire volume and its databases, including SQLite WAL and state files, before swapping the binary. Roll back by restoring both the previous binary and that pre-upgrade backup. Run only one version against a database at a time. See [deployment and rollback](docs/coolify.md#8-update-or-roll-back).

## Repository layout

| Path                                       | Contents                                   |
| ------------------------------------------ | ------------------------------------------ |
| [src/](src/)                               | Gateway, runtime, and tools                |
| [test/](test/)                             | Tests                                      |
| [scripts/](scripts/)                       | Setup, diagnostics, and deployment scripts |
| [docs/](docs/)                             | Operator references                        |
| [docker-compose.yml](docker-compose.yml)   | Container services and data volume         |
| [config.default.yaml](config.default.yaml) | Shipped defaults                           |
| [CHANGELOG.md](CHANGELOG.md)               | Release history                            |

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md).
