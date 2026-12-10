import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CommandError } from "../src/commands.js";
import { retryableError, Runtime } from "../src/runtime.js";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { configureTelegram, TelegramPolling } from "../src/telegram-polling.js";
import type { TelegramApi } from "../src/telegram-api.js";
import type { TelegramUpdate } from "../src/telegram.js";

const config = {
  token: "123:synthetic-only",
  users: ["42", "43"],
  chats: ["-100123", "-100456"],
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pi-telegram-resp-"));
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const options = {
    dir,
    models,
    gateway: { catalog: async () => [] },
    initialize: (store: Runtime["store"]) =>
      configureTelegram(store, config, { id: 123 }),
  };
  const app = await Runtime.open(options);
  return {
    dir,
    app,
    options,
    close: async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, maxAttempts = 300) {
  for (let n = 0; n < maxAttempts; n++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(check());
}

test("responde aviso de pedido em andamento quando turno está ocupado (sem spam e não para comandos)", async () => {
  const f = await fixture();
  try {
    const owner = { chat: "-100123", user: "42" };
    const convId = await f.app.telegramChats.ensure(owner);

    // Simula tool em andamento há mais de 10s
    const startTime = Date.now() - 15_000;
    (
      f.app as unknown as { activeToolStarts: Map<string, number> }
    ).activeToolStarts.set(convId, startTime);

    assert.equal(f.app.isTurnBusyWithTool(convId), true);

    const polling = new TelegramPolling(
      f.app,
      {
        call: async () => ({}),
      } as unknown as TelegramApi,
      config,
      { id: 123 },
    );

    // Mensagem de texto normal recebida
    await polling.engine.receive({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 42, is_bot: false },
        chat: { id: -100123, type: "supergroup" },
        text: "Outro pedido",
        date: 1000,
      },
    });

    // Deve ter enfileirado a mensagem de aviso nas deliveries
    const deliveries = f.app.store.all<{ text: string }>(
      "SELECT text FROM deliveries WHERE chat=? ORDER BY rowid",
      "-100123",
    );
    assert.ok(
      deliveries.some((d) => d.text.includes("your message joined that work")),
      "aviso enviado ao usuário",
    );

    const countBefore = deliveries.filter((d) =>
      d.text.includes("your message joined that work"),
    ).length;
    assert.equal(countBefore, 1);

    // Segunda mensagem durante a mesma ferramenta ocupada NÃO duplica aviso (sem spam)
    await polling.engine.receive({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 42, is_bot: false },
        chat: { id: -100123, type: "supergroup" },
        text: "Mais uma pergunta",
        date: 1001,
      },
    });

    const deliveriesAfter = f.app.store.all<{ text: string }>(
      "SELECT text FROM deliveries WHERE chat=? ORDER BY rowid",
      "-100123",
    );
    const countAfter = deliveriesAfter.filter((d) =>
      d.text.includes("your message joined that work"),
    ).length;
    assert.equal(countAfter, 1, "não repete aviso para a mesma ferramenta");

    // Mensagem que é um comando NÃO deve receber aviso de ocupado
    await polling.engine.receive({
      update_id: 3,
      message: {
        message_id: 12,
        from: { id: 42, is_bot: false },
        chat: { id: -100123, type: "supergroup" },
        text: "/status",
        date: 1002,
      },
    });

    const deliveriesCmd = f.app.store.all<{ text: string }>(
      "SELECT text FROM deliveries WHERE chat=? ORDER BY rowid",
      "-100123",
    );
    const countCmd = deliveriesCmd.filter((d) =>
      d.text.includes("your message joined that work"),
    ).length;
    assert.equal(countCmd, 1, "comandos não disparam aviso de ocupado");

    await polling.close();
  } finally {
    await f.close();
  }
});

test("updates de chats diferentes rodam em paralelo e offset avança apenas de forma contígua", async () => {
  const f = await fixture();
  try {
    const executed: number[] = [];
    let resolveSlow: (() => void) | undefined;
    const slowPromise = new Promise<void>((r) => {
      resolveSlow = r;
    });

    const api: TelegramApi = {
      call: async (method, payload) => {
        if (method === "getWebhookInfo") return { url: "" };
        if (method === "setMyCommands") return true;
        if (method === "getUpdates") {
          const offset = (payload as { offset?: number })?.offset;
          if (offset === undefined || offset === 1) {
            return [
              {
                update_id: 1, // Chat A: lento
                message: {
                  message_id: 1,
                  from: { id: 42, is_bot: false },
                  chat: { id: -100123, type: "supergroup" },
                  text: "mensagem lenta no chat A",
                  date: 100,
                },
              },
              {
                update_id: 2, // Chat B: rápido
                message: {
                  message_id: 2,
                  from: { id: 43, is_bot: false },
                  chat: { id: -100456, type: "supergroup" },
                  text: "mensagem rápida no chat B",
                  date: 101,
                },
              },
              {
                update_id: 3, // Callback query
                callback_query: {
                  id: "cb_3",
                  from: { id: 43, is_bot: false },
                  data: JSON.stringify({ kind: "model", menu: "noop" }),
                  message: {
                    message_id: 90,
                    from: { id: 123 },
                    chat: { id: -100456, type: "supergroup" },
                  },
                },
              },
            ];
          }
          await new Promise((r) => setTimeout(r, 20));
          return [];
        }
        return {};
      },
    };

    const polling = new TelegramPolling(f.app, api, config, { id: 123 });

    // Mock engine.receive para simular update 1 lento e update 2/3 rápidos
    const origReceive = polling.engine.receive.bind(polling.engine);
    polling.engine.receive = async (
      update: TelegramUpdate,
      signal?: AbortSignal,
    ) => {
      if (update.update_id === 1) {
        await slowPromise;
      }
      executed.push(update.update_id);
      return origReceive(update, signal);
    };

    polling.start();

    // Update 2 e 3 devem completar antes do update 1 terminar
    await until(() => executed.includes(2) && executed.includes(3));
    assert.ok(!executed.includes(1), "update 1 ainda está em andamento");

    // O offset NÃO pode ter avançado para 3 ou 4 ainda, pois o update 1 não completou
    const offsetKey = "telegram:offset:123";
    const metaDuring = f.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      offsetKey,
    );
    assert.equal(metaDuring, undefined, "offset não avança sem completar o 1");

    // Agora resolve o update 1
    resolveSlow?.();
    await until(() => executed.includes(1));

    // Agora que 1 completou, o offset deve avançar para 4 (1, 2 e 3 todos completos)
    await until(() => {
      const row = f.app.store.get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        offsetKey,
      );
      return row?.value === "4";
    });

    const metaAfter = f.app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      offsetKey,
    );
    assert.equal(
      metaAfter?.value,
      "4",
      "offset avançou de forma contígua para 4",
    );

    await polling.close();
  } finally {
    await f.close();
  }
});

test("a retryable update settles and replies after 8 attempts", async (t) => {
  const f = await fixture();
  const sent: string[] = [];
  f.app.tasks.start = () => {};
  f.app.options.redact = (text) =>
    text.replaceAll("sk-live-secret", "[REDACTED]");
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const polling = new TelegramPolling(
    f.app,
    {
      call: async (method: string, payload?: Record<string, unknown>) => {
        if (method === "getUpdates") {
          const offset = Number((payload as { offset?: number }).offset ?? 0);
          if (offset > 1) return [];
          return [
            {
              update_id: 1,
              message: {
                message_id: 10,
                from: { id: 42, is_bot: false },
                chat: { id: -100123, type: "supergroup" },
                text: "oi",
                date: 1,
              },
            },
          ];
        }
        if (method === "sendMessage") {
          sent.push(String((payload as { text?: string }).text ?? ""));
          return { message_id: 11 };
        }
        return {};
      },
    } as unknown as TelegramApi,
    config,
    { id: 123 },
  );
  polling.engine.receive = async () => {
    throw retryableError(new CommandError("route failed sk-live-secret"));
  };
  try {
    polling.start();
    for (let step = 0; step < 12 && sent.length === 0; step += 1) {
      const kicked = delay(100);
      t.mock.timers.tick(31_000);
      await kicked;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].includes("sk-live-secret"), false);
    assert.match(sent[0], /\[REDACTED\]/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      f.app.store.get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        "telegram:offset:123",
      )?.value,
      "2",
    );
  } finally {
    t.mock.timers.reset();
    await polling.close();
    await f.close();
  }
});

test("polling waits while only in-flight updates come back, reads the offset once and wakes when one settles", async (t) => {
  const f = await fixture();
  f.app.tasks.start = () => {};
  f.app.store.run("INSERT INTO meta VALUES ('telegram:offset:123','1')");
  const offsetReads: unknown[] = [];
  const get = f.app.store.get.bind(f.app.store);
  f.app.store.get = ((sql: string, ...args: (string | number | null)[]) => {
    if (args[0] === "telegram:offset:123") offsetReads.push(args[0]);
    return get(sql, ...args);
  }) as typeof f.app.store.get;
  const offsets: unknown[] = [];
  const polling = new TelegramPolling(
    f.app,
    {
      call: async (
        method: string,
        payload?: { offset?: number },
        signal?: AbortSignal,
      ) => {
        if (method !== "getUpdates") return {};
        offsets.push(payload?.offset);
        // Telegram answers at once while update 1 is not acknowledged.
        if ((payload?.offset ?? 0) <= 1)
          return [
            {
              update_id: 1,
              message: {
                message_id: 10,
                from: { id: 42, is_bot: false },
                chat: { id: -100123, type: "supergroup" },
                text: "oi",
                date: 1,
              },
            },
          ];
        // Long poll: nothing new, the server holds the request.
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    } as unknown as TelegramApi,
    config,
    { id: 123 },
  );
  let release: (() => void) | undefined;
  const received = new Promise<void>((resolve) => {
    polling.engine.receive = () =>
      new Promise<undefined>((done) => {
        release = () => done(undefined);
        resolve();
      });
  });
  const settle = async () => {
    for (let n = 0; n < 10; n++)
      await new Promise((resolve) => setImmediate(resolve));
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    polling.start();
    await received;
    await settle();
    const before = offsets.length;
    // One second with update 1 still running.
    for (let step = 0; step < 10; step++) {
      t.mock.timers.tick(100);
      await settle();
    }
    assert.ok(
      offsets.length - before <= 2,
      `getUpdates calls in 1 s while busy: ${offsets.length - before}`,
    );
    assert.equal(offsetReads.length, 1, "the offset is read once per run");
    // Settling update 1 polls again at once with the new offset, no timer.
    release!();
    await settle();
    assert.equal(offsets.at(-1), 2);
    assert.equal(
      get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        "telegram:offset:123",
      )?.value,
      "2",
    );
    assert.equal(offsetReads.length, 1);
  } finally {
    release?.();
    t.mock.timers.reset();
    await polling.close();
    await f.close();
  }
});

test("isTurnBusy lists MCP calls once", async () => {
  const f = await fixture();
  try {
    const convId = await f.app.telegramChats.ensure({
      chat: "-100123",
      user: "42",
    });
    let lists = 0;
    (
      f.app as unknown as {
        mcpCalls: { list: () => []; close: () => Promise<void> };
      }
    ).mcpCalls = {
      list: () => {
        lists++;
        return [];
      },
      close: async () => {},
    };
    assert.equal(f.app.isTurnBusy(convId), false);
    assert.equal(lists, 1);
  } finally {
    await f.close();
  }
});
