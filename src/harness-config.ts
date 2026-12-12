import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isMap, parse, parseDocument, type Document } from "yaml";
import type { MemoryConfig } from "./memory.js";
import { MCP_DEFER_ABOVE_BYTES } from "./mcp.js";
import {
  WEB_CHOICES,
  type WebConfig,
  type WebProvider,
} from "./web-providers.js";

export type { WebConfig } from "./web-providers.js";

/**
 * Product defaults in `config.default.yaml`, with an optional user file on top.
 * The user path is `$DATA_DIR/config.yaml` unless `CONFIG_FILE` is set.
 * A file that does not parse is logged and ignored. A user file that cannot be read is an error.
 */

type Env = Record<string, string | undefined>;

interface ServerTools {
  trust: "trusted" | "untrusted";
  read: string[];
  write: string[];
  /** False when this server did not set `tools`, so it uses the executor lists. */
  ownTools: boolean;
}

/** Thinking levels a subagent may use. `xhigh` and `max` are left out on purpose. */
const SUBAGENT_THINKING = ["off", "minimal", "low", "medium", "high"] as const;

export interface SubagentsConfig {
  /** Registers the `subagent` tool. Read at startup; a change needs a restart. */
  enabled: boolean;
  /** Tasks one call may run at once, 1..3. */
  maxParallel: number;
  /** The child's `maxTurns`, 1..20. */
  maxTurns: number;
  thinking: (typeof SUBAGENT_THINKING)[number];
}

interface RoleConfig {
  instructions: string;
  readOnly: boolean;
  maxTurns: number;
  thinking: SubagentsConfig["thinking"];
  tools?: string[];
}

const SUBAGENT_DEFAULTS: SubagentsConfig = {
  enabled: false,
  maxParallel: 3,
  maxTurns: 8,
  thinking: "low",
};

/** Default wall clock budget for one interactive turn. */
const DEFAULT_INTERACTIVE_BUDGET_MS = 600_000;

export interface DurableTaskConfig {
  maxTurns: number;
  wallClockMs: number;
}

export const DURABLE_TASK_MAX_TURNS = 50;

const DURABLE_TASK_DEFAULTS: DurableTaskConfig = {
  maxTurns: 12,
  wallClockMs: 900_000,
};

export interface ContextConfig {
  targetTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
}

const CONTEXT_MIN_TARGET_TOKENS = 16_384;

const CONTEXT_DEFAULTS: ContextConfig = {
  targetTokens: 100_000,
  keepRecentTokens: 12_000,
  backgroundTokens: 8_192,
};

export interface HarnessConfig {
  mcpServers: Record<string, ServerTools>;
  asyncJobs: unknown[];
  /** Worker timing from `async_job`. Absent numbers fall back in the poller. */
  asyncJob: { timeoutMin?: number; pollSeconds?: number };
  /** Raw `sandbox_code_task` block; the tool validates it before registering. */
  sandboxTask?: unknown;
  web: WebConfig;
  /** Folder names under `$DATA_DIR/skills`, in prompt order. */
  skillsAlways: string[];
  turnReceiptFooter: boolean;
  /** `subagents` block. Off unless the file turns it on. */
  subagents: SubagentsConfig;
  /** Configured specialists for `subagent` and the sandbox code task. */
  roles?: Record<string, RoleConfig>;
  transcriptRecall: { enabled: boolean };
  virtualJS: { enabled: boolean };
  memory: MemoryConfig;
  /** `whatsapp.attachment_urls`: hosts the bot may download an MCP attachment from. */
  whatsappAttachmentUrls: AttachmentUrlPolicy;
  /** `whatsapp_agent`: the WhatsApp Agent Platform channel. Off unless the file turns it on. */
  whatsappAgent: WhatsAppAgentConfig;
  /**
   * Wall clock budget for one interactive turn, from
   * `interactive_turn_budget_seconds`. Scheduled runs and job delivery are
   * exempt. Invalid or missing keeps the default.
   */
  interactiveTurnBudgetMs: number;
  durableTasks: DurableTaskConfig;
  /**
   * `context`: per-request context target for automatic compaction. Read at
   * startup; invalid fields log once and keep their default. `targetTokens: 0`
   * disables the cap.
   */
  context: ContextConfig;
  /**
   * `mcp_defer_above_bytes`: an MCP server with no `mode` whose hideable tool
   * schemas weigh more than this is deferred. 0 turns the rule off. Invalid or
   * missing keeps `MCP_DEFER_ABOVE_BYTES`.
   */
  mcpDeferAboveBytes: number;
}

const WEB_DEFAULTS: WebConfig = {
  search: ["exa", "context"],
  extract: ["exa", "context"],
};

function webFrom(value: unknown): WebConfig {
  if (!isRecord(value)) return WEB_DEFAULTS;
  const order = <P extends WebProvider>(
    operation: keyof typeof WEB_CHOICES,
    choices: readonly P[],
    fallback: readonly P[],
  ): readonly P[] => {
    const list = value[operation];
    if (list === undefined) return fallback;
    if (
      Array.isArray(list) &&
      list.every((provider) => choices.includes(provider)) &&
      new Set(list).size === list.length
    )
      return list;
    console.error(`Pi-Agent: web.${operation} is invalid. Using the default.`);
    return fallback;
  };
  if (value.weather !== undefined && typeof value.weather !== "boolean")
    console.error(
      "Pi-Agent: web.weather must be true or false. Using the default.",
    );
  return {
    search: order("search", WEB_CHOICES.search, WEB_DEFAULTS.search),
    extract: order("extract", WEB_CHOICES.extract, WEB_DEFAULTS.extract),
    ...(typeof value.weather === "boolean" ? { weather: value.weather } : {}),
  };
}

export interface AttachmentUrlPolicy {
  /** Exact HTTPS host names. Empty sends only attachments that carry bytes. */
  hosts: string[];
  timeoutMs: number;
  maxBytes: number;
}

const ATTACHMENT_URL_DEFAULTS: AttachmentUrlPolicy = {
  hosts: [],
  timeoutMs: 20_000,
  maxBytes: 16 * 1024 * 1024,
};

/**
 * WhatsApp Agent Platform channel (docs/whatsapp-agent.md). These chats are
 * not end-to-end encrypted. Read at startup; a change needs a restart.
 */
export interface WhatsAppAgentConfig {
  enabled: boolean;
  /** Name of the env var (or `<name>_FILE`) that holds the agent API key. */
  tokenEnv: string;
  /** `user:<opaque id>` senders admitted. Empty pairs with the first sender. */
  allowedUsers: string[];
  /** Mark each admitted message read and show typing. Spends the status budget. */
  readReceipts: boolean;
  /** Long-call status lines and the `progress` tool. Each spends a send. */
  progressMessages: boolean;
  /** Resend after a 500, a dropped connection or a timeout. Can duplicate. */
  retryAmbiguousSends: boolean;
  /** Retries of a 429/503 send before the row waits for a later flush. */
  sendRetries: number;
  /** Inbound and outbound file cap. Images stay at 5 MB, stickers at 500 KB. */
  maxMediaBytes: number;
}

export const WHATSAPP_AGENT_DEFAULTS: WhatsAppAgentConfig = {
  enabled: false,
  tokenEnv: "WA_AGENT_TOKEN",
  allowedUsers: [],
  readReceipts: true,
  progressMessages: false,
  retryAmbiguousSends: false,
  sendRetries: 3,
  maxMediaBytes: 16 * 1024 * 1024,
};

const EMPTY: HarnessConfig = {
  mcpServers: {},
  asyncJobs: [],
  asyncJob: {},
  web: WEB_DEFAULTS,
  skillsAlways: [],
  turnReceiptFooter: false,
  subagents: SUBAGENT_DEFAULTS,
  transcriptRecall: { enabled: true },
  virtualJS: { enabled: true },
  memory: { enabled: true },
  whatsappAttachmentUrls: ATTACHMENT_URL_DEFAULTS,
  whatsappAgent: WHATSAPP_AGENT_DEFAULTS,
  interactiveTurnBudgetMs: DEFAULT_INTERACTIVE_BUDGET_MS,
  durableTasks: DURABLE_TASK_DEFAULTS,
  context: CONTEXT_DEFAULTS,
  mcpDeferAboveBytes: MCP_DEFER_ABOVE_BYTES,
};
const globCache = new Map<string, RegExp | null>();
let cache: { key: string; config: HarnessConfig } | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** `*` is one dotted segment. `**` crosses segments. Match is case-insensitive. */
export function globMatch(pattern: string, value: string) {
  let regex = globCache.get(pattern);
  if (regex === undefined) {
    try {
      const source = pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "\0")
        .replace(/\*/g, "[^.]*")
        .replace(/\0/g, ".*");
      regex = new RegExp(`^${source}$`, "i");
    } catch {
      regex = null;
    }
    globCache.set(pattern, regex);
  }
  return regex ? regex.test(value.trim()) : false;
}

function stringList(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

function positiveNumber(value: unknown) {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function schemaProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "the file must be a map";
  if ("mcp_servers" in value && value.mcp_servers != null) {
    if (!isRecord(value.mcp_servers)) return "mcp_servers must be a map";
    for (const [name, server] of Object.entries(value.mcp_servers)) {
      if (server === null) continue;
      if (!isRecord(server)) return `mcp_servers.${name} must be a map`;
      if (
        server.trust !== undefined &&
        server.trust !== "trusted" &&
        server.trust !== "untrusted"
      )
        return `mcp_servers.${name}.trust must be trusted or untrusted`;
      if (server.tools === undefined || server.tools === null) continue;
      if (!isRecord(server.tools))
        return `mcp_servers.${name}.tools must be a map`;
      for (const key of ["read", "write"] as const) {
        const list = server.tools[key];
        if (list === undefined || list === null) continue;
        if (
          !Array.isArray(list) ||
          list.some((item) => typeof item !== "string" || item.length === 0)
        )
          return `mcp_servers.${name}.tools.${key} must be a list of strings`;
      }
    }
  }
  if ("skills" in value && value.skills != null) {
    if (!isRecord(value.skills)) return "skills must be a map";
    if ("always" in value.skills && value.skills.always != null) {
      const list = value.skills.always;
      if (
        !Array.isArray(list) ||
        list.some((item) => typeof item !== "string" || item.length === 0)
      )
        return "skills.always must be a list of strings";
    }
  }
  if ("async_jobs" in value && value.async_jobs != null) {
    const jobs = value.async_jobs;
    if (Array.isArray(jobs)) {
      if (jobs.some((item) => !isRecord(item)))
        return "async_jobs must be a list of maps";
    } else if (!isRecord(jobs)) return "async_jobs must be a map";
    else {
      for (const [name, job] of Object.entries(jobs)) {
        if (job !== null && !isRecord(job))
          return `async_jobs.${name} must be a map`;
      }
    }
  }
  return undefined;
}

function merge(base: unknown, over: unknown): unknown {
  if (over === null || !isRecord(base) || !isRecord(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === null) delete out[key];
    else out[key] = merge(out[key], value);
  }
  return out;
}

function serverFrom(value: Record<string, unknown>): ServerTools {
  const tools = isRecord(value.tools) ? value.tools : undefined;
  return {
    trust: value.trust === "trusted" ? "trusted" : "untrusted",
    read: stringList(tools?.read),
    write: stringList(tools?.write),
    ownTools: tools !== undefined,
  };
}

/** One invalid field is logged and keeps its default; the other fields still apply. */
function subagentsFrom(value: unknown): SubagentsConfig {
  if (value === undefined || value === null) return SUBAGENT_DEFAULTS;
  const invalid = (field: string) =>
    console.error(
      `Pi-Agent: subagents.${field} is invalid. Using the default.`,
    );
  if (!isRecord(value)) {
    invalid("(block)");
    return SUBAGENT_DEFAULTS;
  }
  const out = { ...SUBAGENT_DEFAULTS };
  if (value.enabled !== undefined) {
    if (typeof value.enabled === "boolean") out.enabled = value.enabled;
    else invalid("enabled");
  }
  const bounded = (field: string, max: number) => {
    const n = value[field];
    if (n === undefined) return undefined;
    if (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= max)
      return n;
    invalid(field);
    return undefined;
  };
  out.maxParallel = bounded("max_parallel", 3) ?? out.maxParallel;
  out.maxTurns = bounded("max_turns", 20) ?? out.maxTurns;
  if (value.thinking !== undefined) {
    const level = SUBAGENT_THINKING.find((item) => item === value.thinking);
    if (level) out.thinking = level;
    else invalid("thinking");
  }
  return out;
}

function durableTasksFrom(value: unknown): DurableTaskConfig {
  if (value === undefined) return DURABLE_TASK_DEFAULTS;
  if (!isRecord(value)) {
    console.error("Pi-Agent: durable_tasks is invalid. Using the default.");
    return DURABLE_TASK_DEFAULTS;
  }
  const invalid = (field: string) =>
    console.error(
      `Pi-Agent: durable_tasks.${field} is invalid. Using the default.`,
    );
  const integer = (
    field: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const n = value[field];
    if (n === undefined) return fallback;
    if (
      typeof n === "number" &&
      Number.isSafeInteger(n) &&
      n >= min &&
      n <= max
    )
      return n;
    invalid(field);
    return fallback;
  };
  for (const field of Object.keys(value))
    if (field !== "max_turns" && field !== "wall_clock_ms")
      console.error(`Pi-Agent: unknown config field durable_tasks.${field}.`);
  return {
    maxTurns: integer(
      "max_turns",
      DURABLE_TASK_DEFAULTS.maxTurns,
      1,
      DURABLE_TASK_MAX_TURNS,
    ),
    wallClockMs: integer(
      "wall_clock_ms",
      DURABLE_TASK_DEFAULTS.wallClockMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
  };
}

function rolesFrom(
  value: unknown,
  subagents: SubagentsConfig,
): HarnessConfig["roles"] {
  if (value === undefined || value === null) return;
  if (!isRecord(value)) {
    console.error("Pi-Agent: roles must be a map. Ignoring it.");
    return;
  }
  const entries: [string, RoleConfig][] = [];
  for (const [name, entry] of Object.entries(value)) {
    const role = isRecord(entry) ? roleFrom(entry, subagents) : undefined;
    if (!role) {
      console.error(`Pi-Agent: roles.${name} is invalid. Ignoring it.`);
      continue;
    }
    entries.push([name, role]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function roleFrom(
  entry: Record<string, unknown>,
  defaults: SubagentsConfig,
): RoleConfig | undefined {
  const {
    instructions,
    readOnly = true,
    maxTurns = defaults.maxTurns,
    thinking = defaults.thinking,
    tools,
  } = entry;
  const level = SUBAGENT_THINKING.find((item) => item === thinking);
  if (
    typeof instructions !== "string" ||
    !instructions.trim() ||
    typeof readOnly !== "boolean" ||
    typeof maxTurns !== "number" ||
    !Number.isInteger(maxTurns) ||
    maxTurns < 1 ||
    maxTurns > 20 ||
    !level ||
    (tools !== undefined &&
      (!Array.isArray(tools) ||
        !tools.every(
          (tool) => typeof tool === "string" && /^mcp_[\w-]+$/.test(tool),
        )))
  )
    return;
  return {
    instructions,
    readOnly,
    maxTurns,
    thinking: level,
    ...(tools === undefined ? {} : { tools }),
  };
}

export function findRole(roles: HarnessConfig["roles"], name: string) {
  return roles && Object.hasOwn(roles, name) ? roles[name] : undefined;
}

function memoryFrom(raw: unknown, user: Record<string, unknown>): MemoryConfig {
  const value = isRecord(raw) ? raw : {};
  const selection = isRecord(user.memory) ? user.memory : value;
  const { backend } = selection;
  const enabled = value.enabled !== false;
  // The SQLite and Executor memory backends were removed; an old config keeps
  // working on the local Markdown memory.
  const removed = backend === "advanced" || backend === "executor";
  if (
    (Object.hasOwn(user, "memory") && !isRecord(user.memory)) ||
    (Object.hasOwn(selection, "enabled") &&
      typeof selection.enabled !== "boolean") ||
    (!removed &&
      backend !== "local" &&
      (Object.hasOwn(selection, "backend") || Object.hasOwn(selection, "app")))
  ) {
    console.error(
      "Pi-Agent: memory configuration is invalid. Memory is disabled.",
    );
    return { enabled: false };
  }
  if (removed)
    console.warn(
      `Pi-Agent: memory.backend "${backend}" was removed. Using the local Markdown memory.`,
    );
  const config: MemoryConfig = { enabled };
  if (isRecord(value.consolidation) && value.consolidation.enabled === true)
    config.consolidation = { enabled: true };
  if (value.curator_model != null) {
    const model = value.curator_model;
    if (
      isRecord(model) &&
      typeof model.provider === "string" &&
      model.provider.trim() &&
      typeof model.model_id === "string" &&
      model.model_id.trim()
    )
      config.curatorModel = {
        provider: model.provider.trim(),
        modelId: model.model_id.trim(),
      };
    else
      console.error(
        "Pi-Agent: memory.curator_model is invalid. Using the conversation model.",
      );
  }
  return config;
}

function configFrom(
  raw: Record<string, unknown>,
  memory: MemoryConfig,
): HarnessConfig {
  const servers = isRecord(raw.mcp_servers) ? raw.mcp_servers : {};
  const mcpServers: Record<string, ServerTools> = {};
  for (const [name, value] of Object.entries(servers)) {
    if (isRecord(value)) mcpServers[name] = serverFrom(value);
  }
  const jobs = raw.async_jobs;
  const asyncJobs = Array.isArray(jobs)
    ? jobs.filter(isRecord)
    : isRecord(jobs)
      ? Object.values(jobs).filter(isRecord)
      : [];
  const timing = isRecord(raw.async_job) ? raw.async_job : {};
  const subagents = subagentsFrom(raw.subagents);
  const roles = rolesFrom(raw.roles, subagents);
  return {
    mcpServers,
    asyncJobs,
    asyncJob: {
      timeoutMin: positiveNumber(timing.timeout_min),
      pollSeconds: positiveNumber(timing.poll_seconds),
    },
    sandboxTask: raw.sandbox_code_task,
    web: webFrom(raw.web),
    skillsAlways: stringList(
      isRecord(raw.skills) ? raw.skills.always : undefined,
    ),
    turnReceiptFooter:
      isRecord(raw.turn_receipt) && raw.turn_receipt.footer === true,
    subagents,
    ...(roles ? { roles } : {}),
    transcriptRecall: {
      enabled:
        !isRecord(raw.transcript_recall) ||
        raw.transcript_recall.enabled !== false,
    },
    virtualJS: {
      enabled: !isRecord(raw.virtual_js) || raw.virtual_js.enabled !== false,
    },
    memory,
    whatsappAttachmentUrls: attachmentUrlsFrom(
      isRecord(raw.whatsapp) ? raw.whatsapp.attachment_urls : undefined,
    ),
    whatsappAgent: whatsappAgentFrom(raw.whatsapp_agent),
    interactiveTurnBudgetMs: interactiveBudgetFrom(
      raw.interactive_turn_budget_seconds,
    ),
    durableTasks: durableTasksFrom(raw.durable_tasks),
    context: contextFrom(raw.context),
    mcpDeferAboveBytes: mcpDeferAboveBytesFrom(raw.mcp_defer_above_bytes),
  };
}

/**
 * `context`: `target_tokens` is 0 or an integer >= 16384; `keep_recent_tokens`
 * and `background_tokens` are integers >= 0; `keep_recent_tokens` must not
 * exceed an active `target_tokens`. Invalid fields log once and keep their
 * default.
 */
function contextFrom(value: unknown): ContextConfig {
  if (value === undefined || value === null) return CONTEXT_DEFAULTS;
  if (!isRecord(value)) {
    console.error("Pi-Agent: context is invalid. Using the default.");
    return CONTEXT_DEFAULTS;
  }
  const invalid = (field: string) =>
    console.error(`Pi-Agent: context.${field} is invalid. Using the default.`);
  let targetTokens = CONTEXT_DEFAULTS.targetTokens;
  if (value.target_tokens !== undefined) {
    const n = value.target_tokens;
    if (
      typeof n === "number" &&
      Number.isSafeInteger(n) &&
      (n === 0 || n >= CONTEXT_MIN_TARGET_TOKENS)
    )
      targetTokens = n;
    else invalid("target_tokens");
  }
  const nonNegative = (field: string, fallback: number) => {
    const n = value[field];
    if (n === undefined) return fallback;
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
    invalid(field);
    return fallback;
  };
  let keepRecentTokens = nonNegative(
    "keep_recent_tokens",
    CONTEXT_DEFAULTS.keepRecentTokens,
  );
  const backgroundTokens = nonNegative(
    "background_tokens",
    CONTEXT_DEFAULTS.backgroundTokens,
  );
  if (targetTokens > 0 && keepRecentTokens > targetTokens) {
    console.error(
      "Pi-Agent: context.keep_recent_tokens exceeds target_tokens. Using the default.",
    );
    keepRecentTokens = CONTEXT_DEFAULTS.keepRecentTokens;
  }
  return { targetTokens, keepRecentTokens, backgroundTokens };
}

/** `mcp_defer_above_bytes`: a whole number of bytes, 0 for off. Invalid is logged and keeps the default. */
function mcpDeferAboveBytesFrom(value: unknown) {
  if (value === undefined || value === null) return MCP_DEFER_ABOVE_BYTES;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return value;
  console.error(
    "Pi-Agent: mcp_defer_above_bytes is invalid. Using the default.",
  );
  return MCP_DEFER_ABOVE_BYTES;
}

/** `interactive_turn_budget_seconds`; invalid is logged and keeps the default. */
function interactiveBudgetFrom(value: unknown) {
  const seconds = positiveNumber(value);
  if (value !== undefined && seconds === undefined)
    console.error(
      "Pi-Agent: interactive_turn_budget_seconds is invalid. Using the default.",
    );
  return seconds ? seconds * 1000 : DEFAULT_INTERACTIVE_BUDGET_MS;
}

/** Agent Platform sender ids are `user:` plus an opaque id. */
const AGENT_USER_ID = /^user:[^\s:]{1,200}$/;

/**
 * `whatsapp_agent`. One invalid field is logged and keeps its default. An
 * invalid `enabled` keeps the channel off.
 */
export function whatsappAgentFrom(value: unknown): WhatsAppAgentConfig {
  const defaults = WHATSAPP_AGENT_DEFAULTS;
  if (value === undefined || value === null) return defaults;
  if (!isRecord(value)) {
    console.error("Pi-Agent: whatsapp_agent must be a map. Channel off.");
    return defaults;
  }
  const flag = (key: string, fallback: boolean) => {
    const item = value[key];
    if (item === undefined || item === null) return fallback;
    if (typeof item === "boolean") return item;
    console.error(
      `Pi-Agent: whatsapp_agent.${key} must be true or false. Using the default.`,
    );
    return fallback;
  };
  let tokenEnv = defaults.tokenEnv;
  if (value.token_env !== undefined && value.token_env !== null) {
    if (
      typeof value.token_env === "string" &&
      /^[A-Z_][A-Z0-9_]{0,63}$/.test(value.token_env.trim())
    )
      tokenEnv = value.token_env.trim();
    else
      console.error(
        "Pi-Agent: whatsapp_agent.token_env must be an environment variable name. Using WA_AGENT_TOKEN.",
      );
  }
  const users = stringList(value.allowed_users).map((id) => id.trim());
  const allowedUsers = users.filter((id) => AGENT_USER_ID.test(id));
  if (
    allowedUsers.length !== users.length ||
    (value.allowed_users != null && !Array.isArray(value.allowed_users))
  )
    console.error(
      "Pi-Agent: whatsapp_agent.allowed_users takes user:<id> entries. Invalid entries are ignored.",
    );
  let sendRetries = defaults.sendRetries;
  if (value.send_retries !== undefined && value.send_retries !== null) {
    if (
      typeof value.send_retries === "number" &&
      Number.isInteger(value.send_retries) &&
      value.send_retries >= 0 &&
      value.send_retries <= 10
    )
      sendRetries = value.send_retries;
    else
      console.error(
        "Pi-Agent: whatsapp_agent.send_retries must be 0 to 10. Using the default.",
      );
  }
  let maxMediaBytes = defaults.maxMediaBytes;
  if (value.max_media_mb !== undefined && value.max_media_mb !== null) {
    const mb = positiveNumber(value.max_media_mb);
    if (mb !== undefined && mb <= 16)
      maxMediaBytes = Math.floor(mb * 1024 * 1024);
    else
      console.error(
        "Pi-Agent: whatsapp_agent.max_media_mb must be above 0 and at most 16. Using the default.",
      );
  }
  return {
    enabled: flag("enabled", false),
    tokenEnv,
    allowedUsers: [...new Set(allowedUsers)],
    readReceipts: flag("read_receipts", defaults.readReceipts),
    progressMessages: flag("progress_messages", defaults.progressMessages),
    retryAmbiguousSends: flag(
      "retry_ambiguous_sends",
      defaults.retryAmbiguousSends,
    ),
    sendRetries,
    maxMediaBytes,
  };
}

function attachmentUrlsFrom(value: unknown): AttachmentUrlPolicy {
  if (!isRecord(value)) return ATTACHMENT_URL_DEFAULTS;
  const seconds = positiveNumber(value.timeout_seconds);
  const mb = positiveNumber(value.max_mb);
  return {
    hosts: stringList(value.hosts).map((host) => host.trim().toLowerCase()),
    timeoutMs: seconds ? seconds * 1000 : ATTACHMENT_URL_DEFAULTS.timeoutMs,
    maxBytes: mb
      ? Math.floor(mb * 1024 * 1024)
      : ATTACHMENT_URL_DEFAULTS.maxBytes,
  };
}

function defaultsPath() {
  const candidates = [
    join(import.meta.dirname, "../config.default.yaml"),
    join(import.meta.dirname, "../../config.default.yaml"),
    join(process.cwd(), "config.default.yaml"),
  ];
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

export function userConfigPath(env: Env = process.env) {
  const override = env.CONFIG_FILE?.trim();
  if (override) return override;
  return join(env.DATA_DIR?.trim() || "data", "config.yaml");
}

function configDirectory(path: string) {
  let directory = dirname(path);
  for (;;) {
    try {
      statSync(directory);
      return directory;
    } catch (error) {
      const parent = dirname(directory);
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        parent === directory
      )
        throw error;
      directory = parent;
    }
  }
}

export class HarnessConfigAccessError extends Error {
  constructor(
    path: string,
    operation: "read" | "write",
    code: string | undefined,
  ) {
    let owner = "owner UID unavailable";
    try {
      owner = `file owner UID ${statSync(path).uid}`;
    } catch {
      try {
        owner = `parent owner UID ${statSync(configDirectory(path)).uid}`;
      } catch {
        // Metadata may be inaccessible too.
      }
    }
    super(
      `Cannot ${operation} config ${path} (${code ?? "I/O error"}; process UID ${process.getuid?.() ?? "unknown"}; ${owner}). Check volume permissions and run setup as the gateway user.`,
    );
  }
}

export function updateUserConfig(env: Env, edit: (doc: Document) => void) {
  const path = userConfigPath(env);
  let source = "";
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT")
      throw new HarnessConfigAccessError(path, "read", code);
    assertConfigCreationAccess(path);
  }
  const doc = parseDocument(source);
  if (doc.errors.length || (doc.contents && !isMap(doc.contents)))
    throw new Error("Invalid config.yaml");
  edit(doc);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, doc.toString(), { mode: 0o600 });
  } catch (error) {
    throw new HarnessConfigAccessError(
      path,
      "write",
      (error as NodeJS.ErrnoException).code,
    );
  }
}

export function assertConfigCreationAccess(path: string) {
  try {
    const directory = configDirectory(path);
    if (process.getuid?.() === 0 && statSync(directory).uid !== 0)
      throw new HarnessConfigAccessError(
        path,
        "write",
        "root cannot create a private config in a non-root directory",
      );
    accessSync(directory, constants.W_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof HarnessConfigAccessError) throw error;
    throw new HarnessConfigAccessError(
      path,
      "write",
      (error as NodeJS.ErrnoException).code,
    );
  }
}

/** The tool list this server uses. No list of its own means executor's list. */
function toolListSource(config: HarnessConfig, server?: string) {
  const named = server ? config.mcpServers[server] : undefined;
  return named?.ownTools ? named : config.mcpServers.executor;
}

/**
 * Executor decides approval for itself and for any server that inherits its
 * tool list. A server with its own `tools` list keeps the local write gate.
 */
export function executorDecidesApproval(
  config: HarnessConfig,
  server?: string,
) {
  const source = toolListSource(config, server);
  return !!source && source === config.mcpServers.executor;
}

/** Lists for one MCP server. A server with no `tools` of its own uses executor's. */
export function mcpServerPolicy(config: HarnessConfig, server?: string) {
  const named = server ? config.mcpServers[server] : undefined;
  const source = toolListSource(config, server);
  return {
    read: source?.read ?? [],
    write: source?.write ?? [],
    trusted: named?.trust === "trusted",
  };
}

function stamp(path: string) {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.mode}`;
  } catch {
    return "missing";
  }
}

function readDocument(
  path: string,
  userFile = false,
): {
  doc: Record<string, unknown>;
  problem?: string;
  missing?: boolean;
} {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { doc: {}, missing: true };
    if (userFile) throw new HarnessConfigAccessError(path, "read", code);
    return {
      doc: {},
      problem: code === "EISDIR" ? "not a file" : "unreadable",
    };
  }
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { doc: {}, problem: message.split("\n")[0]?.slice(0, 240) };
  }
  if (parsed === null || parsed === undefined) return { doc: {} };
  const problem = schemaProblem(parsed);
  if (problem) return { doc: {}, problem };
  return { doc: parsed as Record<string, unknown> };
}

/**
 * The shipped `sandbox_code_task.policy` belongs to the shipped launcher. A
 * partial override (args, timeout, exitCodePath) keeps it. Another `exec.tool`
 * keeps only the policy the user declares; none means writes are optional.
 */
function sandboxTaskFrom(
  merged: unknown,
  base: Record<string, unknown>,
  user: Record<string, unknown>,
) {
  const shipped = isRecord(base.sandbox_code_task)
    ? base.sandbox_code_task
    : {};
  if (
    !isRecord(merged) ||
    !isRecord(merged.exec) ||
    !isRecord(shipped.exec) ||
    merged.exec.tool === shipped.exec.tool
  )
    return merged;
  const own = isRecord(user.sandbox_code_task) ? user.sandbox_code_task : {};
  const task = { ...merged };
  delete task.policy;
  return isRecord(own.policy) ? { ...task, policy: own.policy } : task;
}

/** Loads defaults and the user file. Malformed YAML is logged once. */
export function loadHarnessConfig(env: Env = process.env): HarnessConfig {
  const defaults = defaultsPath();
  const user = userConfigPath(env);
  const key = `${defaults}|${stamp(defaults)}|${user}|${stamp(user)}`;
  if (cache?.key === key) return cache.config;
  const base = readDocument(defaults);
  const over = readDocument(user, true);
  if (base.missing)
    console.error(
      `Pi-Agent: config.default.yaml missing (${defaults}). No classification or job defaults are available.`,
    );
  else if (base.problem)
    console.error(
      `Pi-Agent: config.default.yaml is invalid (${base.problem}). No classification or job defaults are available.`,
    );
  if (!over.missing && over.problem)
    console.error(
      `Pi-Agent: ${user} is invalid (${over.problem}). Using config.default.yaml.`,
    );
  const usableBase = base.problem || base.missing ? {} : base.doc;
  const usableUser = over.problem || over.missing ? {} : over.doc;
  const merged = merge(usableBase, usableUser);
  const config = isRecord(merged)
    ? configFrom(
        {
          ...merged,
          sandbox_code_task: sandboxTaskFrom(
            merged.sandbox_code_task,
            usableBase,
            usableUser,
          ),
        },
        over.problem
          ? { enabled: false }
          : memoryFrom(merged.memory, usableUser),
      )
    : EMPTY;
  cache = { key, config };
  return config;
}
