import {
  queueMcpApprovals,
  queueMcpUncertainNotices,
  sweepMcpApprovals,
  decideMcp,
  verifyMcp,
} from "./telegram-approvals.js";
import { telegramIdentity } from "./telegram-identity.js";
import {
  credentialBinding,
  observeTopic,
  queueControl,
  type TelegramButton,
  type TelegramReplyMarkup,
} from "./telegram-controls.js";
import {
  formatReplyInput,
  outboundAuthor,
  rememberTelegramMessage,
  sentMessageId,
  telegramAuthor,
} from "./telegram-reply.js";
import {
  TelegramTyping,
  type TelegramTypingOptions,
} from "./telegram-typing.js";
import { logDebug, logFailure } from "./log.js";
import { turnTelemetry } from "./turn-telemetry.js";
import { commandTelemetry } from "./telemetry-log.js";
import { ReactionAck } from "./reaction-ack.js";
import { loadHarnessConfig } from "./harness-config.js";
import { MAX_TEXT } from "./limits.js";
import {
  ConversationBusyError,
  ConversationError,
  isRetryableError,
  type Runtime,
} from "./runtime.js";
import { resolveFunctions } from "./functions.js";
import { transcribeAudio } from "./transcribe.js";
import { describeImage } from "./vision.js";
import { hash, type Delivery } from "./store.js";
import { telegramPlainText } from "./telegram-format.js";
import { originHeader } from "./channel.js";
import {
  MAX_TEXT_DOCUMENT_BYTES,
  TEXT_DOCUMENT_DOWNLOAD_FAILED,
  TEXT_DOCUMENT_TOO_LARGE,
  TEXT_DOCUMENT_UNSUPPORTED,
  textDocumentError,
  textDocumentTurn,
  textDocumentVerdict,
} from "./text-document.js";
import {
  documentError,
  documentTurn,
  extractableVerdict,
  OFFICE_DOCUMENT_TOO_LARGE,
  PDF_DOCUMENT_TOO_LARGE,
} from "./document-extract.js";
import { imageVerdict, type OutboundMedia } from "./outbound.js";
import {
  CommandError,
  chatSeesImages,
  commandStatus,
  commandApprovals,
  commandReceipt,
  commandRevoke,
  commandJob,
  commandProactivity,
  commandGoal,
  freezeGoalCheckAuthority,
  goalCheckAuthorized,
  type GoalCheckAuthority,
  resumeReport,
} from "./commands.js";
import { acceptMcpOauthPaste, vaultFromStore } from "./mcp-oauth.js";
import { SettingsError } from "./settings.js";
import { TaskError } from "./tasks.js";
import {
  openCronMenu,
  handleCronMenu,
  acceptCronReply,
  cronReplyReceipt,
  assertCronDelivery,
} from "./telegram-crons.js";
import { openModelMenu, handleModelMenu } from "./telegram-models.js";
import { taskTelegramAuthorized } from "./task-telegram.js";
import { type TelegramOwner } from "./telegram-chats.js";
import { handleAskCallback, retireOpenQuestions } from "./ask-user.js";
interface ControlRoute extends TelegramOwner {
  botId: number;
  credentialBinding: string;
  goalCheck?: GoalCheckAuthority;
}
function unavailableConversation(error: unknown) {
  // Settings/deletion inspections are temporary; storage failures must retry too.
  return (
    error instanceof CommandError ||
    (error instanceof ConversationError &&
      !(error instanceof ConversationBusyError))
  );
}
export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date?: number;
    message_thread_id?: number;
    reply_to_message?: {
      message_id: number;
      text?: string;
      caption?: string;
      from?: { id: number; is_bot?: boolean };
    };
    quote?: { text?: string };
    is_topic_message?: boolean;
    forum_topic_created?: { name: string; is_name_implicit?: boolean };
    forum_topic_edited?: { name?: string };
    forum_topic_closed?: object;
    forum_topic_reopened?: object;
    text?: string;
    caption?: string;
    voice?: {
      file_id: string;
      mime_type?: string;
      file_size?: number;
      duration?: number;
    };
    photo?: {
      file_id: string;
      width: number;
      height: number;
      file_size?: number;
    }[];
    document?: {
      file_id: string;
      file_name?: string;
      mime_type?: string;
      file_size?: number;
    };
    from?: { id: number; is_bot?: boolean; language_code?: string };
    chat: { id: number; type: string };
  };
  callback_query?: {
    id: string;
    from: { id: number; is_bot?: boolean };
    data?: string;
    message?: {
      message_id: number;
      date?: number;
      from?: { id: number };
      chat: { id: number; type: string };
      message_thread_id?: number;
    };
  };
}
/** One image input part, in the shape pi-ai and pi-durable both accept. */
type TelegramImage = { type: "image"; data: string; mimeType: string };
type ImageRef = { fileId: string; mimeType: string; size?: number };

/**
 * Short marker plus the machine-readable origin. The text model reads this, so it can
 * tell a typed message from a transcription or an automated image description - a
 * transcription that arrived unlabelled was once answered with "no audio arrived".
 */
/** Short failure reason for the origin header; the raw provider text stays in the log. */
function describeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^vision \d{3}$/.test(message)
    ? `response ${message.slice(-3)}`
    : "could not describe the image";
}
/** Same rule for transcription: a status code, never the provider body. */
function transcribeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  const status = /(\d{3})$/.exec(message)?.[1];
  return status ? `response ${status}` : "transcription failed";
}
type VoiceRef = { fileId: string; mimeType: string; size?: number };
const IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;
/** Telegram photos are JPEG up to 10 MB; the model does not need more than this. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Bytes one image may cost per turn. Telegram already re-encodes phone photos to a few
 * tens of KB, so this only matters for a dense screenshot sent as a 2 MB document. */
const MAX_IMAGE_TARGET_BYTES = 256 * 1024;
/** Voice notes are OGG/Opus and tiny; the cap keeps the base64 well under the 20 MB request limit. */
const MAX_VOICE_BYTES = 10 * 1024 * 1024;
/** The voice note a message carries; Telegram sends OGG/Opus. */
function voiceOf(
  message: NonNullable<TelegramUpdate["message"]>,
): VoiceRef | undefined {
  const voice = message.voice;
  if (!voice?.file_id) return undefined;
  return {
    fileId: voice.file_id,
    mimeType: voice.mime_type ?? "audio/ogg",
    size: voice.file_size,
  };
}
function imageOf(
  message: NonNullable<TelegramUpdate["message"]>,
): ImageRef | undefined {
  // Telegram sends every size ascending and already re-encodes: the legible ones
  // (>=1024px wide) are the pool, and inside it the largest that stays within the byte
  // budget wins. Resolution beats bytes for text in screenshots, so a pool that is
  // entirely over budget keeps the biggest rather than the cheapest.
  const photos = message.photo ?? [];
  const legible = photos.filter((candidate) => candidate.width >= 1024);
  const pool = legible.length ? legible : photos;
  const photo =
    pool
      .filter(
        (candidate) =>
          (candidate.file_size ?? Number.POSITIVE_INFINITY) <=
          MAX_IMAGE_TARGET_BYTES,
      )
      .at(-1) ??
    pool.at(-1) ??
    photos.at(-1);
  if (photo?.file_id)
    return {
      fileId: photo.file_id,
      mimeType: "image/jpeg",
      size: photo.file_size,
    };
  const document = message.document;
  if (
    document?.file_id &&
    document.mime_type &&
    IMAGE_MIME.test(document.mime_type)
  )
    return {
      fileId: document.file_id,
      mimeType: document.mime_type,
      size: document.file_size,
    };
  return undefined;
}
type TextDocumentRef = {
  fileId: string;
  fileName: string;
  mimeType?: string;
  size?: number;
};
type DocumentRef = TextDocumentRef & {
  extraction?: { kind: "pdf" | "office"; maxBytes: number };
};
/** A PDF or Office document read through the extraction worker. */
function extractableDocumentOf(
  message: NonNullable<TelegramUpdate["message"]>,
): { document?: DocumentRef } {
  const document = message.document;
  if (!document?.file_id) return {};
  const verdict = extractableVerdict({
    fileName: document.file_name,
    mimeType: document.mime_type,
  });
  if (!verdict.ok) return {};
  return {
    document: {
      fileId: document.file_id,
      fileName: document.file_name ?? "documento",
      mimeType: document.mime_type,
      size: document.file_size,
      extraction: { kind: verdict.kind, maxBytes: verdict.maxBytes },
    },
  };
}
/** A document read as text, or why it is not. Image documents never get here. */
function textDocumentOf(message: NonNullable<TelegramUpdate["message"]>): {
  document?: TextDocumentRef;
  refusal?: string;
} {
  const document = message.document;
  if (!document?.file_id) return {};
  const verdict = textDocumentVerdict({
    fileName: document.file_name,
    mimeType: document.mime_type,
  });
  if (!verdict.ok) return { refusal: verdict.message };
  return {
    document: {
      fileId: document.file_id,
      fileName: document.file_name ?? "documento",
      mimeType: document.mime_type,
      size: document.file_size,
    },
  };
}
function hasAttachment(message: NonNullable<TelegramUpdate["message"]>) {
  const extra = message as Record<string, unknown>;
  return Boolean(
    message.photo ||
    message.document ||
    extra.voice ||
    extra.audio ||
    extra.video ||
    extra.animation ||
    extra.sticker,
  );
}
export interface TelegramTransport {
  /** Sends a file the turn produced: by URL when it has one, else by upload. */
  sendMedia?(
    chat: string,
    media: OutboundMedia,
    options?: { messageThreadId?: number },
  ): Promise<unknown>;
  /** Downloads a received file. A transport without it cannot take attachments. */
  downloadFile?(fileId: string): Promise<{ data: Uint8Array }>;
  settleTopicCreates?(): Promise<void>;
  editTopicName?(chat: string, thread: number, name: string): Promise<unknown>;
  answerCallback?(id: string, text: string): Promise<unknown>;
  editMessage?(
    chat: string,
    messageId: number,
    text: string,
    markup: TelegramReplyMarkup,
  ): Promise<unknown>;
  typing?(chat: string, options?: TelegramTypingOptions): Promise<unknown>;
  /**
   * Eyes on a message taken for a turn. Optional so test fakes stay small.
   * Best-effort: the caller does not await it. A reaction that lands stays.
   */
  react?(chat: string, messageId: number): Promise<unknown>;
  send(
    chat: string,
    text: string,
    options?: {
      parseMode?: "HTML";
      messageThreadId?: number;
      replyMarkup?: TelegramReplyMarkup;
      forceReply?: boolean;
      /** Reply to this message_id. The chat and topic stay the caller's. */
      replyTo?: number;
    },
  ): Promise<unknown>;
}
export class TelegramInputError extends Error {}
export class TelegramHttp implements TelegramTransport {
  constructor(private token: string) {}
  async editMessage(
    chat: string,
    messageId: number,
    text: string,
    markup: TelegramReplyMarkup,
  ) {
    const response = await fetch(
      `https://api.telegram.org/bot${this.token}/editMessageText`,
      {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chat,
          message_id: messageId,
          text,
          reply_markup: markup,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const result = (await response.json()) as { ok?: boolean };
    if (!response.ok || result.ok !== true)
      throw new Error("Failed to update the Telegram menu");
    return result;
  }
  async answerCallback(id: string, text: string) {
    const response = await fetch(
      `https://api.telegram.org/bot${this.token}/answerCallbackQuery`,
      {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callback_query_id: id, text }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const result = (await response.json()) as { ok?: boolean };
    if (!response.ok || result.ok !== true)
      throw new Error("Failed to respond to the Telegram control");
    return result;
  }
  async typing(chat: string, options: TelegramTypingOptions = {}) {
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.token}/sendChatAction`,
        {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chat,
            action: "typing",
            ...(options.messageThreadId === undefined
              ? {}
              : { message_thread_id: options.messageThreadId }),
          }),
          signal: AbortSignal.any([
            AbortSignal.timeout(2000),
            ...(options.signal ? [options.signal] : []),
          ]),
        },
      );
      const result = (await response.json()) as { ok?: boolean };
      if (!response.ok || result.ok !== true) throw new Error();
      return result;
    } catch {
      throw new Error("Telegram activity indicator failed");
    }
  }
  async send(
    chat: string,
    text: string,
    options?: {
      parseMode?: "HTML";
      messageThreadId?: number;
      replyMarkup?: TelegramReplyMarkup;
      forceReply?: boolean;
      replyTo?: number;
    },
  ) {
    const response = await fetch(
      `https://api.telegram.org/bot${this.token}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chat,
          text,
          ...(options?.forceReply
            ? { reply_markup: { force_reply: true, selective: true } }
            : {}),
          ...(options?.replyMarkup
            ? { reply_markup: options.replyMarkup }
            : {}),
          ...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
          ...(options?.messageThreadId === undefined
            ? {}
            : { message_thread_id: options.messageThreadId }),
          ...(options?.replyTo
            ? {
                reply_parameters: {
                  message_id: options.replyTo,
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const result = (await response.json()) as { ok?: boolean };
    if (!response.ok || !result.ok) throw new Error("Telegram delivery failed");
    return result;
  }
}
/** Telegram answered and refused the message, so it was definitely not delivered. */
export class TelegramSendRefused extends Error {
  constructor(
    readonly code: number,
    readonly retryAfter = 0,
    /**
     * Telegram's `description`, unchanged. Redact before logging or storing.
     * The Error message stays generic so a credential in the description cannot
     * leak through a logger that prints `error.message`.
     */
    readonly description = "",
  ) {
    super(`Telegram refused the send (code ${code}).`);
  }
}
type DeliverySendOptions = NonNullable<
  Parameters<TelegramTransport["send"]>[2]
>;
/**
 * A 400 while parse_mode is set is a plain-text retry only when Telegram says
 * it could not parse entities. Chat-not-found, blocked, too long and every
 * other refusal were not delivered either, and are not sent again.
 */
function isHtmlParseRefusal(
  error: unknown,
  parseMode?: "HTML",
): error is TelegramSendRefused {
  return (
    parseMode === "HTML" &&
    error instanceof TelegramSendRefused &&
    error.code === 400 &&
    /can['’]t parse entities/i.test(error.description)
  );
}
function redactedRefusal(
  error: TelegramSendRefused,
  redact?: (text: string) => string,
) {
  const raw = error.description
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2000);
  if (!raw) return "";
  return (redact?.(raw) ?? raw).replace(/\s+/g, " ").trim().slice(0, 500);
}
const CLEAN_HELP = [
  "/model — provider and model",
  "/thinking — effort",
  "/crons — create and manage schedules",
  "/goal — tell me once when something happens (any condition, or a public GitHub PR merge); /goal check <n> checks it now",
  "/new — another conversation in this topic (the previous one stays)",
  "/resume — resume a stuck task (a crash-parked task, or an uncertain MCP result)",
  "/stop — stop this topic",
  "/compact — compact this topic (optional instructions)",
  "/memory — show saved memory",
  "/forget <text> — remove matching memory lines",
  "/queue <message> — with a turn running, the message waits and is answered in its own turn; otherwise it is sent as a normal message",
  "/status — status, including tokens and cost",
  "/receipt [n] — turn receipt",
  "/telemetry [hours] — turn telemetry summary",
  "/job — the latest async job in this topic: state, elapsed time, PR or error, from what the poller stored; it says so when no fresh check has arrived",
  "/proactivity on|off — let routines, tasks, goals and jobs message this topic, or keep them silent until on",
  "/approvals — reads that are always allowed",
  "/revoke <n> — remove one; that read asks again",
  "/help — help",
  "Each native topic has its own history. Create topics in Telegram. Model choices persist after a restart. Automatic compaction uses the active model and effort. /compact runs that same compaction now; text after the command is optional focus for this topic. Upsy sign-in: open the link the bot sends (or the one npm run setup prints) and paste the final browser URL back, even if the page does not load.",
].join("\n");

export class Telegram {
  private closing = false;
  private sendAfter = 0;
  private typing: TelegramTyping;
  private flushWork: Promise<void> | undefined;
  private receives = new Map<number, Promise<unknown>>();
  private approvalWork = new Set<Promise<unknown>>();
  /** Set by the polling layer: re-registers this chat's command menu. */
  onReload?: (chat: string) => Promise<void>;
  private readonly fetchedGoalTopicUpdates = new Map<number, TelegramUpdate>();
  private credentialBinding: string;
  private reactions: ReactionAck;
  constructor(
    private app: Runtime,
    private transport: TelegramTransport,
    private users: string[],
    private chats: string[],
    readonly botUsername?: string,
    private privateDm = false,
    private botId?: number,
    reactionDelayMs?: number,
  ) {
    this.typing = new TelegramTyping(transport.typing?.bind(transport));
    this.reactions = new ReactionAck(
      (chat, messageId) => this.transport.react?.(chat, messageId),
      reactionDelayMs ?? loadHarnessConfig().reactionDelayMs,
      (error) => logDebug("setMessageReaction", error),
    );
    const credential = this.app.store.get<{ value: string }>(
      "SELECT value FROM credentials WHERE provider='telegram:bot'",
    );
    this.credentialBinding = hash(credential?.value ?? "");
    this.botUsername = botUsername?.trim().replace(/^@/, "") || undefined;
    if (this.botUsername && !/^[a-zA-Z0-9_]{5,32}$/.test(this.botUsername))
      throw new Error("TELEGRAM_BOT_USERNAME must be the bot username");
  }
  private commandText(raw: string) {
    const start = raw.trimStart();
    if (!start.startsWith("/") || start.startsWith("//")) return raw;
    const text = raw.trim();
    const addressed = /^\/[a-z]+@([a-z0-9_]+)(?=\s|$)/i.exec(text);
    if (!addressed) return text;
    // Never execute a command intended for another bot or guess our identity.
    if (addressed[1].toLowerCase() !== this.botUsername?.toLowerCase())
      return undefined;
    return text.replace(/^(\/[a-z]+)@[a-z0-9_]+/i, "$1");
  }
  /** Control replies identify the configured private owner, never grant history access. */
  private controlRoute(owner: TelegramOwner): ControlRoute | undefined {
    if (
      !this.botId ||
      !this.users.includes(owner.user) ||
      !this.chats.includes(owner.chat)
    )
      return;
    const identity = telegramIdentity(this.app.store, owner);
    if (
      !identity ||
      identity.botId !== this.botId ||
      identity.credentialBinding !== this.credentialBinding
    )
      return;
    return {
      ...owner,
      botId: identity.botId,
      credentialBinding: identity.credentialBinding,
    };
  }
  // In-memory veto only. The polling lane still owns observation and acknowledgement.
  noteFetchedGoalTopicUpdate(update: TelegramUpdate) {
    const message = update.message;
    if (
      !update.callback_query &&
      message &&
      (message.forum_topic_closed ||
        message.forum_topic_reopened ||
        message.forum_topic_created) &&
      !this.fetchedGoalTopicUpdates.has(update.update_id)
    )
      this.fetchedGoalTopicUpdates.set(update.update_id, update);
  }
  finishFetchedGoalTopicUpdate(updateId: number) {
    this.fetchedGoalTopicUpdates.delete(updateId);
  }
  private hasFetchedGoalTopicChange(authority: GoalCheckAuthority) {
    const { route, topicStateVersion } = authority;
    if (
      route.messageThreadId === null ||
      route.botId !== String(this.botId) ||
      !this.fetchedGoalTopicUpdates.size
    )
      return false;
    const owner = {
      chat: route.chat,
      user: route.user,
      messageThreadId: route.messageThreadId,
    };
    const [savedId, savedBot, savedDate] = (
      topicStateVersion === null ? [-1, null, 0] : JSON.parse(topicStateVersion)
    ) as [number, string | null, number];
    for (const update of this.fetchedGoalTopicUpdates.values()) {
      const message = update.message!;
      // Only the exact authenticated route and real service messages can veto.
      if (
        !message.from ||
        message.from.is_bot ||
        String(message.from.id) !== route.user ||
        !message.chat ||
        String(message.chat.id) !== route.chat ||
        message.message_thread_id !== owner.messageThreadId ||
        (this.privateDm && message.chat.type !== "private") ||
        !["private", "group", "supergroup"].includes(message.chat.type) ||
        (typeof message.text === "string" && message.text) ||
        imageOf(message) ||
        voiceOf(message)
      )
        continue;
      const when = message.date ?? 0;
      const date = Number.isSafeInteger(when) && when >= 0 ? when : 0;
      // Same date/update ordering as observeTopic; already applied or stale events do not veto.
      if (
        savedBot === route.botId &&
        (date < savedDate ||
          (date === savedDate && update.update_id <= savedId))
      )
        continue;
      if (
        this.app.store.get(
          "SELECT 1 FROM telegram_purged_updates WHERE id=? UNION ALL SELECT 1 FROM telegram_updates WHERE id=?",
          update.update_id,
          update.update_id,
        )
      )
        continue;
      try {
        if (this.updateIdentity(update).seen) continue;
        this.app.telegramChats.creationAuthority(owner);
      } catch (error) {
        if (
          error instanceof TelegramInputError ||
          unavailableConversation(error)
        )
          continue;
        throw error;
      }
      return true;
    }
    return false;
  }
  private updateIdentity(update: TelegramUpdate) {
    const bot = String(
      this.botId ?? this.botUsername ?? this.credentialBinding,
    );
    const key = `telegram:update-identity:${bot}:${update.update_id}`;
    const fingerprint = hash(JSON.stringify(update));
    const saved = this.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      key,
    );
    if (saved && saved.value !== fingerprint)
      throw new TelegramInputError(
        "update_id already used with different content",
      );
    return { key, fingerprint, seen: !!saved };
  }
  private async receiveCallback(update: TelegramUpdate) {
    const query = update.callback_query!;
    // ask_user uses an ask: token. pi: buttons stay on the approval and menu path.
    if (typeof query.data === "string" && query.data.startsWith("ask:"))
      return handleAskCallback(this.app, update, this.transport, {
        users: this.users,
        chats: this.chats,
        botId: this.botId,
      });
    const identity = this.updateIdentity(update);
    const updateKey = `telegram:callback-update:${update.update_id}`;
    const fingerprint = hash(JSON.stringify(update));
    const prior = this.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      updateKey,
    );
    if (prior && prior.value !== fingerprint)
      throw new TelegramInputError(
        "update_id already used with different content",
      );
    const message = query.message;
    const answer = async (text: string) => {
      try {
        await this.transport.answerCallback?.(query.id, text);
      } catch {
        /* expired callback acknowledgement does not repeat a control effect */
      }
    };
    if (
      !Number.isSafeInteger(update.update_id) ||
      update.update_id < 0 ||
      typeof query.id !== "string" ||
      !query.id ||
      !message ||
      !message.chat ||
      !Number.isSafeInteger(message.message_id) ||
      message.message_id <= 0 ||
      !query.from ||
      !Number.isSafeInteger(query.from.id) ||
      query.from.id <= 0 ||
      typeof query.data !== "string" ||
      message.date === 0 ||
      (message.message_thread_id !== undefined &&
        (!Number.isSafeInteger(message.message_thread_id) ||
          message.message_thread_id <= 0)) ||
      query.from.is_bot ||
      !/^pi:[a-f0-9]{32}$/.test(query.data ?? "")
    )
      return { ignored: true };
    const key = `telegram:button:${query.data}`;
    const saved = this.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      key,
    );
    if (!saved) {
      await answer(
        "Button unavailable. Use /model, /thinking, /crons, or /status again.",
      );
      return { ignored: true };
    }
    const data = JSON.parse(saved.value) as TelegramButton;
    const origin = {
      chat: String(message.chat.id),
      user: String(query.from.id),
      ...(message.message_thread_id === undefined
        ? {}
        : { messageThreadId: message.message_thread_id }),
    };
    if (
      data.expiresAt <= Date.now() ||
      data.credentialBinding !== credentialBinding(this.app) ||
      origin.chat !== data.owner.chat ||
      origin.user !== data.owner.user ||
      (origin.messageThreadId ?? null) !== data.originThreadId ||
      !this.users.includes(origin.user) ||
      !this.chats.includes(origin.chat) ||
      (this.privateDm && !this.controlRoute(origin)) ||
      (this.botId && message.from?.id !== this.botId)
    ) {
      await answer("Button expired or not authorized.");
      return { ignored: true };
    }
    try {
      if (data.kind === "cron")
        this.app.telegramChats.creationAuthority(data.owner);
      else
        this.app.commands.authorize(data.conversationId, {
          source: "telegram",
          ...data.owner,
        });
      if (
        this.app.store.get(
          "SELECT 1 FROM telegram_known_topics WHERE chat=? AND user=? AND messageThreadId=? AND closed=1",
          data.owner.chat,
          data.owner.user,
          data.owner.messageThreadId ?? null,
        )
      )
        throw new CommandError("Topic is closed in the observed state.");
      this.app.store.run(
        "INSERT OR IGNORE INTO meta VALUES (?,?)",
        identity.key,
        identity.fingerprint,
      );
      if (data.used) {
        await answer(
          data.kind === "model"
            ? "This control was already handled. Use /model again."
            : "This control was already handled. Use /crons or /status.",
        );
        return { processed: true };
      }
      this.app.store.run(
        "INSERT OR IGNORE INTO meta VALUES (?,?)",
        updateKey,
        fingerprint,
      );
      this.app.store.run(
        "INSERT OR IGNORE INTO meta VALUES (?,?)",
        identity.key,
        identity.fingerprint,
      );
      // Claim before awaiting creation; a lost response or restart never replays the mutation.
      this.app.store.run(
        "UPDATE meta SET value=? WHERE key=?",
        JSON.stringify({ ...data, used: true }),
        key,
      );
      if (data.kind === "mcp-check") {
        await verifyMcp(this.app, data, message.message_id);
        await answer("Verification recorded.");
      } else if (data.kind === "mcp") {
        const work = decideMcp(this.app, data, message.message_id);
        this.approvalWork.add(work);
        void work
          .catch(() =>
            queueControl(
              this.app,
              `telegram:mcp-error:${data.interactionId}`,
              data.owner,
              data.conversationId,
              "The decision did not finish. Check /status and the external service. The call will not be repeated automatically.",
            ),
          )
          .finally(() => this.approvalWork.delete(work));
        await answer("Decision received; follow the result in this topic.");
      } else if (data.kind === "cron") {
        await handleCronMenu(
          this.app,
          data,
          message.message_id,
          this.transport,
        );
        await answer("Schedule menu updated.");
      } else if (data.kind === "model") {
        await handleModelMenu(
          this.app,
          data,
          message.message_id,
          this.transport,
          () => {
            if (
              this.closing ||
              data.credentialBinding !== credentialBinding(this.app) ||
              (this.privateDm && !this.controlRoute(origin))
            )
              throw new SettingsError(
                "The Telegram connection changed. Use /model again.",
              );
          },
        );
        await answer("Model menu updated.");
      }
      return { control: true, conversationId: data.conversationId };
    } catch (error) {
      const text =
        error instanceof CommandError ||
        error instanceof SettingsError ||
        error instanceof TaskError ||
        error instanceof ConversationError
          ? error.message
          : data.kind === "cron"
            ? "Operation did not finish. Use /crons again; this control will not be repeated automatically."
            : data.kind === "model"
              ? "Selection did not finish. Use /model again; this control will not be repeated automatically."
              : "Control did not finish. Check /status; the call will not be repeated automatically.";
      await answer(text);
      return { error: text, control: true };
    }
  }
  async receive(update: TelegramUpdate, signal?: AbortSignal) {
    if (this.closing || signal?.aborted) return { ignored: true };
    if (update.callback_query) return this.receiveCallback(update);
    const message = update.message;
    const eventBot = String(
      this.botId ?? this.botUsername ?? this.credentialBinding,
    );
    if (
      !Number.isSafeInteger(update.update_id) ||
      update.update_id < 0 ||
      !message?.from ||
      message.from.is_bot ||
      !message.chat
    )
      return { ignored: true };
    const user = String(message.from.id),
      chat = String(message.chat.id);
    const messageThreadId = message.message_thread_id;
    if (
      (messageThreadId !== undefined &&
        (!Number.isSafeInteger(messageThreadId) || messageThreadId <= 0)) ||
      (message.is_topic_message && messageThreadId === undefined)
    )
      return { ignored: true };
    const owner: TelegramOwner = {
      chat,
      user,
      ...(messageThreadId === undefined ? {} : { messageThreadId }),
    };
    if (
      !this.users.includes(user) ||
      !this.chats.includes(chat) ||
      (this.privateDm && message.chat.type !== "private") ||
      !["private", "group", "supergroup"].includes(message.chat.type)
    ) {
      if (
        typeof message.text === "string" &&
        message.text.trimStart().startsWith("/")
      )
        console.warn(
          `Comando Telegram ignorado (allowlist ou tipo de chat): user=${user} chat=${chat} type=${message.chat.type}. Ajuste TELEGRAM_ALLOWED_USERS/TELEGRAM_ALLOWED_CHATS ou use DM/supergrupo.`,
        );
      return { ignored: true };
    }
    if (this.privateDm && !this.controlRoute({ chat, user }))
      return { ignored: true };
    if (
      this.app.store.get(
        "SELECT 1 FROM telegram_purged_updates WHERE id=?",
        update.update_id,
      )
    )
      return { ignored: true };
    const identity = this.updateIdentity(update);
    const image = imageOf(message);
    const voice = voiceOf(message);
    // imageOf already took image documents; extraction wins over the text refusal.
    const extractable = image || voice ? {} : extractableDocumentOf(message);
    const textDocument =
      image || voice || extractable.document ? {} : textDocumentOf(message);
    const document = extractable.document ?? textDocument.document;
    if (
      !image &&
      !voice &&
      !document &&
      (typeof message.text !== "string" || !message.text)
    ) {
      if (message.forum_topic_created)
        await this.transport.settleTopicCreates?.();
      const service =
        message.forum_topic_created ||
        message.forum_topic_edited ||
        message.forum_topic_closed ||
        message.forum_topic_reopened;
      if (!service) {
        if (hasAttachment(message))
          this.app.store.queueTelegram(
            `telegram:clean:${update.update_id}`,
            chat,
            textDocument.refusal ?? TEXT_DOCUMENT_UNSUPPORTED,
            3500,
            undefined,
            messageThreadId,
          );
        return { ignored: true };
      }
      if (identity.seen) return { observed: true };
      if (
        this.app.store.get(
          "SELECT 1 FROM telegram_updates WHERE id=?",
          update.update_id,
        )
      )
        throw new TelegramInputError(
          "update_id already used with different content",
        );
      try {
        this.app.telegramChats.creationAuthority(owner);
      } catch (error) {
        if (!unavailableConversation(error)) throw error;
        return { ignored: true };
      }
      this.app.store.savepoint("telegram_topic_observation", () => {
        observeTopic(
          this.app,
          owner,
          message,
          update.update_id,
          eventBot,
          message.date ?? 0,
        );
        this.app.store.run(
          "INSERT INTO meta VALUES (?,?)",
          identity.key,
          identity.fingerprint,
        );
      });
      return { observed: true };
    }
    const command =
      image || voice || document
        ? undefined
        : this.commandText(message.text ?? "");
    const text = image
      ? message.caption?.trim() || "[image]"
      : voice
        ? "[audio]"
        : document
          ? message.caption?.trim() || "[document]"
          : command === "/crons"
            ? command
            : cronReplyReceipt(this.app, owner, message)
              ? message.text
              : command;
    if (text === undefined) return { ignored: true };
    const fingerprint = hash(
      JSON.stringify(
        messageThreadId === undefined
          ? [
              user,
              chat,
              message.text ?? text,
              image?.fileId ?? voice?.fileId ?? document?.fileId,
            ]
          : [
              user,
              chat,
              message.text ?? text,
              image?.fileId ?? voice?.fileId ?? document?.fileId,
              messageThreadId,
            ],
      ),
    );
    const previous = this.app.store.get<{ fingerprint: string }>(
      "SELECT fingerprint FROM telegram_updates WHERE id=?",
      update.update_id,
    );
    const legacy =
      previous &&
      this.app.store.get<{
        fingerprint: string;
        replayFingerprint: string | null;
      }>(
        "SELECT fingerprint,replayFingerprint FROM telegram_legacy_updates WHERE id=?",
        update.update_id,
      );
    const legacyReplay =
      legacy &&
      legacy.fingerprint === hash(JSON.stringify([user, chat, message.text])) &&
      (legacy.replayFingerprint === null
        ? previous.fingerprint === legacy.fingerprint
        : legacy.replayFingerprint === fingerprint &&
          previous.fingerprint === fingerprint);
    if (previous && previous.fingerprint !== fingerprint && !legacyReplay)
      throw new TelegramInputError(
        "update_id already used with different content",
      );
    if (legacy && legacy.replayFingerprint !== null && !legacyReplay)
      throw new TelegramInputError(
        "update_id already used with different content",
      );
    this.app.store.run(
      "INSERT OR IGNORE INTO meta VALUES (?,?)",
      identity.key,
      identity.fingerprint,
    );
    try {
      this.app.telegramChats.creationAuthority(owner);
      observeTopic(
        this.app,
        owner,
        message,
        update.update_id,
        eventBot,
        message.date ?? 0,
      );
    } catch (error) {
      if (!unavailableConversation(error)) throw error;
    }
    if (
      this.app.store.get(
        "SELECT 1 FROM telegram_known_topics WHERE chat=? AND user=? AND messageThreadId=? AND closed=1",
        chat,
        user,
        messageThreadId ?? null,
      )
    )
      return { ignored: true };
    if (legacyReplay) {
      const recovered =
        messageThreadId !== undefined &&
        this.recoverLegacy(update.update_id, text, { chat, user });
      this.app.store.savepoint("telegram_legacy_replay", () => {
        this.app.store.run(
          "UPDATE telegram_updates SET fingerprint=? WHERE id=?",
          fingerprint,
          update.update_id,
        );
        if (recovered)
          this.app.store.run(
            "UPDATE telegram_legacy_updates SET replayFingerprint=? WHERE id=?",
            fingerprint,
            update.update_id,
          );
        else
          this.app.store.run(
            "DELETE FROM telegram_legacy_updates WHERE id=?",
            update.update_id,
          );
      });
      // Acknowledge previous work without exposing the unthreaded result to a
      // topic, re-executing a command, or moving its history/outbox destination.
      if (recovered) return { recovered: true };
    }
    const inFlight = this.receives.get(update.update_id);
    if (inFlight) return inFlight;
    const tracked = {
      conversationId: undefined as string | undefined,
      accepting: true,
      normal: false,
    };
    const stopTyping = this.app.store.get(
      "SELECT 1 FROM meta WHERE key=?",
      `telegram:update:${update.update_id}`,
    )
      ? () => {}
      : this.typing.start(
          update.update_id,
          chat,
          () => {
            if (this.closing || signal?.aborted) return false;
            if (this.privateDm && !this.controlRoute({ chat, user }))
              return false;
            this.app.telegramChats.creationAuthority(owner);
            const selected = this.app.telegramChats.selected(owner);
            const id = tracked.conversationId ?? selected;
            if (!id || (tracked.conversationId && selected && selected !== id))
              return false;
            if (
              messageThreadId !== undefined &&
              !tracked.conversationId &&
              !selected &&
              tracked.accepting
            ) {
              return true;
            }
            this.app.commands.authorize(id, { source: "telegram", ...owner });
            if (tracked.accepting) return true;
            return (
              tracked.normal &&
              this.app.store.get<{ status: string }>(
                "SELECT status FROM requests WHERE conversationId=? AND requestId=? AND source='telegram' AND chat=?",
                id,
                `telegram:${update.update_id}`,
                chat,
              )?.status === "pending"
            );
          },
          {
            signal,
            ...(Number.isSafeInteger(message.message_thread_id) &&
            message.message_thread_id! > 0
              ? { messageThreadId: message.message_thread_id }
              : {}),
          },
        );
    const operation = this.accept(
      update,
      user,
      chat,
      fingerprint,
      text,
      messageThreadId,
      image,
      voice,
      document,
    ).then(
      (response) => {
        tracked.accepting = false;
        tracked.conversationId =
          response &&
          typeof response === "object" &&
          "conversationId" in response &&
          typeof response.conversationId === "string"
            ? response.conversationId
            : undefined;
        tracked.normal =
          !!response &&
          typeof response === "object" &&
          "control" in response &&
          response.control === false;
        if (!tracked.normal) stopTyping();
        else this.typing.check();
        return response;
      },
      (error) => {
        stopTyping();
        throw error;
      },
    );
    this.receives.set(update.update_id, operation);
    void operation
      .finally(() => this.receives.delete(update.update_id))
      .catch(() => {});
    return operation;
  }
  private recoverLegacy(updateId: number, text: string, owner: TelegramOwner) {
    const store = this.app.store;
    const authorize = (id: string) => {
      this.app.telegramChats.creationAuthority(owner);
      this.app.commands.authorize(id, { source: "telegram", ...owner });
    };
    const existing = store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      `telegram:update:${updateId}`,
    );
    if (existing) {
      const value = JSON.parse(existing.value) as {
        conversationId?: string;
        linked?: string;
      };
      const id = value.conversationId ?? value.linked;
      if (id) authorize(id);
      return true;
    }
    const requestId = `telegram:${updateId}`;
    const request = store.get<{ conversationId: string; text: string }>(
      "SELECT conversationId,text FROM requests WHERE requestId=? AND source='telegram' AND chat=?",
      requestId,
      owner.chat,
    );
    if (request) {
      const escaped = text.trimStart().startsWith("//")
        ? text.replace("/", "")
        : text;
      if (request.text !== escaped)
        throw new TelegramInputError(
          "update_id already used with different content",
        );
      authorize(request.conversationId);
      // Runtime.open reattaches/submits durable requests using their original
      // owner and native requestId; the update must not admit a topic copy.
      return true;
    }
    const decision = /^\/(approve|deny)\s+([a-f0-9]{24})$/.exec(text);
    const action =
      decision &&
      store.get<{ conversationId: string }>(
        "SELECT conversationId FROM actions WHERE id=? AND state!='pending'",
        decision[2],
      );
    if (action) {
      authorize(action.conversationId);
      return true;
    }
    return false;
  }
  private async accept(
    update: TelegramUpdate,
    user: string,
    chat: string,
    fingerprint: string,
    text: string,
    messageThreadId?: number,
    image?: ImageRef,
    voice?: VoiceRef,
    document?: DocumentRef,
  ) {
    const owner: TelegramOwner = {
      chat,
      user,
      ...(messageThreadId === undefined ? {} : { messageThreadId }),
    };
    // Re-delivered commands reuse the update key; never consume a link or approve twice.
    const commandKey = `telegram:update:${update.update_id}`;
    const existing = this.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      commandKey,
    );
    if (existing) {
      const value = JSON.parse(existing.value) as {
        conversationId?: string;
        linked?: string;
      };
      const conversationId = value.conversationId ?? value.linked;
      if (conversationId && text === "/crons")
        this.app.telegramChats.assertCreationAuthority(conversationId, owner);
      else if (conversationId)
        this.app.commands.authorize(conversationId, {
          source: "telegram",
          chat,
          user,
          messageThreadId,
        });
      this.app.store.run(
        "INSERT OR IGNORE INTO telegram_updates VALUES (?,?)",
        update.update_id,
        fingerprint,
      );
      return value;
    }
    this.app.store.run(
      "INSERT OR IGNORE INTO telegram_updates VALUES (?,?)",
      update.update_id,
      fingerprint,
    );
    if (
      !image &&
      !voice &&
      !document &&
      text !== "/crons" &&
      acceptCronReply(this.app, owner, update.message!, update.update_id)
    ) {
      const result = { control: true, command: "crons" };
      this.app.store.run(
        "INSERT OR IGNORE INTO meta VALUES (?,?)",
        commandKey,
        JSON.stringify(result),
      );
      return result;
    }
    // Telegram-only build: every text goes straight to the clean command surface.
    const result = await this.acceptClean(
      owner,
      text,
      update.update_id,
      image,
      voice,
      update.message,
      document,
    );
    this.app.store.run(
      "INSERT OR IGNORE INTO meta VALUES (?,?)",
      commandKey,
      JSON.stringify(result),
    );
    return result;
  }
  /**
   * Arms eyes for a turn. The reaction waits `reaction_delay_ms` (default 4s)
   * and is cancelled when this update's first reply is sent. `0` reacts on
   * the next microtask. Not awaited: a refusal (old message, a chat that
   * cannot react) is debug noise and must not stall or fail the turn. A
   * reaction that does land stays afterwards.
   */
  private noteReceived(
    chat: string,
    updateId: number,
    message?: TelegramUpdate["message"],
  ) {
    const messageId = message?.message_id;
    if (
      !this.transport.react ||
      messageId === undefined ||
      !Number.isSafeInteger(messageId)
    )
      return;
    this.reactions.arm(chat, messageId, updateId);
  }
  private async acceptClean(
    owner: TelegramOwner,
    text: string,
    updateId: number,
    image?: ImageRef,
    voice?: VoiceRef,
    incoming?: TelegramUpdate["message"],
    document?: DocumentRef,
  ) {
    const hasAttachment = Boolean(image || voice || document);
    // /new has to run before ensure(): a stuck topic receipt throws there, which is
    // the case this command exists to leave behind. It does not rewrite into /topics.
    if (!hasAttachment && /^\/new(?:\s|$)/.test(text)) {
      try {
        const created = await this.app.telegramChats.startFresh(owner);
        queueControl(
          this.app,
          `telegram:clean:${updateId}`,
          owner,
          created,
          "New conversation in this topic. The previous one stays on the volume and its history was not deleted. Uncertain MCP results were not dismissed; use /resume for that.",
        );
        return { conversationId: created, control: true };
      } catch (error) {
        if (error instanceof CommandError) {
          this.app.store.queueTelegram(
            `telegram:clean:${updateId}`,
            owner.chat,
            error.message,
            3500,
            undefined,
            owner.messageThreadId,
          );
          return { control: true, error: error.message };
        }
        throw error;
      }
    }
    let id: string;
    let goalCheck: GoalCheckAuthority | undefined;
    try {
      if (!hasAttachment && /^\/goal\s+check(?:\s|$)/.test(text)) {
        // A manual check cannot acquire a conversation (or a newer grant)
        // while waiting for ensure or the OAuth paste check.
        const route = this.controlRoute(owner);
        const conversationId = this.app.telegramChats.selected(owner);
        if (!route || !conversationId)
          throw new CommandError("Conversation not authorized in this chat.");
        goalCheck = freezeGoalCheckAuthority(this.app.store, {
          ...owner,
          botId: String(route.botId),
          conversationId,
          messageThreadId: owner.messageThreadId ?? null,
        });
      }
      id = await this.app.telegramChats.ensure(owner);
    } catch (error) {
      if (error instanceof CommandError) {
        this.app.store.queueTelegram(
          `telegram:clean:${updateId}`,
          owner.chat,
          error.message,
          3500,
          undefined,
          owner.messageThreadId,
        );
        return { control: true, error: error.message };
      }
      throw error;
    }
    const reply = (message: string, goalCheck?: GoalCheckAuthority) =>
      queueControl(
        this.app,
        `telegram:clean:${updateId}`,
        owner,
        id,
        message,
        undefined,
        undefined,
        goalCheck,
      );
    const oauthPaste = await acceptMcpOauthPaste(
      vaultFromStore(this.app.store),
      text,
    );
    if (oauthPaste.handled) {
      reply(oauthPaste.message);
      return { conversationId: id, control: true };
    }
    let control = true;
    try {
      const rawCommand = /^\/([a-z]+)(?:\s|$)/.exec(text)?.[1];
      const command = hasAttachment
        ? rawCommand === "stop"
          ? "stop"
          : undefined
        : rawCommand;
      // /queue: while a turn runs, the message waits for its own turn; with
      // nothing busy it falls through as a normal message, prefix removed.
      const queueBody =
        command === "queue" && !hasAttachment
          ? text.slice("/queue".length).trim()
          : undefined;
      if (queueBody !== undefined) {
        if (!queueBody) {
          reply(
            "Usage: /queue <message>. While a turn is running, the message waits and is answered in its own turn; with nothing running it is sent as a normal message.",
          );
          return { conversationId: id, control: true };
        }
        if (this.app.isTurnBusy(id)) {
          this.app.queueMessage(
            id,
            `telegram:${updateId}`,
            queueBody,
            "telegram",
            owner.chat,
          );
          reply(
            "Queued. It will be answered in its own turn as soon as the current work ends. /stop cancels the current work.",
          );
          return { conversationId: id, control: true };
        }
        text = queueBody;
      }
      if (!hasAttachment && (command === "model" || command === "thinking")) {
        await openModelMenu(
          this.app,
          owner,
          id,
          updateId,
          command === "thinking",
        );
      } else if (!hasAttachment && text === "/crons")
        openCronMenu(this.app, owner, id, updateId);
      else if (!hasAttachment && command === "goal")
        await commandGoal(
          this.app,
          id,
          { source: "telegram", ...owner },
          text.slice("/goal".length).trim(),
          updateId,
          {
            active: () =>
              !this.closing &&
              !!this.controlRoute(owner) &&
              (!goalCheck || !this.hasFetchedGoalTopicChange(goalCheck)),
            goalCheck,
            reply,
          },
        );
      else if (!hasAttachment && text === "/status") {
        // The command menu is registered once per deployment; this reloads it.
        await this.onReload?.(owner.chat);
        reply(
          [
            await commandStatus(this.app, id, {
              source: "telegram",
              ...owner,
            }),
            // This sentence stays here, not only in the shared status text: the
            // English-string check closes quotes naively, and this apostrophe
            // is what keeps the later "usuário" token its own literal.
            "Automatic compaction: this conversation's active model and effort.",
          ].join("\n"),
        );
      } else if (!hasAttachment && text === "/memory") {
        this.app.telegramChats.authorize(id, owner);
        reply(this.app.showMemory());
      } else if (!hasAttachment && command === "forget") {
        this.app.telegramChats.authorize(id, owner);
        reply(this.app.forgetMemory(text.slice("/forget".length).trim()));
      } else if (!hasAttachment && command === "receipt") {
        reply(
          commandReceipt(
            this.app,
            id,
            { source: "telegram", ...owner },
            text.slice("/receipt".length).trim(),
          ),
        );
      } else if (!hasAttachment && command === "telemetry") {
        this.app.commands.authorize(id, { source: "telegram", ...owner });
        reply(
          commandTelemetry(
            this.app.options.dir,
            text.slice("/telemetry".length).trim(),
          ),
        );
      } else if (
        !hasAttachment &&
        command === "approvals" &&
        text === "/approvals"
      ) {
        reply(commandApprovals(this.app, id, { source: "telegram", ...owner }));
      } else if (!hasAttachment && command === "revoke") {
        reply(
          commandRevoke(
            this.app,
            id,
            { source: "telegram", ...owner },
            text.slice("/revoke".length).trim(),
          ),
        );
      } else if (!hasAttachment && command === "compact") {
        const instructions = text.slice("/compact".length).trim();
        reply(
          await this.app.compactConversation(
            id,
            instructions ? instructions : undefined,
          ),
        );
      } else if (!hasAttachment && text === "/resume") {
        // Dismiss uncertain MCP first, then continue a crash-parked task.
        // One reply covers whichever of those was actually pending.
        const cleared = this.app.telegramChats.reload(owner);
        const resumed = await this.app.resumeParked(id);
        reply(resumeReport(cleared, resumed));
      } else if (!hasAttachment && text === "/job") {
        reply(commandJob(this.app, id, { source: "telegram", ...owner }));
      } else if (!hasAttachment && command === "proactivity") {
        reply(
          commandProactivity(
            this.app,
            id,
            { source: "telegram", ...owner },
            text.slice("/proactivity".length),
          ),
        );
      } else if (!hasAttachment && (text === "/help" || text === "/start"))
        reply(CLEAN_HELP);
      else if (
        !hasAttachment &&
        text.startsWith("/") &&
        !text.startsWith("//") &&
        command !== "stop"
      )
        reply("Unknown command. Use /help.");
      else {
        // A turn, not an instant command reply.
        this.noteReceived(owner.chat, updateId, incoming);
        if (command === "stop") {
          this.app.mcpCalls?.cancelConversation(id);
          void this.app.stopSubagents(id);
        }
        const notice = this.app.settings.pendingModelNotice(id);
        if (notice) {
          this.app.settings.markModelNoticeShown(id);
          reply(notice);
        }
        const isCommand =
          (!hasAttachment && text.startsWith("/") && !text.startsWith("//")) ||
          command === "stop";
        if (
          !isCommand &&
          this.app.isTurnBusy(id) &&
          this.app.markTurnBusyNotified(id)
        ) {
          queueControl(
            this.app,
            `telegram:busy:${updateId}`,
            owner,
            id,
            this.app.busyNotice(id),
          );
          void this.flush();
        }
        const picture = image
          ? await this.pictureTurn(image, text, id)
          : undefined;
        const spoken = voice ? await this.transcribeVoice(voice) : undefined;
        const read = document
          ? await this.readTextDocument(document, incoming?.caption?.trim())
          : undefined;
        const body = spoken?.text ?? picture?.text ?? read ?? text;
        if (incoming && Number.isSafeInteger(incoming.message_id)) {
          rememberTelegramMessage(
            this.app.store,
            owner.chat,
            incoming.message_id,
            "usuário",
            // The file content never goes into the reply memory.
            incoming.text ??
              incoming.caption ??
              (document ? `[documento: ${document.fileName}]` : body),
          );
          const replied = incoming.reply_to_message;
          if (replied && Number.isSafeInteger(replied.message_id))
            rememberTelegramMessage(
              this.app.store,
              owner.chat,
              replied.message_id,
              telegramAuthor(replied.from, this.botId),
              replied.text ?? replied.caption ?? "",
            );
        }
        const commandTurn = isCommand;
        const prefix =
          commandTurn || !incoming
            ? ""
            : formatReplyInput(
                this.app.store,
                owner.chat,
                incoming,
                this.botId,
              );
        const admitted =
          prefix && prefix.length + body.length <= MAX_TEXT
            ? `${prefix}${body}`
            : body;
        // A typed reply closes an open question so a later tap cannot start another turn.
        if (!commandTurn)
          await retireOpenQuestions(this.app, id, this.transport);
        // Typed text keeps no prefix; a specialist's output carries its origin.
        await this.app.admit(
          id,
          `telegram:${updateId}`,
          admitted,
          { source: "telegram", ...owner },
          picture?.images,
        );
        control = command === "stop";
      }
    } catch (error) {
      // Temporary service state: polling keeps the receipt pending and retries.
      if (isRetryableError(error)) throw error;
      if (error instanceof SettingsError || error instanceof CommandError)
        reply(error.message);
      else throw error;
    }
    return { conversationId: id, control };
  }
  /**
   * Routes one image: a native part when the chat model reads it, a separate vision
   * model's description when it does not, and a clear refusal when neither exists.
   */
  private async pictureTurn(
    image: ImageRef,
    caption: string,
    conversationId: string,
  ): Promise<{ images?: TelegramImage[]; text: string }> {
    const { vision, imageMode } = resolveFunctions(
      process.env,
      this.app.settings.setup(),
      this.app.settings.setupKeys(),
    );
    const choice = await this.app.settings.conversation(conversationId);
    const native =
      imageMode === "native" ||
      (imageMode === "auto" && chatSeesImages(this.app, choice));
    if (native) {
      const loaded = await this.loadImage(image);
      if (Array.isArray(loaded))
        return {
          images: loaded,
          text: `${originHeader("image", { origin: "image", model: `${choice.provider}/${choice.modelId}` })}\n${caption}`,
        };
      return {
        text: `${originHeader("image", { origin: "image", error: loaded.error })}\n${caption}`,
      };
    }
    if (vision) {
      const loaded = await this.loadImage(image);
      if (!Array.isArray(loaded))
        return {
          text: `${originHeader("image", { origin: "image", error: loaded.error })}\n${caption}`,
        };
      try {
        const description = await describeImage(vision, loaded[0]);
        return {
          text: `${originHeader("image: automatic description", { origin: "image", model: vision.modelId })}\n${caption}\n${description}`,
        };
      } catch (error) {
        return {
          text: `${originHeader("image", { origin: "image", error: describeFailure(error) })}\n${caption}`,
        };
      }
    }
    return {
      text: `${originHeader("image", { origin: "image", error: "no model reads images (set VISION_MODEL)" })}\n${caption}`,
    };
  }

  /**
   * Transcribes a voice note. The transcription becomes the turn text, prefixed with the
   * origin so the chat model knows the message arrived as audio. A failure is admitted
   * too: the model tells the user instead of the message disappearing.
   */
  private async transcribeVoice(voice: VoiceRef): Promise<{ text: string }> {
    const { audio } = resolveFunctions(
      process.env,
      this.app.settings.setup(),
      this.app.settings.setupKeys(),
    );
    if (!audio)
      return {
        text: originHeader("audio", {
          origin: "audio",
          error: "no model transcribes audio (set AUDIO_MODEL)",
        }),
      };
    if ((voice.size ?? 0) > MAX_VOICE_BYTES)
      return {
        text: originHeader("audio", {
          origin: "audio",
          error: "audio exceeds the 10 MB limit",
        }),
      };
    if (!this.transport.downloadFile)
      return {
        text: originHeader("audio", {
          origin: "audio",
          error: "this environment cannot download attachments",
        }),
      };
    try {
      const { data } = await this.transport.downloadFile(voice.fileId);
      if (data.byteLength > MAX_VOICE_BYTES)
        return {
          text: originHeader("audio", {
            origin: "audio",
            error: "audio exceeds the 10 MB limit",
          }),
        };
      const transcription = await transcribeAudio(audio, {
        data,
        mimeType: voice.mimeType,
      });
      // Verbatim: the specialist's words reach the model unchanged.
      return {
        text: `${originHeader("audio transcript", { origin: "audio", model: audio.modelId })}\n${transcription}`,
      };
    } catch (error) {
      return {
        text: originHeader("audio", {
          origin: "audio",
          error: transcribeFailure(error),
        }),
      };
    }
  }
  /**
   * Reads a text, PDF or Office document into the turn text. Like a voice note,
   * a failure is admitted as an origin header carrying the error, so the model
   * tells the user. The content is never executed, written to disk or logged;
   * PDF and Office extraction happens inside the bounded worker.
   */
  private async readTextDocument(
    document: DocumentRef,
    caption: string | undefined,
  ): Promise<string> {
    const extraction = document.extraction;
    const maxBytes = extraction?.maxBytes ?? MAX_TEXT_DOCUMENT_BYTES;
    if ((document.size ?? 0) > maxBytes) {
      const error = extraction
        ? extraction.kind === "pdf"
          ? PDF_DOCUMENT_TOO_LARGE
          : OFFICE_DOCUMENT_TOO_LARGE
        : TEXT_DOCUMENT_TOO_LARGE;
      return extraction
        ? documentError(document.fileName, error)
        : textDocumentError(document.fileName, error);
    }
    if (!this.transport.downloadFile)
      return textDocumentError(
        document.fileName,
        "this environment cannot download attachments",
      );
    let data: Uint8Array;
    try {
      ({ data } = await this.transport.downloadFile(document.fileId));
    } catch {
      return textDocumentError(
        document.fileName,
        TEXT_DOCUMENT_DOWNLOAD_FAILED,
      );
    }
    // admit() refuses anything over MAX_TEXT, so the content is cut to fit it.
    if (extraction)
      return documentTurn(document.fileName, caption, data, MAX_TEXT, {
        fileName: document.fileName,
        mimeType: document.mimeType,
      });
    return textDocumentTurn(document.fileName, caption, data, MAX_TEXT);
  }
  /** Downloads one image into a model input part; on failure replies and returns undefined. */
  private async loadImage(
    image: ImageRef,
  ): Promise<TelegramImage[] | { error: string }> {
    if ((image.size ?? 0) > MAX_IMAGE_BYTES)
      return { error: "image exceeds the 5 MB limit" };
    if (!this.transport.downloadFile)
      return { error: "this environment cannot download attachments" };
    try {
      const { data } = await this.transport.downloadFile(image.fileId);
      if (data.byteLength > MAX_IMAGE_BYTES)
        return { error: "image exceeds the 5 MB limit" };
      const base64 = Buffer.from(data).toString("base64");
      // A provider refuses an unusable image and the part then fails every later turn;
      // the chat hears why instead of the conversation getting poisoned.
      const verdict = imageVerdict(base64, image.mimeType);
      if (!verdict.ok) return { error: `image is unusable: ${verdict.reason}` };
      return [{ type: "image", data: base64, mimeType: image.mimeType }];
    } catch {
      return { error: "image download failed" };
    }
  }
  /** Sends the files a delivery carries; each failure is recorded, none is thrown. */
  private async sendMedia(delivery: Delivery) {
    const media = delivery.media
      ? (JSON.parse(delivery.media) as OutboundMedia[])
      : [];
    if (!media.length) return undefined;
    const results: unknown[] = [];
    for (const item of media) {
      if (!this.transport.sendMedia) {
        results.push({ error: "transport cannot send files" });
        continue;
      }
      try {
        results.push(
          await this.transport.sendMedia(delivery.chat, item, {
            ...(delivery.messageThreadId == null
              ? {}
              : { messageThreadId: delivery.messageThreadId }),
          }),
        );
      } catch (error) {
        results.push({
          error: error instanceof Error ? error.message : "send failed",
        });
      }
    }
    return results;
  }
  /**
   * The HTML send was refused before delivery. One plain-text send, same
   * destination. A network error on this call stays uncertain and is not tried
   * again: the plain message may already have been accepted.
   */
  private async sendPlainAfterParseRefusal(
    delivery: Delivery,
    payload: string,
    options: DeliverySendOptions | undefined,
    error: TelegramSendRefused,
  ) {
    const plain = telegramPlainText(payload);
    if (!plain.trim()) throw error;
    const description = redactedRefusal(error, this.app.options.redact);
    console.error(
      `Pi-Agent: Telegram refused HTML for ${delivery.id} (code ${error.code}): ${description}. Sending once as plain text.`,
    );
    const rest: DeliverySendOptions = { ...(options ?? {}) };
    delete rest.parseMode;
    return this.transport.send(
      delivery.chat,
      plain,
      Object.keys(rest).length ? rest : undefined,
    );
  }
  flush() {
    if (this.closing) return Promise.resolve();
    if (this.flushWork) return this.flushWork;
    this.flushWork = this.sendPending().finally(() => {
      this.flushWork = undefined;
    });
    return this.flushWork;
  }
  async drain() {
    this.closing = true;
    this.reactions.close();
    this.typing.close();
    await Promise.allSettled([...this.receives.values(), ...this.approvalWork]);
    await this.flushWork;
  }
  private async sendPending() {
    this.typing.check();
    try {
      await sweepMcpApprovals(
        this.app,
        this.transport.editMessage?.bind(this.transport),
      );
    } catch (error) {
      logFailure("Failed to review MCP approvals", error);
    }
    try {
      queueMcpApprovals(this.app);
    } catch (error) {
      logFailure("Failed to queue MCP approvals", error);
    }
    try {
      queueMcpUncertainNotices(this.app);
    } catch (error) {
      logFailure("Failed to queue uncertain MCP notices", error);
    }
    if (Date.now() < this.sendAfter) return;
    try {
      await this.deliverPending();
    } catch (error) {
      logFailure("Failed to deliver pending Telegram messages", error);
    }
  }
  private async deliverPending() {
    for (const delivery of this.app.store.all<Delivery>(
      // WhatsApp rows share this table and are flushed by that gateway.
      // Null channel is Telegram, including every row from before the column.
      "SELECT * FROM deliveries WHERE state='pending' AND (channel IS NULL OR channel='telegram') ORDER BY rowid",
    )) {
      if (this.closing) break;
      if (delivery.channel && delivery.channel !== "telegram") continue;
      const control = this.app.store.get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        `telegram:control-route:${delivery.id}`,
      );
      let authorizedControl = false;
      let goalCheck: GoalCheckAuthority | undefined;
      if (control) {
        try {
          const { goalCheck: authority, ...route } = JSON.parse(
            control.value,
          ) as ControlRoute;
          goalCheck = authority;
          const current = this.controlRoute(route);
          authorizedControl =
            !!current &&
            current.chat === delivery.chat &&
            (current.messageThreadId ?? null) === delivery.messageThreadId &&
            JSON.stringify(current) === JSON.stringify(route) &&
            (goalCheck === undefined ||
              (goalCheckAuthorized(this.app.store, goalCheck) &&
                !this.hasFetchedGoalTopicChange(goalCheck)));
        } catch {
          /* Malformed control receipts never authorize a send. */
        }
      }
      // Revoked owned receipts are terminal even when this engine now serves
      // another chat. Unowned legacy rows outside its allowlist stay untouched.
      if (
        control
          ? !authorizedControl
          : !taskTelegramAuthorized(
              this.app.store,
              delivery.id,
              this.users,
              this.chats,
              this.botId,
            )
      ) {
        this.app.store.run(
          "UPDATE deliveries SET state='cancelled',result=? WHERE id=? AND state='pending'",
          "Telegram link revoked before send.",
          delivery.id,
        );
        continue;
      }
      if (this.privateDm && !this.chats.includes(delivery.chat)) continue;
      if (
        this.privateDm &&
        !this.users.some((user) =>
          this.controlRoute({ chat: delivery.chat, user }),
        )
      ) {
        this.app.store.run(
          "UPDATE deliveries SET state='cancelled',result=? WHERE id=? AND state='pending'",
          "Telegram connection revoked before send.",
          delivery.id,
        );
        continue;
      }
      if (!control) {
        const owner = this.app.store.get<{ conversationId: string }>(
          `SELECT conversationId FROM delivery_conversations WHERE deliveryId=?
           UNION SELECT n.conversationId FROM task_notification_parts p JOIN task_notifications n ON n.id=p.notificationId WHERE p.deliveryId=? LIMIT 1`,
          delivery.id,
          delivery.id,
        );
        try {
          if (owner) this.app.assertConversationAvailable(owner.conversationId);
          else if (this.privateDm) {
            const user = this.users.find((user) =>
              this.controlRoute({ chat: delivery.chat, user }),
            );
            if (!user)
              throw new CommandError("Telegram connection is not authorized.");
            // Only an unowned legacy row still depends on the legacy binding.
            this.app.telegramChats.binding({ chat: delivery.chat, user });
          }
        } catch (error) {
          if (error instanceof ConversationBusyError) continue;
          if (!unavailableConversation(error)) throw error;
          this.app.store.run(
            "UPDATE deliveries SET state='cancelled',result=? WHERE id=? AND state='pending'",
            "Telegram conversation unavailable before send.",
            delivery.id,
          );
          continue;
        }
      }
      try {
        assertCronDelivery(this.app, delivery.id);
      } catch (error) {
        if (!(error instanceof TaskError) && !unavailableConversation(error))
          throw error;
        this.app.store.run(
          "UPDATE deliveries SET state='cancelled',result='Authorization or the crons menu changed before send.' WHERE id=? AND state='pending'",
          delivery.id,
        );
        continue;
      }
      const approvalPrefix =
        /^(telegram:(?:mcp|cron-new-preview|cron-preview):[^:]+):[0-9]+$/.exec(
          delivery.id,
        )?.[1];
      if (
        approvalPrefix &&
        this.app.store.get(
          "SELECT 1 FROM deliveries WHERE id>=? AND id<? AND rowid<(SELECT rowid FROM deliveries WHERE id=?) AND state!='sent'",
          `${approvalPrefix}:`,
          `${approvalPrefix};`,
          delivery.id,
        )
      )
        continue;
      const changed = this.app.store.run(
        "UPDATE deliveries SET state='sending' WHERE id=? AND state='pending'",
        delivery.id,
      ).changes;
      if (!changed) continue;
      try {
        const savedMarkup = this.app.store.get<{ value: string }>(
          "SELECT value FROM meta WHERE key=?",
          `telegram:markup:${delivery.id}`,
        );
        const replyMarkup = savedMarkup
          ? (JSON.parse(savedMarkup.value) as TelegramReplyMarkup)
          : undefined;
        const forceReply = !!this.app.store.get(
          "SELECT 1 FROM meta WHERE key=?",
          `telegram:force-reply:${delivery.id}`,
        );
        let result: unknown;
        const sendOptions = {
          ...(replyMarkup ? { replyMarkup } : {}),
          ...(forceReply ? { forceReply } : {}),
          ...(delivery.parseMode === "HTML"
            ? { parseMode: "HTML" as const }
            : {}),
          ...(delivery.messageThreadId == null
            ? {}
            : { messageThreadId: delivery.messageThreadId }),
          ...(delivery.replyTo == null ? {} : { replyTo: delivery.replyTo }),
        };
        const hasOptions = Object.keys(sendOptions).length > 0;
        // A reply may carry only a file; empty text is not sent at all.
        if (delivery.text) {
          const payload =
            this.app.options.redact?.(delivery.text) ?? delivery.text;
          const htmlOptions = hasOptions ? sendOptions : undefined;
          try {
            result = await this.transport.send(
              delivery.chat,
              payload,
              htmlOptions,
            );
          } catch (error) {
            // A refusal can lead to a new send after this await.
            if (
              goalCheck &&
              (this.closing ||
                !goalCheckAuthorized(this.app.store, goalCheck) ||
                this.hasFetchedGoalTopicChange(goalCheck))
            )
              throw error;
            // Entity HTML was refused, so it was not delivered. One plain
            // resend keeps the same chat, topic and reply target.
            if (isHtmlParseRefusal(error, sendOptions.parseMode)) {
              result = await this.sendPlainAfterParseRefusal(
                delivery,
                payload,
                htmlOptions,
                error,
              );
            } else if (
              // A deleted or missing reply target must not drop the message.
              // The chat and topic stay the ones already on the delivery.
              sendOptions.replyTo &&
              error instanceof TelegramSendRefused &&
              error.code !== 429
            ) {
              console.log(
                `Pi-Agent: replyTo=${sendOptions.replyTo} recusado pelo Telegram; enviando sem reply.`,
              );
              const rest = { ...sendOptions };
              delete rest.replyTo;
              try {
                result = await this.transport.send(
                  delivery.chat,
                  payload,
                  Object.keys(rest).length ? rest : undefined,
                );
              } catch (retryError) {
                if (isHtmlParseRefusal(retryError, rest.parseMode)) {
                  result = await this.sendPlainAfterParseRefusal(
                    delivery,
                    payload,
                    Object.keys(rest).length ? rest : undefined,
                    retryError,
                  );
                } else throw retryError;
              }
            } else throw error;
          }
        }
        // Text has left. Cancel pending eyes before any later await, so a timer
        // due in this same turn cannot react after the reply.
        if (delivery.text) this.reactions.delivered(delivery.id);
        // The text is already delivered: a failed upload is recorded, never fatal.
        const media = await this.sendMedia(delivery);
        if (!delivery.text && media) this.reactions.delivered(delivery.id);
        const stored = media ? { sent: result, media } : result;
        const messageId = sentMessageId(stored);
        if (messageId)
          rememberTelegramMessage(
            this.app.store,
            delivery.chat,
            messageId,
            outboundAuthor(this.app.store, delivery.id),
            delivery.text,
          );
        this.app.store.run(
          "UPDATE deliveries SET state='sent',result=? WHERE id=?",
          JSON.stringify(stored),
          delivery.id,
        );
        turnTelemetry.delivered(delivery.id, true);
      } catch (error) {
        if (error instanceof TelegramSendRefused && error.code === 429) {
          // Later parts would hit the same limit; keep order and wait.
          this.app.store.run(
            "UPDATE deliveries SET state='pending' WHERE id=? AND state='sending'",
            delivery.id,
          );
          this.sendAfter = Date.now() + Math.max(1, error.retryAfter) * 1000;
          break;
        }
        const failed =
          error instanceof TelegramSendRefused ? "failed" : "uncertain";
        const description =
          error instanceof TelegramSendRefused
            ? redactedRefusal(error, this.app.options.redact)
            : "";
        if (error instanceof TelegramSendRefused)
          console.error(
            description
              ? `Pi-Agent: Telegram refused ${delivery.id} (code ${error.code}): ${description}`
              : `Pi-Agent: Telegram refused ${delivery.id} (code ${error.code}).`,
          );
        const detail =
          error instanceof TelegramSendRefused
            ? description
              ? `${error.message} ${description} It was not delivered and will not be resent.`
              : `${error.message} It was not delivered and will not be resent.`
            : "Check Telegram. Not resent automatically.";
        this.app.store.run(
          "UPDATE deliveries SET state=?,result=? WHERE id=?",
          failed,
          detail,
          delivery.id,
        );
        turnTelemetry.delivered(delivery.id, false);
        if (delivery.id.startsWith("telegram:mcp:"))
          logFailure(`Failed to send MCP card (${delivery.id})`, error);
      }
    }
  }
}
