import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { HEALTH_REFRESH_MS, healthWriter } from "../src/health-file.js";
import { Runtime } from "../src/runtime.js";
import type { TelegramApi } from "../src/telegram-api.js";
import { configureTelegram, TelegramPolling } from "../src/telegram-polling.js";

const epoch = 1_800_000_000_000;

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-health-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function read(dir: string) {
  return JSON.parse(await readFile(join(dir, "health.json"), "utf8")) as {
    at: number;
  } & Record<string, unknown>;
}

const jobs = { enabled: true, open_rows: 0, manifests_count: 1 };

test("N calls in the same second with the same content write health.json once", async (t) => {
  const dir = await temp(t);
  let now = epoch;
  const write = healthWriter(dir, () => now);
  let writes = 0;
  for (let call = 0; call < 10; call++) {
    now = epoch + call * 100;
    if (write({ jobs_poller: jobs })) writes++;
  }
  assert.equal(writes, 1);
  assert.deepEqual(await read(dir), { at: epoch, jobs_poller: jobs });
});

test("a change in content writes immediately", async (t) => {
  const dir = await temp(t);
  let now = epoch;
  const write = healthWriter(dir, () => now);
  assert.equal(write({ jobs_poller: jobs }), true);
  now = epoch + 1;
  const changed = { ...jobs, open_rows: 1 };
  assert.equal(write({ jobs_poller: changed }), true);
  assert.deepEqual(await read(dir), { at: epoch + 1, jobs_poller: changed });
  now = epoch + 2;
  assert.equal(write({ jobs_poller: changed }), false);
  assert.deepEqual(await read(dir), { at: epoch + 1, jobs_poller: changed });
});

test("the same content is written again once 30 seconds have passed", async (t) => {
  const dir = await temp(t);
  let now = epoch;
  const write = healthWriter(dir, () => now);
  assert.equal(HEALTH_REFRESH_MS, 30_000);
  assert.equal(write({ waiting: "setup" }), true);
  now = epoch + HEALTH_REFRESH_MS - 1;
  assert.equal(write({ waiting: "setup" }), false);
  assert.equal((await read(dir)).at, epoch);
  now = epoch + HEALTH_REFRESH_MS;
  assert.equal(write({ waiting: "setup" }), true);
  assert.deepEqual(await read(dir), {
    at: epoch + HEALTH_REFRESH_MS,
    waiting: "setup",
  });
});

test("health.json keeps its shape: at first, then the state, by rename with mode 0600", async (t) => {
  const dir = await temp(t);
  const file = join(dir, "health.json");
  healthWriter(dir, () => epoch)({ jobs_poller: jobs });
  assert.equal(
    await readFile(file, "utf8"),
    JSON.stringify({ at: epoch, jobs_poller: jobs }),
  );
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(existsSync(`${file}.tmp`), false);
  healthWriter(dir, () => epoch + 1)({ waiting: "login" });
  assert.equal(
    await readFile(file, "utf8"),
    JSON.stringify({ at: epoch + 1, waiting: "login" }),
  );
});

test("the Telegram poller no longer rewrites an unchanged health.json every second", async (t) => {
  const dir = await temp(t);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const config = {
    token: "123:synthetic-only",
    users: ["42"],
    chats: ["-100123"],
  };
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
    initialize: (store) => configureTelegram(store, config, { id: 123 }),
  });
  t.after(() => app.close());
  const api: TelegramApi = {
    call: async (method, _payload, signal) => {
      if (method === "getWebhookInfo") return { url: "" };
      if (method === "setMyCommands") return true;
      if (method === "getUpdates") {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (signal?.aborted) throw new Error("closed");
        return [];
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const polling = new TelegramPolling(app, api, config, { id: 123 });
  t.after(() => polling.close());
  polling.start();
  const file = join(dir, "health.json");
  for (let wait = 0; wait < 300 && !existsSync(file); wait++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const first = await readFile(file, "utf8");
  const parsed = JSON.parse(first) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["at", "jobs_poller"]);
  // Two more flush ticks with nothing changed: the file is not rewritten.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(await readFile(file, "utf8"), first);
});
