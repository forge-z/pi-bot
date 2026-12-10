import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import type {
  StoredAggregators,
  StoredSetup,
  StoredTelegram,
} from "./setup.js";
import {
  validAggregatorUserId,
  validMcpHeaderName,
  validTelegramToken,
} from "./setup.js";
import { readFileSync } from "node:fs";
import {
  createModels,
  createProvider,
  type MutableModels,
} from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { knownModelRows } from "./providers.js";
import type {
  ModelThinkingLevel,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { validateMcpConfigKeys, type McpConfig } from "./mcp.js";
import {
  executorOauthUrl,
  UPSY_MCP_URL,
  UPSY_SERVER_NAME,
} from "./mcp-oauth.js";
import {
  anySubscriptionAuthenticated,
  chatgptAuthMode,
  subscriptionSetupPending,
} from "./subscription-auth.js";
import {
  accountBaseProvider,
  canonicalProviderId,
  isApiKeyProviderId,
  isOfficialProviderId,
  registerOfficialProviders,
} from "./native-providers.js";
import {
  accountCredentialEnvNames,
  accountProvider,
  parseProviderAccounts,
} from "./provider-accounts.js";

type Env = Record<string, string | undefined>;
const secret = (env: Env, name: string) =>
  env[`${name}_FILE`]
    ? readFileSync(env[`${name}_FILE`]!, "utf8").trim()
    : env[name]?.trim();
/** Ignore .env.example placeholders and a pasted Authorization header prefix. */
export function operatorSecret(env: Env, name: string) {
  const raw = secret(env, name);
  if (!raw || /^replace_with/i.test(raw)) return undefined;
  const value = raw.replace(/^Bearer\s+/i, "").trim();
  return value || undefined;
}
function validToolNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 200 &&
    value.every(
      (entry) =>
        typeof entry === "string" && entry.length > 0 && entry.length <= 200,
    )
  );
}
function json(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label}: invalid JSON`);
  }
}
function endpoint(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid endpoint");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol === "http:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
    throw new Error(
      "The endpoint requires HTTPS without credentials or a query string (HTTP is allowed only on loopback).",
    );
  return url.href.replace(/\/$/, "");
}
/** Hosted Composio Connect MCP. Project URLs use `x-api-key` instead. */
export const COMPOSIO_CONNECT_URL = "https://connect.composio.dev/mcp";
const COMPOSIO_SERVER_NAME = "composio";
const SELF_HOSTED_SERVER_NAME = "self-hosted";

/**
 * Header for a self-hosted gateway token.
 * Empty or `Authorization` sends `Authorization: Bearer`. Any other name sends
 * the raw token, the same way Composio's `x-api-key` does.
 */
function selfHostedTokenHeader(value: string | undefined) {
  const name = value?.trim();
  if (!name || name.toLowerCase() === "authorization") return undefined;
  if (!validMcpHeaderName(name)) throw new Error("Invalid SELF_HOSTED_HEADER.");
  return name;
}

/**
 * Header Composio documents for this host.
 * `connect.composio.dev` takes `x-consumer-api-key`. Every other hosted MCP URL
 * takes `x-api-key`.
 */
export function composioAuthHeader(url: string) {
  return new URL(url).hostname.toLowerCase() === "connect.composio.dev"
    ? "x-consumer-api-key"
    : "x-api-key";
}

/**
 * Project and session MCP URLs scope the user with a `user_id` query.
 * Connect identifies the user by the consumer key and does not take that query.
 */
export function composioSendsUserId(url: string) {
  return new URL(url).hostname.toLowerCase() !== "connect.composio.dev";
}

/** Same public-endpoint check the MCP list uses. */
export function validatePublicEndpoint(value: string) {
  return endpoint(value);
}

function blank(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Executor, Composio, Upsy and a self-hosted gateway from the volume, with env
 * vars overriding each field except Upsy. A complete Executor or Composio env
 * pair, or a self-hosted URL, also turns that aggregator on. Upsy turns on
 * only when the menu choice is `upsy`. Its access token, when still fresh, is
 * the bearer; refresh runs when the client connects. The self-hosted token is
 * optional. `MCP_SERVERS_JSON` does not come through here.
 */
export function mcpServersFromAggregators(
  env: Env,
  stored?: StoredAggregators,
): McpConfig[] {
  const record = stored?.record;
  const choice = record?.choice;
  const executorUrl = blank(env.EXECUTOR_MCP_URL);
  const executorToken =
    operatorSecret(env, "EXECUTOR_TOKEN") || stored?.executorToken;
  const composioUrl = blank(env.COMPOSIO_MCP_URL);
  const composioKey =
    operatorSecret(env, "COMPOSIO_API_KEY") || stored?.composioKey;
  const composioUser = blank(env.COMPOSIO_USER_ID) || record?.composio?.userId;
  const selfUrl = blank(env.SELF_HOSTED_MCP_URL);
  const selfToken =
    operatorSecret(env, "SELF_HOSTED_TOKEN") || stored?.selfHostedToken;
  const legacy = !record;
  const envExecutor = Boolean(
    executorUrl && operatorSecret(env, "EXECUTOR_TOKEN"),
  );
  const envComposio = Boolean(
    composioUrl && operatorSecret(env, "COMPOSIO_API_KEY"),
  );
  const envSelf = Boolean(selfUrl);
  const executorOauth = record?.executor?.auth === "oauth";
  const wantExecutor = legacy
    ? envExecutor
    : choice === "executor" ||
      choice === "both" ||
      (!executorOauth && envExecutor);
  const wantComposio = legacy
    ? envComposio
    : choice === "composio" || choice === "both" || envComposio;
  const wantSelf = legacy ? envSelf : choice === "self-hosted" || envSelf;
  const wantUpsy = !legacy && choice === "upsy";
  const servers: McpConfig[] = [];
  if (wantExecutor && executorOauth) {
    const url = executorOauthUrl(record?.executor?.url);
    if (url)
      servers.push({
        name: "executor",
        url,
        oauth: "executor",
      });
  } else if (wantExecutor) {
    const url = executorUrl || record?.executor?.url;
    if (url && executorToken)
      servers.push({
        name: "executor",
        url: endpoint(url),
        token: executorToken,
      });
  }
  if (wantComposio) {
    const url = composioUrl || record?.composio?.url;
    if (url && composioKey) {
      const normalized = endpoint(url);
      const sendUser = composioSendsUserId(normalized);
      if (sendUser && !composioUser)
        throw new Error(
          "COMPOSIO_USER_ID is missing for this Composio MCP URL.",
        );
      if (sendUser && composioUser && !validAggregatorUserId(composioUser))
        throw new Error("Invalid COMPOSIO_USER_ID.");
      servers.push({
        name: COMPOSIO_SERVER_NAME,
        url: normalized,
        token: composioKey,
        tokenHeader: composioAuthHeader(normalized),
        ...(sendUser && composioUser ? { userId: composioUser } : {}),
      });
    }
  }
  if (wantUpsy) {
    servers.push({
      name: UPSY_SERVER_NAME,
      url: endpoint(UPSY_MCP_URL),
    });
  }
  if (wantSelf) {
    const url = selfUrl || record?.selfHosted?.url;
    if (url) {
      const tokenHeader = selfHostedTokenHeader(
        blank(env.SELF_HOSTED_HEADER) || record?.selfHosted?.header,
      );
      servers.push({
        name: SELF_HOSTED_SERVER_NAME,
        url: endpoint(url),
        ...(selfToken ? { token: selfToken } : {}),
        ...(tokenHeader ? { tokenHeader } : {}),
      });
    }
  }
  return servers;
}

function parseMcpList(parsed: unknown, env: Env): McpConfig[] {
  if (!Array.isArray(parsed) || parsed.length > 20)
    throw new Error("MCP must be a list of at most 20 servers.");
  return parsed.map((v: Record<string, unknown>) => {
    if (
      !v ||
      typeof v.name !== "string" ||
      typeof v.url !== "string" ||
      v.token !== undefined
    )
      throw new Error(
        "MCP: use name/url and tokenEnv or tokenFile; mode must be direct or deferred.",
      );
    validateMcpConfigKeys(v, "operator");
    if (v.mode !== undefined && v.mode !== "direct" && v.mode !== "deferred")
      throw new Error(
        "MCP: use name/url and tokenEnv or tokenFile; mode must be direct or deferred.",
      );
    let alwaysLoad: string[] | undefined;
    if (v.alwaysLoad !== undefined) {
      if (!validToolNameList(v.alwaysLoad))
        throw new Error("Invalid MCP alwaysLoad.");
      alwaysLoad = v.alwaysLoad;
    }
    if (
      v.tokenEnv !== undefined &&
      (typeof v.tokenEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(v.tokenEnv))
    )
      throw new Error("Invalid MCP tokenEnv.");
    const tokenValue = v.tokenEnv
      ? operatorSecret(env, String(v.tokenEnv))
      : undefined;
    if (v.tokenEnv && !tokenValue)
      throw new Error(
        `Missing MCP token variable (${String(v.tokenEnv)}). Use the raw token without the Bearer prefix.`,
      );
    if (v.tokenFile !== undefined && typeof v.tokenFile !== "string")
      throw new Error("Invalid MCP tokenFile.");
    if (
      v.tokenHeader !== undefined &&
      (typeof v.tokenHeader !== "string" ||
        !/^[\w-]{1,64}$/.test(v.tokenHeader))
    )
      throw new Error("Invalid MCP tokenHeader.");
    if (
      v.userId !== undefined &&
      (typeof v.userId !== "string" || !validAggregatorUserId(v.userId))
    )
      throw new Error("Invalid MCP userId.");
    return {
      name: v.name,
      url: endpoint(v.url),
      // Omitted stays omitted: the catalog-size rule applies only to it.
      ...(v.mode === "direct" || v.mode === "deferred" ? { mode: v.mode } : {}),
      ...(tokenValue ? { token: tokenValue } : {}),
      ...(v.tokenFile ? { tokenFile: String(v.tokenFile) } : {}),
      ...(typeof v.tokenHeader === "string"
        ? { tokenHeader: v.tokenHeader }
        : {}),
      ...(typeof v.userId === "string" ? { userId: v.userId } : {}),
      ...(alwaysLoad ? { alwaysLoad } : {}),
      ...(v.allowedTools ? { allowedTools: v.allowedTools as string[] } : {}),
      ...(v.deniedTools ? { deniedTools: v.deniedTools as string[] } : {}),
    };
  });
}

export function readMcpConfig(
  env: Env,
  stored?: StoredAggregators,
): McpConfig[] {
  const explicitMcp = env.MCP_SERVERS_JSON?.trim();
  const rawMcp = env.MCP_CONFIG_FILE
    ? readFileSync(env.MCP_CONFIG_FILE, "utf8")
    : explicitMcp && explicitMcp !== "[]"
      ? explicitMcp
      : undefined;
  return rawMcp
    ? parseMcpList(json(rawMcp, "MCP"), env)
    : mcpServersFromAggregators(env, stored);
}

export function readConfig(
  env: Env = process.env,
  stored?: StoredAggregators,
  telegram?: StoredTelegram,
  options?: { gateway?: "telegram" | "whatsapp" },
) {
  // WhatsApp installs have no bot token. Callers that omit `gateway` keep the
  // Telegram requirements exactly as before.
  if (options?.gateway === "whatsapp") {
    return {
      token: "",
      users: [] as string[],
      chats: [] as string[],
      mcp: readMcpConfig(env, stored),
      dir: env.DATA_DIR ?? "data",
    };
  }
  // A placeholder left in the environment is not an override: the volume token stands.
  const fromEnv = secret(env, "TELEGRAM_BOT_TOKEN");
  const envToken =
    fromEnv && !/replace_with/i.test(fromEnv) ? fromEnv : undefined;
  if (envToken && !validTelegramToken(envToken))
    throw new Error("Configure TELEGRAM_BOT_TOKEN ou TELEGRAM_BOT_TOKEN_FILE.");
  const token = envToken || telegram?.token;
  const allowlist = (
    value: string | undefined,
    name: "TELEGRAM_ALLOWED_USERS" | "TELEGRAM_ALLOWED_CHATS",
    negative = false,
  ) => {
    const trimmed = value?.trim();
    if (!trimmed)
      throw new Error(
        `Configure ${name} (comma-separated numeric IDs; supergroups use negative IDs).`,
      );
    const rows = trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      !rows.length ||
      rows.some(
        (s) =>
          !(negative ? /^-?[1-9]\d*$/ : /^[1-9]\d*$/).test(s) ||
          !Number.isSafeInteger(Number(s)),
      )
    )
      throw new Error(
        `${name} is invalid: use comma-separated numeric IDs${
          negative ? " (supergrupos nativos com ID negativo)" : ""
        }.`,
      );
    return [...new Set(rows)];
  };
  if (!token) throw new SetupRequiredError("Telegram token");
  if (!validTelegramToken(token))
    throw new Error("Configure TELEGRAM_BOT_TOKEN ou TELEGRAM_BOT_TOKEN_FILE.");
  const usersSource =
    env.TELEGRAM_ALLOWED_USERS?.trim() || telegram?.users?.join(",");
  if (!usersSource) throw new SetupRequiredError("allowed Telegram users");
  const users = allowlist(usersSource, "TELEGRAM_ALLOWED_USERS");
  const chatsRaw = env.TELEGRAM_ALLOWED_CHATS?.trim();
  const chats = chatsRaw
    ? allowlist(env.TELEGRAM_ALLOWED_CHATS, "TELEGRAM_ALLOWED_CHATS", true)
    : [...users];
  const mcp = readMcpConfig(env, stored);
  return {
    token,
    users,
    chats,
    mcp,
    dir: env.DATA_DIR ?? "data",
  };
}
/** When TELEGRAM_ALLOWED_CHATS lists the bot id instead of the human chat id (typical DM mistake). */
export function telegramAllowlistMisconfiguration(
  botId: number,
  config: { users: string[]; chats: string[] },
) {
  const bot = String(botId);
  if (!config.chats.includes(bot)) return;
  const userHint = config.users.length
    ? " Omit TELEGRAM_ALLOWED_CHATS (it defaults to ALLOWED_USERS) or use the user ID, not the bot ID."
    : " In a private DM, the chat ID is the user ID, not the bot ID.";
  return `TELEGRAM_ALLOWED_CHATS contains ${bot}, which is the bot ID, not the chat ID.${userHint}`;
}
/** Fixed id of the single OpenAI-compatible provider described by LLM_* env vars. */
export const LLM_PROVIDER_ID = "llm";
/** GET /models carries no metadata, so discovered models start at conservative limits. */
const DISCOVERED_CONTEXT_WINDOW = 32768;
const DISCOVERED_MAX_TOKENS = 4096;
interface LlmModel {
  id: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  /**
   * The row included the reasoning field (`false`, `true`, or a level list).
   * A probe must not replace that choice.
   */
  reasoningDeclared?: boolean;
  /** Present when `LLM_MODELS` pins an explicit level list instead of `true`/`false`. */
  thinkingLevelMap?: ThinkingLevelMap;
}
const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
/**
 * `true` keeps the standard levels (no map), a `+` separated list pins exactly the
 * levels the upstream model accepts — DeepSeek, for example, rejects `minimal` and
 * `medium` and supports `max`. Levels outside the list are mapped to `null`, which is
 * how pi-ai hides an unsupported level.
 */
function parseThinkingLevels(
  id: string,
  value: string,
): ThinkingLevelMap | undefined {
  if (value === "true") return undefined;
  const levels = value
    .split("+")
    .map((level) => level.trim())
    .filter(Boolean);
  if (
    !levels.length ||
    levels.some(
      (level) => !MODEL_THINKING_LEVELS.includes(level as ModelThinkingLevel),
    )
  )
    throw new Error(
      `Invalid LLM_MODELS for ${id}: reasoning accepts false, true, or levels separated by + (${MODEL_THINKING_LEVELS.join("+")}).`,
    );
  const allowed = new Set(levels);
  return Object.fromEntries(
    MODEL_THINKING_LEVELS.map((level) => [
      level,
      allowed.has(level) ? level : null,
    ]),
  ) as ThinkingLevelMap;
}
/**
 * `id` or `id|contextWindow|maxTokens|reasoning`. Discovery cannot see whether a
 * model reasons, so reasoning/thinking stays off unless it is declared here.
 * Ollama is the exception: an undeclared model is probed once, and a thinking
 * model gains the levels Ollama advertises. An explicit reasoning field wins.
 */
export function parseLlmModels(
  value: string | undefined,
): LlmModel[] | undefined {
  const rows = (value ?? "")
    .split(",")
    .map((row) => row.trim())
    .filter(Boolean);
  if (!rows.length) return undefined;
  const models = rows.map((row) => {
    const parts = row.split("|").map((part) => part.trim());
    const id = parts[0];
    if (!id || id.length > 200 || ![1, 4].includes(parts.length))
      throw new Error(
        "Invalid LLM_MODELS: use id or id|contextWindow|maxTokens|reasoning.",
      );
    if (parts.length === 1)
      return {
        id,
        contextWindow: DISCOVERED_CONTEXT_WINDOW,
        maxTokens: DISCOVERED_MAX_TOKENS,
        reasoning: false,
      };
    const contextWindow = Number(parts[1]);
    const maxTokens = Number(parts[2]);
    if (
      !Number.isSafeInteger(contextWindow) ||
      contextWindow < 32768 ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens <= 0 ||
      maxTokens >= contextWindow
    )
      throw new Error(
        "Invalid LLM_MODELS: requires contextWindow >= 32768 and 0 < maxTokens < contextWindow.",
      );
    if (parts[3] === "false")
      return {
        id,
        contextWindow,
        maxTokens,
        reasoning: false,
        reasoningDeclared: true,
      };
    const thinkingLevelMap = parseThinkingLevels(id, parts[3]);
    return {
      id,
      contextWindow,
      maxTokens,
      reasoning: true,
      reasoningDeclared: true,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    };
  });
  return [...new Map(models.map((model) => [model.id, model])).values()];
}
async function requestModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
) {
  try {
    return await fetchImpl(`${baseUrl}/models`, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(
      error instanceof Error && error.name === "TimeoutError"
        ? "LLM endpoint did not respond within 10 seconds"
        : "LLM endpoint unreachable",
    );
  }
}
/** OpenAI-compatible model listing. Never echoed back as an error message. */
export async function discoverLlmModels(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LlmModel[]> {
  const response = await requestModels(baseUrl, apiKey, fetchImpl);
  // 401/403 point at the key; 404 usually means a missing version segment.
  if (!response.ok)
    throw new Error(`endpoint LLM respondeu HTTP ${response.status}`);
  const payload: unknown = await response.json();
  const rows = Array.isArray(payload)
    ? payload
    : (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) throw new Error("invalid catalog");
  const ids = rows
    .map((row) =>
      row &&
      typeof row === "object" &&
      typeof (row as { id?: unknown }).id === "string"
        ? (row as { id: string }).id.trim()
        : "",
    )
    .filter((id) => !!id && id.length <= 200);
  return [...new Set(ids)].map((id) => ({
    id,
    contextWindow: DISCOVERED_CONTEXT_WINDOW,
    maxTokens: DISCOVERED_MAX_TOKENS,
    reasoning: false,
  }));
}

/**
 * No catalog id marks Ollama. The base URL does: Ollama Cloud (`ollama.com`),
 * a local daemon (port 11434), or the native `/api` root. Anything else stays
 * on today's compat behavior.
 */
export function isOllamaEndpoint(baseUrl: string) {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === "ollama.com" || host.endsWith(".ollama.com")) return true;
  if (url.port === "11434") return true;
  return url.pathname.split("/").some((part) => part.toLowerCase() === "api");
}

/** Native show endpoint beside an OpenAI-compatible `/v1` root. */
function ollamaShowUrl(baseUrl: string) {
  const url = new URL(baseUrl);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.at(-1)?.toLowerCase() === "v1") parts.pop();
  if (parts.at(-1)?.toLowerCase() === "api") parts.pop();
  url.pathname = `/${[...parts, "api", "show"].join("/")}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

const OLLAMA_PROBE_MS = 2_000;
const OLLAMA_NAMED_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
/** `null` is a confirmed model with no thinking. Failures are not stored. */
const ollamaCapabilityCache = new Map<string, ThinkingLevelMap | null>();

/**
 * Levels pi can show, with `off` wired to the value Ollama actually honors.
 * Boolean thinking models have no names; OpenAI-compat maps low/medium/high
 * to on and `none` to off. Named `thinking.values` are used as-is.
 */
function ollamaThinkingMap(levels: readonly string[]): ThinkingLevelMap {
  const allowed = new Set(levels);
  return {
    off: "none",
    minimal: allowed.has("minimal") ? "minimal" : null,
    low: allowed.has("low") ? "low" : null,
    medium: allowed.has("medium") ? "medium" : null,
    high: allowed.has("high") ? "high" : null,
    xhigh: allowed.has("xhigh") ? "xhigh" : null,
    max: allowed.has("max") ? "max" : null,
  };
}

/** `undefined` means the body was not a show document. `null` means no thinking. */
function levelsFromShow(payload: unknown): ThinkingLevelMap | null | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return undefined;
  const record = payload as { capabilities?: unknown; thinking?: unknown };
  const capabilities = Array.isArray(record.capabilities)
    ? record.capabilities.filter(
        (item): item is string => typeof item === "string",
      )
    : [];
  const thinking =
    record.thinking &&
    typeof record.thinking === "object" &&
    !Array.isArray(record.thinking)
      ? (record.thinking as { values?: unknown }).values
      : undefined;
  const values = Array.isArray(thinking) ? thinking : undefined;
  const named = (values ?? []).filter(
    (value): value is (typeof OLLAMA_NAMED_LEVELS)[number] =>
      typeof value === "string" &&
      (OLLAMA_NAMED_LEVELS as readonly string[]).includes(value),
  );
  // `values: [false]` is how Ollama says the model cannot think.
  if (
    values !== undefined &&
    values.length > 0 &&
    values.every((value) => value === false)
  )
    return null;
  const thinks =
    capabilities.some((item) => item.toLowerCase() === "thinking") ||
    named.length > 0 ||
    (values ?? []).some((value) => value === true);
  if (!thinks) return null;
  return ollamaThinkingMap(
    named.length > 0 ? named : ["low", "medium", "high"],
  );
}

/**
 * pi-ai omits reasoning_effort when effort is off unless `thinkingLevelMap.off`
 * is a string, then sends that string. Ollama disables thinking only for `none`.
 * Explicit level sets stay; only the off wire value changes.
 */
function honorOllamaOff(model: LlmModel): LlmModel {
  if (!model.reasoning) return model;
  const current = model.thinkingLevelMap;
  if (!current) return { ...model, thinkingLevelMap: { off: "none" } };
  if (current.off !== "off") return model;
  return { ...model, thinkingLevelMap: { ...current, off: "none" } };
}

async function probeOllamaThinking(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  fetchImpl: typeof fetch,
): Promise<ThinkingLevelMap | undefined> {
  const key = JSON.stringify([ollamaShowUrl(baseUrl), modelId]);
  if (ollamaCapabilityCache.has(key))
    return ollamaCapabilityCache.get(key) ?? undefined;
  try {
    const response = await fetchImpl(ollamaShowUrl(baseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: modelId }),
      signal: AbortSignal.timeout(OLLAMA_PROBE_MS),
    });
    if (!response.ok) return undefined;
    const parsed = levelsFromShow(await response.json());
    if (parsed === undefined) return undefined;
    ollamaCapabilityCache.set(key, parsed);
    return parsed ?? undefined;
  } catch {
    // Timeout, network, or a body that is not JSON. Keep the declared catalog.
    return undefined;
  }
}

async function applyOllamaThinking(
  baseUrl: string,
  apiKey: string,
  catalog: LlmModel[],
  fetchImpl: typeof fetch,
) {
  if (!isOllamaEndpoint(baseUrl)) return catalog;
  return Promise.all(
    catalog.map(async (model) => {
      if (model.reasoningDeclared) return honorOllamaOff(model);
      const found = await probeOllamaThinking(
        baseUrl,
        apiKey,
        model.id,
        fetchImpl,
      );
      if (!found) return model;
      return { ...model, reasoning: true, thinkingLevelMap: found };
    }),
  );
}

/** Friendly names for endpoints we can identify. Anything else falls back to its host. */
const KNOWN_ENDPOINTS: Record<string, string> = {
  "api.deepseek.com": "DeepSeek",
  "api.openai.com": "OpenAI",
  "api.anthropic.com": "Anthropic",
  "api.x.ai": "xAI",
  "openrouter.ai": "OpenRouter",
  "api.mistral.ai": "Mistral",
  "api.groq.com": "Groq",
  "api.together.xyz": "Together",
  "api.cerebras.ai": "Cerebras",
  "generativelanguage.googleapis.com": "Google",
};
/** The provider id is always `llm`; this is only the name shown in menus. */
export function providerNameFromEndpoint(baseUrl: string) {
  const host = new URL(baseUrl).hostname.toLowerCase();
  if (["127.0.0.1", "localhost", "[::1]"].includes(host)) return "Local";
  if (KNOWN_ENDPOINTS[host]) return KNOWN_ENDPOINTS[host];
  const label = host
    .split(".")
    .find(
      (part) =>
        ![
          "api",
          "www",
          "gw",
          "gateway",
          "llm",
          "v1",
          "com",
          "net",
          "org",
          "io",
          "ai",
        ].includes(part),
    );
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : host;
}
/**
 * What the chat model accepts. The catalog cannot tell vision apart, so it is declared:
 * LLM_INPUT=text makes a text-only model honest instead of letting the provider replace
 * an image with a text marker.
 */
function declaredInput(env: Env) {
  const raw = env.LLM_INPUT?.trim().toLowerCase();
  if (!raw) return ["text" as const, "image" as const];
  const images = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part === "image");
  return ["text" as const, ...images.map(() => "image" as const)];
}
/**
 * No usable provider: the bot waits for `npm run setup` instead of exiting, so the
 * container keeps the terminal needed to fix it.
 */
export class SetupRequiredError extends Error {
  constructor(missing = "provider, API key") {
    super(
      missing === "ChatGPT sign-in"
        ? `Initial setup is missing (${missing}). Run \`npm run login\` in the container terminal.`
        : `Initial setup is missing (${missing}). Run \`npm run setup\` in the container terminal.`,
    );
  }
}

/**
 * Registers the generic OpenAI-compatible `llm` provider from env/setup API keys.
 * ChatGPT subscription OAuth uses pi-ai providers `openai` / `openai-codex` via
 * `bootstrapModels` and `npm run login`.
 */
async function registerLlmApiKeyProvider(
  models: MutableModels,
  env: Env,
  deps: {
    fetch?: typeof fetch;
    stored?: StoredSetup;
  },
) {
  // Compat reserve only. A complete official CLI setup never reaches this function,
  // so leftover LLM_* cannot put the bot back on the generic `llm` provider.
  // Inside this reserve, env still wins over a stored compat endpoint.
  const rawBase =
    env.LLM_BASE_URL?.trim() || deps.stored?.record?.baseUrl?.trim();
  const key = operatorSecret(env, "LLM_API_KEY") || deps.stored?.apiKey;
  // Half a configuration is still "not configured": waiting is recoverable, exiting
  // leaves a container that the platform restarts forever.
  if (!rawBase && !key) throw new SetupRequiredError();
  if (!rawBase) throw new SetupRequiredError("provider endpoint");
  if (!key) throw new SetupRequiredError("API key");
  await registerCompatProvider(models, env, deps.fetch ?? fetch, {
    id: LLM_PROVIDER_ID,
    baseUrl: endpoint(rawBase),
    key,
    models: env.LLM_MODELS,
  });
}

/** One OpenAI-compatible provider: the `llm` reserve or an extra `llm:<label>` account. */
async function registerCompatProvider(
  models: MutableModels,
  env: Env,
  fetchImpl: typeof fetch,
  compat: {
    id: string;
    baseUrl: string;
    key: string;
    models: string | undefined;
    label?: string;
  },
) {
  const { id, baseUrl, key } = compat;
  // An extra account names itself in errors; the reserve keeps its env var names.
  const where = compat.label ? `MODEL_ACCOUNTS ${id}` : "LLM_BASE_URL";
  const declare = compat.label ? `models for ${id}` : "LLM_MODELS";
  let catalog = parseLlmModels(compat.models);
  if (!catalog) {
    try {
      catalog = await discoverLlmModels(baseUrl, key, fetchImpl);
    } catch (error) {
      const reason = error instanceof Error ? ` (${error.message})` : "";
      throw new Error(
        `Model catalog unavailable at ${where}${reason}; set ${declare} explicitly.`,
      );
    }
    // Discovery reports ids only, so every model would claim no reasoning and offer
    // "off" alone. Curated rows restore limits and levels for the ids we know;
    // anything else keeps the conservative defaults.
    const known = knownModelRows(baseUrl);
    if (Object.keys(known).length)
      catalog =
        parseLlmModels(
          catalog
            .map(
              (model) => known[model.id.replace(/^models\//, "")] ?? model.id,
            )
            .join(","),
        ) ?? catalog;
  }
  if (!catalog.length)
    throw new Error(`No models available. Check ${where} or set ${declare}.`);
  catalog = await applyOllamaThinking(baseUrl, key, catalog, fetchImpl);
  const name = providerNameFromEndpoint(baseUrl);
  models.setProvider(
    createProvider({
      id,
      name: compat.label ? `${name} · ${compat.label}` : name,
      baseUrl,
      models: catalog.map((model) => ({
        id: model.id,
        name: model.id,
        api: "openai-completions" as const,
        provider: id,
        baseUrl,
        // The declared input is what the provider uses to decide whether an image
        // part is sent or replaced by a text marker; LLM_INPUT declares it.
        input: declaredInput(env),
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(model.thinkingLevelMap
          ? { thinkingLevelMap: model.thinkingLevelMap }
          : {}),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
      auth: {
        apiKey: {
          name: "API key",
          resolve: async () => ({
            auth: { apiKey: key, baseUrl },
            source: "Environment API key",
          }),
        },
      },
      api: openAICompletionsApi(),
    }),
  );
}

function usableCredential(credential: Credential | undefined) {
  if (!credential) return false;
  if (credential.type === "oauth") return Boolean(credential.access);
  return Boolean(credential.key);
}

async function readCredential(
  credentials: CredentialStore,
  providerId: string,
) {
  try {
    return await credentials.read(canonicalProviderId(providerId));
  } catch {
    return undefined;
  }
}

/**
 * A complete official CLI setup (native key, or ChatGPT/Codex record) wins over
 * leftover LLM_BASE_URL / LLM_API_KEY. A compat record, or a legacy `llm` key
 * whose model is not in the native catalog, does not.
 */
async function officialVolumeWins(
  credentials: CredentialStore,
  stored: StoredSetup | undefined,
) {
  const record = stored?.record;
  if (
    record &&
    (record.authMode === "chatgpt" || record.providerId === "openai-codex")
  )
    return true;
  if (record && isApiKeyProviderId(record.providerId)) {
    return usableCredential(
      await readCredential(credentials, record.providerId),
    );
  }
  if (record) return false;
  try {
    const listed = await credentials.list();
    return listed.some(
      (row) =>
        isOfficialProviderId(row.providerId) &&
        (row.type === "api_key" || row.type === "oauth"),
    );
  } catch {
    return false;
  }
}

async function storedOfficialReady(
  models: MutableModels,
  credentials: CredentialStore,
  stored: StoredSetup | undefined,
) {
  const candidates: string[] = [];
  const record = stored?.record;
  if (record?.providerId && isOfficialProviderId(record.providerId))
    candidates.push(canonicalProviderId(record.providerId));
  try {
    for (const row of await credentials.list()) {
      if (isOfficialProviderId(row.providerId)) candidates.push(row.providerId);
    }
  } catch {
    /* An unreadable store is "not configured", not a crash. */
  }
  for (const id of [...new Set(candidates)]) {
    if (!usableCredential(await readCredential(credentials, id))) continue;
    try {
      if (await models.checkAuth(id)) return true;
    } catch {
      /* Provider missing or store closed — try the next credential. */
    }
  }
  return false;
}

/** Catalog of official providers, with no compat `llm` registration and no startup throw. */
export function officialModels(credentials?: CredentialStore): MutableModels {
  const models = createModels(credentials ? { credentials } : {});
  registerOfficialProviders(models);
  return models;
}

/**
 * Extra accounts from `MODEL_ACCOUNTS`, each its own provider id. Registered
 * after the existing providers, so the first provider (the default) is
 * unchanged. A keyless or unreachable extra account is skipped, not fatal.
 */
async function registerProviderAccounts(
  models: MutableModels,
  env: Env,
  credentials: CredentialStore | undefined,
  deps: { fetch?: typeof fetch },
) {
  for (const account of parseProviderAccounts(env.MODEL_ACCOUNTS)) {
    if (!account.active) continue;
    const ref = account.credential;
    const readKey = (stored: Credential | undefined) =>
      "env" in ref
        ? operatorSecret(env, ref.env)
        : stored?.type === "api_key"
          ? stored.key?.trim() || undefined
          : undefined;
    if (account.provider !== LLM_PROVIDER_ID) {
      models.setProvider(
        accountProvider(
          accountBaseProvider(account.provider)!,
          account,
          readKey,
        ),
      );
      continue;
    }
    try {
      const stored =
        "store" in ref && credentials
          ? await readCredential(credentials, account.id)
          : undefined;
      const key = readKey(stored);
      if (!key) {
        console.warn(
          `Model account ${account.id}: no credential found; not offered.`,
        );
        continue;
      }
      await registerCompatProvider(models, env, deps.fetch ?? fetch, {
        id: account.id,
        baseUrl: endpoint(account.baseUrl!),
        key,
        models: account.models,
        label: account.label,
      });
    } catch (error) {
      console.warn(
        `Model account ${account.id} unavailable: ${startupErrorMessage(error)}`,
      );
    }
  }
}

/**
 * Runtime registry. With a credential store, every built-in pi-ai provider is
 * registered (ChatGPT/Codex OAuth included). The generic `llm` provider is
 * registered only as a compat reserve, and never when an official CLI setup
 * is already complete. Extra accounts from `MODEL_ACCOUNTS` come last.
 */
export async function bootstrapModels(
  credentials: CredentialStore | undefined,
  env: Env = process.env,
  deps: {
    fetch?: typeof fetch;
    stored?: StoredSetup;
  } = {},
): Promise<MutableModels> {
  const models = await bootstrapBaseModels(credentials, env, deps);
  await registerProviderAccounts(models, env, credentials, deps);
  return models;
}

async function bootstrapBaseModels(
  credentials: CredentialStore | undefined,
  env: Env,
  deps: {
    fetch?: typeof fetch;
    stored?: StoredSetup;
  },
): Promise<MutableModels> {
  const models = createModels(credentials ? { credentials } : {});
  if (credentials) registerOfficialProviders(models);

  const official =
    !!credentials && (await officialVolumeWins(credentials, deps.stored));

  let llmRegistered = false;
  if (!official) {
    try {
      await registerLlmApiKeyProvider(models, env, deps);
      llmRegistered = true;
    } catch (error) {
      if (!(error instanceof SetupRequiredError)) throw error;
      if (!credentials) throw error;
    }
  }

  if (llmRegistered) return models;

  if (
    credentials &&
    (await storedOfficialReady(models, credentials, deps.stored))
  )
    return models;

  const record = deps.stored?.record;
  const wantsSubscription =
    chatgptAuthMode(env) ||
    record?.authMode === "chatgpt" ||
    record?.providerId === "openai-codex" ||
    subscriptionSetupPending(
      record?.authMode === "chatgpt" || record?.providerId === "openai-codex"
        ? record
        : undefined,
    );
  if (credentials && wantsSubscription) {
    if (await anySubscriptionAuthenticated(models)) return models;
    throw new SetupRequiredError("ChatGPT sign-in");
  }
  if (credentials && (await anySubscriptionAuthenticated(models)))
    return models;

  throw new SetupRequiredError();
}

/**
 * Provider/model the stored volume selected. Compat records stay unset here so
 * the `llm` default row written by the wizard remains the source.
 */
export async function preferredVolumeSelection(
  models: MutableModels,
  credentials: CredentialStore,
  stored: StoredSetup | undefined,
): Promise<{ provider: string; modelId: string; effort?: string } | undefined> {
  const record = stored?.record;
  if (
    record?.modelId &&
    record.providerId &&
    models.getProvider(canonicalProviderId(record.providerId))
  ) {
    const provider = canonicalProviderId(record.providerId);
    const subscription =
      record.authMode === "chatgpt" || record.providerId === "openai-codex";
    if (
      subscription ||
      usableCredential(await readCredential(credentials, provider))
    ) {
      const bare = record.modelId.replace(/^models\//, "");
      const model =
        models.getModel(provider, record.modelId) ??
        models.getModel(provider, bare);
      if (model || subscription)
        return {
          provider,
          modelId: model?.id ?? bare,
          ...(record.effort ? { effort: record.effort } : {}),
        };
    }
  }
  if (record) return undefined;
  let listed: readonly { providerId: string; type: "api_key" | "oauth" }[] = [];
  try {
    listed = await credentials.list();
  } catch {
    return undefined;
  }
  for (const row of listed) {
    if (!isOfficialProviderId(row.providerId)) continue;
    if (!usableCredential(await readCredential(credentials, row.providerId)))
      continue;
    try {
      if (!(await models.checkAuth(row.providerId))) continue;
    } catch {
      continue;
    }
    const model = models
      .getModels(row.providerId)
      .find(
        (item) =>
          !/(tts|whisper|transcri|embedding|embed-|imagen|veo|dall-e|moderation|realtime)/i.test(
            item.id,
          ),
      );
    if (model) return { provider: row.providerId, modelId: model.id };
  }
  return undefined;
}

/** Test and setup-script entry: compat API-key provider only (no volume credentials). */
export async function environmentModels(
  env: Env = process.env,
  deps: {
    fetch?: typeof fetch;
    stored?: StoredSetup;
  } = {},
): Promise<MutableModels> {
  return bootstrapModels(undefined, env, deps);
}

const startupSecret =
  /(?:Bearer\s+\S+|sk-[\w-]{12,}|\d{6,}:[A-Za-z0-9_-]{20,})/i;
/** Operator-safe startup errors only; never echo transport bodies or secrets. */
export function startupErrorMessage(error: unknown) {
  const fallback =
    "Startup failed. Check configuration, the volume, and connectivity. Private details were omitted.";
  if (!(error instanceof Error)) return fallback;
  const message = error.message.trim();
  if (!message || message.length > 320 || startupSecret.test(message))
    return fallback;
  return message;
}

const SECRET_LABELS = new Set(["api_key", "oauth", "bearer", "chatgpt"]);

function walkSecrets(value: unknown, into: string[]) {
  if (typeof value === "string") {
    if (value.length >= 8 && !SECRET_LABELS.has(value)) into.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkSecrets(item, into);
    return;
  }
  if (value && typeof value === "object")
    for (const item of Object.values(value)) walkSecrets(item, into);
}

/** Strings stored in `credentials`, including keys refreshed after startup. */
function credentialSecretValues(rows: readonly string[]) {
  const found: string[] = [];
  for (const row of rows) {
    let parsed: unknown = row;
    try {
      parsed = JSON.parse(row);
    } catch {
      parsed = row;
    }
    walkSecrets(parsed, found);
  }
  return found;
}

function redactionVariants(value: string) {
  return [
    value,
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;"),
    encodeURIComponent(value),
  ];
}

/**
 * Tokens that are not in the configured secret list. `secretRedactor` applies this
 * after the known values: Bearer tokens, `sk-` keys, bot-token shapes, and labeled secrets.
 */
export function redactSecretPatterns(text: string) {
  return text
    .replace(/Bearer\s+\S+/gi, "[REDACTED]")
    .replace(/\bsk-[\w-]{8,}/gi, "[REDACTED]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]")
    .replace(
      /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|authorization|token)\s*[=:]\s*\S+/gi,
      "[REDACTED]",
    );
}

/**
 * Values stay in memory; error and Telegram output must not echo configured credentials.
 * `changeToken` (Store.changeToken) lets the credential list be reused until
 * the store changes; without one, or while it returns undefined, every call
 * reads `credentials` again.
 */
export function secretRedactor(
  env: Env = process.env,
  mcp: McpConfig[] = [],
  credentials?: () => readonly string[],
  changeToken?: () => string | undefined,
) {
  const names = new Set(
    Object.keys(env)
      .filter((name) =>
        /(?:TOKEN|SECRET|PASSWORD|API_KEY)(?:_FILE)?$/.test(name),
      )
      .map((name) => name.replace(/_FILE$/, "")),
  );
  const values: (string | undefined)[] = [];
  for (const name of names) {
    try {
      values.push(secret(env, name));
    } catch {
      /* Unreadable *_FILE secret: nothing to redact. */
    }
  }
  // Account secrets may use any env name; an unreadable file is just not configured.
  for (const name of accountCredentialEnvNames(env.MODEL_ACCOUNTS)) {
    if (names.has(name)) continue;
    try {
      values.push(secret(env, name));
    } catch {
      /* Nothing to redact: the account cannot read it either. */
    }
  }
  for (const server of mcp) {
    if (server.token) values.push(server.token);
    if (server.tokenFile)
      values.push(readFileSync(server.tokenFile, "utf8").trim());
  }
  const known = [
    ...new Set(
      values
        .filter((v): v is string => !!v && v.length >= 6)
        .flatMap(redactionVariants),
    ),
  ].sort((a, b) => b.length - a.length);
  let cached: { token: string; all: string[] } | undefined;
  const secrets = () => {
    const token = changeToken?.();
    if (token !== undefined && cached?.token === token) return cached.all;
    const live = credentials ? credentialSecretValues(credentials()) : [];
    const all = live.length
      ? [
          ...new Set([
            ...known,
            ...live.filter((v) => v.length >= 8).flatMap(redactionVariants),
          ]),
        ].sort((a, b) => b.length - a.length)
      : known;
    cached = token === undefined ? undefined : { token, all };
    return all;
  };
  return (text: string) => {
    const all = secrets();
    return redactSecretPatterns(
      all.reduce((safe, value) => safe.split(value).join("[REDACTED]"), text),
    );
  };
}
