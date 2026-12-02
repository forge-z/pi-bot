import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { bindChannelChat } from "../src/channel.js";
import { Runtime } from "../src/runtime.js";

const TODAY = "2026-12-02";
const BEFORE = Date.parse(`${TODAY}T02:59:00Z`);
const DUE = Date.parse(`${TODAY}T03:00:30Z`);
const MEMORY = "- Mora em Lisboa\n- Trabalha com software de reservas\n";
const NOTE = "- Marcou dentista para sexta as 10h\n";
const VALID = `Mudou hoje
- Consulta no dentista marcada [${TODAY}.md: Marcou dentista para sexta as 10h]
Atenção
- Contexto de trabalho [MEMORY.md: Trabalha com software de reservas]
`;
const UNVERIFIED = `Atenção
- Algo inventado [MEMORY.md: Mora no Porto desde sempre]
`;

async function fixture(t: TestContext, digest: string | Error) {
  const dir = await mkdtemp(join(tmpdir(), "pi-digest-scheduling-"));
  const config = join(dir, "config.yaml");
  await writeFile(config, "memory:\n  consolidation:\n    enabled: true\n");
  let now = BEFORE;
  const faux = fauxProvider({ models: [{ id: "base" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const prompts: string[] = [];
  const calls: string[] = [];
  faux.setResponses(
    Array.from({ length: 20 }, () => async (transcript) => {
      const wire = JSON.stringify(transcript);
      if (wire.includes("two-section nightly report")) {
        calls.push("digest");
        prompts.push(wire);
        if (digest instanceof Error) throw digest;
        return fauxAssistantMessage(digest);
      }
      calls.push("consolidation");
      // The consolidation gets no tool call, so it settles without changes.
      return fauxAssistantMessage("no changes");
    }),
  );
  const logs: string[] = [];
  const errors: string[] = [];
  const error = console.error;
  t.mock.method(console, "error", (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (/Memory (digest|consolidation) failed/.test(line)) errors.push(line);
    else error(...args);
  });
  const info = console.info;
  t.mock.method(console, "info", (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("memory digest")) logs.push(line);
    else info(...args);
  });
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
    now: () => now,
    provider: "faux",
    modelId: "base",
    env: { DATA_DIR: dir, CONFIG_FILE: config, TZ: "UTC" },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const memory = join(dir, "memory");
  await mkdir(memory);
  await writeFile(join(memory, "MEMORY.md"), MEMORY);
  await writeFile(join(memory, `${TODAY}.md`), NOTE);

  /** Runs one nightly job through the real scheduler and waits for its digest log line. */
  async function night() {
    const seen = logs.length;
    now = DUE;
    // The scheduler reads the wall clock, so mark its 03:00 slot as due; a
    // second call is a second run on the same local day.
    app.store.run(
      "UPDATE meta SET value='0' WHERE key LIKE 'memory:consolidation:next:%'",
    );
    await app.tasks.tick();
    for (let i = 0; i < 500 && logs.length === seen; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(logs.length, seen + 1, "one digest log line per night");
    return logs.at(-1)!;
  }
  /** A user message in `id`, recorded the way admission records one. */
  async function userRequest(source: string, requestId: string) {
    const id = await app.create(`chat ${requestId}`);
    app.store.run(
      "INSERT INTO requests(conversationId,requestId,text,source,status) VALUES (?,?,?,?,'done')",
      id,
      requestId,
      "hello",
      source,
    );
    return id;
  }
  const deliveries = () =>
    app.store.all<{ id: string; conversationId: string; text: string }>(
      "SELECT d.id, c.conversationId, d.text FROM deliveries d JOIN delivery_conversations c ON c.deliveryId=d.id WHERE d.id LIKE 'digest:%' ORDER BY d.rowid",
    );
  const marker = () =>
    app.store.get<{ value: string }>(
      "SELECT value FROM meta WHERE key='memory_digest_delivered'",
    )?.value;
  return {
    app,
    memory,
    prompts,
    calls,
    logs,
    errors,
    night,
    userRequest,
    deliveries,
    marker,
  };
}

test("a valid digest is written and delivered once to the last user conversation", async (t) => {
  const f = await fixture(t, VALID);
  const older = await f.userRequest("web", "web-1");
  bindChannelChat(f.app.store, "whatsapp", "older@s.whatsapp.net", older);
  const active = await f.userRequest("whatsapp", "wa-1");
  bindChannelChat(f.app.store, "whatsapp", "active@s.whatsapp.net", active);
  // Rows written after the user message are not user-originated.
  for (const source of ["system", "task", "job", "task-steer"])
    await f.userRequest(source, `${source}-1`);

  const line = await f.night();
  assert.deepEqual(f.calls, ["consolidation", "digest"]);
  assert.equal(await readFile(join(f.memory, "DIGEST.md"), "utf8"), VALID);
  assert.equal(
    await readFile(join(f.memory, "digest", `${TODAY}.md`), "utf8"),
    VALID,
  );
  const sent = f.deliveries();
  assert.equal(sent.length, 1, "exactly one digest delivery");
  assert.equal(sent[0]!.conversationId, active);
  assert.equal(sent[0]!.text, VALID);
  assert.ok(sent[0]!.id.startsWith(`digest:${TODAY}`));
  assert.equal(f.marker(), TODAY);
  assert.equal(
    line,
    `Pi-Agent: memory digest delivered (${Buffer.byteLength(VALID)} bytes).`,
  );
  assert.ok(!f.logs.some((log) => log.includes("dentista")));
});

test("a second run on the same day does not deliver again", async (t) => {
  const f = await fixture(t, VALID);
  const id = await f.userRequest("web", "web-1");
  bindChannelChat(f.app.store, "whatsapp", "user@s.whatsapp.net", id);
  await f.night();
  await f.night();
  assert.equal(f.prompts.length, 2, "the job ran twice");
  assert.equal(f.deliveries().length, 1, "still exactly one delivery");
  assert.equal(f.marker(), TODAY);
});

test("nada from the model queues nothing and leaves the delivered marker untouched", async (t) => {
  const f = await fixture(t, "nada");
  const id = await f.userRequest("web", "web-1");
  bindChannelChat(f.app.store, "whatsapp", "user@s.whatsapp.net", id);
  f.app.store.run(
    "INSERT INTO meta(key,value) VALUES ('memory_digest_delivered','2026-12-01')",
  );
  assert.equal(await f.night(), "Pi-Agent: memory digest empty.");
  assert.deepEqual(f.deliveries(), []);
  assert.equal(f.marker(), "2026-12-01");
});

test("an unverified digest queues nothing", async (t) => {
  const f = await fixture(t, UNVERIFIED);
  const id = await f.userRequest("web", "web-1");
  bindChannelChat(f.app.store, "whatsapp", "user@s.whatsapp.net", id);
  assert.equal(await f.night(), "Pi-Agent: memory digest unverified.");
  assert.deepEqual(f.deliveries(), []);
  assert.equal(f.marker(), undefined);
});

test("without a user-originated request the digest is written but not delivered", async (t) => {
  const f = await fixture(t, VALID);
  const id = await f.userRequest("system", "system-1");
  bindChannelChat(f.app.store, "whatsapp", "user@s.whatsapp.net", id);
  assert.equal(
    await f.night(),
    "Pi-Agent: memory digest written; no active conversation.",
  );
  assert.equal(await readFile(join(f.memory, "DIGEST.md"), "utf8"), VALID);
  assert.deepEqual(f.deliveries(), []);
  assert.equal(f.marker(), undefined);
});

test("a conversation without a Telegram or WhatsApp route gets nothing", async (t) => {
  const f = await fixture(t, VALID);
  await f.userRequest("web", "web-1");
  assert.equal(
    await f.night(),
    "Pi-Agent: memory digest written; conversation has no route.",
  );
  assert.deepEqual(f.deliveries(), []);
  assert.equal(f.marker(), undefined);
});

test("a failing digest model is logged by status and leaves the nightly job intact", async (t) => {
  const f = await fixture(t, new Error("provider down"));
  const id = await f.userRequest("web", "web-1");
  bindChannelChat(f.app.store, "whatsapp", "user@s.whatsapp.net", id);
  assert.equal(await f.night(), "Pi-Agent: memory digest model_error.");
  assert.deepEqual(f.calls, ["consolidation", "digest"]);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.deliveries(), []);
  assert.equal(f.marker(), undefined);
  assert.equal(await readFile(join(f.memory, "MEMORY.md"), "utf8"), MEMORY);
});
