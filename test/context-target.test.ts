import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import {
  loadHarnessConfig,
  type ContextConfig,
} from "../src/harness-config.js";
import { Runtime } from "../src/runtime.js";

async function tempDir(prefix = "pi-ctx-") {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeModels(
  specs: { id: string; contextWindow: number; maxTokens?: number }[],
) {
  const faux = fauxProvider({
    models: specs.map((spec) => ({
      id: spec.id,
      reasoning: true,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens ?? 8192,
    })),
  });
  faux.setResponses(
    Array.from({ length: 30 }, () => async () => fauxAssistantMessage("ok")),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

test("window 400k + target 100k sets reserveTokens to 300000 with defaults from config.default.yaml", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shipped = parse(
    await readFile(new URL("../config.default.yaml", import.meta.url), "utf8"),
  ) as {
    context?: {
      target_tokens?: number;
      keep_recent_tokens?: number;
      background_tokens?: number;
    };
  };
  assert.deepEqual(shipped.context, {
    target_tokens: 100_000,
    keep_recent_tokens: 12_000,
    background_tokens: 8_192,
  });

  const { models } = makeModels([{ id: "m-400k", contextWindow: 400_000 }]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: join(dir, "missing.yaml") },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("400k topic");
  const agent = await (await app.conversation(id)).agent(context);
  assert.deepEqual(agent.compaction, {
    enabled: true,
    reserveTokens: 300_000,
    keepRecentTokens: 12_000,
    backgroundTokens: 8_192,
  });
});

test("window 200k + target 50k sets reserveTokens to 150000", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.yaml");
  await writeFile(
    configPath,
    "context:\n  target_tokens: 50000\n  keep_recent_tokens: 10000\n  background_tokens: 4096\n",
  );
  const { models } = makeModels([{ id: "m-200k", contextWindow: 200_000 }]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-200k",
    env: { CONFIG_FILE: configPath },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("200k topic");
  const agent = await (await app.conversation(id)).agent(context);
  assert.deepEqual(agent.compaction, {
    enabled: true,
    reserveTokens: 150_000,
    keepRecentTokens: 10_000,
    backgroundTokens: 4_096,
  });
});

test("unknown contextWindow writes no compaction on create or turn", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { CONFIG_FILE: join(dir, "missing.yaml") };
  // Confirm target_tokens is active while the unknown window is skipped.
  const cfg = loadHarnessConfig(env);
  assert.equal(cfg.context.targetTokens, 100_000);

  const { models } = makeModels([{ id: "m-unknown", contextWindow: 0 }]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-unknown",
    env,
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("unknown window");
  const conversation = await app.conversation(id);
  assert.equal((await conversation.agent(context)).compaction, undefined);

  await app.submit(id, "turn-unknown-1", "hello");
  await conversation.waitForIdle(context);
  assert.equal((await conversation.agent(context)).compaction, undefined);
});

test("target_tokens: 0 disables the cap and writes no compaction", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.yaml");
  await writeFile(configPath, "context:\n  target_tokens: 0\n");
  const env = { CONFIG_FILE: configPath };
  const cfg = loadHarnessConfig(env);
  const expected: ContextConfig = {
    targetTokens: 0,
    keepRecentTokens: 12_000,
    backgroundTokens: 8_192,
  };
  assert.deepEqual(cfg.context, expected);

  const { models } = makeModels([{ id: "m-400k", contextWindow: 400_000 }]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-400k",
    env,
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("disabled target");
  const conversation = await app.conversation(id);
  assert.equal((await conversation.agent(context)).compaction, undefined);

  await app.submit(id, "turn-zero-1", "hello");
  await conversation.waitForIdle(context);
  assert.equal((await conversation.agent(context)).compaction, undefined);
});

test("invalid context config values fall back to defaults, log once, and do not crash boot", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = t.mock.method(console, "error", () => {});

  const cases: { name: string; yaml: string; expected: ContextConfig }[] = [
    {
      name: "negative",
      yaml: "context:\n  target_tokens: -100\n  keep_recent_tokens: -1\n  background_tokens: -5\n",
      expected: {
        targetTokens: 100_000,
        keepRecentTokens: 12_000,
        backgroundTokens: 8_192,
      },
    },
    {
      name: "string",
      yaml: 'context:\n  target_tokens: "100000"\n  keep_recent_tokens: "12000"\n  background_tokens: "8192"\n',
      expected: {
        targetTokens: 100_000,
        keepRecentTokens: 12_000,
        backgroundTokens: 8_192,
      },
    },
    {
      name: "below-min-target",
      yaml: "context:\n  target_tokens: 16383\n",
      expected: {
        targetTokens: 100_000,
        keepRecentTokens: 12_000,
        backgroundTokens: 8_192,
      },
    },
    {
      name: "keepRecent-gt-target",
      yaml: "context:\n  target_tokens: 20000\n  keep_recent_tokens: 25000\n",
      expected: {
        targetTokens: 20_000,
        keepRecentTokens: 12_000,
        backgroundTokens: 8_192,
      },
    },
    {
      name: "non-map",
      yaml: "context: invalid\n",
      expected: {
        targetTokens: 100_000,
        keepRecentTokens: 12_000,
        backgroundTokens: 8_192,
      },
    },
  ];

  for (const item of cases) {
    const path = join(dir, `${item.name}.yaml`);
    await writeFile(path, item.yaml);
    const before = log.mock.callCount();
    const first = loadHarnessConfig({ CONFIG_FILE: path });
    const afterFirst = log.mock.callCount();
    assert.ok(afterFirst > before, `${item.name} must log an error`);
    assert.deepEqual(first.context, item.expected, item.name);
    // Cached load does not repeat the log.
    loadHarnessConfig({ CONFIG_FILE: path });
    assert.equal(
      log.mock.callCount(),
      afterFirst,
      `${item.name} must log only once`,
    );
  }

  // Boot succeeds with an invalid context config and applies default target (100k).
  const badPath = join(dir, "keepRecent-gt-target.yaml");
  const { models } = makeModels([{ id: "m-400k", contextWindow: 400_000 }]);
  const app = await Runtime.open({
    dir: join(dir, "runtime"),
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: badPath },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());
  const id = await app.create("boot-ok");
  assert.deepEqual(
    (await (await app.conversation(id)).agent(context)).compaction,
    {
      enabled: true,
      reserveTokens: 380_000,
      keepRecentTokens: 12_000,
      backgroundTokens: 8_192,
    },
  );
});

test("existing conversation without compaction receives it on the next turn", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { models } = makeModels([{ id: "m-400k", contextWindow: 400_000 }]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: join(dir, "missing.yaml") },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("legacy");
  const conversation = await app.conversation(id);
  // Simulate an existing conversation created before context.target_tokens existed.
  await conversation.commit(async (tx) => {
    const agent = await tx.doc(AgentDoc, Number(id) as ConversationId);
    delete agent.compaction;
  }, context);
  assert.equal((await conversation.agent(context)).compaction, undefined);

  await app.submit(id, "next-turn-1", "hello again");
  await conversation.waitForIdle(context);
  assert.deepEqual((await conversation.agent(context)).compaction, {
    enabled: true,
    reserveTokens: 300_000,
    keepRecentTokens: 12_000,
    backgroundTokens: 8_192,
  });
});

test("turning off the target clears a saved cap on the next turn after restart", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { models } = makeModels([{ id: "m-400k", contextWindow: 400_000 }]);
  const path = join(dir, "config.yaml");
  const options = {
    dir,
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: path },
    gateway: { catalog: async () => [] },
  };
  const first = await Runtime.open(options);
  const id = await first.create("existing");
  await first.close();

  await writeFile(path, "context: { target_tokens: 0 }\n");
  const app = await Runtime.open(options);
  t.after(() => app.close());
  const conversation = await app.conversation(id);
  assert.equal(
    (await conversation.agent(context)).compaction?.reserveTokens,
    300_000,
  );
  await app.submit(id, "uncapped", "hello");
  await conversation.waitForIdle(context);
  assert.equal((await conversation.agent(context)).compaction, undefined);
});

test("switching the conversation model recalculates reserveTokens", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { models } = makeModels([
    { id: "m-400k", contextWindow: 400_000 },
    { id: "m-200k", contextWindow: 200_000 },
    { id: "m-64k", contextWindow: 64_000 },
    { id: "unknown", contextWindow: 0 },
  ]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: join(dir, "missing.yaml") },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  const id = await app.create("switch");
  const conversation = await app.conversation(id);
  assert.equal(
    (await conversation.agent(context)).compaction?.reserveTokens,
    300_000,
  );

  await app.settings.saveConversation(id, {
    provider: "faux",
    modelId: "m-200k",
    effort: "high",
  });
  assert.deepEqual((await conversation.agent(context)).compaction, {
    enabled: true,
    reserveTokens: 100_000,
    keepRecentTokens: 12_000,
    backgroundTokens: 8_192,
  });

  // When contextWindow < target_tokens, reserveTokens clamps to 0.
  await app.settings.saveConversation(id, {
    provider: "faux",
    modelId: "m-64k",
    effort: "high",
  });
  assert.deepEqual((await conversation.agent(context)).compaction, {
    enabled: true,
    reserveTokens: 0,
    keepRecentTokens: 12_000,
    backgroundTokens: 8_192,
  });

  await app.settings.saveConversation(id, {
    provider: "faux",
    modelId: "unknown",
    effort: "high",
  });
  assert.equal((await conversation.agent(context)).compaction, undefined);
});

test("durable task budget summary disables agent.compaction during summary and restores it afterwards", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.yaml");
  await writeFile(
    configPath,
    "durable_tasks:\n  max_turns: 1\ncontext:\n  target_tokens: 100000\n  keep_recent_tokens: 12000\n  background_tokens: 8192\n",
  );
  const { faux, models } = makeModels([
    { id: "m-400k", contextWindow: 400_000 },
  ]);
  const app = await Runtime.open({
    dir,
    models,
    modelId: "m-400k",
    env: { CONFIG_FILE: configPath },
    gateway: { catalog: async () => [] },
  });
  t.after(() => app.close());

  let taskRunId: string | undefined;
  let compactionDuringSummary: unknown;
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        [fauxToolCall("durable_task", { action: "list" }, { id: "c1" })],
        { stopReason: "toolUse" },
      ),
    async () => {
      if (taskRunId) {
        compactionDuringSummary = (
          await (await app.conversation(taskRunId)).agent(context)
        ).compaction;
      }
      return fauxAssistantMessage("Final budget summary.");
    },
  ]);

  const origin = await app.create("origin");
  app.store.run(
    "INSERT INTO telegram_conversations VALUES (?,?,?)",
    origin,
    "chat-1",
    "user-1",
  );
  const task = app.durableTasks.create(origin, "Budget summary compaction");
  await app.tasks.tick();
  for (let i = 0; i < 100; i++) {
    const row = app.durableTasks.get(origin, task.id);
    if (row?.runConversationId) taskRunId = row.runConversationId;
    if (row?.lastError === "budget_turns") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const row = app.durableTasks.get(origin, task.id)!;
  assert.equal(row.lastError, "budget_turns");
  assert.ok(taskRunId, "durable task created a run conversation");
  assert.deepEqual(compactionDuringSummary, { enabled: false });
  assert.deepEqual(
    (await (await app.conversation(taskRunId)).agent(context)).compaction,
    {
      enabled: true,
      reserveTokens: 300_000,
      keepRecentTokens: 12_000,
      backgroundTokens: 8_192,
    },
  );
});
