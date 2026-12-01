import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import {
  LLM_PROVIDER_ID,
  environmentModels,
  secretRedactor,
} from "../src/config.js";
import {
  canonicalProviderId,
  configuredModelProviderIds,
  providerOfInstance,
} from "../src/native-providers.js";
import { resolveDurableTaskModel } from "../src/durable-tasks.js";
import {
  accountInstanceId,
  accountProvider,
  parseProviderAccounts,
} from "../src/provider-accounts.js";

// Synthetic values only. Built from parts on purpose: a literal in key shape trips
// the repo secret scanner (scripts/check-secrets.sh), and these are test strings.
const testValue = (name: string) => ["parte", name, "de", "teste"].join("-");
const MAIN_KEY = testValue("main");
const LOCAL_KEY = testValue("local");
const WORK_KEY = testValue("work");
const DEFAULT_OPENAI_KEY = testValue("default");

const baseEnv = {
  LLM_BASE_URL: "https://main.example.test/v1",
  LLM_API_KEY: MAIN_KEY,
  LLM_MODELS: "main-model|65536|4096|false",
};
const accounts = (rows: unknown[]) => JSON.stringify(rows);
const noFetch = (async () => {
  throw new Error("network is not allowed in this test");
}) as typeof fetch;

test("canonicalProviderId keeps the account suffix while resolving the real provider", () => {
  // Unchanged behavior for plain ids.
  assert.equal(canonicalProviderId("gemini"), "google");
  assert.equal(canonicalProviderId(" OpenAI "), "openai");
  assert.equal(canonicalProviderId("llm"), "llm");
  // The suffix survives normalization: two accounts never collapse.
  assert.equal(canonicalProviderId("Gemini:Pessoal"), "google:pessoal");
  assert.notEqual(
    canonicalProviderId("google:pessoal"),
    canonicalProviderId("google:trabalho"),
  );
  assert.equal(providerOfInstance("gemini:pessoal"), "google");
  assert.equal(providerOfInstance("llm:local"), "llm");
  assert.equal(providerOfInstance("llm"), "llm");
});

test("instance id derives from provider + label and is stable when accounts are added", () => {
  assert.equal(accountInstanceId("gemini", "Pessoal"), "google:pessoal");
  assert.equal(accountInstanceId("llm", "Caixa Local"), "llm:caixa-local");
  assert.equal(accountInstanceId("openai", "Família"), "openai:familia");
  const one = parseProviderAccounts(
    accounts([
      { provider: "openai", label: "Trabalho", credential: "env:WORK_KEY" },
    ]),
  );
  const two = parseProviderAccounts(
    accounts([
      { provider: "openai", label: "Casa", credential: "env:HOME_KEY" },
      { provider: "openai", label: "Trabalho", credential: "env:WORK_KEY" },
    ]),
  );
  assert.deepEqual(
    one.map((account) => account.id),
    ["openai:trabalho"],
  );
  assert.deepEqual(
    two.map((account) => account.id),
    ["openai:casa", "openai:trabalho"],
  );
  assert.equal(one[0].active, true);
});

test("account config rejects collisions, reserved labels and raw credentials without echoing them", () => {
  // Montado em partes de proposito: um literal com formato de chave dispara o
  // scanner de segredo do repo. O teste segue o mesmo: o valor nao pode ser ecoado.
  const rawKey = ["sk", "proj", "synthetic", "abcdef123456"].join("-");
  const cases: [unknown[], RegExp][] = [
    [
      [
        { provider: "openai", label: "Trabalho", credential: "env:A" },
        { provider: "openai", label: "trabalho", credential: "env:B" },
      ],
      /openai:trabalho/,
    ],
    [
      [
        { provider: "gemini", label: "x", credential: "env:A" },
        { provider: "google", label: "x", credential: "env:B" },
      ],
      /google:x/,
    ],
    [[{ provider: "llm", label: "default", credential: "env:A" }], /label/i],
    [[{ provider: "openai", label: " ", credential: "env:A" }], /label/i],
    [[{ provider: "openai", label: "x", credential: rawKey }], /credential/i],
    [
      [{ provider: "openai", label: "x", credential: "env:A", apiKey: rawKey }],
      /apiKey/,
    ],
    [
      [{ provider: "no-such-provider", label: "x", credential: "env:A" }],
      /provider/i,
    ],
    [[{ provider: "llm", label: "x", credential: "env:A" }], /baseUrl/],
  ];
  for (const [rows, message] of cases) {
    assert.throws(
      () => parseProviderAccounts(accounts(rows)),
      (error: Error) => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /abcdef123456/);
        return true;
      },
    );
  }
  assert.throws(
    () => parseProviderAccounts(`not json ${rawKey}`),
    (error: Error) => !error.message.includes(rawKey),
  );
});

test("without MODEL_ACCOUNTS the registry is exactly what it was (migration is additive)", async () => {
  const models = await environmentModels(baseEnv, { fetch: noFetch });
  assert.deepEqual(
    models.getProviders().map((provider) => provider.id),
    [LLM_PROVIDER_ID],
  );
  assert.deepEqual(await configuredModelProviderIds(models), ["llm"]);
});

test("MODEL_ACCOUNTS adds instances; llm stays llm and configured ids reflect accounts", async () => {
  const previous = process.env.OPENAI_API_KEY;
  // A default-account key in the process env must not leak into a keyless account.
  process.env.OPENAI_API_KEY = DEFAULT_OPENAI_KEY;
  try {
    const env = {
      ...baseEnv,
      LOCAL_LLM_KEY: LOCAL_KEY,
      OPENAI_WORK: WORK_KEY,
      MODEL_ACCOUNTS: accounts([
        {
          provider: "llm",
          label: "Local",
          credential: "env:LOCAL_LLM_KEY",
          baseUrl: "http://127.0.0.1:8080/v1",
          models: "local-model|65536|4096|false",
        },
        {
          provider: "openai",
          label: "Trabalho",
          credential: "env:OPENAI_WORK",
        },
        {
          provider: "openai",
          label: "Sem chave",
          credential: "env:OPENAI_MISSING",
        },
        {
          provider: "openai",
          label: "Desligada",
          credential: "env:OPENAI_WORK",
          active: false,
        },
      ]),
    };
    const models = await environmentModels(env, { fetch: noFetch });
    // Requirement 7: the first llm instance is still exactly `llm`.
    assert.equal(models.getProviders()[0]?.id, LLM_PROVIDER_ID);
    assert.equal(
      models.getProvider(LLM_PROVIDER_ID)?.baseUrl,
      "https://main.example.test/v1",
    );
    assert.equal(
      models.getProvider("llm:local")?.baseUrl,
      "http://127.0.0.1:8080/v1",
    );
    assert.equal(
      models.getModel("llm:local", "local-model")?.provider,
      "llm:local",
    );
    assert.equal(models.getProvider("openai:desligada"), undefined);
    const work = models.getModels("openai:trabalho");
    assert.ok(work.length > 0);
    assert.ok(work.every((model) => model.provider === "openai:trabalho"));
    // Requirement 6: instances, not only canonical providers.
    assert.deepEqual([...(await configuredModelProviderIds(models))].sort(), [
      "llm",
      "llm:local",
      "openai:trabalho",
    ]);
    // Each instance resolves its own credential.
    assert.equal((await models.getAuth("llm"))?.auth.apiKey, MAIN_KEY);
    assert.equal((await models.getAuth("llm:local"))?.auth.apiKey, LOCAL_KEY);
    assert.equal(
      (await models.getAuth("openai:trabalho"))?.auth.apiKey,
      WORK_KEY,
    );
    assert.equal(await models.getAuth("openai:sem-chave"), undefined);
    // The text form `provider/model` accepts the instance id back unchanged.
    const configured = await configuredModelProviderIds(models);
    assert.equal(
      resolveDurableTaskModel("llm:local/local-model", configured),
      "llm:local/local-model",
    );
    assert.throws(
      () => resolveDurableTaskModel("openai:sem-chave/gpt-x", configured),
      /não está configurado/,
    );
    // Names never carry the credential.
    assert.doesNotMatch(
      JSON.stringify(models.getProviders().map((p) => [p.id, p.name])),
      /parte-/,
    );
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("secretRedactor hides credentials referenced by MODEL_ACCOUNTS even with arbitrary env names", () => {
  const redact = secretRedactor({
    OPENAI_WORK: WORK_KEY,
    MODEL_ACCOUNTS: accounts([
      { provider: "openai", label: "Trabalho", credential: "env:OPENAI_WORK" },
    ]),
  });
  assert.equal(redact(`failed with ${WORK_KEY}`), "failed with [REDACTED]");
  // A malformed MODEL_ACCOUNTS must not break redaction of the rest.
  const tolerant = secretRedactor({
    MODEL_ACCOUNTS: "{",
    LLM_API_KEY: MAIN_KEY,
  });
  assert.equal(tolerant(MAIN_KEY), "[REDACTED]");
});

test("account wrapper isolates history per account and stamps its own id on replies", async () => {
  const faux = fauxProvider({
    provider: "base",
    models: [{ id: "m1", reasoning: true }],
  });
  const seen: { provider: string; apiKey?: string; history: string[] }[] = [];
  const base: Provider = {
    ...faux.provider,
    id: "base",
    name: "Base",
    auth: {
      apiKey: {
        name: "Base key",
        resolve: async ({ ctx, credential }) => {
          const key = credential?.key ?? (await ctx.env("BASE_KEY"));
          return key ? { auth: { apiKey: key }, source: "test" } : undefined;
        },
      },
    },
    getModels: () => faux.provider.getModels(),
    stream: (model, context, options) => {
      seen.push({
        provider: model.provider,
        apiKey: options?.apiKey,
        history: context.messages
          .filter((m): m is AssistantMessage => m.role === "assistant")
          .map((m) => m.provider),
      });
      return faux.provider.stream(model, context, options);
    },
    streamSimple: (model, context, options) => {
      seen.push({
        provider: model.provider,
        apiKey: options?.apiKey,
        history: context.messages
          .filter((m): m is AssistantMessage => m.role === "assistant")
          .map((m) => m.provider),
      });
      return faux.provider.streamSimple(model, context, options);
    },
  };
  const models = createModels({
    authContext: {
      env: async (name) => (name === "BASE_KEY" ? "synthetic-base" : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider(base);
  const work = accountProvider(
    base,
    { id: "base:work", label: "Work" },
    () => "synthetic-work",
  );
  const empty = accountProvider(
    base,
    { id: "base:empty", label: "Empty" },
    () => undefined,
  );
  models.setProvider(work);
  models.setProvider(empty);
  assert.equal(work.name, "Base · Work");
  // No credential: not configured, and the base env key is not inherited.
  assert.equal(await models.checkAuth("base:empty"), undefined);
  assert.ok(await models.checkAuth("base:work"));

  faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
  const model = models.getModel("base:work", "m1")!;
  const assistant = (provider: string): AssistantMessage => ({
    ...fauxAssistantMessage("old"),
    provider,
    api: model.api,
    model: "m1",
  });
  const context: Context = {
    messages: [
      { role: "user", content: "hi", timestamp: 1 },
      assistant("base"),
      assistant("base:work"),
      assistant("base:other"),
    ],
  };
  const reply = await models.completeSimple(model, context);
  assert.equal(reply.provider, "base:work");
  const call = seen.at(-1)!;
  // API quirks keyed by provider id still see the real provider.
  assert.equal(call.provider, "base");
  assert.equal(call.apiKey, "synthetic-work");
  // Only this account's turns look like "same provider" to the base API.
  assert.equal(call.history[1], "base");
  assert.notEqual(call.history[0], "base");
  assert.equal(call.history[2], "base:other");
});
