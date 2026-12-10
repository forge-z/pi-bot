import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { Runtime } from "../src/runtime.js";
import { Store } from "../src/store.js";
import { Tasks } from "../src/tasks.js";

const epoch = Date.parse("2026-10-07T12:00:00Z");
const cron = {
  title: "Vagas",
  prompt: "Leia as vagas novas",
  kind: "cron",
  schedule: "* * * * *",
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pi-precheck-test-"));
  const store = new Store(dir);
  let now = epoch;
  let submits = 0;
  let creates = 0;
  const runtime = {
    store,
    options: { dir },
    create: async () => {
      const id = String(++creates);
      store.run("INSERT INTO conversations VALUES (?,?)", id, "Task");
      return id;
    },
    conversation: async () => ({}),
    submit: async (
      conversationId: string,
      requestId: string,
      text: string,
      source: string,
      chat: string | null,
    ) => {
      submits++;
      store.run(
        "INSERT OR IGNORE INTO requests(conversationId,requestId,text,source,chat) VALUES (?,?,?,?,?)",
        conversationId,
        requestId,
        text,
        source,
        chat,
      );
      return { requestId, conversationId, submissionId: 1 };
    },
  };
  const tasks = new Tasks(runtime as unknown as Runtime, () => now);
  return {
    dir,
    store,
    tasks,
    get submits() {
      return submits;
    },
    set time(value: number) {
      now = value;
    },
    runs() {
      return store.all<{
        state: string;
        status: string | null;
        summary: string | null;
        requestId: string;
        scheduled: number;
      }>("SELECT * FROM task_runs ORDER BY rowid");
    },
    async close() {
      await tasks.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("create refuses precheck with a clear error and saves nothing", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.tasks.create({
        ...cron,
        precheck: [process.execPath, "-e", "process.exit(0)"],
      }),
      /precheck is no longer supported/i,
    );
    assert.equal(f.tasks.list().length, 0);
  } finally {
    await f.close();
  }
});

test("a stored legacy precheck is ignored: the turn runs and the command does not", async (t) => {
  const f = await fixture();
  const warn = t.mock.method(console, "warn", () => {});
  try {
    const task = await f.tasks.create(cron);
    const marker = join(f.dir, "precheck-executed");
    const argv = [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran")`,
    ];
    f.store.run(
      "UPDATE tasks SET precheck=? WHERE id=?",
      JSON.stringify(argv),
      task.id,
    );
    f.time = task.nextRun!;
    await f.tasks.tick();
    assert.equal(f.submits, 1, "the turn ran as if no precheck existed");
    assert.equal(f.runs()[0]!.state, "pending");
    assert.equal(existsSync(marker), false, "the stored argv was not executed");
    f.time = task.nextRun! + 60_000;
    await f.tasks.tick();
    const warnings = warn.mock.calls.filter((call) => {
      const line = String(call.arguments[0]);
      return line.includes(task.id) && /precheck.*ignored/i.test(line);
    });
    assert.equal(
      warnings.length,
      1,
      "the ignored precheck is logged once with the task id",
    );
  } finally {
    await f.close();
  }
});

test("the tasks_create schema has no precheck field", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-precheck-schema-"));
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const app = await Runtime.open({
    dir,
    gateway: { catalog: async () => [] },
    models,
  });
  try {
    const id = await app.create();
    const tool = (await (await app.conversation(id)).agent(context)).tools.find(
      (item) => item.name === "tasks_create",
    );
    assert.ok(tool);
    const parameters = tool.parameters as {
      properties?: Record<string, unknown>;
    };
    assert.equal(Object.hasOwn(parameters.properties ?? {}, "precheck"), false);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tasks_create rejects a precheck sent by the model with a clear error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-precheck-tool-"));
  const faux = fauxProvider();
  let callbackError: unknown;
  let toolResult = "";
  faux.setResponses([
    fauxAssistantMessage(
      {
        type: "toolCall",
        id: "forbidden-precheck",
        name: "tasks_create",
        arguments: {
          ...cron,
          timezone: "America/Sao_Paulo",
          precheck: [process.execPath, "-e", "process.exit(0)"],
        },
      },
      { stopReason: "toolUse" },
    ),
    async (transcript) => {
      try {
        const result = transcript.messages
          .filter((message) => message.role === "toolResult")
          .at(-1);
        assert.ok(result && result.role === "toolResult" && result.isError);
        toolResult = JSON.stringify(result);
      } catch (error) {
        callbackError = error;
      }
      return fauxAssistantMessage("Não criada");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const app = await Runtime.open({
    dir,
    gateway: { catalog: async () => [] },
    models,
  });
  try {
    const id = await app.create();
    app.store.run(
      "INSERT OR IGNORE INTO credentials VALUES ('telegram:bot',?)",
      JSON.stringify({ botId: 123456, token: "123456:synthetic-test" }),
    );
    app.store.run(
      "INSERT OR IGNORE INTO telegram VALUES (?,?,?)",
      "42",
      id,
      "42",
    );
    app.store.run(
      "INSERT OR IGNORE INTO telegram_grants VALUES (?,?,?)",
      "42",
      "42",
      id,
    );
    app.store.run(
      "INSERT OR IGNORE INTO telegram_conversations VALUES (?,?,?)",
      id,
      "42",
      "42",
    );
    app.store.run(
      "INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      "telegram:connection",
      JSON.stringify({
        enabled: true,
        bot: { id: 123456 },
        userId: "42",
        chatId: "42",
        conversationId: id,
      }),
    );
    await app.submit(id, "human", "Crie o gate de vagas", "telegram", "42");
    await (await app.conversation(id)).waitForIdle(context);
    if (callbackError) throw callbackError;
    assert.match(toolResult, /precheck is no longer supported/i);
    assert.equal(app.tasks.list().length, 0);
    assert.equal(
      app.store.all("SELECT 1 FROM tasks WHERE precheck IS NOT NULL").length,
      0,
    );
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the scheduler prompt does not document precheck", async () => {
  const { SCHEDULING } = await import("../src/runtime.js");
  assert.doesNotMatch(SCHEDULING, /precheck/i);
});
