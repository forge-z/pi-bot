import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  BACKGROUND_CONTEXT as context,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Runtime } from "../src/runtime.js";
import { configureTelegram } from "../src/telegram-polling.js";

const daily = {
  title: "before",
  prompt: "original",
  kind: "cron",
  schedule: "0 8 * * *",
  timezone: "UTC",
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-schedule-tools-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
    initialize: (store) =>
      configureTelegram(
        store,
        { token: "123:synthetic-only", users: ["42"], chats: ["42"] },
        { id: 123 },
      ),
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const id = await app.telegramChats.ensure({ chat: "42", user: "42" });
  return { app, id, faux };
}

test("tasks_edit rolls back content when the destination is refused", async (t) => {
  const { app, id, faux } = await fixture(t);
  const task = await app.tasks.create({
    ...daily,
    conversationId: id,
    delivery: "none",
  });
  let error = "";
  faux.setResponses([
    async () => {
      app.store.run("DELETE FROM telegram_grants WHERE conversationId=?", id);
      return fauxAssistantMessage(
        fauxToolCall("tasks_edit", {
          taskId: task.id,
          title: "new",
          delivery: "origin",
        }),
        { stopReason: "toolUse" },
      );
    },
    async (transcript) => {
      const result = transcript.messages.find((m) => m.role === "toolResult");
      if (result?.isError) error = JSON.stringify(result.content);
      return fauxAssistantMessage("done");
    },
  ]);
  await app.submit(
    id,
    "edit",
    "rename and enable notifications",
    "telegram",
    "42",
  );
  await (await app.conversation(id)).waitForIdle(context);
  assert.match(error, /not connected and authorized/);
  assert.equal(app.tasks.get(task.id)?.title, task.title);
  assert.deepEqual(app.tasks.get(task.id), task);
});

test(
  "tasks_create cancelled in the scheduler queue leaves no schedule or receipt",
  { timeout: 10000 },
  async (t) => {
    const { app, id, faux } = await fixture(t);
    const conversation = await app.conversation(id);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Occupy the scheduler until the real tool joins the queue behind us.
    const head = app.tasks["serialize"](() => blocked);
    const tail = app.tasks["tail"];
    try {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("tasks_create", daily), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("done"),
      ]);
      await app.submit(id, "create", "create a schedule", "telegram", "42");
      while (app.tasks["tail"] === tail)
        await setImmediate(undefined, { signal: t.signal });
      const live = await app.harness.snapshot(
        LiveDoc,
        conversation.id,
        context,
      );
      const tool = live?.tools?.[0]?.taskId;
      assert.ok(tool);
      const stopping = conversation.abort(context);
      while (!(await app.harness.getTask(tool, context))?.abortRequested)
        await setImmediate(undefined, { signal: t.signal });
      release();
      await Promise.all([head, stopping]);
      assert.equal(app.tasks.list().length, 0);
      assert.equal(app.store.all("SELECT * FROM task_creations").length, 0);
    } finally {
      release();
    }
  },
);

test("send_attachment with an aborted context leaves the outbox empty", async (t) => {
  const { app, id } = await fixture(t);
  const tool = app["registry"]
    .snapshot()
    .tools()
    .find(({ tool }) => tool.name === "send_attachment")!.tool;
  const api = {
    conversationId: Number(id),
    taskId: 1,
    callId: "attach",
  } as ToolExecutionApi;
  const signal = AbortSignal.abort();
  const result = await tool
    .execute(
      { url: "https://example.test/file.pdf", kind: "document" },
      api,
      withAbortSignal(signal, context),
    )
    .catch((error: unknown) => error);
  assert.equal(
    app.store.all("SELECT id FROM deliveries WHERE media IS NOT NULL").length,
    0,
  );
  assert.equal(result, signal.reason);
});
