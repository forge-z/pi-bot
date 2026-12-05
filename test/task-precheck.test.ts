import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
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

/** argv that runs inline JavaScript with this same Node binary. */
const node = (source: string) => [process.execPath, "-e", source];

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
    requests() {
      return store.all("SELECT * FROM requests");
    },
    async close() {
      await tasks.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a precheck that prints run:false admits no turn and closes the occurrence as silent", async (t) => {
  const f = await fixture();
  const info = t.mock.method(console, "info", () => {});
  try {
    const task = await f.tasks.create({
      ...cron,
      precheck: node(
        'process.stdout.write(JSON.stringify({run:false,reason:"nada novo"}))',
      ),
    });
    f.time = task.nextRun!;
    await f.tasks.tick();
    assert.equal(f.submits, 0, "no turn was submitted");
    assert.equal(f.requests().length, 0, "no request row was created");
    const runs = f.runs();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.state, "done");
    assert.equal(runs[0]!.status, "silencioso");
    assert.equal(runs[0]!.summary, "nada novo");
    assert.equal(runs[0]!.scheduled, 1);
    const row = f.store.get<{ nextRun: number | null; enabled: number }>(
      "SELECT nextRun,enabled FROM tasks WHERE id=?",
      task.id,
    )!;
    assert.ok(row.nextRun! > task.nextRun!, "the cron advanced past it");
    assert.equal(row.enabled, 1);
    assert.ok(
      info.mock.calls.some((call) => {
        const line = String(call.arguments[0]);
        return line.includes(task.id) && line.includes("nada novo");
      }),
      "the skip is logged with taskId and reason",
    );
    // The next occurrence is still gated, not stuck.
    f.time = row.nextRun!;
    await f.tasks.tick();
    assert.equal(f.submits, 0);
    assert.equal(f.runs().length, 2);
  } finally {
    await f.close();
  }
});

test("a skip reason is truncated to 200 characters and runs in the data directory", async (t) => {
  const f = await fixture();
  t.mock.method(console, "info", () => {});
  try {
    const long = await f.tasks.create({
      ...cron,
      title: "longo",
      precheck: node(
        'process.stdout.write(JSON.stringify({run:false,reason:"x".repeat(500)}))',
      ),
    });
    const cwd = await f.tasks.create({
      ...cron,
      title: "cwd",
      precheck: node(
        "process.stdout.write(JSON.stringify({run:false,reason:process.cwd()}))",
      ),
    });
    f.time = long.nextRun!;
    await f.tasks.tick();
    const summary = (id: string) =>
      f.store.get<{ summary: string }>(
        "SELECT summary FROM task_runs WHERE taskId=?",
        id,
      )!.summary;
    assert.equal(summary(long.id).length, 200);
    assert.equal(summary(cwd.id), await realpath(f.dir));
    assert.equal(f.submits, 0);
  } finally {
    await f.close();
  }
});

test("without a precheck the scheduled turn is admitted as before", async () => {
  const f = await fixture();
  try {
    const task = await f.tasks.create(cron);
    f.time = task.nextRun!;
    await f.tasks.tick();
    assert.equal(f.submits, 1);
    const runs = f.runs();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.state, "pending");
    assert.equal(runs[0]!.status, null);
  } finally {
    await f.close();
  }
});

for (const [name, argv] of [
  [
    "exit code 1",
    node("process.stdout.write('{\"run\":false}');process.exit(1)"),
  ],
  ["garbage on stdout", node('process.stdout.write("not json {")')],
  ["empty stdout", node("")],
  ["run missing", node('process.stdout.write(\'{"reason":"x"}\')')],
  ["run is a string", node('process.stdout.write(\'{"run":"false"}\')')],
  ["a JSON array", node('process.stdout.write("[false]")')],
  ["a missing binary", ["/nonexistent/precheck-binary"]],
] as const)
  test(`precheck fails open on ${name}: the turn is admitted`, async (t) => {
    const f = await fixture();
    const warn = t.mock.method(console, "warn", () => {});
    try {
      const task = await f.tasks.create({ ...cron, precheck: [...argv] });
      f.time = task.nextRun!;
      await f.tasks.tick();
      assert.equal(f.submits, 1, "the turn ran");
      assert.equal(f.runs()[0]!.state, "pending");
      assert.ok(
        warn.mock.calls.some((call) =>
          String(call.arguments[0]).includes(task.id),
        ),
        "the fail-open is noted in the log",
      );
    } finally {
      await f.close();
    }
  });

test("a precheck that exceeds PRECHECK_TIMEOUT_MS is killed and the turn runs", async (t) => {
  const f = await fixture();
  t.mock.method(console, "warn", () => {});
  const previous = process.env.PRECHECK_TIMEOUT_MS;
  process.env.PRECHECK_TIMEOUT_MS = "200";
  try {
    const task = await f.tasks.create({
      ...cron,
      precheck: node(
        "setTimeout(()=>process.stdout.write('{\"run\":false}'),10000)",
      ),
    });
    f.time = task.nextRun!;
    const started = Date.now();
    await f.tasks.tick();
    assert.ok(Date.now() - started < 5000, "the timeout was honored");
    assert.equal(f.submits, 1);
  } finally {
    if (previous === undefined) delete process.env.PRECHECK_TIMEOUT_MS;
    else process.env.PRECHECK_TIMEOUT_MS = previous;
    await f.close();
  }
});

test("a manual run never runs the precheck", async () => {
  const f = await fixture();
  try {
    const task = await f.tasks.create({
      ...cron,
      precheck: node("process.stdout.write('{\"run\":false}')"),
    });
    const run = await f.tasks.runNow(task.id);
    assert.equal(run.trigger, "manual");
    assert.equal(run.state, "pending");
    assert.equal(f.submits, 1);
  } finally {
    await f.close();
  }
});

test("create validates precheck and edit/update cannot change it", async () => {
  const f = await fixture();
  try {
    for (const precheck of [
      [],
      ["node", 1],
      ["node", "x".repeat(501)],
      "node check.mjs",
    ])
      await assert.rejects(
        f.tasks.create({ ...cron, precheck }),
        /precheck/i,
        JSON.stringify(precheck).slice(0, 40),
      );
    const task = await f.tasks.create({
      ...cron,
      precheck: ["node", "scripts/check.mjs", "--jobs"],
    });
    assert.equal(
      f.store.get<{ precheck: string }>(
        "SELECT precheck FROM tasks WHERE id=?",
        task.id,
      )!.precheck,
      '["node","scripts/check.mjs","--jobs"]',
    );
    assert.throws(
      () => f.tasks.edit(task.id, { precheck: ["true"] }),
      /Invalid update field/,
    );
    assert.throws(
      () => f.tasks.update(task.id, { precheck: ["true"] }),
      /Provide a change/,
    );
    assert.throws(
      () => f.tasks.update(task.id, { enabled: false, precheck: ["true"] }),
      /Invalid update field/,
    );
    assert.equal(
      f.store.get<{ precheck: string }>(
        "SELECT precheck FROM tasks WHERE id=?",
        task.id,
      )!.precheck,
      '["node","scripts/check.mjs","--jobs"]',
      "edit/update left the stored gate unchanged",
    );
  } finally {
    await f.close();
  }
});

test("a scheduled turn cannot store a precheck through tasks_create", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-precheck-tool-"));
  const faux = fauxProvider();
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
          precheck: ["node", "scripts/check.mjs"],
        },
      },
      { stopReason: "toolUse" },
    ),
    async (transcript) => {
      const result = transcript.messages
        .filter((message) => message.role === "toolResult")
        .at(-1);
      assert.ok(result && result.role === "toolResult" && result.isError);
      toolResult = JSON.stringify(result);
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
    await app.submit(id, "scheduled", "Crie um gate", "task");
    await (await app.conversation(id)).waitForIdle(context);
    assert.match(toolResult, /active user request/);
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

test("the scheduler prompt documents precheck in one sentence", async () => {
  const { SCHEDULING } = await import("../src/runtime.js");
  assert.match(SCHEDULING, /precheck/);
  assert.match(SCHEDULING, /\{"run": ?false\}/);
});

test("an interactive turn stores the precheck through tasks_create", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-precheck-tool-ok-"));
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage(
      {
        type: "toolCall",
        id: "allowed-precheck",
        name: "tasks_create",
        arguments: {
          ...cron,
          timezone: "America/Sao_Paulo",
          precheck: ["node", "scripts/check.mjs", "--jobs"],
        },
      },
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Criada"),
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
    // Same Telegram binding chat-tasks.test.ts uses for a human request.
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
    const rows = app.store.all<{ precheck: string | null }>(
      "SELECT precheck FROM tasks",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.precheck, '["node","scripts/check.mjs","--jobs"]');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
