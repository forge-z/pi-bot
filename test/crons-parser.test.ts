import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Runtime } from "../src/runtime.js";
import { linkChat } from "./link-chat.js";
import {
  Telegram,
  type TelegramUpdate,
  type TelegramTransport,
} from "../src/telegram.js";
import type { TelegramReplyMarkup } from "../src/telegram-controls.js";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pi-cron-parser-"));
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const options = { dir, models, gateway: { catalog: async () => [] } };
  const app = await Runtime.open(options);
  const anchor = await app.create("Web anchor");
  linkChat(app, "100", "42", anchor);
  app.store.run(
    "INSERT INTO meta VALUES ('telegram:connection',?)",
    JSON.stringify({
      enabled: true,
      bot: { id: 123 },
      userId: "42",
      chatId: "100",
      conversationId: anchor,
    }),
  );
  app.store.run(
    "INSERT INTO credentials VALUES ('telegram:bot',?)",
    JSON.stringify({ botId: 123, token: "123:synthetic-token" }),
  );
  const owner = { chat: "100", user: "42", messageThreadId: 11 };
  const first = await app.telegramChats.ensure(owner);
  const makeTask = async (conversationId: string, title: string) => {
    const task = await app.tasks.create({
      title,
      prompt: "Instrução original",
      conversationId,
      kind: "cron",
      schedule: "0 9 * * *",
      timezone: "UTC",
      enabled: false,
    });
    app.store.run(
      "UPDATE tasks SET originSource='telegram',originConversationId=?,destinationChat='100',destinationUser='42',destinationBotId='123',destinationMessageThreadId=? WHERE id=?",
      conversationId,
      app.store.telegramThread(conversationId) ?? null,
      task.id,
    );
    return app.tasks.get(task.id)!;
  };
  type View = { text: string; markup?: TelegramReplyMarkup; messageId: number };
  const views: View[] = [],
    answers: string[] = [];
  let nextId = 1,
    nextMessage = 500;
  const transport: TelegramTransport = {
    send: async (_chat, text, opts) => {
      const messageId = nextMessage++;
      views.push({ text, markup: opts?.replyMarkup, messageId });
      return { message_id: messageId };
    },
    editMessage: async (_chat, messageId, text, markup) => {
      views.push({ text, markup, messageId });
      return true;
    },
    answerCallback: async (_id, text) => {
      answers.push(text);
    },
  };
  const bot = new Telegram(
    app,
    transport,
    ["42"],
    ["100"],
    "test_bot",
    true,
    123,
  );
  const send = async (text: string, replyId?: number) => {
    const id = nextId++;
    const update: TelegramUpdate = {
      update_id: id,
      message: {
        message_id: id,
        text,
        from: { id: 42 },
        chat: { id: 100, type: "private" },
        message_thread_id: 11,
        ...(replyId
          ? { reply_to_message: { message_id: replyId, from: { id: 123 } } }
          : {}),
      },
    };
    const result = await bot.receive(update);
    await bot.flush();
    return result;
  };
  const click = async (data: string) => {
    const update: TelegramUpdate = {
      update_id: nextId++,
      callback_query: {
        id: `query-${nextId}`,
        data,
        from: { id: 42 },
        message: {
          message_id: views.at(-1)?.messageId ?? 500,
          date: 1,
          from: { id: 123 },
          chat: { id: 100, type: "private" },
          message_thread_id: 11,
        },
      },
    };
    const result = await bot.receive(update);
    await bot.flush();
    return result;
  };
  const token = (pattern: RegExp) => {
    // Long previews are split into several deliveries; search backwards so the
    // newest matching button wins.
    for (let i = views.length - 1; i >= 0; i--) {
      const button = views[i].markup?.inline_keyboard
        .flat()
        .find((b) => pattern.test(b.text));
      if (button?.callback_data) {
        assert.ok(Buffer.byteLength(button.callback_data) <= 64);
        return button.callback_data;
      }
    }
    assert.fail(`Missing ${pattern}: ${JSON.stringify(views.at(-1))}`);
  };
  return {
    app,
    owner,
    anchor,
    first,
    views,
    answers,
    send,
    click,
    token,
    makeTask,
    async close() {
      await bot.drain();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Opens /crons, clicks Create schedule, and returns the reply prompt view. */
async function createPrompt(f: Awaited<ReturnType<typeof fixture>>) {
  await f.send("/crons");
  await f.click(f.token(/Create schedule/));
  return f.views.at(-1)!;
}

test("cron creation parser accepts a 5-field cron and an ISO once date, trimming every field", async () => {
  const f = await fixture();
  try {
    const cronPrompt = await createPrompt(f);
    await f.send(
      "  Relatório diário  \n  0 9 * * *  \n  America/Sao_Paulo  \nFazer o relatório",
      cronPrompt.messageId,
    );
    assert.match(f.views.at(-1)!.text, /Confirm this schedule/);
    await f.click(f.token(/Confirm create/));
    const created = f.app.tasks
      .list()
      .find((t) => t.conversationId === f.first)!;
    assert.equal(created.title, "Relatório diário");
    assert.equal(created.schedule, "0 9 * * *");
    assert.equal(created.timezone, "America/Sao_Paulo");
    assert.equal(created.prompt, "Fazer o relatório");
    assert.equal(created.kind, "cron");
    assert.equal(created.delivery, "web_telegram");
    assert.equal(f.app.tasks.list().length, 1);

    const oncePrompt = await createPrompt(f);
    await f.send(
      "Backup único\n2030-06-01T09:00:00-03:00\nUTC\nRodar uma vez",
      oncePrompt.messageId,
    );
    await f.click(f.token(/Confirm create/));
    const once = f.app.tasks.list().find((t) => t.kind === "once")!;
    assert.equal(once.schedule, "2030-06-01T09:00:00-03:00");
    assert.equal(once.nextRun, Date.parse("2030-06-01T09:00:00-03:00"));
    assert.equal(f.app.tasks.list().length, 2);
  } finally {
    await f.close();
  }
});

test("cron creation parser keeps spaces and quotes, splits CRLF, and preserves multi-line instructions", async () => {
  const f = await fixture();
  try {
    const prompt = await createPrompt(f);
    await f.send(
      'Relatório "diário" do time\n0 9 * * *\nAmerica/Sao_Paulo\nPasso 1 "citar" a base\n\nPasso 2   \nPasso 3   ',
      prompt.messageId,
    );
    await f.click(f.token(/Confirm create/));
    const created = f.app.tasks
      .list()
      .find((t) => t.conversationId === f.first)!;
    assert.equal(created.title, 'Relatório "diário" do time');
    // The instruction keeps its inner blank line and inner spaces; only the ends are trimmed.
    assert.equal(
      created.prompt,
      'Passo 1 "citar" a base\n\nPasso 2   \nPasso 3',
    );

    const crlfPrompt = await createPrompt(f);
    await f.send(
      "Tarefa CRLF\r\n0 9 * * *\r\nUTC\r\nPrimeira linha\r\nSegunda linha",
      crlfPrompt.messageId,
    );
    await f.click(f.token(/Confirm create/));
    const crlf = f.app.tasks.list().find((t) => t.title === "Tarefa CRLF")!;
    assert.equal(crlf.schedule, "0 9 * * *");
    assert.equal(crlf.timezone, "UTC");
    assert.equal(crlf.prompt, "Primeira linha\nSegunda linha");
  } finally {
    await f.close();
  }
});

test("cron creation parser rejects missing, empty, and blank-only fields, and the draft stays usable", async () => {
  const f = await fixture();
  try {
    const prompt = await createPrompt(f);
    for (const reply of [
      "Só título\n0 9 * * *\nUTC", // no instruction line
      "\n0 9 * * *\nUTC\nInstrução", // empty title
      "   \n0 9 * * *\nUTC\nInstrução", // blank-only title
      "Título\n   \nUTC\nInstrução", // blank-only schedule
      "Título\n0 9 * * *\n\nInstrução", // empty timezone
      "Título\n0 9 * * *\n   \nInstrução", // blank-only timezone
      "Título\n0 9 * * *\nUTC\n   ", // blank-only instruction
      "Título\n0 9 * * *\nUTC\n", // trailing newline is not an instruction
    ]) {
      await f.send(reply, prompt.messageId);
      assert.match(
        f.views.at(-1)!.text,
        /Provide a title, schedule, timezone, and instruction \(up to 12000 characters\). Use \/crons to start over./,
        `Expected rejection for: ${JSON.stringify(reply)}`,
      );
      assert.equal(f.app.tasks.list().length, 0);
    }
    // No invalid reply consumed the draft: a valid reply to the same prompt still parses.
    await f.send(
      "Título válido\n0 9 * * *\nUTC\nInstrução válida",
      prompt.messageId,
    );
    assert.match(f.views.at(-1)!.text, /Confirm this schedule/);
    await f.click(f.token(/Confirm create/));
    assert.equal(f.app.tasks.list().length, 1);
  } finally {
    await f.close();
  }
});

test("cron creation parser enforces the 12000-character limit on the whole reply", async () => {
  const f = await fixture();
  try {
    const prompt = await createPrompt(f);
    const head = "T\n0 9 * * *\nUTC\n";
    await f.send(head + "a".repeat(12000 - head.length), prompt.messageId);
    assert.ok(f.views.some((v) => /Confirm this schedule/.test(v.text)));
    await f.click(f.token(/Confirm create/));
    const created = f.app.tasks
      .list()
      .find((t) => t.conversationId === f.first)!;
    assert.equal(created.prompt.length, 12000 - head.length);

    const overPrompt = await createPrompt(f);
    await f.send(head + "a".repeat(12001 - head.length), overPrompt.messageId);
    assert.match(
      f.views.at(-1)!.text,
      /Provide a title, schedule, timezone, and instruction \(up to 12000 characters\)/,
    );
    assert.equal(f.app.tasks.list().length, 1);
  } finally {
    await f.close();
  }
});

test("cron creation parser defers schedule and title validation to confirmation and reports the exact reason", async () => {
  const f = await fixture();
  try {
    const badSchedule = await createPrompt(f);
    await f.send("Título\nnão é cron\nUTC\nInstrução", badSchedule.messageId);
    assert.match(f.views.at(-1)!.text, /Confirm this schedule/); // parsing accepts it
    await f.click(f.token(/Confirm create/));
    assert.match(f.answers.at(-1)!, /exactly 5 fields/);
    assert.equal(f.app.tasks.list().length, 0);

    const longTitle = await createPrompt(f);
    await f.send(
      `${"t".repeat(121)}\n0 9 * * *\nUTC\nInstrução`,
      longTitle.messageId,
    );
    await f.click(f.token(/Confirm create/));
    assert.match(
      f.answers.at(-1)!,
      /Title is invalid \(maximum 120 characters\)/,
    );
    assert.equal(f.app.tasks.list().length, 0);

    const pastOnce = await createPrompt(f);
    await f.send(
      "Passado\n2020-01-01T09:00:00Z\nUTC\nInstrução",
      pastOnce.messageId,
    );
    await f.click(f.token(/Confirm create/));
    assert.match(
      f.answers.at(-1)!,
      /one-time date must be ISO with Z\/offset and in the future/,
    );
    assert.equal(f.app.tasks.list().length, 0);
  } finally {
    await f.close();
  }
});

test("cron edit parser refuses oversized replies, keeps the field unchanged, and accepts a retry", async () => {
  const f = await fixture();
  try {
    const task = await f.makeTask(f.first, "Relatório original");
    await f.send("/crons");
    await f.click(f.token(/Relatório original/));
    await f.click(f.token(/Edit/));
    await f.click(f.token(/Title/));
    const prompt = f.views.at(-1)!;
    await f.send("t".repeat(12001), prompt.messageId);
    assert.match(f.views.at(-1)!.text, /expired|out of date/);
    assert.equal(f.app.tasks.get(task.id)!.title, "Relatório original");
    await f.send("Título curto", prompt.messageId);
    await f.click(f.token(/Confirm change/));
    assert.equal(f.app.tasks.get(task.id)!.title, "Título curto");
  } finally {
    await f.close();
  }
});
