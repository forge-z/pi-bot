import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { Runtime } from "../src/runtime.js";
import { configureTelegram, TelegramPolling } from "../src/telegram-polling.js";
import type { TelegramApi } from "../src/telegram-api.js";
import { TelegramTyping } from "../src/telegram-typing.js";

test("typing pulses once per group and stops when the lease ends", async () => {
  const chats: string[] = [];
  const typing = new TelegramTyping(async (chat) => {
    chats.push(chat);
  });
  const stop = typing.start(1, "-100", () => true, { messageThreadId: 7 });
  const stopOther = typing.start(2, "-100", () => true, {
    messageThreadId: 7,
  });
  await Promise.resolve();
  assert.deepEqual(chats, ["-100"]);
  stop();
  stopOther();
  const again = typing.start(3, "-100", () => true, { messageThreadId: 7 });
  await Promise.resolve();
  assert.deepEqual(chats, ["-100", "-100"]);
  again();
  typing.close();
});

test("a lease that is no longer active is dropped without throwing", () => {
  let live = true;
  let sends = 0;
  const typing = new TelegramTyping(async () => {
    sends += 1;
  });
  typing.start(1, "c", () => live);
  live = false;
  typing.check();
  typing.start(2, "c", () => true);
  assert.equal(sends, 2);
  typing.close();
});

test("a rejected typing send does not escape the lease", () => {
  const typing = new TelegramTyping(async () => {
    throw new Error("telegram down");
  });
  const stop = typing.start(1, "c", () => true);
  assert.equal(typeof stop, "function");
  stop();
  typing.close();
});

test("Telegram receive keeps typing active during a normal turn and forwards signal to sendChatAction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tg-typing-"));
  let releaseTurn!: () => void;
  const turnPaused = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const faux = fauxProvider();
  faux.setResponses([
    async () => {
      await turnPaused;
      return fauxAssistantMessage("Done.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const config = {
    token: "123:synthetic-test-token",
    users: ["42"],
    chats: ["-100123"],
  };
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
    initialize: (store) =>
      configureTelegram(store, config, { id: 123, username: "test_bot" }),
  });
  const typingSignals: Array<AbortSignal | undefined> = [];
  const api: TelegramApi = {
    call: async (method, _payload, signal) => {
      if (method === "sendChatAction") {
        typingSignals.push(signal);
        return await new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false), {
            once: true,
          });
        });
      }
      if (method === "sendMessage") return { message_id: 1 };
      return {};
    },
  };
  const polling = new TelegramPolling(app, api, config, { id: 123 });
  try {
    // Seed the topic conversation first so the chat has a selected conversation.
    await polling.engine.receive({
      update_id: 99,
      message: {
        message_id: 99,
        text: "/help",
        from: { id: 42 },
        chat: { id: -100123, type: "supergroup" },
        message_thread_id: 11,
      },
    });
    typingSignals.length = 0;

    // /status is a control command: its typing signal must be aborted once acceptClean finishes.
    await polling.engine.receive({
      update_id: 100,
      message: {
        message_id: 100,
        text: "/status",
        from: { id: 42 },
        chat: { id: -100123, type: "supergroup" },
        message_thread_id: 11,
      },
    });
    assert.equal(typingSignals.length, 1);
    assert.equal(
      typingSignals[0]?.aborted,
      true,
      "control command must abort sendChatAction signal",
    );

    // Normal message: typing must STAY active (not aborted) while the turn is running.
    await polling.engine.receive({
      update_id: 101,
      message: {
        message_id: 101,
        text: "hello slow turn",
        from: { id: 42 },
        chat: { id: -100123, type: "supergroup" },
        message_thread_id: 11,
      },
    });
    assert.equal(typingSignals.length, 2);
    assert.equal(
      typingSignals[1]?.aborted,
      false,
      "normal turn must keep typing active while request is pending",
    );
    releaseTurn();
  } finally {
    releaseTurn();
    await polling.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
