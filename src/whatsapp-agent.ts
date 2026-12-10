import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ChannelNotSent,
  ChannelOffline,
  whatsappRequestId,
  type Channel,
  type ChannelSendResult,
  type InboundMessage,
} from "./channel.js";
import {
  type AttachmentUrlPolicy,
  type WhatsAppAgentConfig,
  loadHarnessConfig,
} from "./harness-config.js";
import type { OutboundMedia } from "./outbound.js";
import { mediaBytes } from "./whatsapp.js";
import {
  AgentApi,
  AgentApiError,
  MAX_POLL_SECONDS,
  type AgentInbound,
  type AgentInboundMedia,
} from "./whatsapp-agent-api.js";

/**
 * WhatsApp Agent Platform channel. One API key is one agent and one chat: the
 * agent's creator. Inbound arrives by long polling; the cursor and the seen
 * ids live in `<stateDir>/state.json` and are saved before the next poll
 * acknowledges them. These chats are NOT end-to-end encrypted.
 */

/** Calls per minute per agent, per method. Retries count against the same budget. */
export const AGENT_BUDGETS = { send: 12, status: 12, poll: 15, media: 12 };
type BudgetName = keyof typeof AGENT_BUDGETS;
const WINDOW_MS = 60_000;

/** Longest text one message may carry. */
export const AGENT_TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const IMAGE_CAP = 5 * 1024 * 1024;
const STICKER_CAP = 500 * 1024;
const IMAGE_SEND = /^image\/(jpeg|png)$/i;
const IMAGE_DOCUMENT = /^image\/(jpeg|png|webp|gif)$/i;
/** Updates are kept by the platform for 30 days; a seen id older than that cannot come back. */
const SEEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEEN_CAP = 500;
const QUOTE_CAP = 50;
/** A send refused after every retry waits this long before the next flush tries. */
const SEND_PAUSE_MS = 30_000;

const NOT_SUPPORTED =
  "I can read text, images, stickers and audio in this chat. This message type is not supported.";
export const WHATSAPP_AGENT_ATTACHMENT_UNSUPPORTED =
  "Attachment received, but I can't read this file type on WhatsApp. I can read images, voice messages, and stickers.";

/** Last four characters of the opaque id, for logs. */
function maskAgentUser(id: string) {
  const tail = id.replace(/^user:/, "").slice(-4);
  return `user:***${tail.length === 4 ? tail : ""}`;
}

/**
 * Splits text into parts of at most `limit` UTF-16 units, preferring a line
 * break, then a space, in the second half of each part. A surrogate pair is
 * never cut.
 */
export function splitAgentText(text: string, limit = AGENT_TEXT_LIMIT) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    const window = rest.slice(0, limit);
    const newline = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    if (newline >= limit / 2) cut = newline + 1;
    else if (space >= limit / 2) cut = space + 1;
    else if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length) parts.push(rest);
  return parts;
}

/** True when `bytes` hash to the reported SHA-256, given as hex or Base64. */
export function digestMatches(bytes: Uint8Array, reported: string) {
  const actual = createHash("sha256").update(bytes).digest();
  const value = reported.trim();
  let expected: Buffer | undefined;
  if (/^[0-9a-f]{64}$/i.test(value)) expected = Buffer.from(value, "hex");
  else if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(value)) {
    const decoded = Buffer.from(
      value.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    );
    if (decoded.length === 32) expected = decoded;
  }
  return !!expected && timingSafeEqual(actual, expected);
}

/** Sliding one-minute window per method. */
export class RateBudget {
  private used = new Map<BudgetName, number[]>();
  constructor(
    private readonly now: () => number,
    private readonly limits: Record<BudgetName, number> = AGENT_BUDGETS,
  ) {}

  /** Milliseconds until a call may go out; 0 when one may go now. */
  waitMs(name: BudgetName) {
    const list = this.prune(name);
    if (list.length < this.limits[name]) return 0;
    return Math.max(1, list[0]! + WINDOW_MS - this.now());
  }

  /** Spends one call when the window has room. */
  tryTake(name: BudgetName) {
    if (this.waitMs(name) > 0) return false;
    this.prune(name).push(this.now());
    return true;
  }

  private prune(name: BudgetName) {
    const cutoff = this.now() - WINDOW_MS;
    const list = (this.used.get(name) ?? []).filter((at) => at > cutoff);
    this.used.set(name, list);
    return list;
  }
}

interface AgentState {
  version: 1;
  /** Short SHA-256 of the key the cursor belongs to. Never the key. */
  key: string;
  /** First start with this key. Older updates, or none with no time, are history. */
  startedAt: number;
  offset: number;
  /** Paired creator when `allowed_users` is empty. */
  owner?: string;
  seen: Array<[string, number]>;
  /** Request id → inbound message id, so a reply can quote it. */
  quotes: Array<[string, string]>;
}

function defaultSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function backoffMs(attempt: number, base: number, cap: number) {
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
}

function isNotSent(error: AgentApiError) {
  return error.kind === "rate-limited" || error.kind === "not-accepted";
}

class MediaRefused extends Error {}

export interface WhatsAppAgentOptions {
  /** `$DATA_DIR/whatsapp-agent`. */
  stateDir: string;
  /** The agent API key. Empty stops the channel with a setup message. */
  token: string;
  config: WhatsAppAgentConfig;
  onMessage: (message: InboundMessage) => Promise<void>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Long-poll hold in seconds, at most 25. */
  pollSeconds?: number;
  /** Tests drive `pollOnce` themselves. */
  autoPoll?: boolean;
  /** Overrides `whatsapp.attachment_urls` for outbound URL attachments. */
  attachmentUrls?: AttachmentUrlPolicy;
  log?: Pick<Console, "info" | "warn" | "error">;
}

export class WhatsAppAgentGateway implements Channel {
  /** Turns, deliveries and bindings ride the WhatsApp channel; chats are `user:<id>`. */
  readonly id = "whatsapp" as const;
  /** Set when the channel stopped for good (bad key, unsaved state). */
  stoppedReason?: string;
  private readonly api: AgentApi;
  private readonly budget: RateBudget;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private readonly abort = new AbortController();
  private state?: AgentState;
  private seen = new Map<string, number>();
  private quotes = new Map<string, string>();
  private closed = false;
  private loop?: Promise<void>;
  private failures = 0;
  private conflicts = 0;
  private sendPausedUntil = 0;
  /** Keeps a stopped channel's process up, so a restart loop does not retry a bad key. */
  private life?: ReturnType<typeof setInterval>;

  constructor(private readonly options: WhatsAppAgentOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log ?? console;
    this.budget = new RateBudget(this.now);
    this.api = new AgentApi({
      token: options.token,
      fetchImpl: options.fetchImpl,
      baseUrl: options.baseUrl,
    });
  }

  /** Running, or stopped and waiting for the operator. Health stays green either way. */
  get live() {
    return !this.closed;
  }

  /** Where a notice with no bound chat goes: the first allowed user, then the paired one. */
  ownerChat() {
    return this.options.config.allowedUsers[0] ?? this.state?.owner ?? "";
  }

  async start() {
    if (!this.options.token) {
      this.stop(
        `no API key. Set ${this.options.config.tokenEnv} (or ${this.options.config.tokenEnv}_FILE) to the key from WhatsApp > Settings > Agents > (your agent) > Chat info > API key, or run \`npm run setup\` and choose WhatsApp via API, then restart.`,
      );
      return;
    }
    if (!this.loadState()) return;
    if (this.options.autoPoll !== false) this.loop = this.run();
  }

  async close() {
    this.closed = true;
    this.abort.abort();
    this.release();
    await this.loop?.catch(() => {});
  }

  async sendText(
    chatId: string,
    text: string,
    context?: { deliveryId?: string },
  ): Promise<ChannelSendResult> {
    const to = this.recipient(chatId);
    const body = text.trimEnd();
    if (!body.trim()) throw new ChannelNotSent("Nothing was sent.");
    const quote = this.quoteFor(context?.deliveryId);
    let first: string | undefined;
    const parts = splitAgentText(body);
    for (let index = 0; index < parts.length; index++) {
      try {
        const sent = await this.deliver({
          to,
          type: "text",
          text: { body: parts[index] },
          // Only the first part quotes the message it answers.
          ...(index === 0 && quote ? { context: { message_id: quote } } : {}),
        });
        first ??= sent.id;
      } catch (error) {
        throw this.sendFailure(error, index > 0);
      }
    }
    return { messageId: first };
  }

  async sendMedia(
    chatId: string,
    media: OutboundMedia,
  ): Promise<ChannelSendResult> {
    const to = this.recipient(chatId);
    let bytes: Buffer;
    try {
      bytes = await mediaBytes(
        media,
        this.options.fetchImpl ?? fetch,
        this.options.attachmentUrls ??
          loadHarnessConfig().whatsappAttachmentUrls,
      );
    } catch (error) {
      throw new ChannelNotSent(
        error instanceof Error ? error.message : "Nothing was sent.",
        { cause: error },
      );
    }
    const plan = this.outboundPlan(media, bytes.byteLength);
    let mediaId: string;
    try {
      // A repeated upload only leaves an unused file behind, so an unknown
      // outcome is retried here.
      mediaId = await this.withRetry(
        "media",
        () => this.api.uploadMedia(bytes, plan.mimeType, plan.filename),
        true,
      );
    } catch (error) {
      if (error instanceof ChannelOffline) throw error;
      if (error instanceof AgentApiError && isNotSent(error)) {
        this.sendPausedUntil =
          this.now() + (error.retryAfterMs ?? SEND_PAUSE_MS);
        throw new ChannelOffline();
      }
      // Nothing reached the chat; an uploaded file without a message expires.
      throw new ChannelNotSent(
        `upload failed (${error instanceof Error ? error.message : "error"})`,
        { cause: error },
      );
    }
    const caption = plan.inlineCaption ? media.caption?.trim() : undefined;
    let sent: { id?: string };
    try {
      sent = await this.deliver({
        to,
        type: plan.type,
        [plan.type]: {
          id: mediaId,
          ...(caption ? { caption } : {}),
          ...(plan.type === "document" ? { filename: plan.filename } : {}),
        },
      });
    } catch (error) {
      throw this.sendFailure(error, false);
    }
    const separate = plan.inlineCaption ? "" : (media.caption?.trim() ?? "");
    if (separate) {
      try {
        await this.sendText(chatId, separate);
      } catch {
        this.log.warn(
          "WhatsApp agent: the file was sent; its caption was not.",
        );
      }
    }
    return { messageId: sent.id };
  }

  /**
   * One poll and its batch. Returns the pause before the next poll, or
   * "stop". The new offset is used only after the state that holds it is on
   * disk; otherwise the channel stops and the platform redelivers.
   */
  async pollOnce(): Promise<number | "stop"> {
    if (this.closed || this.stoppedReason || !this.state) return "stop";
    try {
      await this.take("poll");
    } catch {
      return "stop";
    }
    if (this.closed) return "stop";
    let batch;
    try {
      batch = await this.api.getUpdates({
        offset: this.state.offset,
        timeoutSeconds: Math.min(
          MAX_POLL_SECONDS,
          this.options.pollSeconds ?? MAX_POLL_SECONDS,
        ),
        signal: this.abort.signal,
      });
    } catch (error) {
      if (this.closed) return "stop";
      return this.pollFailure(error);
    }
    this.failures = 0;
    this.conflicts = 0;
    // Seen ids, quotes and the owner change only while handling messages: an
    // empty answer (204) has nothing to save.
    if (!batch.messages.length && batch.nextOffset === this.state.offset)
      return 0;
    for (const message of batch.messages) {
      await this.handle(message);
      if (this.stoppedReason || this.closed) return "stop";
    }
    this.state.offset = batch.nextOffset;
    try {
      this.saveState();
    } catch (error) {
      this.stop(
        `could not save ${this.stateFile()} (${(error as NodeJS.ErrnoException).code ?? "write failed"}). Stopped before acknowledging these updates, so none is lost. Fix the volume (space, permissions) and restart.`,
      );
      return "stop";
    }
    return 0;
  }

  private async run() {
    while (!this.closed && !this.stoppedReason) {
      let next: number | "stop";
      try {
        next = await this.pollOnce();
      } catch (error) {
        this.log.error(
          `WhatsApp agent: poll loop error (${error instanceof Error ? error.message : "unknown"}).`,
        );
        next = 5000;
      }
      if (next === "stop") break;
      if (next > 0) await this.sleep(next, this.abort.signal);
    }
  }

  private pollFailure(error: unknown): number | "stop" {
    if (!(error instanceof AgentApiError)) {
      this.failures += 1;
      return backoffMs(this.failures, 2000, 60_000);
    }
    if (error.kind === "auth" || error.kind === "forbidden") {
      this.stopForKey(error);
      return "stop";
    }
    if (error.kind === "conflict") {
      this.conflicts += 1;
      const wait = backoffMs(this.conflicts, 30_000, 300_000);
      if (this.conflicts === 1 || this.conflicts % 10 === 0)
        this.log.error(
          `WhatsApp agent: another client is polling with this API key (HTTP 409). Only one poller may run per key: stop the other instance. Retrying in ${Math.round(wait / 1000)} s.`,
        );
      return wait;
    }
    if (error.kind === "rate-limited") return error.retryAfterMs ?? 10_000;
    this.failures += 1;
    if (this.failures === 1 || this.failures % 20 === 0)
      this.log.warn(
        `WhatsApp agent: poll failed (${error.message}); cursor kept, retrying.`,
      );
    return backoffMs(this.failures, 2000, 60_000);
  }

  private async handle(message: AgentInbound) {
    if (this.seen.has(message.id)) return;
    const done = () => this.remember(message.id);
    if (message.reaction) return done();
    // Timestamps have one-second precision; compare at that precision.
    if (
      message.timestampMs === undefined ||
      message.timestampMs < Math.floor(this.state!.startedAt / 1000) * 1000
    ) {
      // History from before this key was first used, or no time to tell.
      return done();
    }
    if (!this.admit(message.from)) {
      this.log.info(
        `WhatsApp agent: dropped inbound from ${maskAgentUser(message.from)} (not allowed).`,
      );
      return done();
    }
    let inbound: InboundMessage;
    try {
      inbound = await this.toInbound(message);
    } catch (error) {
      // Stopped or closing mid-download: not handled, so not marked seen.
      if (this.stoppedReason || this.closed) return;
      inbound = this.notice(message, NOT_SUPPORTED);
      this.log.warn(
        `WhatsApp agent: inbound media failed (${error instanceof Error ? error.message : "unknown"}).`,
      );
    }
    if (this.stoppedReason || this.closed) return;
    this.rememberQuote(whatsappRequestId(message.id), message.id);
    if (this.options.config.readReceipts && !inbound.unsupported)
      this.receipt(message.id);
    try {
      await this.options.onMessage(inbound);
    } catch (error) {
      this.log.error(
        `WhatsApp agent: inbound failed (${error instanceof Error ? error.message : "unknown"}).`,
      );
    }
    done();
  }

  private notice(message: AgentInbound, text: string): InboundMessage {
    return {
      channel: "whatsapp",
      chatId: message.from,
      senderId: message.from,
      messageId: message.id,
      text,
      unsupported: true,
    };
  }

  private async toInbound(message: AgentInbound): Promise<InboundMessage> {
    const base: InboundMessage = {
      channel: "whatsapp",
      chatId: message.from,
      senderId: message.from,
      messageId: message.id,
      text: message.text.trim(),
    };
    const media = message.media;
    if (!media) return base.text ? base : this.notice(message, NOT_SUPPORTED);
    const asImage =
      media.kind === "image" ||
      media.kind === "sticker" ||
      (media.kind === "document" && IMAGE_DOCUMENT.test(media.mimeType ?? ""));
    // The turn has no slot for video or other files: send the WhatsApp Agent
    // Platform notice and spend no media budget.
    if (!asImage && media.kind !== "audio")
      return this.notice(message, WHATSAPP_AGENT_ATTACHMENT_UNSUPPORTED);
    let file: { data: Buffer; mimeType: string };
    try {
      file = await this.fetchMedia(media);
    } catch (error) {
      if (!(error instanceof MediaRefused)) throw error;
      return this.notice(
        message,
        `I couldn't use that attachment: ${error.message}. Please send it again.`,
      );
    }
    if (asImage)
      return {
        ...base,
        image: {
          data: file.data.toString("base64"),
          mimeType: file.mimeType,
        },
      };
    return {
      ...base,
      audio: { data: new Uint8Array(file.data), mimeType: file.mimeType },
    };
  }

  /** Per-kind cap: stickers 500 KB, images 5 MB, the rest the configured cap. */
  private mediaCap(media: AgentInboundMedia) {
    const cap = this.options.config.maxMediaBytes;
    if (media.kind === "sticker") return Math.min(cap, STICKER_CAP);
    if (media.kind === "image" || media.kind === "document")
      return Math.min(cap, IMAGE_CAP);
    return cap;
  }

  /** Download, then check size and every reported digest before the agent sees it. */
  private async fetchMedia(media: AgentInboundMedia) {
    const cap = this.mediaCap(media);
    const tooLarge = () =>
      new MediaRefused(`it is larger than ${Math.round(cap / 1024)} KB`);
    if (media.fileSize !== undefined && media.fileSize > cap) throw tooLarge();
    let info;
    try {
      info = await this.withRetry(
        "media",
        () => this.api.getMedia(media.id),
        true,
      );
    } catch (error) {
      if (error instanceof ChannelOffline) throw error;
      throw new MediaRefused("the download failed");
    }
    if (info.fileSize !== undefined && info.fileSize > cap) throw tooLarge();
    const digests = [media.sha256, info.sha256].filter(
      (value): value is string => !!value?.trim(),
    );
    if (!digests.length) throw new MediaRefused("no checksum was reported");
    let data: Buffer;
    try {
      data = await this.api.download(info.url, cap);
    } catch (error) {
      if (error instanceof AgentApiError && /larger/.test(error.message))
        throw tooLarge();
      throw new MediaRefused("the download failed");
    }
    if (!digests.every((digest) => digestMatches(data, digest)))
      throw new MediaRefused("the file did not match its checksum");
    const fallback =
      media.kind === "audio"
        ? "audio/ogg"
        : media.kind === "sticker"
          ? "image/webp"
          : "image/jpeg";
    return { data, mimeType: info.mimeType || media.mimeType || fallback };
  }

  /** Read receipt and typing. Best effort: skipped when the status budget is spent. */
  private receipt(messageId: string) {
    if (!this.budget.tryTake("status")) return;
    void this.api.markRead(messageId, true).catch((error) => {
      if (error instanceof AgentApiError && error.kind === "auth")
        this.stopForKey(error);
    });
  }

  private outboundPlan(media: OutboundMedia, size: number) {
    const cap = this.options.config.maxMediaBytes;
    const mimeType = media.mimeType || "application/octet-stream";
    const filename = media.filename || "file";
    const captionFits = (media.caption?.trim().length ?? 0) <= CAPTION_LIMIT;
    if (size > cap)
      throw new ChannelNotSent(
        `attachment is larger than ${Math.round(cap / 1024 / 1024)} MB`,
      );
    if (
      media.kind === "photo" &&
      IMAGE_SEND.test(mimeType) &&
      size <= IMAGE_CAP
    )
      return { type: "image", mimeType, filename, inlineCaption: captionFits };
    // Agent audio arrives as an attachment, not a voice note. It takes no caption.
    if (media.kind === "audio" || media.kind === "voice")
      return {
        type: "audio",
        mimeType: media.mimeType || "audio/ogg",
        filename,
        inlineCaption: false,
      };
    return { type: "document", mimeType, filename, inlineCaption: captionFits };
  }

  /** The chat a send may use. Only `user:` chats this channel admits. */
  private recipient(chatId: string) {
    if (this.closed || this.stoppedReason || !this.state)
      throw new ChannelOffline();
    if (!chatId.startsWith("user:"))
      throw new ChannelNotSent("not a WhatsApp agent chat");
    if (!this.allowed(chatId))
      throw new ChannelNotSent("recipient is not the agent's creator");
    return chatId;
  }

  private allowed(id: string) {
    const list = this.options.config.allowedUsers;
    if (list.length) return list.includes(id);
    return this.state?.owner === id;
  }

  /** Allowlist, or pairing with the first sender when the list is empty. */
  private admit(id: string) {
    if (this.allowed(id)) return true;
    if (this.options.config.allowedUsers.length || this.state?.owner)
      return false;
    if (!/^user:\S+$/.test(id)) return false;
    this.state!.owner = id;
    this.log.info(
      `WhatsApp agent: paired with ${maskAgentUser(id)}. Set whatsapp_agent.allowed_users to pin it.`,
    );
    return true;
  }

  private quoteFor(deliveryId: string | undefined) {
    // A reply row is `<conversation>:<request id>:<part>`; only part 0 quotes.
    const match = deliveryId ? /^\d+:(.+):0$/.exec(deliveryId) : null;
    return match ? this.quotes.get(match[1]!) : undefined;
  }

  private rememberQuote(requestId: string, messageId: string) {
    this.quotes.delete(requestId);
    this.quotes.set(requestId, messageId);
    while (this.quotes.size > QUOTE_CAP)
      this.quotes.delete(this.quotes.keys().next().value!);
  }

  private remember(id: string) {
    this.seen.delete(id);
    this.seen.set(id, this.now());
    while (this.seen.size > SEEN_CAP)
      this.seen.delete(this.seen.keys().next().value!);
  }

  private async deliver(payload: Record<string, unknown>) {
    if (this.sendPausedUntil > this.now()) throw new ChannelOffline();
    return this.withRetry(
      "send",
      () => this.api.sendMessage(payload),
      this.options.config.retryAmbiguousSends,
    );
  }

  /**
   * One call under its budget. 429 and 503 were not accepted and are retried
   * with backoff; an unknown outcome only when `ambiguous` says so. Every
   * attempt spends a slot. A rejected key stops the channel.
   */
  private async withRetry<T>(
    name: BudgetName,
    run: () => Promise<T>,
    ambiguous: boolean,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.take(name);
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof AgentApiError)) throw error;
        if (error.kind === "auth") {
          this.stopForKey(error);
          throw new ChannelOffline();
        }
        const retry =
          isNotSent(error) || (ambiguous && error.kind === "ambiguous");
        if (!retry || attempt >= this.options.config.sendRetries) throw error;
        await this.sleep(
          error.retryAfterMs ?? backoffMs(attempt + 1, 2000, 30_000),
          this.abort.signal,
        );
      }
    }
  }

  /** Waits for a slot in this method's window. A closed or stopped channel is offline. */
  private async take(name: BudgetName) {
    for (;;) {
      if (this.closed || this.stoppedReason) throw new ChannelOffline();
      const wait = this.budget.waitMs(name);
      if (wait === 0 && this.budget.tryTake(name)) return;
      await this.sleep(wait, this.abort.signal);
    }
  }

  /**
   * What the delivery row becomes. Offline stays pending; not-sent is failed;
   * anything that may have reached the chat is uncertain. Once a part went
   * out, a failure is uncertain, so a retry cannot repeat that part.
   */
  private sendFailure(error: unknown, partial: boolean) {
    if (error instanceof ChannelOffline)
      return partial
        ? new Error("part of the reply was sent before the channel stopped")
        : error;
    if (!(error instanceof AgentApiError)) return error;
    if (isNotSent(error)) {
      this.sendPausedUntil = this.now() + (error.retryAfterMs ?? SEND_PAUSE_MS);
      return partial
        ? new Error(`part of the reply was sent; the rest was ${error.message}`)
        : new ChannelOffline();
    }
    if (error.kind === "ambiguous")
      return new Error(`send outcome unknown (${error.message})`);
    return partial
      ? new Error(
          `part of the reply was sent; the rest failed (${error.message})`,
        )
      : new ChannelNotSent(`send refused (${error.message})`, { cause: error });
  }

  private stopForKey(error: AgentApiError) {
    this.stop(
      error.kind === "forbidden"
        ? `the platform refused this agent (${error.message}). Only the agent's creator can use it. Check the key in ${this.options.config.tokenEnv} or \`npm run setup\`, then restart.`
        : `the API key was rejected (${error.message}). It is invalid or was rotated in WhatsApp, which invalidates the old key at once. Copy the current key from WhatsApp > Settings > Agents > (your agent) > Chat info > API key into ${this.options.config.tokenEnv}, or run \`npm run setup\` and choose WhatsApp via API, then restart. Nothing is retried until then.`,
    );
  }

  private stop(reason: string) {
    if (this.stoppedReason) return;
    this.stoppedReason = reason;
    this.log.error(`WhatsApp agent: channel stopped: ${reason}`);
    this.abort.abort();
    if (!this.closed && !this.life)
      this.life = setInterval(() => {
        /* Referenced on purpose: exiting would let the restart policy retry a bad key forever. */
      }, 60_000);
  }

  private release() {
    if (this.life) clearInterval(this.life);
    this.life = undefined;
  }

  private stateFile() {
    return join(this.options.stateDir, "state.json");
  }

  private keyId() {
    return createHash("sha256")
      .update(this.options.token)
      .digest("hex")
      .slice(0, 16);
  }

  /** Reads or creates the cursor. An unreadable file stops the channel. */
  private loadState() {
    const file = this.stateFile();
    const fresh = (): AgentState => ({
      version: 1,
      key: this.keyId(),
      startedAt: this.now(),
      offset: 0,
      seen: [],
      quotes: [],
    });
    let raw: string | undefined;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        this.stop(
          `cannot read ${file} (${code ?? "error"}). Fix the volume and restart.`,
        );
        return false;
      }
    }
    let state: AgentState;
    if (raw === undefined) state = fresh();
    else {
      const parsed = parseState(raw);
      if (!parsed) {
        this.stop(
          `${file} is not a valid cursor file. Move it aside to start over; updates older than the new start are then skipped.`,
        );
        return false;
      }
      state = parsed;
      if (state.key !== this.keyId()) {
        this.log.warn(
          "WhatsApp agent: a different API key is configured. Starting a new cursor; updates sent before now are skipped.",
        );
        state = { ...fresh(), seen: state.seen };
      }
    }
    this.state = state;
    const cutoff = this.now() - SEEN_TTL_MS;
    this.seen = new Map(state.seen.filter(([, at]) => at > cutoff));
    this.quotes = new Map(state.quotes);
    try {
      this.saveState();
    } catch (error) {
      this.stop(
        `could not save ${file} (${(error as NodeJS.ErrnoException).code ?? "write failed"}). Fix the volume and restart.`,
      );
      return false;
    }
    if (raw === undefined)
      this.log.info(
        "WhatsApp agent: first start. Messages sent before now are skipped.",
      );
    return true;
  }

  /** Atomic and flushed: a crash leaves the old cursor or the new one. */
  private saveState() {
    const state = this.state!;
    state.seen = [...this.seen.entries()];
    state.quotes = [...this.quotes.entries()];
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const file = this.stateFile();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flush: true });
    renameSync(tmp, file);
  }
}

function parseState(raw: string): AgentState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (
    row.version !== 1 ||
    typeof row.key !== "string" ||
    typeof row.startedAt !== "number" ||
    !Number.isSafeInteger(row.offset) ||
    (row.offset as number) < 0
  )
    return undefined;
  const pairs = (list: unknown, second: "string" | "number") =>
    Array.isArray(list)
      ? list.filter(
          (item): item is [string, never] =>
            Array.isArray(item) &&
            typeof item[0] === "string" &&
            typeof item[1] === second,
        )
      : [];
  return {
    version: 1,
    key: row.key,
    startedAt: row.startedAt,
    offset: row.offset as number,
    ...(typeof row.owner === "string" ? { owner: row.owner } : {}),
    seen: pairs(row.seen, "number") as Array<[string, number]>,
    quotes: pairs(row.quotes, "string") as Array<[string, string]>,
  };
}
