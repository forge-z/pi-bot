# Durable tasks

From a Telegram or WhatsApp chat, ask Pi Bot to create a durable task and give it a goal. The scheduler runs the goal in a separate conversation. Ask in the original chat to list tasks, check their status, or steer a running task using its ID.

To choose a model, say “run this task with opencode/glm-5.3”. Include the provider when more than one is configured. You can also ask for a specific reasoning effort. When you omit the model or effort, the task takes that value from the conversation.

When the task is ready for review, ask to see its Markdown artifact. The bot returns a preview of up to 4,000 characters. To accept the result, give the task ID and the current artifact version. To request another attempt, give the task ID and a reason for rejecting the result. An interrupted task (after a failure, a budget stop or a restart) is retried the same way: reject it with a reason. The notice in the original chat has the artifact version and size; ask to see the task for its path.

The scheduler removes tasks in `done` or `cancelled` and their artifacts 30 days after the last update. Code job approvals and results go to the chat that created the task. See [Durable task lifecycle and storage](jobs.md#durable-tasks).

## Chat commands and active turns

On Telegram the app registers its command menu on start (nothing to set in BotFather); `/queue` and `/job` also work when typed in chat and appear in `/help` (and `/start`). On WhatsApp the names are text in the chat. [WhatsApp](coolify.md#whatsapp) is the list `/help` sends there: `/crons` only turns a schedule in that chat on or off.

| Command                | What it does                                                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/model`               | Provider and model for this topic                                                                                                                                                                                                       |
| `/thinking`            | Effort for this topic                                                                                                                                                                                                                   |
| `/crons`               | Create and manage schedules                                                                                                                                                                                                             |
| `/goal`                | Tell you once: any condition, or a PR merge (see [Persistent goals](#persistent-goals)); `/goal check <n>` checks it now                                                                                                                |
| `/proactivity on\|off` | Let routines, tasks, goals and jobs message this topic, or keep them silent until `on`                                                                                                                                                  |
| `/new`                 | Another conversation in this topic. The previous one stays on the volume                                                                                                                                                                |
| `/resume`              | Resume a stuck task: a crash-parked task, or an uncertain MCP result                                                                                                                                                                    |
| `/stop`                | Stop this topic                                                                                                                                                                                                                         |
| `/queue`               | With a turn running, `/queue <message>` keeps the message and answers it in its own turn when the current one ends. With nothing running it is sent as a normal message                                                                 |
| `/compact`             | Compact this topic now. Text after the command is optional focus. Refused while the topic is busy                                                                                                                                       |
| `/memory`              | Show saved memory                                                                                                                                                                                                                       |
| `/forget <text>`       | Remove matching lines from the Markdown memory                                                                                                                                                                                          |
| `/status`              | Model, this topic's tokens and cost, MCPs, the current run, and the version                                                                                                                                                             |
| `/receipt`             | Receipt for the latest turn. `/receipt <n>` counts back from the latest (1)                                                                                                                                                             |
| `/telemetry [hours]`   | Turn latency and token telemetry summary for the given hour window                                                                                                                                                                      |
| `/job`                 | The latest async job in this topic: state, elapsed time, and its PR or error, from what the poller stored. When the stored observation is older than the poll interval it says no fresh check has arrived; it never starts a model turn |
| `/approvals`           | Reads that are always allowed, numbered for `/revoke`                                                                                                                                                                                   |
| `/revoke`              | `/revoke <n>` removes a rule; that read asks for approval again                                                                                                                                                                         |
| `/help`                | This list (`/start` returns the same list)                                                                                                                                                                                              |

While a turn is running, a plain message is added to the work in progress (the model sees it during the turn) and the bot answers once per turn naming what is running — the MCP call, the tool, or the turn — and for how long, plus the two exits: `/queue <message>` keeps a message for the next turn instead, and `/stop` cancels the current work. A queued message is stored on the volume, survives a restart, never runs alongside the busy turn, and is answered in its own turn as soon as the current one ends; nothing running, `/queue` is a normal message.

Receipts are stored per conversation from the time this feature is installed. They show tool counts, execution time, errors, approval requests, unresolved MCP outcomes, calls to search tools, and model tokens and cost when known. They don't store conversation text, tool arguments, page content, or keys. Set `turn_receipt.footer: true` in `config.yaml` to add a short receipt line to final chat replies; it is off by default.

Each native topic (a forum topic) has its own history, model, and effort.

## Context target

The harness compacts a conversation when its size passes `contextWindow - reserveTokens`, and the default `reserveTokens` (16384) is relative to the window: on a large model the conversation grows to hundreds of thousands of tokens before anything is summarized. `context.target_tokens` in `$DATA_DIR/config.yaml` sets an absolute ceiling instead.

```yaml
context:
  target_tokens: 100000 # 0 turns the ceiling off
  keep_recent_tokens: 12000
  background_tokens: 8192
```

The bot writes `agent.compaction` per conversation as `reserveTokens = contextWindow - target_tokens`, so generation blocks above `target_tokens`. `keep_recent_tokens` is how much of the conversation stays literal after a summary, and `background_tokens` is the headroom below the target where summarization starts in the background — with the example above it begins around 91808 tokens and blocks at 100000. A model without a known context window keeps the harness defaults. A change applies on the next turn of each conversation; `/compact` still summarizes immediately, and `/new` starts an empty conversation when the subject changes.

## Chat delivery and progress

Telegram deliveries are HTML. Bold wrapped around inline code does not leave an empty tag. If Telegram answers HTTP 400 because it cannot parse entities, that same delivery is sent once as plain text to the same chat, topic and reply. A 400 that is not a parse error is not resent. Telegram's `description` is redacted before it is logged or stored. `Bearer` and `sk-` tokens are masked by the same redactor that already covers configured secrets, including in the scheduled-run log line.

A message that starts a turn gets an eyes reaction only when the reply is still unsent after 4 seconds. `reaction_delay_ms` in `config.default.yaml` sets that wait; `$DATA_DIR/config.yaml` overrides it. A reply that goes out first cancels the reaction, and the timer is cleared. `0` reacts as soon as the message is accepted. There is no environment variable for this. WhatsApp does not send this reaction.

A long task posts one short note in that same chat before the work, naming the first step, then the final answer on its own. Later notes are only for a result, a blocker, or a changed plan: at most one every 30 seconds and three in that task. A quick reply does not send the extra note. The note is the `progress` tool. It uses the same delivery path as the reply and does not end the turn. A scheduled run does not call `progress` and stays silent unless it calls `notify`. The eyes reaction still waits for the turn's reply.

`ask_user` posts one question in the same chat and topic and ends the turn. Up to six choices become buttons (`ask:<32 hex>:<index>`). A tap is the next message (`Answer to: … -> …`). Typing is a normal message and clears the buttons. A repeated or stale tap does nothing. Scheduled runs cannot ask. These buttons are not approval cards.

## Persistent goals

A persistent goal stays silent until something happens, tells you once, and ends. It is Telegram-only in this milestone — there is no WhatsApp support yet. There are two kinds:

- **Any condition** (a free objective): `/goal avise quando o relatório aparecer no Drive a cada 2 horas`. The sentence minus its cadence and recognized limit phrases is the goal; each check is a scheduled model round with that sentence as its prompt, and the goal ends only when the round calls `goal_reached` with evidence (what was observed, with the value and its source).
- **Explicit limits** (free objectives only): a check limit — `no maximo 20 checagens`, `no maximo 20 vezes`, `ate 20 checagens`, `20 checagens no maximo`, `at most 20 checks`, `max 20 checks` — is stored in the same field as the structured form's argument, bounded 1–200; without one, the limit is the global 200 checks. An end time — introduced by `ate`/`until`, as `ate 2026-12-05` or `ate 30/11` (Brazilian day-first order, resolved to the next occurrence), or a `por 3 dias` / `por 48 horas` duration — is stored as an end timestamp, resolved to the end of that day in the bot timezone (`TZ`, otherwise `UTC`). Both are enforced in the goal tick before any check: at the check limit the goal ends with a message naming the limit and the number of checks made; at the end time it ends as expired, naming the date that was reached — one notification each, on the same terminal path. `/goal list` shows the limit and what is left (remaining checks, the end date and the time remaining); a goal without limits keeps the plain output. A limit phrase without a number, a weekday name, a bare date without `ate`/`until`, or any date the parser cannot resolve unambiguously (including an impossible date like `31/02`) is not a limit: no date is invented, the words stay in the objective unchanged, and the objective itself is never reworded — recognized limit phrases are removed, everything else is kept exactly as written. Two different end times in one sentence are refused.
- **A public GitHub PR** (any request that names a PR): a deterministic observer, not a model round. It makes one fixed read-only `api.github.com` request on a schedule and never runs the model, tools or jobs. Only a merged PR completes it.

Silence in a goal round is enforced in code, not left to the model. Inside a free-objective round, `notify` does not send: each call is held in memory, in call order. When the round calls `goal_reached`, the held messages are delivered once, in that order; if it held none, one standard message is sent instead — `Goal reached: "<objective>" — <evidence>`. A round that ends without `goal_reached` (the condition is not met, the model is unsure, or the round fails) sends nothing and discards what it held. A repeated `goal_reached`, or a `notify` after it, sends nothing more. Held messages are never written to disk: they do not survive a restart and never carry over to the next round. `/goal check <number>` on a free objective runs one manual round with exactly the same rule. Ordinary schedules (`cron` and `once`) are unchanged: their `notify` is delivered immediately.

The PR form:

```
/goal pr torvalds/linux#123 60 24
```

You can also say it in natural language, and both forms create the same goal:

```
/goal acompanhe https://github.com/owner/repo/pulls a cada 1 hora ate a PR #123 ser publicada.
```

Any sentence naming exactly one GitHub PR and one check interval is parsed deterministically (no LLM at runtime): PR links like `https://github.com/OWNER/REPO/pull/123`, `/pulls` pages, `OWNER/REPO#123`, `PR 123` or `#123` identify the target, `a cada 1 hora`, `de 90 em 90 minutos` or `every 3 hours` set the cadence, and `no maximo 50 verificacoes` / `max 7` optionally cap the checks. Conflicting references — two different PR numbers or two different repositories — are refused, never guessed. Only `https://github.com` links are accepted (no `http`, no other hosts, no links with credentials).

That watches for public PR `torvalds/linux#123` to be merged, re-checking every 60 minutes, at most 24 times, and notifies the chat and topic where the command was sent. `/goal list` shows status, next check and attempts; `/goal check <number>` reads that goal once right now and answers in one line (open, merged, closed without merge, rate limited, not found, or the transient reason) without counting an attempt or moving the schedule; `/goal cancel <number>` stops it (silently). The cadence argument is 60–1440 minutes (60 minutes = 1 request/hour per goal, so up to 60 simultaneous goals stay under GitHub's 60/hour unauthenticated limit) and the attempt limit is 1–200, both enforced in code when a goal is created; a goal saved earlier with a shorter interval keeps it. A second pending goal for the same PR in the same chat is refused with the existing goal's number.

Completion is proven only by the provider's own `merged: true` on the exact PR identity; anything else — an open PR, a failed, malformed or mismatched answer — retries on the next check and stays silent. A GitHub rate limit (HTTP 403 or 429) is not counted as an attempt: the goal retries at its interval and the chat is told once when the rate limiting starts. A PR closed without being merged, a PR GitHub reports as not found (HTTP 404: it does not exist, was renamed, or became private — blocked on the first such answer) or an exhausted check budget ends the goal as `blocked`; a notification is queued through the existing Telegram delivery when the destination is still authorized, and honestly recorded as skipped (never claimed as sent) when the chat/topic link was revoked. Goals are not schedules: they do not appear in `/crons` and the generic task controls cannot edit, run or delete them — use `/goal list` and `/goal cancel` instead. Checks, attempts and state live in the app's SQLite store and survive restarts; for a PR goal, an attempt interrupted by a restart is never replayed; a free-objective goal admits its interrupted run again and reruns the scheduled turn; neither sends a second terminal notification.

A conversation archived by the old web interface runs no goal checks. For PR goals, the schema also refuses any goal run row that is not an explicit `checking` admission: the trigger persists in the SQLite database and refuses the exact pre-goal binary's normal `INSERT` that relies on the default `pending` state — exactly what the offline base check measures. It does not replace restoring the pre-upgrade backup, does not certify other versions, mixed simultaneous use or schema changes, and never undoes an admission, delivery or effect that already happened.
