import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage,
  type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../src/runtime.js";
import { linkChat } from "./link-chat.js";

import { Telegram, type TelegramUpdate } from "../src/telegram.js";
import type { TelegramReplyMarkup } from "../src/telegram-controls.js";
import { discardTelegramControls } from "../src/telegram-controls.js";
import { accountProvider } from "../src/provider-accounts.js";

const message = (id: number, text: string): TelegramUpdate => ({
  update_id: id,
  message: {
    message_id: id,
    text,
    from: { id: 42 },
    chat: { id: 100, type: "private" },
    message_thread_id: 11,
  },
});
const callback = (id: number, data: string): TelegramUpdate => ({
  update_id: id,
  callback_query: {
    id: `query-${id}`,
    data,
    from: { id: 42 },
    message: {
      message_id: 500,
      date: 1,
      from: { id: 123 },
      chat: { id: 100, type: "private" },
      message_thread_id: 11,
    },
  },
});
interface View {
  text: string;
  markup: TelegramReplyMarkup;
}
async function fixture(
  extra?: (models: MutableModels, second: FauxProviderHandle) => void,
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-model-menu-"));
  const models = createModels();
  const first = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
  const second = fauxProvider({
    provider: "second",
    models: Array.from({ length: 19 }, (_, i) => ({
      id: `model-${i}`,
      name: `Modelo ${i}`,
      reasoning: i !== 0,
    })),
  });
  first.provider = { ...first.provider, name: "Primeiro" };
  second.provider = { ...second.provider, name: "Segundo" };
  models.setProvider(first.provider);
  models.setProvider(second.provider);
  models.setProvider({
    ...fauxProvider({ provider: "inactive" }).provider,
    name: "Desconectado",
    auth: {},
  });
  extra?.(models, second);
  const options = { dir, models, gateway: { catalog: async () => [] } };
  let app = await Runtime.open(options);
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
    JSON.stringify({ botId: 123, token: "123:synthetic-private-token" }),
  );
  const views: View[] = [];
  const edits: { chat: string; messageId: number }[] = [];
  const answers: string[] = [];
  let editFails = false;
  const engine = () =>
    new Telegram(
      app,
      {
        send: async (_chat, text, options) => {
          if (options?.replyMarkup)
            views.push({ text, markup: options.replyMarkup });
          return { message_id: 500 };
        },
        ...{
          editMessage: async (
            chat: string,
            messageId: number,
            text: string,
            markup: TelegramReplyMarkup,
          ) => {
            edits.push({ chat, messageId });
            if (editFails) throw new Error("Synthetic edit unavailable");
            views.push({ text, markup });
            return true;
          },
        },
        answerCallback: async (_id, text) => {
          answers.push(text);
        },
      },
      ["42"],
      ["100"],
      "test_bot",
      true,
      123,
    );
  let bot = engine();
  let nextId = 1;
  const send = async (text: string) => {
    const result = await bot.receive(message(nextId++, text));
    await bot.flush();
    return result;
  };
  const click = async (
    data: string,
    alter?: (update: TelegramUpdate) => void,
  ) => {
    const update = callback(nextId++, data);
    alter?.(update);
    const result = await bot.receive(update);
    await bot.flush();
    return result;
  };
  const token = (label: RegExp) => {
    const button = views
      .at(-1)
      ?.markup.inline_keyboard.flat()
      .find((b) => label.test(b.text));
    assert.ok(
      button?.callback_data,
      `Missing button ${label}: ${JSON.stringify(views.at(-1))}`,
    );
    return button.callback_data;
  };
  return {
    get app() {
      return app;
    },
    get bot() {
      return bot;
    },
    models,
    first,
    second,
    anchor,
    views,
    edits,
    answers,
    send,
    click,
    token,
    failEdits() {
      editFails = true;
    },
    async restart(bootstrap: { provider?: string; modelId?: string } = {}) {
      await bot.drain();
      await app.close();
      app = await Runtime.open({ ...options, ...bootstrap });
      bot = engine();
    },
    async close() {
      await bot.drain();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("/model opens configured providers with counts, current marker and cancel, without changing defaults", async () => {
  const f = await fixture();
  try {
    const before = f.app.settings.defaults();
    const result = (await f.send("/model")) as { conversationId: string };
    assert.notEqual(result.conversationId, f.anchor);
    assert.match(f.views.at(-1)!.text, /Model settings/);
    assert.match(f.views.at(-1)!.text, /faux-1/);
    f.token(/✓.*Primeiro.*\(1\)/);
    f.token(/Segundo.*\(19\)/);
    f.token(/Cancel/);
    assert.doesNotMatch(
      JSON.stringify(f.views),
      /Desconectado|synthetic-private-token/,
    );
    assert.deepEqual(f.app.settings.defaults(), before);
    assert.deepEqual(await f.app.settings.conversation(f.anchor), before);
    assert.equal(f.app.store.all("SELECT * FROM requests").length, 0);
  } finally {
    await f.close();
  }
});

test("provider and model pages edit the original menu, support back and invalidate older callbacks", async () => {
  const f = await fixture();
  try {
    await f.send("/model");
    const provider = f.token(/Segundo/);
    await f.click(provider);
    assert.match(f.views.at(-1)!.text, /Segundo/);
    const stale = f.token(/Modelo 0 · model-0$/);
    await f.click(f.token(/Next/));
    assert.doesNotMatch(JSON.stringify(f.views.at(-1)), /Modelo 0"/);
    const before = f.views.length;
    await f.click(stale);
    assert.equal(f.views.length, before);
    assert.match(f.answers.at(-1)!, /expir|changed|out of date/i);
    await f.click(f.token(/Back to providers/));
    f.token(/✓.*Primeiro/);
    assert.ok(f.edits.length >= 3);
    assert.ok(f.edits.every((e) => e.chat === "100" && e.messageId === 500));
    await f.click(f.token(/Primeiro/));
    f.token(/✓.*faux-1/);
  } finally {
    await f.close();
  }
});

test("cross-provider choice clamps thinking, keeps topic, history, other conversations and global default across reboot", async () => {
  const f = await fixture();
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    const id = result.conversationId;
    f.first.setResponses([fauxAssistantMessage("Histórico preservado")]);
    await f.send("Mensagem anterior à troca");
    await (await f.app.conversation(id)).waitForIdle(context);
    await f.bot.flush();
    // Reopen after the response so the menu refers to this idle conversation.
    await f.send("/model");
    const task = await f.app.tasks.create(
      {
        title: "Cron futuro",
        prompt: "Synthetic cron",
        conversationId: id,
        kind: "cron",
        schedule: "0 0 1 1 *",
        timezone: "Etc/UTC",
        delivery: "web_telegram",
      },
      "synthetic-test",
      {
        source: "telegram",
        conversationId: id,
        requestId: f.app.store.get<{ requestId: string }>(
          "SELECT requestId FROM request_telegram_routes WHERE conversationId=? LIMIT 1",
          id,
        )!.requestId,
      },
    );
    const taskBefore = f.app.tasks.get(task.id);
    const before = f.app.settings.defaults();
    const bindings = f.app.store.all("SELECT * FROM telegram_topic_selection");
    const grants = f.app.store.all("SELECT * FROM telegram_grants");
    const snapshot = await f.app.snapshot(id);
    assert.ok(snapshot.view.entries.length > 0);
    await f.click(f.token(/Segundo/));
    const choice = f.token(/Modelo 0 · model-0$/);
    await f.restart();
    await f.click(choice);
    const selected = { provider: "second", modelId: "model-0", effort: "off" };
    assert.deepEqual(await f.app.settings.conversation(id), selected);
    assert.match(f.views.at(-1)!.text, /only this conversation/i);
    assert.match(f.views.at(-1)!.text, /persists after a restart/);
    assert.deepEqual(
      f.app.store.all("SELECT * FROM telegram_topic_selection"),
      bindings,
    );
    assert.deepEqual(f.app.store.all("SELECT * FROM telegram_grants"), grants);
    assert.deepEqual(f.app.tasks.get(task.id), taskBefore);
    assert.deepEqual(
      (await f.app.snapshot(id)).view.entries,
      snapshot.view.entries,
    );
    await f.restart({ provider: "second", modelId: "model-18" });
    assert.deepEqual(await f.app.settings.conversation(id), selected);
    assert.deepEqual(f.app.settings.defaults(), before);
    assert.deepEqual(await f.app.settings.conversation(f.anchor), before);
    assert.deepEqual(
      await f.app.settings.conversation(await f.app.create()),
      before,
    );
    await f.click(choice);
    assert.deepEqual(await f.app.settings.conversation(id), selected);
    await f.send("/model");
    f.token(/✓.*Segundo/);
    await f.click(f.token(/Primeiro/));
    await f.click(f.token(/faux-1/));
    assert.equal((await f.app.settings.conversation(id)).provider, "faux");
  } finally {
    await f.close();
  }
});

test("cancel and changed conversation model make old controls inert", async () => {
  const f = await fixture();
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    const original = await f.app.settings.conversation(result.conversationId);
    const provider = f.token(/Segundo/);
    await f.click(f.token(/Cancel/));
    assert.equal(f.views.at(-1)!.markup.inline_keyboard.length, 0);
    await f.click(provider);
    assert.deepEqual(
      await f.app.settings.conversation(result.conversationId),
      original,
    );
    await f.send("/model");
    await f.click(f.token(/Segundo/));
    const old = f.token(/Modelo 0 · model-0$/);
    // Changed out of band: the command surface with arguments is gone, the
    // invariant still is that the old buttons become inert.
    await f.app.settings.saveConversation(result.conversationId, {
      provider: original.provider,
      modelId: original.modelId,
      effort: "low",
    });
    await f.click(old);
    assert.match(f.answers.at(-1)!, /changed|out of date/i);
    assert.equal(
      (await f.app.settings.conversation(result.conversationId)).effort,
      "low",
    );
  } finally {
    await f.close();
  }
});

test("model callbacks reject wrong owner, chat, topic, bot, expired and nonexistent tokens", async () => {
  const f = await fixture();
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    const before = await f.app.settings.conversation(result.conversationId);
    const provider = f.token(/Segundo/);
    for (const alter of [
      (u: TelegramUpdate) => {
        u.callback_query!.from.id = 99;
      },
      (u: TelegramUpdate) => {
        u.callback_query!.message!.chat.id = 200;
      },
      (u: TelegramUpdate) => {
        u.callback_query!.message!.message_thread_id = 22;
      },
      (u: TelegramUpdate) => {
        u.callback_query!.message!.from!.id = 124;
      },
    ])
      await f.click(provider, alter);
    await f.click(`pi:${"0".repeat(32)}`);
    assert.equal(f.views.length, 1);
    const key = `telegram:button:${provider}`;
    const value = JSON.parse(
      f.app.store.get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        key,
      )!.value,
    );
    value.expiresAt = 0;
    f.app.store.run(
      "UPDATE meta SET value=? WHERE key=?",
      JSON.stringify(value),
      key,
    );
    await f.click(provider);
    assert.equal(f.views.length, 1);
    assert.deepEqual(
      await f.app.settings.conversation(result.conversationId),
      before,
    );
  } finally {
    await f.close();
  }
});

test("catalog removal or disconnected provider never applies a stale model choice", async () => {
  const f = await fixture();
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    await f.click(f.token(/Segundo/));
    const choice = f.token(/Modelo 0 · model-0$/);
    f.models.setProvider({ ...f.second.provider, getModels: () => [] });
    await f.click(choice);
    assert.equal(
      (await f.app.settings.conversation(result.conversationId)).provider,
      "faux",
    );
    assert.match(f.answers.at(-1)!, /catalog|available/i);
    await f.send("/model");
    await f.click(f.token(/Segundo.*\(0\)/));
    assert.match(f.views.at(-1)!.text, /No model available/);
    f.token(/Back/);
    f.models.setProvider(f.second.provider);
    await f.send("/model");
    await f.click(f.token(/Segundo/));
    const revoked = f.token(/Modelo 0 · model-0$/);
    f.models.setProvider({ ...f.second.provider, auth: {} });
    await f.click(revoked);
    assert.equal(
      (await f.app.settings.conversation(result.conversationId)).provider,
      "faux",
    );
    assert.match(f.answers.at(-1)!, /configured|available/i);
  } finally {
    await f.close();
  }
});

test("no configured providers offers only cancellation and a failed edit falls back to a new routed menu", async () => {
  const f = await fixture();
  try {
    f.models.setProvider({ ...f.first.provider, auth: {} });
    f.models.setProvider({ ...f.second.provider, auth: {} });
    await f.send("/model");
    assert.match(f.views.at(-1)!.text, /No configured provider/);
    assert.equal(f.views.at(-1)!.markup.inline_keyboard.flat().length, 1);
    f.models.setProvider(f.first.provider);
    f.models.setProvider(f.second.provider);
    await f.send("/model");
    f.failEdits();
    await f.click(f.token(/second|Segundo/));
    f.token(/Modelo 0 · model-0$/);
    assert.equal(f.app.store.all("SELECT * FROM requests").length, 0);
  } finally {
    await f.close();
  }
});

test("provider pages are bounded and duplicate model callbacks configure only once", async (t) => {
  const f = await fixture();
  try {
    for (let i = 0; i < 10; i++) {
      const extra = fauxProvider({ provider: `extra-${i}` });
      f.models.setProvider({ ...extra.provider, name: `Extra ${i}` });
    }
    await f.send("/model");
    await f.click(f.token(/Next/));
    f.token(/Extra 9/);
    await f.click(f.token(/Previous/));
    await f.click(f.token(/Segundo/));
    const choice = f.token(/Modelo 0 · model-0$/);
    const save = f.app.settings.saveConversation.bind(f.app.settings);
    let changes = 0;
    t.mock.method(
      f.app.settings,
      "saveConversation",
      (...args: Parameters<typeof save>) => {
        changes++;
        return save(...args);
      },
    );
    await Promise.all([f.click(choice), f.click(choice)]);
    assert.equal(changes, 1);
    assert.ok(
      f.views.every((v) =>
        v.markup.inline_keyboard
          .flat()
          .every((b) => Buffer.byteLength(b.callback_data ?? "") <= 64),
      ),
    );
  } finally {
    await f.close();
  }
});

test("revocation and regrant while configure inspects the conversation invalidates the old menu", async (t) => {
  const f = await fixture();
  let release = () => {};
  try {
    const original = (await f.send("/model")) as { conversationId: string };
    await f.click(f.token(/Segundo/));
    const choice = f.token(/Modelo 0 · model-0$/);
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inspect = f.app.harness.inspect.bind(f.app.harness);
    t.mock.method(
      f.app.harness,
      "inspect",
      async (...args: Parameters<typeof inspect>) => {
        const result = await inspect(...args);
        entered();
        await gate;
        return result;
      },
    );
    const work = f.click(choice);
    await waiting;
    f.app.store.run(
      "DELETE FROM telegram_grants WHERE conversationId=?",
      original.conversationId,
    );
    f.app.store.run(
      "INSERT INTO telegram_grants VALUES ('100','42',?)",
      original.conversationId,
    );
    release();
    await work;
    assert.equal(
      (await f.app.settings.conversation(original.conversationId)).provider,
      "faux",
    );
    assert.match(f.answers.at(-1)!, /authoriz|out of date/);
  } finally {
    release();
    await f.close();
  }
});

test("revocation followed by regrant never revives old menus and permanent cleanup removes menu metadata", async () => {
  const f = await fixture();
  try {
    const original = (await f.send("/model")) as { conversationId: string };
    await f.click(f.token(/Segundo/));
    const choice = f.token(/Modelo 0 · model-0$/);
    f.app.store.run(
      "DELETE FROM telegram_grants WHERE conversationId=?",
      original.conversationId,
    );
    f.app.store.run(
      "INSERT INTO telegram_grants VALUES ('100','42',?)",
      original.conversationId,
    );
    await f.click(choice);
    assert.equal(
      (await f.app.settings.conversation(original.conversationId)).provider,
      "faux",
    );
    assert.ok(
      f.app.store.get(
        "SELECT 1 FROM meta WHERE key GLOB 'telegram:model-menu:*'",
      ),
    );
    discardTelegramControls(f.app.store, original.conversationId, true);
    assert.equal(
      f.app.store.get(
        "SELECT 1 FROM meta WHERE key GLOB 'telegram:model-menu:*'",
      ),
      undefined,
    );
  } finally {
    await f.close();
  }
});

// Synthetic values only. None of them is a real credential.
const ACCOUNT_KEY = "synthetic-account-key-trabalho-0001";
const DEFAULT_KEY = "synthetic-account-key-default-0002";

test("/model lists provider × account × model; the chosen account id round-trips through the menu", async () => {
  const f = await fixture((models, second) => {
    models.setProvider({
      ...fauxProvider({ provider: "third", models: [{ id: "t-1" }] }).provider,
      name: "Terceiro",
    });
    const account = (
      id: string,
      label: string,
      key: () => string | undefined,
    ) =>
      models.setProvider(accountProvider(second.provider, { id, label }, key));
    account("second:trabalho", "Trabalho", () => ACCOUNT_KEY);
    // No credential, and a credential source that fails: neither is listed nor breaks the list.
    account("second:vazia", "Vazia", () => undefined);
    account("second:quebrada", "Quebrada", () => {
      throw new Error("unreadable credential file");
    });
  });
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    const id = result.conversationId;
    const labels = f.views
      .at(-1)!
      .markup.inline_keyboard.flat()
      .map((b) => b.text);
    // Accounts sit right after their provider, not at the end of the registry.
    assert.deepEqual(labels.slice(0, 4), [
      "✓ Primeiro (1)",
      "Segundo (19)",
      "Segundo · Trabalho (19)",
      "Terceiro (1)",
    ]);
    assert.doesNotMatch(
      JSON.stringify(f.views),
      /Vazia|Quebrada|synthetic-account-key/,
    );
    await f.click(f.token(/Segundo · Trabalho/));
    assert.match(
      f.views.at(-1)!.text,
      /Select a model from Segundo · Trabalho/,
    );
    await f.click(f.token(/Modelo 3 · model-3$/));
    const saved = await f.app.settings.conversation(id);
    assert.equal(saved.provider, "second:trabalho");
    assert.equal(saved.modelId, "model-3");
    // Reopening shows the exact id and marks the same account and model.
    await f.send("/model");
    assert.match(f.views.at(-1)!.text, /Current: second:trabalho\/model-3/);
    f.token(/^✓ Segundo · Trabalho \(19\)$/);
    f.token(/^Segundo \(19\)$/);
    await f.click(f.token(/Segundo · Trabalho/));
    f.token(/^✓ Modelo 3 · model-3$/);
    // The menu accepts the id it handed out again.
    await f.click(f.token(/Modelo 4 · model-4$/));
    assert.deepEqual(
      (({ provider, modelId }) => ({ provider, modelId }))(
        await f.app.settings.conversation(id),
      ),
      { provider: "second:trabalho", modelId: "model-4" },
    );
    assert.doesNotMatch(JSON.stringify(f.views), /synthetic-account-key/);
  } finally {
    await f.close();
  }
});

test("switching account keeps the open conversation; the next call uses the new account", async () => {
  const calls: { provider: string; apiKey?: string }[] = [];
  const previous = process.env.SECOND_SYNTHETIC_KEY;
  process.env.SECOND_SYNTHETIC_KEY = DEFAULT_KEY;
  const f = await fixture((models, second) => {
    const record = (provider: string, apiKey?: string) =>
      calls.push({ provider, apiKey });
    const recording: Provider = {
      ...second.provider,
      auth: {
        apiKey: {
          name: "Second key",
          resolve: async ({ ctx, credential }) => {
            const key =
              credential?.key ?? (await ctx.env("SECOND_SYNTHETIC_KEY"));
            return key ? { auth: { apiKey: key }, source: "test" } : undefined;
          },
        },
      },
      stream: (model, context, options) => {
        record(model.provider, options?.apiKey);
        return second.provider.stream(model, context, options);
      },
      streamSimple: (model, context, options) => {
        record(model.provider, options?.apiKey);
        return second.provider.streamSimple(model, context, options);
      },
    };
    models.setProvider(recording);
    models.setProvider(
      accountProvider(
        recording,
        { id: "second:trabalho", label: "Trabalho" },
        () => ACCOUNT_KEY,
      ),
    );
  });
  try {
    const result = (await f.send("/model")) as { conversationId: string };
    const id = result.conversationId;
    await f.click(f.token(/^Segundo \(19\)$/));
    await f.click(f.token(/Modelo 1 · model-1$/));
    f.second.setResponses([
      fauxAssistantMessage("Resposta da conta padrão"),
      fauxAssistantMessage("Resposta da conta Trabalho"),
    ]);
    await f.send("Antes da troca");
    await (await f.app.conversation(id)).waitForIdle(context);
    await f.bot.flush();
    assert.equal(calls.at(-1)?.apiKey, DEFAULT_KEY);
    const before = (await f.app.snapshot(id)).view.entries;
    assert.ok(before.length > 0);

    await f.send("/model");
    await f.click(f.token(/Segundo · Trabalho/));
    await f.click(f.token(/Modelo 1 · model-1$/));
    assert.equal(
      (await f.app.settings.conversation(id)).provider,
      "second:trabalho",
    );
    // The switch itself neither calls the model nor rewrites the transcript.
    assert.equal(calls.length, 1);
    assert.deepEqual((await f.app.snapshot(id)).view.entries, before);

    const next = (await f.send("Depois da troca")) as {
      conversationId: string;
    };
    assert.equal(next.conversationId, id);
    await (await f.app.conversation(id)).waitForIdle(context);
    await f.bot.flush();
    assert.equal(calls.length, 2);
    // The base API still sees its real provider id; the credential is the account's.
    assert.deepEqual(calls.at(-1), { provider: "second", apiKey: ACCOUNT_KEY });
    const after = (await f.app.snapshot(id)).view.entries;
    assert.deepEqual(after.slice(0, before.length), before);
    assert.ok(after.length > before.length);
    assert.doesNotMatch(JSON.stringify(f.views), /synthetic-account-key/);
  } finally {
    await f.close();
    if (previous === undefined) delete process.env.SECOND_SYNTHETIC_KEY;
    else process.env.SECOND_SYNTHETIC_KEY = previous;
  }
});
