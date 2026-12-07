/**
 * Thin HTTP client for the WhatsApp Agent Platform (`/agent/v1`). Everything
 * that depends on the wire format lives here, so a correction from Meta's
 * manual is a change to this file only.
 *
 * Verified against more than one public source (community clients and a
 * summary of Meta's developer manual v1):
 * - Bearer auth with the per-agent API key; base https://api.whatsapp.com/agent/v1.
 * - `GET /updates?offset&limit&timeout` long poll, timeout up to 25 s; 204 is
 *   an empty poll; a 200 carries `next_offset`. One poller per key: a second
 *   one gets 409.
 * - `POST /messages` (text, image, video, audio, document, sticker) with an
 *   optional `context.message_id` quote; the reply carries `messages[0].id`.
 * - `POST /statuses` with `status: "read"` and an optional typing indicator.
 * - `GET /media/{id}` → `url`, `mime_type`, `sha256`, `file_size`;
 *   `POST /media` multipart upload → `id`.
 * - 429 rate limited and 503 not accepted mean not sent; other 5xx is an
 *   unknown outcome; 401 is a bad key; 403 is a recipient that is not the
 *   creator.
 *
 * ASSUMED (no public field-level reference found; marked at each use):
 * - Inbound messages follow the Cloud API webhook shape inside
 *   `entry[].changes[].value.messages[]` (`from`, `id`, `timestamp` in
 *   seconds, `type`, `text.body`, `<type>.{id,mime_type,sha256,caption,
 *   filename,voice}`, `reaction`, `context.id`).
 * - A 400 with error code 100 on `/updates` is a rejected key.
 * - The media download URL needs the same Bearer header and lives on a Meta
 *   CDN host.
 */

export const AGENT_API_BASE = "https://api.whatsapp.com/agent/v1";
/** Longest long-poll hold the platform accepts, in seconds. */
export const MAX_POLL_SECONDS = 25;

export type AgentErrorKind =
  /** 401, or a key the platform rejects. Stop; retrying never helps. */
  | "auth"
  /** 403: not the agent's creator, or not allowed. Not sent. */
  | "forbidden"
  /** 409 on `/updates`: another client polls with this key. */
  | "conflict"
  /** 429: rate limited. Not sent; retry after a pause. */
  | "rate-limited"
  /** 503: not accepted. Not sent; retry after a pause. */
  | "not-accepted"
  /** Other 5xx, dropped connection, timeout: it may or may not have happened. */
  | "ambiguous"
  /** Any other 4xx or a malformed reply. Not sent; a retry would fail the same way. */
  | "rejected";

export class AgentApiError extends Error {
  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    readonly status?: number,
    readonly code?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AgentApiError";
  }
}

export type AgentMediaKind =
  "image" | "sticker" | "audio" | "video" | "document";

export interface AgentInboundMedia {
  kind: AgentMediaKind;
  id: string;
  mimeType?: string;
  /** As reported in the update: hex or Base64 SHA-256. */
  sha256?: string;
  fileSize?: number;
  filename?: string;
  /** Recorded with the microphone. */
  voice?: boolean;
}

export interface AgentInbound {
  id: string;
  /** `user:<opaque id>`. */
  from: string;
  /** Epoch ms. Absent when the update had no usable timestamp. */
  timestampMs?: number;
  type: string;
  /** Body or caption. */
  text: string;
  media?: AgentInboundMedia;
  /** Reactions are receive-only and never start a turn. */
  reaction?: boolean;
  /** Message this one quotes, when present. */
  quotedId?: string;
}

export interface AgentUpdates {
  nextOffset: number;
  messages: AgentInbound[];
}

export interface AgentMediaInfo {
  url: string;
  mimeType?: string;
  sha256?: string;
  fileSize?: number;
}

/** Hosts a media URL may point at. The Bearer key is only ever sent there. */
const MEDIA_HOSTS = [
  /(^|\.)fbsbx\.com$/i,
  /(^|\.)whatsapp\.net$/i,
  /(^|\.)fbcdn\.net$/i,
  /(^|\.)whatsapp\.com$/i,
];
const MEDIA_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function retryAfterMs(response: Response) {
  // Numeric seconds only. An HTTP-date is ignored and the caller backs off.
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw || !/^\d{1,5}$/.test(raw)) return undefined;
  return Number(raw) * 1000;
}

/**
 * Status (and error code) to a delivery decision. `poll` marks `/updates`,
 * where a 400/100 is taken as a rejected key (ASSUMED, from one client).
 */
export function classifyStatus(
  status: number,
  code: number | undefined,
  poll = false,
): AgentErrorKind {
  if (status === 401 || code === 190) return "auth";
  if (poll && status === 400 && code === 100) return "auth";
  if (status === 403) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 429 || code === 130429) return "rate-limited";
  if (status === 503 || code === 131016) return "not-accepted";
  if (status >= 500) return "ambiguous";
  return "rejected";
}

async function failure(response: Response, poll: boolean) {
  let code: number | undefined;
  let detail = "";
  try {
    const body = (await response.json()) as unknown;
    const error =
      isRecord(body) && isRecord(body.error) ? body.error : undefined;
    if (typeof error?.code === "number") code = error.code;
    // Message text only; never the request, which carries the user's words.
    detail = str(error?.message)?.slice(0, 160) ?? "";
  } catch {
    /* Not JSON. The status decides. */
  }
  const kind = classifyStatus(response.status, code, poll);
  return new AgentApiError(
    kind,
    `HTTP ${response.status}${code === undefined ? "" : ` (code ${code})`}${detail ? `: ${detail}` : ""}`,
    response.status,
    code,
    retryAfterMs(response),
  );
}

function transportFailure(error: unknown) {
  const name = error instanceof Error ? error.name : "";
  return new AgentApiError(
    "ambiguous",
    name === "TimeoutError" || name === "AbortError"
      ? "request timed out"
      : "connection failed",
  );
}

function timestampMs(value: unknown) {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  return raw > 1e12 ? raw : raw * 1000;
}

const MEDIA_KINDS: readonly AgentMediaKind[] = [
  "image",
  "sticker",
  "audio",
  "video",
  "document",
];

/** One Cloud-API-shaped message (ASSUMED shape) to the gateway's form. */
function parseInbound(raw: unknown): AgentInbound | undefined {
  if (!isRecord(raw)) return undefined;
  const id = str(raw.id)?.trim();
  const from = str(raw.from)?.trim();
  if (!id || !from) return undefined;
  const type = str(raw.type) ?? "";
  const message: AgentInbound = {
    id,
    from,
    type,
    text: "",
    timestampMs: timestampMs(raw.timestamp),
  };
  if (isRecord(raw.context) && str(raw.context.id))
    message.quotedId = str(raw.context.id);
  if (type === "reaction" || isRecord(raw.reaction)) {
    message.reaction = true;
    return message;
  }
  if (isRecord(raw.text)) message.text = str(raw.text.body) ?? "";
  const kind = MEDIA_KINDS.find((name) => name === type);
  const body = kind && isRecord(raw[kind]) ? raw[kind] : undefined;
  if (kind && body) {
    message.text = str(body.caption) ?? message.text;
    const mediaId = str(body.id);
    if (mediaId)
      message.media = {
        kind,
        id: mediaId,
        mimeType: str(body.mime_type),
        sha256: str(body.sha256),
        fileSize:
          typeof body.file_size === "number" ? body.file_size : undefined,
        filename: str(body.filename),
        voice: body.voice === true,
      };
  }
  return message;
}

/** Messages anywhere in the envelope. Statuses and contacts are ignored. */
function collectMessages(body: Record<string, unknown>) {
  const raw: unknown[] = [];
  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isRecord(change) || !isRecord(change.value)) continue;
      if (change.field !== undefined && change.field !== "messages") continue;
      if (Array.isArray(change.value.messages))
        raw.push(...change.value.messages);
    }
  }
  // ASSUMED fallback: a flat `messages` list.
  if (!entries.length && Array.isArray(body.messages))
    raw.push(...body.messages);
  return raw.map(parseInbound).filter((item): item is AgentInbound => !!item);
}

export interface AgentApiOptions {
  token: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** Deadline for a non-poll request. */
  requestTimeoutMs?: number;
}

/** The calls the gateway makes. Tests replace `fetchImpl`, not this class. */
export class AgentApi {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  constructor(private readonly options: AgentApiOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = (options.baseUrl ?? AGENT_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  private headers(extra: Record<string, string> = {}) {
    return { authorization: `Bearer ${this.options.token}`, ...extra };
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    outer?: AbortSignal,
    poll = false,
  ) {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (outer) signals.push(outer);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      throw transportFailure(error);
    }
    if (!response.ok) throw await failure(response, poll);
    return response;
  }

  private async json(response: Response) {
    try {
      const body = (await response.json()) as unknown;
      if (isRecord(body)) return body;
    } catch {
      /* Falls through. */
    }
    // The call was accepted (2xx) but the reply did not parse.
    throw new AgentApiError("ambiguous", "malformed reply", response.status);
  }

  async getUpdates(input: {
    offset: number;
    timeoutSeconds: number;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<AgentUpdates> {
    const timeout = Math.max(
      0,
      Math.min(MAX_POLL_SECONDS, Math.floor(input.timeoutSeconds)),
    );
    const query = new URLSearchParams({
      offset: String(input.offset),
      limit: String(input.limit ?? 50),
      timeout: String(timeout),
    });
    const response = await this.request(
      `/updates?${query}`,
      { method: "GET", headers: this.headers() },
      (timeout + 15) * 1000,
      input.signal,
      true,
    );
    if (response.status === 204)
      return { nextOffset: input.offset, messages: [] };
    const body = await this.json(response);
    const next = body.next_offset;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 0)
      throw new AgentApiError("rejected", "reply has no next_offset", 200);
    return { nextOffset: next, messages: collectMessages(body) };
  }

  /** `POST /messages`. Returns the outbound message id when the reply has one. */
  async sendMessage(body: Record<string, unknown>) {
    const response = await this.request(
      "/messages",
      {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
      },
      this.timeoutMs,
    );
    let id: string | undefined;
    try {
      const reply = (await response.json()) as unknown;
      const first =
        isRecord(reply) && Array.isArray(reply.messages)
          ? reply.messages[0]
          : undefined;
      id = isRecord(first) ? str(first.id) : undefined;
    } catch {
      /* Accepted; the id is only bookkeeping. */
    }
    return { id };
  }

  /** `POST /statuses`: read receipt, optionally with a typing indicator. */
  async markRead(messageId: string, typing: boolean) {
    await this.request(
      "/statuses",
      {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify({
          messaging_product: "whatsapp",
          status: "read",
          message_id: messageId,
          ...(typing ? { typing_indicator: { type: "text" } } : {}),
        }),
      },
      this.timeoutMs,
    );
  }

  async getMedia(id: string): Promise<AgentMediaInfo> {
    if (!MEDIA_ID.test(id))
      throw new AgentApiError("rejected", "invalid media id");
    const body = await this.json(
      await this.request(
        `/media/${encodeURIComponent(id)}`,
        { method: "GET", headers: this.headers() },
        this.timeoutMs,
      ),
    );
    const url = str(body.url);
    if (!url) throw new AgentApiError("rejected", "media reply has no url");
    return {
      url,
      mimeType: str(body.mime_type),
      sha256: str(body.sha256),
      fileSize: typeof body.file_size === "number" ? body.file_size : undefined,
    };
  }

  /**
   * Bytes behind a media URL. HTTPS on a Meta host only, no redirect, and the
   * download stops past `maxBytes`. Not a budgeted API call.
   */
  async download(url: string, maxBytes: number) {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new AgentApiError("rejected", "invalid media url");
    }
    if (
      target.protocol !== "https:" ||
      target.username ||
      target.password ||
      (target.port && target.port !== "443") ||
      !MEDIA_HOSTS.some((host) => host.test(target.hostname))
    )
      throw new AgentApiError("rejected", "media url is not a WhatsApp host");
    let response: Response;
    try {
      response = await this.fetchImpl(target, {
        headers: this.headers(),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw transportFailure(error);
    }
    if (!response.ok) throw await failure(response, false);
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new AgentApiError("rejected", "file is larger than the cap");
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (error) {
        throw transportFailure(error);
      }
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AgentApiError("rejected", "file is larger than the cap");
      }
      chunks.push(Buffer.from(part.value));
    }
    return Buffer.concat(chunks);
  }

  /** `POST /media` multipart upload. Returns the media id to send. */
  async uploadMedia(bytes: Uint8Array, mimeType: string, filename: string) {
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("type", mimeType);
    form.set(
      "file",
      new Blob([new Uint8Array(bytes)], { type: mimeType }),
      filename,
    );
    const body = await this.json(
      await this.request(
        "/media",
        { method: "POST", headers: this.headers(), body: form },
        Math.max(this.timeoutMs, 60_000),
      ),
    );
    const id = str(body.id);
    if (!id) throw new AgentApiError("ambiguous", "upload reply has no id");
    return id;
  }
}

/** What one setup-time request says about a key. */
export type AgentKeyCheck =
  /** The platform answered 2xx: the key is accepted. */
  | "ok"
  /** 401, or the rejected-key signal (400/100 on `/updates`, ASSUMED). */
  | "invalid"
  /** 403: the key works but this account may not use the agent. */
  | "forbidden"
  /** 409: another client already polls with this key. */
  | "conflict"
  /** 429: too many calls; try again in a minute. */
  | "rate-limited"
  /** No answer, a dropped connection, 503 or another 5xx. Says nothing about the key. */
  | "unreachable"
  /** Any other refusal. */
  | "error";

/**
 * Checks a key with a single `GET /updates?offset=0&limit=1&timeout=0`, as
 * `npm run setup` does before saving it. Offset 0 acknowledges nothing, so a
 * running poller's cursor is untouched, and nothing is retried.
 */
export async function checkAgentKey(
  token: string,
  options: Omit<AgentApiOptions, "token"> = {},
): Promise<{ result: AgentKeyCheck; detail: string }> {
  try {
    await new AgentApi({ ...options, token }).getUpdates({
      offset: 0,
      limit: 1,
      timeoutSeconds: 0,
    });
    return { result: "ok", detail: "" };
  } catch (error) {
    if (!(error instanceof AgentApiError))
      return { result: "unreachable", detail: "connection failed" };
    // A 2xx whose body did not parse still accepted the key.
    if (error.status !== undefined && error.status < 300)
      return { result: "ok", detail: "" };
    const result: AgentKeyCheck =
      error.kind === "auth"
        ? "invalid"
        : error.kind === "forbidden"
          ? "forbidden"
          : error.kind === "conflict"
            ? "conflict"
            : error.kind === "rate-limited"
              ? "rate-limited"
              : error.kind === "ambiguous" || error.kind === "not-accepted"
                ? "unreachable"
                : "error";
    return { result, detail: error.message };
  }
}
