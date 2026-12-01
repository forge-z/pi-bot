import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { MutableModels, Provider } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";

/**
 * Official pi-ai providers (package 1.6.0 `builtinProviders()`), keyed by the
 * library's own id. The generic `llm` client is not one of them.
 */
let cached: Provider[] | undefined;
function officialProviders(): Provider[] {
  cached ??= builtinProviders();
  return cached;
}

/** Wizard ids that used to mean a native host behind the compat `llm` client. */
const LEGACY_ALIASES: Record<string, string> = {
  gemini: "google",
  "opencode-zen": "opencode",
};

/**
 * Separates a provider from an extra account: `openai:trabalho`. Provider ids,
 * model ids after `/`, and the `llm-vision`/`llm-audio` credential rows never
 * contain it, so the suffix cannot collide with them.
 */
export const ACCOUNT_SEPARATOR = ":";

/**
 * Resolves legacy aliases on the provider part only. An account suffix survives,
 * so two accounts of one provider never collapse into the same id.
 */
export function canonicalProviderId(id: string) {
  const value = id.trim().toLowerCase();
  const at = value.indexOf(ACCOUNT_SEPARATOR);
  const provider = at === -1 ? value : value.slice(0, at);
  const canonical = LEGACY_ALIASES[provider] ?? provider;
  return at === -1 ? canonical : `${canonical}${value.slice(at)}`;
}

/** The pi-ai (or `llm`) provider behind an instance id; a plain id is its own provider. */
export function providerOfInstance(id: string) {
  const canonical = canonicalProviderId(id);
  const at = canonical.indexOf(ACCOUNT_SEPARATOR);
  return at === -1 ? canonical : canonical.slice(0, at);
}

export function isOfficialProviderId(id: string) {
  const canonical = canonicalProviderId(id);
  return officialProviders().some((provider) => provider.id === canonical);
}

export function officialProvider(id: string) {
  const canonical = canonicalProviderId(id);
  return officialProviders().find((provider) => provider.id === canonical);
}

/** API-key auth, as opposed to oauth-only ids such as `openai-codex`. */
export function isApiKeyProviderId(id: string) {
  return Boolean(officialProvider(id)?.auth.apiKey);
}

/**
 * Anthropic stays on the API-key route. pi-ai also ships Claude Pro/Max OAuth;
 * this bot does not collect that login (ChatGPT/Codex OAuth is unchanged).
 */
function anthropicApiKeyProvider(): Provider {
  const anthropic = anthropicProvider();
  const apiKey = anthropic.auth.apiKey;
  if (!apiKey) return anthropic;
  return {
    ...anthropic,
    auth: {
      apiKey: {
        ...apiKey,
        resolve: async ({ ctx, credential, signal }) => {
          const key = credential?.key ?? (await ctx.env("ANTHROPIC_API_KEY"));
          signal.throwIfAborted();
          if (!key || key.includes("sk-ant-oat")) return undefined;
          return apiKey.resolve({
            ctx: {
              env: async (name: string) =>
                name === "ANTHROPIC_API_KEY" ? key : undefined,
              fileExists: async () => false,
            },
            credential: credential ? { type: "api_key", key } : undefined,
            signal,
          });
        },
      },
    },
  };
}

/** The provider object the runtime registers for an official id. */
function runtimeProvider(provider: Provider) {
  return provider.id === "anthropic" ? anthropicApiKeyProvider() : provider;
}

/** Registers every built-in pi-ai provider. Anthropic OAuth is left off. */
export function registerOfficialProviders(models: MutableModels) {
  for (const provider of officialProviders()) {
    models.setProvider(runtimeProvider(provider));
  }
}

/**
 * Official providers that can carry extra accounts: the ones the setup wizard
 * offers with a single API key. One secret is one account.
 */
export function accountBaseProvider(id: string) {
  const canonical = canonicalProviderId(id);
  if (
    !setupChoices().some(
      (choice) => choice.kind === "native" && choice.id === canonical,
    )
  )
    return undefined;
  const provider = officialProvider(canonical);
  return provider ? runtimeProvider(provider) : undefined;
}

/** Runtime registration includes the entire built-in catalog. Check which
 * providers actually have auth configured, without refreshing credentials. */
export async function configuredModelProviderIds(models: MutableModels) {
  const ids = await Promise.all(
    models.getProviders().map(async ({ id }) => {
      try {
        return (await models.checkAuth(id)) ? id : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return ids.filter((id) => id !== undefined);
}

/**
 * One `prompt({ type: "secret" })` and a real endpoint: the setup wizard can
 * store `{ type: "api_key", key }` and the catalog is usable. Providers whose
 * login asks for more than the key (Bedrock, Vertex, Azure, Cloudflare) stay
 * registered for the runtime but are not offered as a key prompt.
 */
function singleSecretApiKey(provider: Provider) {
  const login = provider.auth.apiKey?.login;
  if (!login) return false;
  const source = login.toString();
  const prompts = source.match(/prompt\(/g)?.length ?? 0;
  if (
    prompts !== 1 ||
    !source.includes('type: "secret"') ||
    source.includes("select")
  )
    return false;
  const models = provider.getModels();
  if (!models.length) return false;
  if (provider.baseUrl) return true;
  return models.some((model) => Boolean(model.baseUrl));
}

interface SetupChoice {
  id: string;
  name: string;
  kind: "native" | "compat";
  hint: string;
  baseUrl?: string;
}

const COMPAT_CHOICE: SetupChoice = {
  id: "custom",
  name: "Other (OpenAI-compatible)",
  kind: "compat",
  hint: "optional reserve: a proxy or a host with no native provider",
};

let choices: SetupChoice[] | undefined;
/** Native API-key providers in menu order, plus the compat reserve at the end. */
export function setupChoices(): SetupChoice[] {
  if (choices) return choices;
  const native = officialProviders()
    .filter(singleSecretApiKey)
    .map((provider): SetupChoice => ({
      id: provider.id,
      name: provider.name,
      kind: "native",
      hint: "official catalog",
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "pt"));
  choices = [...native, COMPAT_CHOICE];
  return choices;
}

export function resolveSetupChoice(answer: string): SetupChoice | undefined {
  const raw = answer.trim();
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return { ...COMPAT_CHOICE, baseUrl: raw };
  const menu = setupChoices();
  const index = Number(raw);
  if (Number.isSafeInteger(index) && index >= 1 && index <= menu.length)
    return menu[index - 1];
  const id = canonicalProviderId(raw);
  return menu.find((choice) => choice.id === id);
}

export function findCatalogModel(
  providerId: string,
  modelId: string,
): Model<string> | undefined {
  const provider = officialProvider(providerId);
  if (!provider) return undefined;
  const bare = modelId.replace(/^models\//, "");
  return provider
    .getModels()
    .find((model) => model.id === modelId || model.id === bare);
}

/** Non-empty LLM_BASE_URL / LLM_API_KEY (or a key file). Placeholders do not count. */
export function compatEnvConfigured(env: Record<string, string | undefined>) {
  const set = (name: string) => {
    if (env[`${name}_FILE`]?.trim()) return true;
    const raw = env[name]?.trim();
    return Boolean(raw && !/^replace_with/i.test(raw));
  };
  return set("LLM_BASE_URL") || set("LLM_API_KEY");
}
