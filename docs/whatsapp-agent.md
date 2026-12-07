# WhatsApp Agent Platform channel

An optional gateway that talks to Pi Bot through WhatsApp's official
third-party agent feature (the Agent Platform API, `/agent/v1`) instead of a
linked WhatsApp Web session. It is separate from the WhatsApp (Baileys)
gateway and off by default. Choose it in `npm run setup`, like Telegram and
WhatsApp (Baileys).

> **Not end-to-end encrypted.** Messages in an agent chat pass through Meta's
> servers and are then processed by your model provider. Do not use this
> channel for anything that requires end-to-end encryption. Use the WhatsApp
> (Baileys) gateway or Telegram with that in mind too: the model provider
> always sees the conversation.

## What it is and is not

- **One chat, with the agent's creator.** The platform only lets an agent
  talk to the WhatsApp account that created it. It cannot reach groups, other
  contacts, or your other chats.
- **No public URL.** The bot long-polls `https://api.whatsapp.com/agent/v1`.
  There is no webhook and nothing to expose.
- **Limited availability.** Agents are not offered in every country or on
  every account. If **Settings > Agents** is missing, the feature is not
  available to you yet.
- **One poller per key.** Run one bot per API key. A second instance polling
  the same key gets HTTP 409; the bot logs it and backs off.
- **Small budgets.** Per agent and per minute: 12 sends, 12 read receipts, 15
  polls, 12 media calls. The bot paces each one under its limit, and retries
  count against the same budget. Long-call status lines and progress notes are
  therefore off by default (`progress_messages: false`).

## Setup

1. In WhatsApp, open **Settings > Agents** and create an agent.
2. Open the agent's chat, then **Chat info > API key**, and copy the key.
3. Run `npm run setup` in the container terminal, open **1 - Setup gateway**
   and choose **3 - WhatsApp via API (official agent platform)**.
4. Paste the key at the hidden `API key` prompt. The wizard checks it with a
   single `GET /updates?offset=0&limit=1&timeout=0` (it acknowledges nothing
   and starts no poller) and saves it only when the platform accepts it:
   - **401** (or the rejected-key signal, a 400 with code 100): invalid key.
     Nothing is saved; choose `1` to try again or `b` to go back.
   - **403**: the platform refused the key; only the agent's creator can use
     it. Nothing is saved.
   - **409**: another client is already polling with this key. If that is this
     bot, already running on this channel, it is expected; otherwise stop the
     other client. The wizard asks before keeping the key.
   - **No answer, 5xx or 429**: the key was not checked, and it is not reported
     as invalid. The wizard asks before keeping it; the default is no.
5. Choose `s - Save and back`, then `s - Save and restart gateway` in the main
   menu (setup also needs a text model). Send a message in the agent chat.

The key is stored on the data volume in `app.sqlite` (`credentials`, under
`whatsapp-agent-token`), like the Telegram bot token, and is redacted from
logs and replies. It is never echoed back: the menu shows `[saved]`.

**Key in the environment.** If `WA_AGENT_TOKEN` (or `WA_AGENT_TOKEN_FILE`, or
the variable named by `token_env`) is set, the wizard offers to use it instead
of typing a key, checks it the same way, and does not copy it to the volume.
At boot the environment always overrides the saved key.

**Changing it later.** Running `npm run setup` again shows the active gateway.
Open **3** to keep the key (`s`), replace it (`1`), or test it (`t`). Choosing
**1 - Telegram** or **2 - WhatsApp (Baileys, QR)** and saving switches the
gateway back. The saved key and `$DATA_DIR/whatsapp-agent/state.json` stay on
the volume, just as the Telegram token and the Baileys session stay when you
switch away from them. A volume runs one gateway at a time; when this one
starts, it cancels pending Telegram and WhatsApp (Baileys) deliveries, which
it cannot send.

### Manual setup (advanced)

Without the wizard, put the key in the environment and enable the channel in
`$DATA_DIR/config.yaml`:

```sh
WA_AGENT_TOKEN=<the key>
# or WA_AGENT_TOKEN_FILE=/run/secrets/wa_agent_token
```

```yaml
whatsapp_agent:
  enabled: true
```

Then restart. While `whatsapp_agent.enabled` is true, this channel runs
whatever gateway the wizard saved (the wizard says so); set `enabled: false`
and restart to go back to the saved choice. The other `whatsapp_agent` keys
below apply whichever way the channel was turned on.

## Configuration

All keys live under `whatsapp_agent` in `config.yaml`. See
[config.default.yaml](../config.default.yaml) for the commented defaults.

| Key                     | Default          | Meaning                                                                                                     |
| ----------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `enabled`               | `false`          | Run this channel, whatever gateway `npm run setup` saved.                                                   |
| `token_env`             | `WA_AGENT_TOKEN` | Environment variable (or `<name>_FILE`) holding the API key. Overrides the key saved by `npm run setup`.    |
| `allowed_users`         | `[]`             | `user:<id>` senders admitted. Empty pairs with the first sender and saves it in the state file.             |
| `read_receipts`         | `true`           | Mark each admitted message read and show typing.                                                            |
| `progress_messages`     | `false`          | Long-call status lines and the model's `progress` tool. Each one spends a send.                             |
| `send_retries`          | `3`              | Retries of a send refused with 429 or 503.                                                                  |
| `retry_ambiguous_sends` | `false`          | Resend after a plain 500, a dropped connection or a timeout. A duplicate becomes possible; a loss does not. |
| `max_media_mb`          | `16`             | File cap, inbound and outbound (at most 16). Images stay at 5 MB and stickers at 500 KB.                    |

## Identifiers and the allowlist

Sender ids look like `user:<opaque id>`. They are not phone numbers. With
`allowed_users` empty, the first sender after the channel starts is paired
and saved; anyone else is dropped and logged with only the last four
characters. To pin the id, copy it from the state file into `allowed_users`.

## Behaviour

- **Cursor.** The poll offset, the start time, the paired id and recently seen
  message ids are kept in `$DATA_DIR/whatsapp-agent/state.json` (written
  atomically). A restart resumes from the saved offset and drops ids it has
  already handled. If the file cannot be written, the channel stops before
  the next poll acknowledges anything, so no update is lost. An unreadable
  file also stops it; move it aside to start over.
- **First start.** The bot records the start time and reads from offset 0,
  skipping every update older than that time and every update without a
  timestamp. A different API key starts a new cursor the same way.
- **Replies.** A reply goes to the same chat. Text over 4096 characters is
  split into sequential messages; only the first quotes the message it
  answers.
- **Delivery.** 429 and 503 mean the message was not accepted: it is retried
  with backoff, and after `send_retries` it waits for a later flush. A plain
  500, a dropped connection or a read timeout is an unknown outcome: the
  message is marked uncertain and not resent unless `retry_ambiguous_sends`
  is true. Other 4xx answers fail the message.
- **Media in.** Images, stickers and audio are downloaded, checked against the
  SHA-256 the platform reports (a mismatch, a missing digest or an oversized
  file discards the file and tells the chat), and only then handed to the
  model. Video and non-image documents get the same "can't read this file"
  notice as the WhatsApp Web channel, without spending media budget.
- **Media out.** Files are uploaded, then sent as the matching type (image,
  audio or document). Audio arrives as a normal file attachment, not a voice
  note; its caption follows as a separate text.
- **Reactions** are receive-only. The API rejects sending them, and an
  inbound reaction does not start a turn.
- **Invalid or rotated key.** Rotating the key in WhatsApp invalidates the old
  one immediately. On HTTP 401 the channel stops, logs what to do, and does
  not retry. Pending replies stay queued. Save the new key with
  `npm run setup` (or in the environment) and restart. With no key at all,
  the channel stops the same way at boot; health stays green so the container
  is not restarted in a loop.

## Verified and assumed

The transport, endpoints, status codes, budgets and size limits above come
from public descriptions of the Agent Platform developer manual and from
existing clients. The field names of inbound messages are not publicly
documented; the parser assumes the Cloud API webhook shape
(`entry[].changes[].value.messages[]`). That and the other assumptions are
isolated and commented in [src/whatsapp-agent-api.ts](../src/whatsapp-agent-api.ts).

The setup check also assumes that `GET /updates` with `offset=0` acknowledges
nothing (the bot's own poller relies on the same offset semantics) and that
the platform checks the key before it reports a second poller, so a 409 is
offered as "probably valid" rather than taken as proof.
