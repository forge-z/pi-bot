/**
 * Per-turn performance telemetry. Measurement only: nothing here changes what a
 * turn does, and every entry point swallows its own errors.
 *
 * One record per finished turn goes to the logger as `turn_telemetry {json}`.
 * The record holds durations, counts, sizes, ids and enum values. It never holds
 * message, prompt, tool-argument or tool-output text.
 *
 * To turn it off, set TURN_TELEMETRY_ENABLED to false. To remove it, delete this
 * module and its call sites (runtime monitorSubmission, beforeRequest and
 * guardToolExecutors, McpCalls.execute, Store get/all/run and queueTelegram,
 * Telegram deliverPending).
 */
import { boundOutput } from "@earendil-works/chord/output";
import type { Message, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { resolve } from "node:path";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
} from "@earendil-works/pi-ai/utils/transcript";
import { logMetric } from "./log.js";
import { loopLag, startLoopLag } from "./loop-lag.js";
import { appendTurnRecord } from "./telemetry-log.js";

/** The one switch. False: no turn is tracked and every hook returns at once. */
const TURN_TELEMETRY_ENABLED = true;
export const TURN_TELEMETRY_LINE = "turn_telemetry";
/** Per-turn MCP call entries kept; the rest only count. */
export const MAX_MCP_CALL_ENTRIES = 8;
/** Per-turn MCP catalogs kept; the rest only count. */
export const MAX_CATALOG_ENTRIES = 16;
/** The harness bounds a tool's output text to these when the tool sets none. */
const HARNESS_OUTPUT_LIMITS = {
  maxBytes: 50 * 1024,
  maxLines: 2000,
  retain: "head",
} as const;
/** Delivery batches a turn waits for before it is emitted. */
const MAX_DELIVERY_PREFIXES = 8;
/** Turns tracked at once. A turn past the cap is not measured. */
const MAX_ACTIVE_TURNS = 256;
/** Finished turns waiting for their reply to be sent. */
const MAX_PARKED_TURNS = 32;
/** A finished turn whose reply has not left after this is emitted as pending. */
export const DELIVERY_WAIT_MS = 120_000;

interface SqliteTotals {
  queries: number;
  ms: number;
}
interface CatalogSize {
  server: string;
  /** Tools of this server whose schema is in the prompt. */
  tools: number;
  bytes: number;
  tokens: number;
  /** Tools of this server held back for tool search. */
  deferred: number;
}
export interface PromptSize {
  systemBytes: number;
  systemTokens: number;
  toolCount: number;
  toolBytes: number;
  toolTokens: number;
  catalogs: CatalogSize[];
  catalogsDropped: number;
  /** Each tool of the prompt with its serialized size. */
  toolList: { name: string; bytes: number }[];
}
export interface ToolEntry {
  name: string;
  bytes: number;
  calls: number;
  errors: number;
  /** UTF-8 bytes of the results the model got from this tool in the turn. */
  resultBytes: number;
}
interface McpCallEntry {
  server: string;
  tool: string;
  ms: number;
  waitMs: number;
  ok: boolean;
}
export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
}
export interface TurnRecord {
  v: 1;
  turn: string;
  source: string;
  status: string;
  aborted: boolean;
  totalMs: number;
  firstQueuedMs: number | null;
  /** Event loop lag seen by the process; null when the sampler is off. */
  loop: { p95Ms: number; maxMs: number } | null;
  /** CPU (user + system) spent while the turn was open. */
  cpuMs: number | null;
  replyQueuedMs: number | null;
  requests: number;
  usage: TurnUsage | null;
  systemPrompt: { bytes: number; tokens: number } | null;
  tools: { count: number; bytes: number; tokens: number } | null;
  mcpCatalogs: CatalogSize[];
  mcpCatalogsDropped: number;
  mcpCalls: {
    count: number;
    errors: number;
    totalMs: number;
    maxMs: number;
    waitMs: number;
  };
  mcpCallList: McpCallEntry[];
  mcpCallsDropped: number;
  /** Tools of the prompt, most called first, then the largest. */
  toolList: ToolEntry[];
  sqlite: SqliteTotals;
  delivery: {
    queued: number;
    whatsapp: number;
    sent: number;
    failed: number;
    pending: number;
    untracked: number;
    firstQueueMs: number | null;
    totalQueueMs: number;
    maxQueueMs: number;
  };
}

const ms = (value: number) => Math.round(value * 10) / 10;
const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Ids and names only: anything else becomes `_`, and the length is capped. */
const safe = (value: string, max: number) =>
  value.replace(/[^\w.:-]/g, "_").slice(0, max);

/** Increments for one turn, folded into one record. Pure: time comes in as numbers. */
export class TurnCollector {
  private status = "unsettled";
  private threw = false;
  private closing = false;
  private endedAt: number | undefined;
  private sqliteEnd: SqliteTotals | undefined;
  private requests = 0;
  private usageTotals: TurnUsage | undefined;
  private usageFailed = false;
  private prompt: PromptSize | undefined;
  private firstQueuedAt: number | undefined;
  private replyQueuedAt: number | undefined;
  private readonly cpuStart = process.cpuUsage();
  private readonly calls: McpCallEntry[] = [];
  private callCount = 0;
  private callErrors = 0;
  private callMs = 0;
  private callMax = 0;
  private callWait = 0;
  /** Tool name -> calls, errors and result bytes in this turn. */
  private readonly toolCalls = new Map<
    string,
    { calls: number; errors: number; resultBytes: number }
  >();
  private queuedCount = 0;
  private whatsapp = 0;
  private sent = 0;
  private failedSends = 0;
  private untracked = 0;
  private firstQueueMs: number | null = null;
  private totalQueueMs = 0;
  private maxQueueMs = 0;
  /** Telegram delivery batch prefix -> when it was queued. */
  private readonly pending = new Map<string, number>();
  readonly turn: string;
  readonly source: string;

  constructor(
    turn: string,
    source: string,
    private readonly startedAt: number,
    private readonly sqliteStart: SqliteTotals,
  ) {
    this.turn = safe(turn, 160);
    this.source = safe(source, 32);
  }
  get ended() {
    return this.endedAt !== undefined;
  }
  request(size: PromptSize) {
    this.requests += 1;
    this.prompt = size;
  }
  usage(value: Usage) {
    if (this.usageFailed) return;
    let input: number;
    let output: number;
    let cacheRead: number;
    let cacheWrite: number;
    let reasoning: number | undefined;
    try {
      input = value.input;
      output = value.output;
      cacheRead = value.cacheRead;
      cacheWrite = value.cacheWrite;
      reasoning = value.reasoning;
    } catch {
      this.usageFailed = true;
      return;
    }
    if (
      !tokenCount(input) ||
      !tokenCount(output) ||
      !tokenCount(cacheRead) ||
      !tokenCount(cacheWrite) ||
      (reasoning !== undefined && !tokenCount(reasoning))
    ) {
      this.usageFailed = true;
      return;
    }
    const current = this.usageTotals;
    const totals: TurnUsage = {
      input: (current?.input ?? 0) + input,
      output: (current?.output ?? 0) + output,
      cacheRead: (current?.cacheRead ?? 0) + cacheRead,
      cacheWrite: (current?.cacheWrite ?? 0) + cacheWrite,
    };
    if (
      reasoning !== undefined &&
      (current === undefined || current.reasoning !== undefined)
    )
      totals.reasoning = (current?.reasoning ?? 0) + reasoning;
    if (
      !tokenCount(totals.input) ||
      !tokenCount(totals.output) ||
      !tokenCount(totals.cacheRead) ||
      !tokenCount(totals.cacheWrite) ||
      (totals.reasoning !== undefined && !tokenCount(totals.reasoning))
    ) {
      this.usageFailed = true;
      return;
    }
    this.usageTotals = totals;
  }
  queued(
    at: number,
    prefix: string,
    channel: "telegram" | "whatsapp",
    reply: boolean,
  ) {
    this.queuedCount += 1;
    this.firstQueuedAt ??= at;
    if (reply) this.replyQueuedAt ??= at;
    // The WhatsApp gateway is not instrumented: its send time is not seen here.
    if (channel === "whatsapp") {
      this.whatsapp += 1;
      return;
    }
    if (this.pending.has(prefix)) return;
    if (this.pending.size >= MAX_DELIVERY_PREFIXES) {
      this.untracked += 1;
      return;
    }
    this.pending.set(prefix, at);
  }
  /** The first row of a queued batch left (or failed). False when the batch is not this turn's. */
  delivered(prefix: string, at: number, ok: boolean) {
    const queuedAt = this.pending.get(prefix);
    if (queuedAt === undefined) return false;
    this.pending.delete(prefix);
    if (!ok) {
      this.failedSends += 1;
      return true;
    }
    this.sent += 1;
    const wait = at - queuedAt;
    this.firstQueueMs ??= wait;
    this.totalQueueMs += wait;
    this.maxQueueMs = Math.max(this.maxQueueMs, wait);
    return true;
  }
  pendingDeliveries() {
    return this.pending.size;
  }
  mcpCall(entry: McpCallEntry) {
    if (this.ended) return;
    this.callCount += 1;
    if (!entry.ok) this.callErrors += 1;
    this.callMs += entry.ms;
    this.callMax = Math.max(this.callMax, entry.ms);
    this.callWait += entry.waitMs;
    if (this.calls.length < MAX_MCP_CALL_ENTRIES)
      this.calls.push({
        server: safe(entry.server, 64),
        tool: safe(entry.tool, 64),
        ms: ms(entry.ms),
        waitMs: ms(entry.waitMs),
        ok: entry.ok,
      });
  }
  /** One tool execution finished; `ok` false when it threw or returned an error. */
  toolCall(name: string, ok: boolean, resultBytes = 0) {
    if (this.ended) return;
    const counts = this.toolCalls.get(name) ?? {
      calls: 0,
      errors: 0,
      resultBytes: 0,
    };
    counts.calls += 1;
    if (!ok) counts.errors += 1;
    counts.resultBytes += resultBytes;
    this.toolCalls.set(name, counts);
  }
  settled(status: string) {
    this.status = safe(status, 32);
  }
  fail() {
    this.threw = true;
  }
  end(at: number, sqlite: SqliteTotals, closing: boolean) {
    if (this.ended) return;
    this.endedAt = at;
    this.sqliteEnd = sqlite;
    this.closing = closing;
  }
  record(): TurnRecord {
    const since = (at: number | undefined) =>
      at === undefined ? null : ms(at - this.startedAt);
    const sqlite = this.sqliteEnd ?? this.sqliteStart;
    const prompt = this.prompt;
    return {
      v: 1,
      turn: this.turn,
      source: this.source,
      status: this.status,
      aborted: this.threw || this.closing || this.status !== "done",
      totalMs: ms((this.endedAt ?? this.startedAt) - this.startedAt),
      firstQueuedMs: since(this.firstQueuedAt),
      replyQueuedMs: since(this.replyQueuedAt),
      requests: this.requests,
      loop: loopLag(),
      cpuMs: cpuSince(this.cpuStart),
      usage:
        this.usageFailed || !this.usageTotals ? null : { ...this.usageTotals },
      systemPrompt: prompt
        ? { bytes: prompt.systemBytes, tokens: prompt.systemTokens }
        : null,
      tools: prompt
        ? {
            count: prompt.toolCount,
            bytes: prompt.toolBytes,
            tokens: prompt.toolTokens,
          }
        : null,
      mcpCatalogs: prompt ? prompt.catalogs.map((c) => ({ ...c })) : [],
      mcpCatalogsDropped: prompt?.catalogsDropped ?? 0,
      mcpCalls: {
        count: this.callCount,
        errors: this.callErrors,
        totalMs: ms(this.callMs),
        maxMs: ms(this.callMax),
        waitMs: ms(this.callWait),
      },
      mcpCallList: this.calls.map((call) => ({ ...call })),
      mcpCallsDropped: this.callCount - this.calls.length,
      toolList: this.toolList(),
      sqlite: {
        queries: sqlite.queries - this.sqliteStart.queries,
        ms: ms(sqlite.ms - this.sqliteStart.ms),
      },
      delivery: {
        queued: this.queuedCount,
        whatsapp: this.whatsapp,
        sent: this.sent,
        failed: this.failedSends,
        pending: this.pending.size,
        untracked: this.untracked,
        firstQueueMs: this.firstQueueMs === null ? null : ms(this.firstQueueMs),
        totalQueueMs: ms(this.totalQueueMs),
        maxQueueMs: ms(this.maxQueueMs),
      },
    };
  }
  private toolList(): ToolEntry[] {
    const sizes = new Map<string, number>();
    for (const tool of this.prompt?.toolList ?? [])
      sizes.set(tool.name, tool.bytes);
    // A called tool missing from the last prompt still shows, with 0 bytes.
    const names = new Set([...sizes.keys(), ...this.toolCalls.keys()]);
    return [...names]
      .map((name) => ({
        name: safe(name, 64),
        bytes: sizes.get(name) ?? 0,
        calls: this.toolCalls.get(name)?.calls ?? 0,
        errors: this.toolCalls.get(name)?.errors ?? 0,
        resultBytes: this.toolCalls.get(name)?.resultBytes ?? 0,
      }))
      .sort((a, b) => b.calls - a.calls || b.bytes - a.bytes);
  }
}

/**
 * Sizes of what the next provider request carries: the replayed system prompt,
 * every tool schema, and the part of those schemas each MCP server contributes.
 */
export function measurePrompt(
  messages: readonly Message[],
  servers: readonly {
    server: string;
    tools: readonly { name: string; deferred?: boolean }[];
  }[],
  toolName: (server: string, tool: string) => string,
): PromptSize {
  const prompt = getCurrentSystemPrompt(messages);
  const owner = new Map<string, string>();
  const byServer = new Map<string, CatalogSize>();
  for (const { server, tools } of servers) {
    const catalog = { server, tools: 0, bytes: 0, tokens: 0, deferred: 0 };
    for (const tool of tools) {
      owner.set(toolName(server, tool.name), server);
      if (tool.deferred) catalog.deferred += 1;
    }
    byServer.set(server, catalog);
  }
  let toolCount = 0;
  let toolBytes = 0;
  let toolTokens = 0;
  const toolList: PromptSize["toolList"] = [];
  for (const tool of getCurrentTools(messages)) {
    const schema = JSON.stringify(toToolDeclaration(tool));
    const bytes = Buffer.byteLength(schema, "utf8");
    const tokens = estimateTextTokens(schema);
    toolCount += 1;
    toolBytes += bytes;
    toolTokens += tokens;
    toolList.push({ name: tool.name, bytes });
    const server = owner.get(tool.name);
    const catalog = server === undefined ? undefined : byServer.get(server);
    if (!catalog) continue;
    catalog.tools += 1;
    catalog.bytes += bytes;
    catalog.tokens += tokens;
  }
  const catalogs = [...byServer.values()]
    .filter((catalog) => catalog.tools > 0 || catalog.deferred > 0)
    .map((catalog) => ({ ...catalog, server: safe(catalog.server, 64) }));
  return {
    systemBytes: Buffer.byteLength(prompt, "utf8"),
    systemTokens: estimateTextTokens(prompt),
    toolCount,
    toolBytes,
    toolTokens,
    catalogs: catalogs.slice(0, MAX_CATALOG_ENTRIES),
    catalogsDropped: Math.max(0, catalogs.length - MAX_CATALOG_ENTRIES),
    toolList,
  };
}

/**
 * UTF-8 bytes the model gets from one tool call: the output text as the harness
 * bounds it to the tool's limits, plus the JSON of any other part. A thrown error
 * counts its message. The harness's own `<harness>` notes are not counted.
 */
export function toolResultBytes(
  outcome: { output?: ToolResultMessage["content"] } | { error: unknown },
  limits: {
    maxBytes?: number;
    maxLines?: number;
    retain?: "head" | "tail";
  } = {},
): number {
  if ("error" in outcome) {
    const { error } = outcome;
    return Buffer.byteLength(
      error instanceof Error ? error.message : String(error),
      "utf8",
    );
  }
  let text = "";
  let other = 0;
  for (const part of outcome.output ?? []) {
    if (part.type === "text") text += part.text;
    else other += Buffer.byteLength(JSON.stringify(part), "utf8");
  }
  if (!text) return other;
  const bounded = boundOutput(text, {
    maxBytes: limits.maxBytes ?? HARNESS_OUTPUT_LIMITS.maxBytes,
    maxLines: limits.maxLines ?? HARNESS_OUTPUT_LIMITS.maxLines,
    retain: limits.retain ?? HARNESS_OUTPUT_LIMITS.retain,
  });
  return other + bounded.bytes;
}

// Process-wide SQLite counter. It runs only while some turn is open.
let openTurns = 0;
const sqlite: SqliteTotals = { queries: 0, ms: 0 };
/** -1 when nothing is measured: the caller then skips the clock. */
export function sqliteQueryStart() {
  return openTurns > 0 ? performance.now() : -1;
}
export function sqliteQueryEnd(started: number) {
  if (started < 0) return;
  sqlite.queries += 1;
  sqlite.ms += performance.now() - started;
}
export function sqliteTotals(): SqliteTotals {
  return { queries: sqlite.queries, ms: sqlite.ms };
}

/** Measurement never reaches the caller: a fault here is dropped. */
function quiet<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

interface ActiveTurn {
  conversationId: string;
  collector: TurnCollector;
}

/** Open turns by `${conversationId}:${requestId}`, and the finished ones waiting for their reply to leave. */
export class TurnTelemetry {
  enabled = TURN_TELEMETRY_ENABLED;
  private readonly now: () => number;
  private readonly sink: (record: TurnRecord) => void;
  private readonly active = new Map<string, ActiveTurn>();
  private readonly parked = new Map<
    string,
    { collector: TurnCollector; endedAt: number }
  >();

  constructor(
    options: {
      now?: () => number;
      sink?: (record: TurnRecord) => void;
    } = {},
  ) {
    startLoopLag();
    this.now = options.now ?? (() => performance.now());
    this.sink =
      options.sink ??
      ((record) => {
        logMetric(TURN_TELEMETRY_LINE, record);
        appendTurnRecord(
          resolve((process.env.DATA_DIR ?? "data").trim() || "data"),
          record,
        );
      });
  }
  clock() {
    return this.now();
  }
  /** Turns held in memory, open or parked. */
  size() {
    return this.active.size + this.parked.size;
  }
  start(conversationId: string, requestId: string, source: string) {
    if (this.enabled) quiet(() => this.open(conversationId, requestId, source));
  }
  settled(key: string, status: string) {
    quiet(() => this.active.get(key)?.collector.settled(status));
  }
  failed(key: string) {
    quiet(() => this.active.get(key)?.collector.fail());
  }
  /** Model usage reported by one assistant message of an open turn. */
  usage(key: string, value: Usage) {
    quiet(() => this.active.get(key)?.collector.usage(value));
  }
  /** The turn's monitor finished. `closing`: the application is shutting down. */
  end(key: string, closing = false) {
    quiet(() => this.close(key, closing));
  }
  /** The request about to be sent for this conversation. `measure` runs only when a turn is open. */
  prompt(conversationId: string, measure: () => PromptSize) {
    quiet(() => this.turnOf(conversationId)?.collector.request(measure()));
  }
  /** Rows queued for delivery. The turn whose key is the prefix owns them, else the conversation's oldest open turn. */
  queued(
    conversationId: string | undefined,
    prefix: string,
    channel: string | null | undefined,
    rows: number,
  ) {
    quiet(() => this.queue(conversationId, prefix, channel, rows));
  }
  /** A delivery row reached a final state: sent (`ok`) or failed/uncertain. */
  delivered(deliveryId: string, ok: boolean) {
    quiet(() => this.deliver(deliveryId, ok));
  }
  /** Call when the call starts running; `queuedAt` is when it was asked for. The result ends it. */
  mcpCallStarted(
    conversationId: string,
    server: string,
    tool: string,
    queuedAt: number,
  ): (ok: boolean) => void {
    return (
      quiet(() => this.callStarted(conversationId, server, tool, queuedAt)) ??
      (() => {})
    );
  }
  /** A tool of this conversation's open turn finished running. `resultBytes` runs only when a turn is open. */
  toolCall(
    conversationId: string,
    name: string,
    ok: boolean,
    resultBytes: () => number = () => 0,
  ) {
    quiet(() =>
      this.turnOf(conversationId)?.collector.toolCall(name, ok, resultBytes()),
    );
  }
  /** Emit every parked turn now, with its deliveries still pending. */
  flush() {
    quiet(() => {
      for (const [key, { collector }] of this.parked) {
        this.parked.delete(key);
        this.emit(collector);
      }
    });
  }
  private open(conversationId: string, requestId: string, source: string) {
    this.sweep();
    const key = `${conversationId}:${requestId}`;
    const stale = this.parked.get(key);
    if (stale) {
      this.parked.delete(key);
      this.emit(stale.collector);
    }
    if (this.active.has(key) || this.active.size >= MAX_ACTIVE_TURNS) return;
    this.active.set(key, {
      conversationId,
      collector: new TurnCollector(key, source, this.now(), sqliteTotals()),
    });
    openTurns += 1;
  }
  private close(key: string, closing: boolean) {
    const turn = this.active.get(key);
    if (!turn) return;
    this.active.delete(key);
    openTurns -= 1;
    const { collector } = turn;
    collector.end(this.now(), sqliteTotals(), closing);
    if (closing || collector.pendingDeliveries() === 0) this.emit(collector);
    else {
      if (this.parked.size >= MAX_PARKED_TURNS) {
        const [oldest, entry] = this.parked.entries().next().value!;
        this.parked.delete(oldest);
        this.emit(entry.collector);
      }
      this.parked.set(key, { collector, endedAt: this.now() });
    }
    this.sweep();
  }
  private queue(
    conversationId: string | undefined,
    prefix: string,
    channel: string | null | undefined,
    rows: number,
  ) {
    if (!conversationId || rows <= 0 || !this.active.size) return;
    const exact = this.active.get(prefix);
    const turn =
      exact?.conversationId === conversationId
        ? exact
        : this.turnOf(conversationId);
    if (!turn) return;
    turn.collector.queued(
      this.now(),
      prefix,
      channel === "whatsapp" ? "whatsapp" : "telegram",
      turn === exact,
    );
  }
  private deliver(deliveryId: string, ok: boolean) {
    if (!this.active.size && !this.parked.size) return;
    const prefix = deliveryId.replace(/:\d+$/, "");
    const at = this.now();
    for (const { collector } of this.active.values())
      if (collector.delivered(prefix, at, ok)) return;
    for (const [key, { collector }] of this.parked) {
      if (!collector.delivered(prefix, at, ok)) continue;
      if (collector.pendingDeliveries() === 0) {
        this.parked.delete(key);
        this.emit(collector);
      }
      break;
    }
    this.sweep();
  }
  private callStarted(
    conversationId: string,
    server: string,
    tool: string,
    queuedAt: number,
  ): (ok: boolean) => void {
    const turn = this.turnOf(conversationId);
    if (!turn) return () => {};
    const started = this.now();
    return (ok) =>
      quiet(() =>
        turn.collector.mcpCall({
          server,
          tool,
          ms: this.now() - started,
          waitMs: started - queuedAt,
          ok,
        }),
      );
  }
  private turnOf(conversationId: string) {
    if (!this.active.size) return undefined;
    for (const turn of this.active.values())
      if (turn.conversationId === conversationId) return turn;
    return undefined;
  }
  private sweep() {
    if (!this.parked.size) return;
    const now = this.now();
    for (const [key, { collector, endedAt }] of this.parked) {
      if (now - endedAt <= DELIVERY_WAIT_MS) continue;
      this.parked.delete(key);
      this.emit(collector);
    }
  }
  private emit(collector: TurnCollector) {
    quiet(() => this.sink(collector.record()));
  }
}

/** The process-wide instance the runtime, store, MCP queue and Telegram sender report to. */
export const turnTelemetry = new TurnTelemetry();

function cpuSince(start: NodeJS.CpuUsage): number | null {
  const delta = process.cpuUsage(start);
  const total = (delta.user + delta.system) / 1000;
  return Number.isFinite(total) ? Math.round(total * 10) / 10 : null;
}
