import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { bindChannelChat, flushChannelDeliveries } from "../src/channel.js";
import { acceptWhatsAppMessage } from "../src/whatsapp-inbound.js";
import { secretRedactor } from "../src/config.js";
import { Runtime } from "../src/runtime.js";
import { runNotified } from "../src/task-telegram.js";
import { Tasks } from "../src/tasks.js";
import { Telegram } from "../src/telegram.js";

const TOOL = "tools.example.jobs.start";
const MANIFEST = {
  tool: TOOL,
  server: "executor",
  dispatch: { mode: "immediate", idPath: "id" },
  observe: {
    mode: "poll",
    tool: "tools.example.jobs.get",
    args: {
      accountId: "acc-test",
      input: { path: { id: "${job_id}" } },
    },
    statePath: "status",
    resultPath: "result",
    errorPath: "error",
  },
  poll: { intervalSeconds: 1, backoff: [1], maxAttempts: 3 },
  graceMinutes: 5,
};
const epoch = Date.parse("2026-10-08T12:00:00Z");
const THREAD = 11;

function executorOk(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          status: "completed",
          execution: { ok: true, value },
        }),
      },
    ],
  };
}

const jid = "15551234567@s.whatsapp.net";

async function open(phoneGateway: "telegram" | "whatsapp" = "telegram") {
  const dir = await mkdtemp(join(tmpdir(), "pi-job-notify-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const gateway = {
    catalog: async () => [],
    callDirect: async () =>
      executorOk({
        status: "COMPLETED",
        result: { summary: "terminou" },
      }),
  };
  const app = await Runtime.open({
    dir,
    models,
    phoneGateway,
    env: { ASYNC_JOB_MANIFESTS: JSON.stringify([MANIFEST]) },
    gateway,
    redact: secretRedactor({}),
  });
  const id = await app.create("Tópico do job");
  if (phoneGateway === "whatsapp")
    bindChannelChat(app.store, "whatsapp", jid, id);
  else {
    app.store.run(
      "INSERT INTO credentials VALUES ('telegram:bot',?)",
      JSON.stringify({ token: "123456:fake-local-only", botId: 123456 }),
    );
    app.store.run(
      "INSERT INTO telegram_topic_conversations VALUES (?,?)",
      id,
      THREAD,
    );
    app.store.run("INSERT INTO telegram VALUES (?,?,?)", "42", id, "42");
    app.store.run("INSERT INTO telegram_grants VALUES (?,?,?)", "42", "42", id);
    app.store.run(
      "INSERT INTO meta VALUES (?,?)",
      "telegram:connection",
      JSON.stringify({
        enabled: true,
        bot: { id: 123456 },
        userId: "42",
        chatId: "42",
        conversationId: id,
      }),
    );
  }
  const sent: Array<{ chat: string; text: string; thread?: number }> = [];
  const transport = {
    send: async (
      chat: string,
      text: string,
      options?: { messageThreadId?: number },
    ) => {
      sent.push({ chat, text, thread: options?.messageThreadId });
      return { message_id: 700 + sent.length };
    },
  };
  const engine = () =>
    new Telegram(app, transport, ["42"], ["42"], "test_pi_bot", true, 123456);
  app.flushTelegramPending = async () => {
    await engine().flush();
  };
  let now = epoch;
  const tasks = new Tasks(app, () => now);
  return {
    app,
    faux,
    id,
    sent,
    tasks,
    engine,
    set time(value: number) {
      now = value;
    },
    async settle() {
      await (await app.conversation(id)).waitForIdle(context);
      for (let n = 0; n < 100; n++) {
        if (!app.store.get("SELECT 1 FROM requests WHERE status='pending'"))
          break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (phoneGateway === "whatsapp")
        await flushChannelDeliveries(app.store, {
          id: "whatsapp",
          async sendText(chat, text) {
            sent.push({ chat, text: text.trim() });
            return { messageId: String(sent.length) };
          },
          async sendMedia() {
            return {};
          },
        });
    },
    async close() {
      await tasks.close();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function register(
  app: Runtime,
  conversationId: string,
  runId: string,
  goal: string,
) {
  const opened = app.pendingJobs.registerKnown(
    conversationId,
    TOOL,
    runId,
    goal,
    "acc-test",
  );
  if (!opened) throw new Error("job não registrado");
}

test("a user-dispatched job completion is delivered to the originating chat and thread", async () => {
  const f = await open();
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  f.faux.setResponses([
    async () => {
      register(f.app, f.id, "cj-user-1", "implementar o ajuste");
      return fauxAssistantMessage("Disparei. Aviso quando terminar.");
    },
    async () =>
      fauxAssistantMessage(
        "Tarefa pronta. https://github.com/example/app/pull/12",
      ),
  ]);
  try {
    await f.app.admit(f.id, "telegram:dispara", "dispara a tarefa", {
      source: "telegram",
      chat: "42",
      user: "42",
    });
    await f.settle();
    assert.equal(
      f.app.store.get<{ origin_source: string }>(
        "SELECT origin_source FROM pending_jobs",
      )?.origin_source,
      "telegram",
    );
    await f.app.pendingJobs.tick();
    await f.settle();
    await f.engine().flush();
    const completion = f.sent.filter((row) => /Tarefa pronta/.test(row.text));
    assert.equal(completion.length, 1, JSON.stringify(f.sent));
    assert.equal(completion[0]!.chat, "42");
    assert.equal(completion[0]!.thread, THREAD);
    const requestId = f.app.store.get<{ requestId: string }>(
      "SELECT requestId FROM requests WHERE source='job'",
    )?.requestId;
    assert.ok(requestId);
    assert.equal(runNotified(f.app.store, f.id, requestId), true);
    const logged = lines.find(
      (line) => line.includes("scheduled run") && line.includes(requestId),
    );
    assert.ok(logged, JSON.stringify(lines));
    assert.match(logged, /notify=yes/);
  } finally {
    console.log = log;
    await f.close();
  }
});

for (const notified of [false, true]) {
  test(
    notified
      ? "a WhatsApp job does not repeat an answer already sent via notify"
      : "user WhatsApp job posts its final answer once",
    async (t) => {
      const f = await open("whatsapp");
      const answer = "job-finished";
      // Reproduce a job that called notify before an upgrade. New user jobs
      // hide that tool. Restore the real rule before the final answer settles.
      const legacy = notified
        ? t.mock.method(f.app.pendingJobs, "userDispatched", () => false)
        : undefined;
      f.faux.setResponses([
        async () => {
          register(f.app, f.id, "cj-user-1", "check");
          return fauxAssistantMessage("started");
        },
        ...(notified
          ? [
              fauxAssistantMessage(
                [fauxToolCall("notify", { text: answer }, { id: "prior" })],
                { stopReason: "toolUse" },
              ),
            ]
          : []),
        async () => {
          legacy?.mock.restore();
          return fauxAssistantMessage(answer);
        },
      ]);
      try {
        await acceptWhatsAppMessage(f.app, {
          channel: "whatsapp",
          chatId: jid,
          senderId: jid,
          messageId: "1",
          text: "please run",
        });
        await f.settle();
        assert.deepEqual(f.sent, [{ chat: jid, text: "started" }]);
        assert.equal(
          f.app.store.get<{ origin_source: string }>(
            "SELECT origin_source FROM pending_jobs",
          )?.origin_source,
          "whatsapp",
        );
        await f.app.pendingJobs.tick();
        await f.settle();
        assert.equal(
          f.app.store.get<{ status: string }>(
            "SELECT status FROM requests WHERE source='job'",
          )?.status,
          "done",
        );
        const completion = f.sent.filter((row) => row.text === answer);
        assert.equal(completion.length, 1);
        assert.equal(completion[0]!.chat, jid);
        if (notified)
          assert.ok(
            f.app.store.get(
              "SELECT 1 FROM deliveries WHERE id LIKE '%:notify:prior:%'",
            ),
          );
      } finally {
        await f.close();
      }
    },
  );
}

test("a cron job targeting WhatsApp stays silent without notify", async () => {
  const f = await open("whatsapp");
  f.faux.setResponses([
    async () => {
      register(f.app, f.id, "mail-1", "check");
      return fauxAssistantMessage("started");
    },
    fauxAssistantMessage("job-finished"),
  ]);
  try {
    const task = await f.tasks.create(
      {
        title: "Email",
        prompt: "Check email",
        kind: "cron",
        schedule: "* * * * *",
        timezone: "UTC",
        conversationId: f.id,
      },
      "wa:create:1",
      { source: "whatsapp", conversationId: f.id, requestId: "wa:1" },
    );
    assert.equal(task.destinationChat, jid);
    f.time = epoch + 60_000;
    await f.tasks.tick();
    await f.settle();
    assert.equal(
      f.app.store.get<{ origin_source: string }>(
        "SELECT origin_source FROM pending_jobs",
      )?.origin_source,
      "task",
    );
    await f.app.pendingJobs.tick();
    await f.settle();
    assert.equal(
      f.app.store.get<{ status: string }>(
        "SELECT status FROM requests WHERE source='job'",
      )?.status,
      "done",
    );
    assert.deepEqual(f.sent, []);
    assert.equal(f.app.store.all("SELECT 1 FROM deliveries").length, 0);
  } finally {
    await f.close();
  }
});

test("a scheduled routine with no news stays silent", async () => {
  const f = await open();
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  f.faux.setResponses([
    async () => {
      register(f.app, f.id, "mail-1", "verificar email");
      return fauxAssistantMessage("Nada de novo nas caixas.");
    },
    async () => fauxAssistantMessage("Nenhum email novo."),
  ]);
  try {
    const task = await f.tasks.create({
      title: "Email",
      prompt: "Verifique o email. Se não houver nada novo, não avise.",
      kind: "cron",
      schedule: "* * * * *",
      timezone: "UTC",
      conversationId: f.id,
      delivery: "web_telegram",
    });
    f.time = epoch + 60_000;
    await f.tasks.tick();
    await f.settle();
    await f.engine().flush();
    assert.equal(f.sent.length, 0, JSON.stringify(f.sent));
    assert.equal(
      f.app.store.get<{ origin_source: string }>(
        "SELECT origin_source FROM pending_jobs",
      )?.origin_source,
      "task",
    );
    await f.app.pendingJobs.tick();
    await f.settle();
    await f.engine().flush();
    assert.equal(f.sent.length, 0, JSON.stringify(f.sent));
    assert.equal(f.app.store.all("SELECT 1 FROM deliveries").length, 0);
    const job = f.app.store.get<{ requestId: string; status: string }>(
      "SELECT requestId,status FROM requests WHERE source='job'",
    );
    assert.equal(job?.status, "done");
    const logged = lines.filter((line) => line.includes("scheduled run"));
    assert.ok(logged.length >= 2, JSON.stringify(lines));
    for (const line of logged) assert.match(line, /notify=no/);
    assert.ok(logged.some((line) => line.includes(job!.requestId)));
    assert.equal(f.tasks.runs(task.id)[0]?.status, "silencioso");
  } finally {
    console.log = log;
    await f.close();
  }
});

test("a job answer with a bearer token is redacted in chat and in the quiet log", async () => {
  const token = "sk-example-placeholder-not-a-real-secret";
  const leak = `curl -v https://example.test\n> Authorization: Bearer ${token}`;
  const f = await open();
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  f.faux.setResponses([
    async () => {
      register(f.app, f.id, "cj-redact-1", "mostrar o curl");
      return fauxAssistantMessage("Disparei.");
    },
    async () => fauxAssistantMessage(leak),
  ]);
  try {
    await f.app.admit(f.id, "telegram:dispara", "dispara a tarefa", {
      source: "telegram",
      chat: "42",
      user: "42",
    });
    await f.settle();
    await f.app.pendingJobs.tick();
    await f.settle();
    await f.engine().flush();
    const completion = f.sent.filter((row) => /curl -v/.test(row.text));
    assert.equal(completion.length, 1, JSON.stringify(f.sent));
    assert.equal(completion[0]!.chat, "42");
    assert.doesNotMatch(completion[0]!.text, new RegExp(token));
    assert.doesNotMatch(completion[0]!.text, /Bearer\s+\S+/);
    assert.match(completion[0]!.text, /\[REDACTED\]/);
    const requestId = f.app.store.get<{ requestId: string }>(
      "SELECT requestId FROM requests WHERE source='job'",
    )?.requestId;
    assert.ok(requestId);
    const logged = lines.find(
      (line) =>
        line.includes("scheduled run") &&
        line.includes(requestId) &&
        line.includes("text="),
    );
    assert.ok(logged, JSON.stringify(lines));
    assert.match(logged, /notify=yes/);
    assert.match(logged, /text=/);
    assert.doesNotMatch(logged, new RegExp(token));
    assert.doesNotMatch(logged, /Bearer\s+\S+/);
    assert.match(logged, /\[REDACTED\]/);
  } finally {
    console.log = log;
    await f.close();
  }
});
