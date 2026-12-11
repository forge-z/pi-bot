// Harness style copied from test/turn-receipts.test.ts: an in-memory McpGateway
// with a stubbed catalog and callDirect, the faux provider, and TelegramPolling
// over a fake TelegramApi. No network, no real provider.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { McpGateway, mcpToolName } from "../src/mcp.js";
import { Runtime } from "../src/runtime.js";
import { Store } from "../src/store.js";
import type { TelegramApi } from "../src/telegram-api.js";
import { configureTelegram, TelegramPolling } from "../src/telegram-polling.js";
import {
  DELIVERY_WAIT_MS,
  MAX_CATALOG_ENTRIES,
  MAX_MCP_CALL_ENTRIES,
  TURN_TELEMETRY_LINE,
  TurnCollector,
  TurnTelemetry,
  measurePrompt,
  sqliteTotals,
  turnTelemetry,
  type TurnRecord,
} from "../src/turn-telemetry.js";

const telegramConfig = {
  token: "123:synthetic-only",
  users: ["42"],
  chats: ["-100123"],
};

/** A clock the test moves by hand. */
function clock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function capture(start = 0) {
  const time = clock(start);
  const records: TurnRecord[] = [];
  const telemetry = new TurnTelemetry({
    now: time.now,
    sink: (record) => records.push(record),
  });
  return { time, records, telemetry };
}

test("the collector aggregates a known sequence, caps the MCP call list and counts the dropped entries", () => {
  const collector = new TurnCollector("7:req-1", "telegram", 1000, {
    queries: 10,
    ms: 2,
  });
  collector.request({
    systemBytes: 400,
    systemTokens: 100,
    toolCount: 3,
    toolBytes: 900,
    toolTokens: 225,
    catalogs: [
      { server: "alpha", tools: 2, bytes: 600, tokens: 150, deferred: 1 },
    ],
    catalogsDropped: 0,
    toolList: [
      { name: "notify", bytes: 300 },
      { name: "mcp_alpha_a", bytes: 200 },
      { name: "mcp_alpha_b", bytes: 400 },
    ],
  });
  collector.request({
    systemBytes: 420,
    systemTokens: 105,
    toolCount: 3,
    toolBytes: 900,
    toolTokens: 225,
    catalogs: [
      { server: "alpha", tools: 2, bytes: 600, tokens: 150, deferred: 1 },
    ],
    catalogsDropped: 0,
    toolList: [
      { name: "notify", bytes: 300 },
      { name: "mcp_alpha_a", bytes: 200 },
      { name: "mcp_alpha_b", bytes: 400 },
    ],
  });
  collector.queued(1100, "7:progress", "telegram", false);
  const calls = MAX_MCP_CALL_ENTRIES + 2;
  for (let i = 0; i < calls; i++)
    collector.mcpCall({
      server: "alpha",
      tool: `tool_${i}`,
      ms: 10 + i,
      waitMs: 1,
      ok: i !== 1,
    });
  collector.queued(1500, "7:req-1", "telegram", true);
  collector.queued(1550, "7:req-1:wa", "whatsapp", false);
  collector.delivered("7:req-1", 1700, true);
  collector.settled("done");
  collector.end(1600, { queries: 25, ms: 5.5 }, false);
  const totalMs = Array.from({ length: calls }, (_, i) => 10 + i).reduce(
    (sum, ms) => sum + ms,
    0,
  );
  const record = collector.record();
  // Campos medidos variam por execucao: sanidade neles, igualdade estrita no resto.
  assert.ok(
    record.loop === null || (record.loop.p95Ms >= 0 && record.loop.maxMs >= 0),
  );
  assert.ok(record.cpuMs === null || record.cpuMs >= 0);
  // deepEqual conta chave extra: tira as medidas antes de comparar o resto.
  const resto: Partial<typeof record> = { ...record };
  delete resto.loop;
  delete resto.cpuMs;
  assert.deepEqual(resto, {
    v: 1,
    turn: "7:req-1",
    source: "telegram",
    status: "done",
    aborted: false,
    totalMs: 600,
    firstQueuedMs: 100,
    replyQueuedMs: 500,
    requests: 2,
    // Campo aditivo: o turno deste teste nao recebeu usage de mensagem.
    usage: null,
    systemPrompt: { bytes: 420, tokens: 105 },
    tools: { count: 3, bytes: 900, tokens: 225 },
    mcpCatalogs: [
      { server: "alpha", tools: 2, bytes: 600, tokens: 150, deferred: 1 },
    ],
    mcpCatalogsDropped: 0,
    mcpCalls: {
      count: calls,
      errors: 1,
      totalMs,
      maxMs: 10 + calls - 1,
      waitMs: calls,
    },
    mcpCallList: Array.from({ length: MAX_MCP_CALL_ENTRIES }, (_, i) => ({
      server: "alpha",
      tool: `tool_${i}`,
      ms: 10 + i,
      waitMs: 1,
      ok: i !== 1,
    })),
    mcpCallsDropped: 2,
    // MCP calls feed mcpCallList; toolList counts only the tool executors.
    toolList: [
      { name: "mcp_alpha_b", bytes: 400, calls: 0, errors: 0, resultBytes: 0 },
      { name: "notify", bytes: 300, calls: 0, errors: 0, resultBytes: 0 },
      { name: "mcp_alpha_a", bytes: 200, calls: 0, errors: 0, resultBytes: 0 },
    ],
    sqlite: { queries: 15, ms: 3.5 },
    delivery: {
      queued: 3,
      whatsapp: 1,
      sent: 1,
      failed: 0,
      pending: 1,
      untracked: 0,
      firstQueueMs: 200,
      totalQueueMs: 200,
      maxQueueMs: 200,
    },
  });
});

test("the prompt measure splits the system prompt from each MCP catalog and caps the catalog list", () => {
  const servers = Array.from(
    { length: MAX_CATALOG_ENTRIES + 4 },
    (_, i) => `server${String(i).padStart(2, "0")}`,
  );
  const nameOf = (server: string, tool: string) => `mcp_${server}_${tool}`;
  const tool = (name: string): Tool => ({
    name,
    description: `Ação ${name}`,
    parameters: { type: "object", properties: {} } as Tool["parameters"],
  });
  const status = servers.map((server) => ({
    server,
    tools: [
      { name: "read" },
      { name: "write" },
      { name: "hidden", deferred: true },
    ],
  }));
  const messages: Message[] = [
    {
      role: "system",
      content: "Base prompt with ação.",
      sections: { rules: "<rules>\nBe brief.\n</rules>" },
      toolsAdded: [
        tool("notify"),
        ...servers.flatMap((server) => [
          tool(nameOf(server, "read")),
          tool(nameOf(server, "write")),
        ]),
      ],
      timestamp: 0,
    },
    { role: "user", content: "hello", timestamp: 1 },
  ];
  const size = measurePrompt(messages, status, nameOf);
  const prompt = getCurrentSystemPrompt(messages);
  assert.ok(prompt.includes("Be brief."));
  assert.equal(size.systemBytes, Buffer.byteLength(prompt, "utf8"));
  assert.ok(size.systemBytes > prompt.length, "bytes count UTF-8, not chars");
  assert.equal(size.systemTokens, estimateTextTokens(prompt));
  assert.equal(size.toolCount, 1 + servers.length * 2);
  assert.equal(size.catalogs.length, MAX_CATALOG_ENTRIES);
  assert.equal(size.catalogsDropped, 4);
  assert.deepEqual(
    size.catalogs.map((catalog) => [
      catalog.server,
      catalog.tools,
      catalog.deferred,
    ]),
    servers.slice(0, MAX_CATALOG_ENTRIES).map((server) => [server, 2, 1]),
  );
  for (const catalog of size.catalogs) {
    assert.ok(catalog.bytes > 0);
    assert.ok(catalog.tokens > 0);
  }
  assert.ok(
    size.catalogs.reduce((sum, catalog) => sum + catalog.bytes, 0) <
      size.toolBytes,
    "the non-MCP tool and the dropped catalogs stay in the tool total",
  );
});

test("an aborted or throwing turn still emits one record marked aborted, with what was measured", () => {
  const { time, records, telemetry } = capture(5000);
  telemetry.start("3", "boom", "telegram");
  time.advance(40);
  const done = telemetry.mcpCallStarted("3", "alpha", "search", time.now());
  time.advance(25);
  done(false);
  telemetry.failed("3:boom");
  time.advance(5);
  telemetry.end("3:boom");
  assert.equal(records.length, 1);
  assert.equal(records[0].turn, "3:boom");
  assert.equal(records[0].aborted, true);
  assert.equal(records[0].status, "unsettled");
  assert.equal(records[0].totalMs, 70);
  assert.equal(records[0].mcpCalls.count, 1);
  assert.equal(records[0].mcpCalls.errors, 1);
  assert.equal(records[0].mcpCallList[0].ms, 25);

  telemetry.start("3", "cancelled", "web");
  telemetry.settled("3:cancelled", "aborted");
  telemetry.end("3:cancelled");
  telemetry.start("3", "shutdown", "web");
  telemetry.settled("3:shutdown", "done");
  telemetry.end("3:shutdown", true);
  assert.deepEqual(
    records.map((record) => [record.turn, record.status, record.aborted]),
    [
      ["3:boom", "unsettled", true],
      ["3:cancelled", "aborted", true],
      ["3:shutdown", "done", true],
    ],
  );
  // A finished turn leaves nothing behind: late events are ignored.
  telemetry.mcpCallStarted("3", "alpha", "search", time.now())(true);
  telemetry.end("3:boom");
  assert.equal(records.length, 3);
  assert.equal(telemetry.size(), 0);
});

test("a turn waits for its reply to be sent, and a reply never sent is emitted after the wait as pending", () => {
  const { time, records, telemetry } = capture();
  telemetry.start("9", "a", "telegram");
  time.advance(100);
  telemetry.queued("9", "9:a", "telegram", 1);
  telemetry.settled("9:a", "done");
  time.advance(10);
  telemetry.end("9:a");
  assert.equal(records.length, 0, "parked until the reply leaves");
  time.advance(30);
  telemetry.delivered("9:a:0", true);
  telemetry.delivered("9:a:1", true);
  assert.equal(records.length, 1);
  assert.equal(records[0].replyQueuedMs, 100);
  assert.equal(records[0].delivery.sent, 1);
  assert.equal(records[0].delivery.pending, 0);
  assert.equal(records[0].delivery.firstQueueMs, 40);

  telemetry.start("9", "b", "telegram");
  telemetry.queued("9", "9:b", "telegram", 1);
  telemetry.settled("9:b", "done");
  telemetry.end("9:b");
  assert.equal(records.length, 1);
  time.advance(DELIVERY_WAIT_MS + 1);
  telemetry.start("9", "c", "web");
  assert.equal(records.length, 2, "the sweep emits the stale turn");
  assert.equal(records[1].turn, "9:b");
  assert.equal(records[1].delivery.pending, 1);
  telemetry.end("9:c");
  telemetry.flush();
  assert.equal(records.length, 3);
  assert.equal(telemetry.size(), 0);
});

test("the SQLite counter counts a real get, all and run, and starts again for each turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-turn-telemetry-sqlite-"));
  const store = new Store(dir);
  const { records, telemetry } = capture();
  try {
    const idle = sqliteTotals().queries;
    store.get("SELECT 1 AS one");
    assert.equal(sqliteTotals().queries, idle, "no turn, nothing measured");
    telemetry.start("1", "first", "web");
    store.get("SELECT 1 AS one");
    store.all("SELECT key FROM meta");
    store.run("INSERT INTO meta(key,value) VALUES ('telemetry-test','1')");
    telemetry.end("1:first");
    telemetry.start("1", "second", "web");
    store.get("SELECT value FROM meta WHERE key='telemetry-test'");
    telemetry.end("1:second");
    assert.deepEqual(
      records.map((record) => record.sqlite.queries),
      [3, 1],
    );
    assert.ok(records.every((record) => record.sqlite.ms >= 0));
  } finally {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const secrets = [
  "private-prompt-7f3a",
  "private-arg-55e2",
  "private-output-1b7e",
  "private-description-3d9a",
  "private-reply-9c1d",
  telegramConfig.token,
];

/** One Telegram turn that calls one MCP tool and replies. */
async function telegramTurn(t: TestContext, enabled: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "pi-turn-telemetry-"));
  const lines: string[] = [];
  const debug = console.debug;
  t.mock.method(console, "debug", (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith(`${TURN_TELEMETRY_LINE} `)) lines.push(line);
    else debug(...parts);
  });
  const previous = turnTelemetry.enabled;
  turnTelemetry.enabled = enabled;
  const gateway = new McpGateway([
    { name: "search-fixture", url: "https://example.test/mcp" },
  ]);
  gateway.connectionBinding = async () => "fixture";
  gateway.catalog = async () => [
    {
      server: "search-fixture",
      mode: "direct",
      tools: [
        {
          name: "search",
          operation: "direct",
          description: secrets[3],
          inputSchema: { type: "object" },
        },
      ],
    },
  ];
  gateway.callDirect = async () => ({
    content: [{ type: "text", text: secrets[2] }],
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let systemPrompt = "";
  faux.setResponses([
    (transcript: { messages: Message[] }) => {
      systemPrompt = getCurrentSystemPrompt(transcript.messages);
      return fauxAssistantMessage(
        fauxToolCall(
          mcpToolName("search-fixture", "search"),
          { query: secrets[1] },
          { id: "first" },
        ),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage(secrets[4]),
  ]);
  const app = await Runtime.open({
    dir,
    models,
    gateway,
    initialize: (store) =>
      configureTelegram(store, telegramConfig, { id: 123 }),
  });
  const sends: Record<string, unknown>[] = [];
  try {
    const api = {
      call: async (method: string, payload: Record<string, unknown> = {}) => {
        if (method === "sendMessage") {
          sends.push(payload);
          return { message_id: 700 + sends.length };
        }
        return {};
      },
    };
    const polling = new TelegramPolling(
      app,
      api as unknown as TelegramApi,
      telegramConfig,
      { id: 123 },
    );
    await polling.engine.receive({
      update_id: 1,
      message: {
        message_id: 1,
        text: secrets[0],
        message_thread_id: 11,
        from: { id: 42 },
        chat: { id: -100123, type: "supergroup" },
      },
    });
    for (let i = 0; i < 400; i++) {
      const pending = app.store.get(
        "SELECT 1 FROM requests WHERE status='pending'",
      );
      const unsent = app.store.get(
        "SELECT 1 FROM deliveries WHERE state IN ('pending','sending')",
      );
      if (!pending && !unsent && (!enabled || lines.length > 0)) break;
      await polling.engine.flush();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const deliveries = app.store.all<{ text: string; state: string }>(
      "SELECT text,state FROM deliveries ORDER BY rowid",
    );
    return { dir, lines, sends, deliveries, systemPrompt, faux };
  } finally {
    turnTelemetry.enabled = previous;
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("the turn line carries numbers and ids only: no message, prompt, tool or credential text", async (t) => {
  const run = await telegramTurn(t, true);
  assert.equal(run.lines.length, 1, run.lines.join("\n"));
  const line = run.lines[0];
  const record = JSON.parse(
    line.slice(TURN_TELEMETRY_LINE.length + 1),
  ) as TurnRecord;
  assert.equal(record.source, "telegram");
  assert.equal(record.status, "done");
  assert.equal(record.aborted, false);
  assert.equal(record.requests, 2);
  assert.equal(record.mcpCalls.count, 1);
  assert.equal(record.mcpCallList[0].server, "search-fixture");
  assert.equal(record.mcpCallList[0].tool, "search");
  assert.equal(record.mcpCatalogs[0].server, "search-fixture");
  assert.equal(record.mcpCatalogs[0].tools, 1);
  assert.ok(record.systemPrompt && record.systemPrompt.bytes > 0);
  assert.ok(record.sqlite.queries > 0);
  assert.ok(record.firstQueuedMs !== null && record.firstQueuedMs >= 0);
  assert.ok(record.replyQueuedMs !== null && record.replyQueuedMs >= 0);
  assert.equal(record.delivery.sent, 1);
  assert.equal(record.delivery.pending, 0);
  assert.ok(record.totalMs >= record.replyQueuedMs!);

  for (const secret of secrets)
    assert.ok(!line.includes(secret), `the line leaks ${secret}`);
  assert.ok(!line.includes(run.dir), "the line leaks the data directory");
  assert.ok(run.systemPrompt.length > 200);
  for (let at = 0; at + 32 <= run.systemPrompt.length; at += 97) {
    const slice = run.systemPrompt.slice(at, at + 32);
    if (!slice.trim()) continue;
    assert.ok(!line.includes(slice), `the line leaks prompt text: ${slice}`);
  }
});

test("with the instrumentation in place the turn delivers exactly what it delivers without it", async (t) => {
  const off = await telegramTurn(t, false);
  const on = await telegramTurn(t, true);
  assert.equal(off.lines.length, 0);
  assert.equal(on.lines.length, 1);
  assert.equal(on.sends.length, 1, JSON.stringify(on.sends));
  assert.match(String(on.sends[0].text), new RegExp(secrets[4]));
  assert.deepEqual(on.sends, off.sends);
  assert.deepEqual(on.deliveries, off.deliveries);
  assert.deepEqual(
    on.deliveries.map((row) => row.state),
    ["sent"],
  );
  assert.equal(on.faux.state.callCount, off.faux.state.callCount);
});

test("a turn aborted through the harness still emits its record, marked aborted", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-turn-telemetry-abort-"));
  const lines: string[] = [];
  t.mock.method(console, "debug", (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith(`${TURN_TELEMETRY_LINE} `)) lines.push(line);
  });
  t.mock.method(console, "warn", () => {});
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let started = () => {};
  const inFlight = new Promise<void>((resolve) => (started = resolve));
  faux.setResponses([
    async (_transcript: unknown, options?: { signal?: AbortSignal }) => {
      started();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        options?.signal?.addEventListener("abort", () => resolve());
        setTimeout(resolve, 2000);
      });
      return fauxAssistantMessage("late");
    },
  ]);
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
  });
  try {
    const id = await app.create();
    await app.submit(id, "to-abort", "a question", "web");
    await inFlight;
    await (await app.conversation(id)).abort(context);
    for (let i = 0; i < 300 && !lines.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(lines.length, 1, lines.join("\n"));
    const record = JSON.parse(
      lines[0].slice(TURN_TELEMETRY_LINE.length + 1),
    ) as TurnRecord;
    assert.equal(record.turn, `${id}:to-abort`);
    assert.equal(record.aborted, true);
    assert.notEqual(record.status, "done");
    assert.ok(record.requests >= 1);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
