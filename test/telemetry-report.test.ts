import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TurnRecord, TurnUsage } from "../src/turn-telemetry.js";
import {
  appendTurnRecord,
  commandTelemetry,
  formatTelemetryReport,
  readTurnRecords,
  summarizeTurns,
} from "../src/telemetry-log.js";

function usage(input: number, output: number, cacheRead = 0): TurnUsage {
  return { input, output, cacheRead, cacheWrite: 0 };
}

function turnRecord(
  overrides: {
    totalMs?: number;
    mcpMs?: number;
    usage?: TurnUsage | null;
    turn?: string;
    requests?: number;
    toolList?: TurnRecord["toolList"];
  } = {},
): TurnRecord {
  const totalMs = overrides.totalMs ?? 100;
  const mcpMs = overrides.mcpMs ?? 10;
  return {
    loop: null,
    cpuMs: null,
    v: 1,
    turn: overrides.turn ?? "turn-test",
    source: "test",
    status: "done",
    aborted: false,
    totalMs,
    firstQueuedMs: null,
    replyQueuedMs: null,
    requests: overrides.requests ?? 1,
    usage: overrides.usage === undefined ? usage(100, 20) : overrides.usage,
    systemPrompt: null,
    tools: null,
    mcpCatalogs: [],
    mcpCatalogsDropped: 0,
    mcpCalls: {
      count: 1,
      errors: 0,
      totalMs: mcpMs,
      maxMs: mcpMs,
      waitMs: 0,
    },
    mcpCallList: [],
    mcpCallsDropped: 0,
    toolList: overrides.toolList ?? [],
    sqlite: { queries: 0, ms: 0 },
    delivery: {
      queued: 0,
      whatsapp: 0,
      sent: 0,
      failed: 0,
      pending: 0,
      untracked: 0,
      firstQueueMs: null,
      totalQueueMs: 0,
      maxQueueMs: 0,
    },
  };
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), "pi-telemetry-report-"));
}

function telemetryFileName(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `turns-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.jsonl`;
}

test("summarizeTurns calculates p50/p95 with a fixture of known values", () => {
  const records = [100, 200, 300, 400, 500].map((value, index) =>
    turnRecord({
      totalMs: value,
      mcpMs: value / 10,
      usage: usage(value, value / 5),
      turn: `turn-${index}`,
    }),
  );
  const stats = summarizeTurns(records);
  assert.equal(stats.total, 5);
  assert.equal(stats.model, 5);
  assert.equal(stats.internal, 0);
  assert.equal(stats.withUsage, 5);
  assert.equal(stats.withoutUsage, 0);
  assert.deepEqual(stats.contextPerRequest, {
    samples: 5,
    p50: 300,
    p95: 500,
  });
  assert.deepEqual(stats.input, { samples: 5, p50: 300, p95: 500 });
  assert.deepEqual(stats.output, { samples: 5, p50: 60, p95: 100 });
  assert.deepEqual(stats.totalMs, { samples: 5, p50: 300, p95: 500 });
  assert.deepEqual(stats.mcpTotalMs, { samples: 5, p50: 30, p95: 50 });
});

test("usage null counts in withoutUsage and is not zero in token metrics", () => {
  const stats = summarizeTurns([
    turnRecord({ usage: usage(100, 20) }),
    turnRecord({ usage: null, turn: "turn-without-usage" }),
  ]);
  assert.equal(stats.total, 2);
  assert.equal(stats.model, 2);
  assert.equal(stats.internal, 0);
  assert.equal(stats.withUsage, 1);
  assert.equal(stats.withoutUsage, 1);
  assert.deepEqual(stats.input, { samples: 1, p50: 100, p95: 100 });
  assert.deepEqual(stats.output, { samples: 1, p50: 20, p95: 20 });
  assert.deepEqual(stats.totalMs, { samples: 2, p50: 100, p95: 100 });
});

test("appendTurnRecord writes one daily JSONL line and readTurnRecords reads it", async () => {
  const dir = await tempDir();
  try {
    const record = turnRecord();
    appendTurnRecord(dir, record);
    const files = await readdir(join(dir, "telemetry"));
    assert.equal(files.length, 1);
    assert.match(files[0], /^turns-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const lines = (await readFile(join(dir, "telemetry", files[0]), "utf8"))
      .trim()
      .split("\n");
    assert.equal(lines.length, 1);
    const stored = JSON.parse(lines[0]) as { at?: unknown; turn?: unknown };
    assert.equal(stored.turn, record.turn);
    assert.equal(typeof stored.at, "number");
    assert.deepEqual(readTurnRecords(dir, 0), [record]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords ignores a malformed JSONL line", async () => {
  const dir = await tempDir();
  try {
    const record = turnRecord();
    appendTurnRecord(dir, record);
    const [file] = await readdir(join(dir, "telemetry"));
    await appendFile(
      join(dir, "telemetry", file),
      "this is not json\n",
      "utf8",
    );
    assert.deepEqual(readTurnRecords(dir, 0), [record]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords returns zero turns in an empty directory without throwing", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(readTurnRecords(dir, 0), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords reads records from previous days inside a wide window", async () => {
  const dir = await tempDir();
  try {
    const now = Date.now();
    const oldRecord = turnRecord({ totalMs: 321, turn: "turn-3-days" });
    const when = new Date(now - 3 * 86_400_000);
    await mkdir(join(dir, "telemetry"), { recursive: true });
    await writeFile(
      join(dir, "telemetry", telemetryFileName(when)),
      `${JSON.stringify({ ...oldRecord, at: now - 3 * 86_400_000 })}\n`,
      "utf8",
    );
    assert.deepEqual(
      readTurnRecords(dir, now - 168 * 3_600_000).map((record) => record.turn),
      ["turn-3-days"],
    );
    assert.deepEqual(readTurnRecords(dir, now - 24 * 3_600_000), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords excludes a record outside the window", async () => {
  const dir = await tempDir();
  try {
    const now = Date.now();
    const recent = turnRecord({ totalMs: 111, turn: "turn-recent" });
    const old = turnRecord({ totalMs: 222, turn: "turn-old" });
    await mkdir(join(dir, "telemetry"), { recursive: true });
    await writeFile(
      join(dir, "telemetry", telemetryFileName(new Date(now))),
      `${JSON.stringify({ ...old, at: now - 25 * 3_600_000 })}\n${JSON.stringify({ ...recent, at: now - 1_000 })}\n`,
      "utf8",
    );
    assert.deepEqual(
      readTurnRecords(dir, now - 24 * 3_600_000).map((record) => record.turn),
      ["turn-recent"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatTelemetryReport renders the exact chat text", () => {
  const stats = summarizeTurns([
    turnRecord({ totalMs: 100, mcpMs: 10, usage: usage(100, 20) }),
    turnRecord({ totalMs: 200, mcpMs: 20, usage: usage(200, 40) }),
    turnRecord({ totalMs: 300, mcpMs: 30, usage: usage(300, 60) }),
    turnRecord({ totalMs: 400, mcpMs: 40, usage: null }),
  ]);
  const report = formatTelemetryReport(stats, 24);
  assert.equal(
    report,
    [
      "Telemetry for the last 24 hours",
      "Turns: 4; 4 model turns; 0 internal turns skipped; 3 with usage reported; 1 without usage",
      "Context per request: 3 samples; p50 200 tokens; p95 300 tokens",
      "Uncached input per turn: 3 samples; p50 200 tokens; p95 300 tokens",
      "Output per turn: 3 samples; p50 40 tokens; p95 60 tokens",
      "Turn duration: 4 samples; p50 200 ms; p95 400 ms",
      "MCP tools: 4 samples; p50 20 ms; p95 40 ms",
    ].join("\n"),
  );
  assert.equal(report.includes("{"), false);
  assert.equal(report.includes("`"), false);
});

test("formatTelemetryReport reports zero samples exactly", () => {
  const report = formatTelemetryReport(summarizeTurns([]), 24);
  assert.equal(
    report,
    [
      "Telemetry for the last 24 hours",
      "Turns: 0; 0 model turns; 0 internal turns skipped; 0 with usage reported; 0 without usage",
      "Context per request: not enough samples (0 samples)",
      "Uncached input per turn: not enough samples (0 samples)",
      "Output per turn: not enough samples (0 samples)",
      "Turn duration: not enough samples (0 samples)",
      "MCP tools: not enough samples (0 samples)",
    ].join("\n"),
  );
  assert.doesNotMatch(report, /p50 0/);
});

test("formatTelemetryReport uses the singular sample word", () => {
  const report = formatTelemetryReport(
    summarizeTurns([
      turnRecord({
        totalMs: 100,
        mcpMs: 10,
        usage: usage(100, 20, 21),
        requests: 2,
      }),
    ]),
    24,
  );
  assert.equal(
    report,
    [
      "Telemetry for the last 24 hours",
      "Turns: 1; 1 model turns; 0 internal turns skipped; 1 with usage reported; 0 without usage",
      "Context per request: 1 sample; p50 61 tokens; p95 61 tokens",
      "Uncached input per turn: 1 sample; p50 100 tokens; p95 100 tokens",
      "Output per turn: 1 sample; p50 20 tokens; p95 20 tokens",
      "Turn duration: 1 sample; p50 100 ms; p95 100 ms",
      "MCP tools: 1 sample; p50 10 ms; p95 10 ms",
    ].join("\n"),
  );
});

test("internal turns do not affect duration or MCP percentiles and are counted as skipped", () => {
  const internal = (turn: string) =>
    turnRecord({
      requests: 0,
      usage: null,
      totalMs: 1,
      mcpMs: 1,
      turn,
    });
  const stats = summarizeTurns([
    turnRecord({ totalMs: 1000, mcpMs: 100, turn: "model-a" }),
    turnRecord({ totalMs: 2000, mcpMs: 200, turn: "model-b" }),
    internal("internal-a"),
    internal("internal-b"),
    internal("internal-c"),
  ]);
  assert.deepEqual(stats.totalMs, { samples: 2, p50: 1000, p95: 2000 });
  assert.deepEqual(stats.mcpTotalMs, { samples: 2, p50: 100, p95: 200 });
  assert.equal(stats.total, 5);
  assert.equal(stats.model, 2);
  assert.equal(stats.internal, 3);
});

test("context per request includes cache writes without adding output", () => {
  const stats = summarizeTurns([
    turnRecord({
      usage: { ...usage(100, 20, 40), cacheWrite: 60 },
      requests: 2,
    }),
  ]);
  assert.deepEqual(stats.contextPerRequest, { samples: 1, p50: 100, p95: 100 });
  assert.deepEqual(stats.input, { samples: 1, p50: 100, p95: 100 });
});

test("context per request is input plus cacheRead divided by requests", () => {
  const stats = summarizeTurns([
    turnRecord({ usage: usage(100, 20, 21), requests: 2 }),
  ]);
  assert.deepEqual(stats.contextPerRequest, { samples: 1, p50: 61, p95: 61 });
  assert.deepEqual(stats.input, { samples: 1, p50: 100, p95: 100 });
});

test("readTurnRecords treats a stored record without requests as a model turn", async () => {
  const dir = await tempDir();
  try {
    const now = Date.now();
    const storedRecord: Partial<TurnRecord> & { at: number } = {
      ...turnRecord({ turn: "stored-without-requests" }),
      at: now,
    };
    delete storedRecord.requests;
    await mkdir(join(dir, "telemetry"), { recursive: true });
    await writeFile(
      join(dir, "telemetry", telemetryFileName(new Date(now))),
      `${JSON.stringify(storedRecord)}\n`,
      "utf8",
    );
    const records = readTurnRecords(dir, now - 1_000);
    assert.equal(records.length, 1);
    const stats = summarizeTurns(records);
    assert.equal(stats.model, 1);
    assert.equal(stats.internal, 0);
    assert.equal(stats.withUsage, 1);
    assert.deepEqual(stats.contextPerRequest, {
      samples: 0,
      p50: 0,
      p95: 0,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commandTelemetry returns the exact invalid-format message", () => {
  assert.equal(
    commandTelemetry(".", "abc"),
    "Invalid format. Use /telemetry [hours], with a whole number from 1 to 168. Example: /telemetry 24.",
  );
});

test("readTurnRecords includes today when a sub-24h window crosses midnight", async (t) => {
  const dir = await tempDir();
  const now = new Date(2026, 11, 10, 10, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 9, 23, 0, 0);
  const today = new Date(2026, 11, 10, 9, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now });
  try {
    await mkdir(join(dir, "telemetry"), { recursive: true });
    await writeFile(
      join(dir, "telemetry", telemetryFileName(yesterday)),
      `${JSON.stringify({ ...turnRecord({ turn: "yesterday-turn" }), at: yesterday.getTime() })}\n`,
      "utf8",
    );
    await writeFile(
      join(dir, "telemetry", telemetryFileName(today)),
      `${JSON.stringify({ ...turnRecord({ turn: "today-turn" }), at: today.getTime() })}\n`,
      "utf8",
    );
    const records = readTurnRecords(dir, now - 12 * 3_600_000);
    assert.deepEqual(
      records.map((r) => r.turn),
      ["yesterday-turn", "today-turn"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function toolCalls(...calls: [string, number, number?, number?][]) {
  return calls.map(([name, count, errors, resultBytes]) => ({
    name,
    bytes: 100,
    calls: count,
    errors: errors ?? 0,
    resultBytes: resultBytes ?? 0,
  }));
}

test("the tool calls line sums calls per tool over model turns, most called first", () => {
  const stats = summarizeTurns([
    turnRecord({
      turn: "a",
      toolList: toolCalls(["weather", 2], ["notify", 1, 1], ["idle", 0]),
    }),
    turnRecord({ turn: "b", toolList: toolCalls(["notify", 2], ["idle", 0]) }),
    turnRecord({ turn: "old" }),
    turnRecord({
      turn: "internal",
      requests: 0,
      usage: null,
      toolList: toolCalls(["weather", 9]),
    }),
  ]);
  const lines = formatTelemetryReport(stats, 24).split("\n");
  assert.equal(lines.length, 8);
  assert.equal(lines[6], "MCP tools: 3 samples; p50 10 ms; p95 10 ms");
  assert.equal(lines[7], "Tool calls: notify×3, weather×2");
});

test("the tool calls line is absent without calls and caps the names at 8", () => {
  const idle = formatTelemetryReport(
    summarizeTurns([turnRecord({ toolList: toolCalls(["idle", 0]) })]),
    24,
  );
  assert.doesNotMatch(idle, /Tool calls/);
  assert.equal(idle.split("\n").length, 7);
  const many = formatTelemetryReport(
    summarizeTurns([
      turnRecord({
        toolList: toolCalls(
          ...Array.from(
            { length: 11 },
            (_, i) =>
              [`tool_${String(i).padStart(2, "0")}`, 20 - i] as [
                string,
                number,
              ],
          ),
          ["idle", 0],
        ),
      }),
    ]),
    24,
  );
  assert.equal(
    many.split("\n").at(-1),
    "Tool calls: tool_00×20, tool_01×19, tool_02×18, tool_03×17, tool_04×16, tool_05×15, tool_06×14, tool_07×13, +3 more",
  );
});

test("readTurnRecords keeps the tool list for the report", async () => {
  const dir = await tempDir();
  try {
    appendTurnRecord(dir, turnRecord({ toolList: toolCalls(["weather", 1]) }));
    const records = readTurnRecords(dir, 0);
    assert.equal(
      formatTelemetryReport(summarizeTurns(records), 24).split("\n").at(-1),
      "Tool calls: weather×1",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the tool calls line shows the result volume of tools that returned bytes", () => {
  const stats = summarizeTurns([
    turnRecord({
      turn: "a",
      toolList: toolCalls(["mail", 1, 0, 1000], ["notify", 2], ["idle", 0]),
    }),
    turnRecord({ turn: "b", toolList: toolCalls(["mail", 1, 1, 1048]) }),
  ]);
  assert.equal(
    formatTelemetryReport(stats, 24).split("\n").at(-1),
    "Tool calls: mail×2 (2.0 KB), notify×2",
  );
  const one = summarizeTurns([
    turnRecord({ toolList: toolCalls(["mail", 1, 0, 1000]) }),
  ]);
  assert.equal(
    formatTelemetryReport(one, 24).split("\n").at(-1),
    "Tool calls: mail×1 (1.0 KB)",
  );
});

test("records without resultBytes add 0 and keep the old tool calls line", () => {
  // As written before resultBytes existed.
  const old = [
    { name: "weather", bytes: 100, calls: 2, errors: 0 },
  ] as TurnRecord["toolList"];
  const stats = summarizeTurns([
    turnRecord({ turn: "old", toolList: old }),
    turnRecord({ turn: "new", toolList: toolCalls(["weather", 1, 0, 2048]) }),
  ]);
  assert.equal(
    formatTelemetryReport(stats, 24).split("\n").at(-1),
    "Tool calls: weather×3 (2.0 KB)",
  );
  assert.equal(
    formatTelemetryReport(summarizeTurns([turnRecord({ toolList: old })]), 24)
      .split("\n")
      .at(-1),
    "Tool calls: weather×2",
  );
});
