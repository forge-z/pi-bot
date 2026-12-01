import {
  createAssistantMessageEventStream,
  type Api,
  type ApiKeyCredential,
  type AssistantMessageEventStream,
  type AuthContext,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import {
  ACCOUNT_SEPARATOR,
  accountBaseProvider,
  canonicalProviderId,
} from "./native-providers.js";

/** Fixed id of the compat provider (mirrors `LLM_PROVIDER_ID`, kept here to avoid an import cycle). */
const LLM = "llm";

/**
 * Where an account's secret lives. Never the secret itself: an env var name
 * (`NAME` or `NAME_FILE`), or the credential store row keyed by the instance id.
 */
export type CredentialRef = { env: string } | { store: true };

/**
 * An extra account of a provider, declared in `MODEL_ACCOUNTS`. The account each
 * provider already has (LLM_* env, the stored setup, `<PROVIDER>_API_KEY`) is not
 * listed here and keeps its plain id.
 */
export interface ProviderAccount {
  /** Canonical provider: an official pi-ai id or `llm`. */
  provider: string;
  /** Display label, as written. */
  label: string;
  /** `provider:slug(label)`. Depends on nothing else, so it never shifts. */
  id: string;
  credential: CredentialRef;
  active: boolean;
  /** `llm` accounts only: OpenAI-compatible endpoint. */
  baseUrl?: string;
  /** `llm` accounts only: same syntax as `LLM_MODELS`. */
  models?: string;
}

const RESERVED_LABELS = new Set(["default"]);
const MAX_LABEL = 40;

function slug(label: string) {
  return label
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Stable instance id of an extra account. Only provider and label enter it, so
 * adding, removing or reordering other accounts never renames this one.
 */
export function accountInstanceId(provider: string, label: string) {
  const suffix = slug(label);
  if (!suffix || suffix.length > MAX_LABEL || RESERVED_LABELS.has(suffix))
    throw new Error(
      `MODEL_ACCOUNTS: label must have 1-${MAX_LABEL} letters or digits and cannot be "default" (the existing account keeps the plain provider id).`,
    );
  return `${canonicalProviderId(provider)}${ACCOUNT_SEPARATOR}${suffix}`;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const FIELDS = new Set([
  "provider",
  "label",
  "credential",
  "active",
  "baseUrl",
  "models",
]);

function credentialRef(value: unknown, where: string): CredentialRef {
  if (value === undefined || value === "store") return { store: true };
  if (typeof value === "string" && value.startsWith("env:")) {
    const name = value.slice(4);
    if (ENV_NAME.test(name)) return { env: name };
  }
  // The value is never echoed: it may be a pasted key.
  throw new Error(
    `MODEL_ACCOUNTS${where}: credential must be "env:NAME" or "store"; secrets are referenced, never written here.`,
  );
}

/**
 * `MODEL_ACCOUNTS`: JSON array of
 * `{ provider, label, credential?: "env:NAME" | "store", active?, baseUrl?, models? }`.
 * Error messages name fields and ids, never values.
 */
export function parseProviderAccounts(
  value: string | undefined,
): ProviderAccount[] {
  const raw = value?.trim();
  if (!raw) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error("MODEL_ACCOUNTS: invalid JSON (expected an array).");
  }
  if (!Array.isArray(rows))
    throw new Error("MODEL_ACCOUNTS: expected a JSON array.");
  const seen = new Set<string>();
  return rows.map((row, index) => {
    const where = `[${index}]`;
    if (!row || typeof row !== "object" || Array.isArray(row))
      throw new Error(`MODEL_ACCOUNTS${where}: expected an object.`);
    const fields = row as Record<string, unknown>;
    const unknown = Object.keys(fields).filter((key) => !FIELDS.has(key));
    if (unknown.length)
      throw new Error(
        `MODEL_ACCOUNTS${where}: unknown field(s) ${unknown.map((key) => key.slice(0, 40)).join(", ")}; allowed: ${[...FIELDS].join(", ")}.`,
      );
    if (typeof fields.provider !== "string")
      throw new Error(`MODEL_ACCOUNTS${where}: provider is required.`);
    const provider = canonicalProviderId(fields.provider);
    if (provider !== LLM && !accountBaseProvider(provider))
      throw new Error(
        `MODEL_ACCOUNTS${where}: provider must be llm or an official provider with a single API key.`,
      );
    if (typeof fields.label !== "string")
      throw new Error(`MODEL_ACCOUNTS${where}: label is required.`);
    const label = fields.label.trim();
    const id = accountInstanceId(provider, label);
    if (seen.has(id))
      throw new Error(
        `MODEL_ACCOUNTS${where}: two accounts resolve to ${id}; use distinct labels.`,
      );
    seen.add(id);
    if (fields.active !== undefined && typeof fields.active !== "boolean")
      throw new Error(`MODEL_ACCOUNTS${where}: active must be true or false.`);
    const credential = credentialRef(fields.credential, where);
    const account: ProviderAccount = {
      provider,
      label,
      id,
      credential,
      active: fields.active ?? true,
    };
    if (provider === LLM) {
      if (typeof fields.baseUrl !== "string" || !fields.baseUrl.trim())
        throw new Error(`MODEL_ACCOUNTS${where}: llm accounts need baseUrl.`);
      account.baseUrl = fields.baseUrl.trim();
      if (fields.models !== undefined) {
        if (typeof fields.models !== "string")
          throw new Error(
            `MODEL_ACCOUNTS${where}: models uses the LLM_MODELS syntax.`,
          );
        account.models = fields.models;
      }
    } else if (fields.baseUrl !== undefined || fields.models !== undefined)
      throw new Error(
        `MODEL_ACCOUNTS${where}: baseUrl and models apply to llm accounts only.`,
      );
    return account;
  });
}

/** Env var names that hold account secrets, for redaction. Never throws. */
export function accountCredentialEnvNames(value: string | undefined) {
  try {
    return parseProviderAccounts(value).flatMap((account) =>
      "env" in account.credential ? [account.credential.env] : [],
    );
  } catch {
    return [];
  }
}

/** No ambient env and no files: an account never borrows another account's key. */
const ISOLATED: AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

/**
 * Re-stamps every event of one response with the account id, in place, so the
 * transcript records which account answered.
 */
function stamp(source: AssistantMessageEventStream, id: string) {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        const message =
          "partial" in event
            ? event.partial
            : event.type === "done"
              ? event.message
              : event.error;
        message.provider = id;
        out.push(event);
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

/**
 * Registers an extra account as its own pi-ai provider. Models carry the
 * instance id (so `Models` routes auth and requests here); the base provider's
 * API still receives its real id, because pi-ai keys request quirks on it.
 *
 * History: this account's replies are handed back under the base id, so their
 * reasoning replays. Replies of the base's default account are relabeled, so
 * reasoning signed by another account is dropped instead of being replayed.
 */
export function accountProvider(
  base: Provider,
  account: { id: string; label: string },
  readKey: (stored: ApiKeyCredential | undefined) => string | undefined,
): Provider {
  const apiKey = base.auth.apiKey;
  if (!apiKey)
    throw new Error(`Provider ${base.id} has no API-key auth for accounts.`);
  const { id } = account;
  const foreign = `${base.id}~other-account`;
  let source: readonly Model<Api>[] | undefined;
  let mapped: Model<Api>[] = [];
  const toBase = <M extends Model<Api>>(model: M): M => ({
    ...model,
    provider: base.id,
  });
  const history = (messages: Message[]) =>
    messages.map((message) =>
      message.role !== "assistant"
        ? message
        : message.provider === id
          ? { ...message, provider: base.id }
          : message.provider === base.id
            ? { ...message, provider: foreign }
            : message,
    );
  return {
    id,
    name: `${base.name} · ${account.label}`,
    ...(base.baseUrl ? { baseUrl: base.baseUrl } : {}),
    ...(base.headers ? { headers: base.headers } : {}),
    auth: {
      apiKey: {
        name: `${apiKey.name} (${account.label})`,
        resolve: async ({ credential, signal }) => {
          let key: string | undefined;
          try {
            key = readKey(credential)?.trim() || undefined;
          } catch {
            // An unreadable source is "not configured", never a broken list.
            return undefined;
          }
          if (!key) return undefined;
          return apiKey.resolve({
            ctx: ISOLATED,
            credential: {
              type: "api_key",
              key,
              ...(credential?.env ? { env: credential.env } : {}),
            },
            signal,
          });
        },
      },
    },
    getModels() {
      const models = base.getModels();
      if (models !== source) {
        source = models;
        mapped = models.map((model) => ({ ...model, provider: id }));
      }
      return mapped;
    },
    ...(base.filterModels
      ? {
          filterModels: (models, credential) =>
            base.filterModels!(models, credential),
        }
      : {}),
    ...(base.refreshModels
      ? {
          refreshModels: (context) => base.refreshModels!(context),
          ...(base.refreshModelsAuth
            ? { refreshModelsAuth: base.refreshModelsAuth }
            : {}),
        }
      : {}),
    stream: (model, context, options) =>
      stamp(
        base.stream(
          toBase(model),
          { ...context, messages: history(context.messages) },
          options,
        ),
        id,
      ),
    streamSimple: (model, context, options) =>
      stamp(
        base.streamSimple(
          toBase(model),
          { ...context, messages: history(context.messages) },
          options,
        ),
        id,
      ),
    ...(base.fetchDeferred
      ? {
          fetchDeferred: (model, handle, options) =>
            stamp(base.fetchDeferred!(toBase(model), handle, options), id),
        }
      : {}),
    ...(base.cancelDeferred
      ? {
          cancelDeferred: (model, handle, options) =>
            base.cancelDeferred!(toBase(model), handle, options),
        }
      : {}),
  };
}
