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
  formatTelemetryReport,
  readTurnRecords,
  summarizeTurns,
} from "../src/telemetry-log.js";

function usage(input: number, output: number): TurnUsage {
  return { input, output, cacheRead: 0, cacheWrite: 0 };
}

function turnRecord(
  overrides: {
    totalMs?: number;
    mcpMs?: number;
    usage?: TurnUsage | null;
    turn?: string;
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
    requests: 1,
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

test("summarizeTurns calcula p50/p95 com uma fixture de valores conhecidos", () => {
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
  assert.equal(stats.comUsage, 5);
  assert.equal(stats.semUsage, 0);
  assert.deepEqual(stats.input, { samples: 5, p50: 300, p95: 500 });
  assert.deepEqual(stats.output, { samples: 5, p50: 60, p95: 100 });
  assert.deepEqual(stats.totalMs, { samples: 5, p50: 300, p95: 500 });
  assert.deepEqual(stats.mcpTotalMs, { samples: 5, p50: 30, p95: 50 });
});

test("usage null conta em semUsage e nao entra como zero nos tokens", () => {
  const stats = summarizeTurns([
    turnRecord({ usage: usage(100, 20) }),
    turnRecord({ usage: null, turn: "turn-sem-uso" }),
  ]);
  assert.equal(stats.total, 2);
  assert.equal(stats.comUsage, 1);
  assert.equal(stats.semUsage, 1);
  assert.deepEqual(stats.input, { samples: 1, p50: 100, p95: 100 });
  assert.deepEqual(stats.output, { samples: 1, p50: 20, p95: 20 });
  assert.deepEqual(stats.totalMs, { samples: 2, p50: 100, p95: 100 });
});

test("appendTurnRecord grava uma linha JSONL diaria e readTurnRecords faz a leitura", async () => {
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

test("readTurnRecords ignora uma linha JSONL malformada", async () => {
  const dir = await tempDir();
  try {
    const record = turnRecord();
    appendTurnRecord(dir, record);
    const [file] = await readdir(join(dir, "telemetry"));
    await appendFile(join(dir, "telemetry", file), "isto nao e json\n", "utf8");
    assert.deepEqual(readTurnRecords(dir, 0), [record]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords devolve zero turnos num diretorio vazio sem excecao", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(readTurnRecords(dir, 0), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords le registro de dias anteriores dentro de janela larga", async () => {
  const dir = await tempDir();
  try {
    const now = Date.now();
    const antigo = turnRecord({ totalMs: 321, turn: "turn-3-dias" });
    const quando = new Date(now - 3 * 86_400_000);
    await mkdir(join(dir, "telemetry"), { recursive: true });
    await writeFile(
      join(dir, "telemetry", telemetryFileName(quando)),
      `${JSON.stringify({ ...antigo, at: now - 3 * 86_400_000 })}\n`,
      "utf8",
    );
    assert.deepEqual(
      readTurnRecords(dir, now - 168 * 3_600_000).map((record) => record.turn),
      ["turn-3-dias"],
    );
    assert.deepEqual(readTurnRecords(dir, now - 24 * 3_600_000), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readTurnRecords exclui registro fora da janela", async () => {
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

test("formatTelemetryReport resume a janela em texto de chat sem chaves nem crases", () => {
  const stats = summarizeTurns([
    turnRecord({ totalMs: 100, mcpMs: 10, usage: usage(100, 20) }),
    turnRecord({ totalMs: 200, mcpMs: 20, usage: usage(200, 40) }),
    turnRecord({ totalMs: 300, mcpMs: 30, usage: usage(300, 60) }),
    turnRecord({ totalMs: 400, mcpMs: 40, usage: null }),
  ]);
  const report = formatTelemetryReport(stats, 24);
  assert.match(report, /janela de 24 horas/);
  assert.match(report, /Turnos: 4/);
  assert.match(report, /3 com uso reportado/);
  assert.match(report, /1 sem uso reportado/);
  assert.match(report, /Entrada: 3 amostras; p50 200 tokens; p95 300 tokens/);
  assert.match(report, /Saida: 3 amostras; p50 40 tokens; p95 60 tokens/);
  assert.match(report, /Duracao do turno: 4 amostras; p50 200 ms; p95 400 ms/);
  assert.match(report, /Ferramentas MCP: 4 amostras; p50 20 ms; p95 40 ms/);
  assert.equal(report.includes("{"), false);
  assert.equal(report.includes("`"), false);
});

test("formatTelemetryReport informa o numero de amostras quando nao ha amostra suficiente", () => {
  const report = formatTelemetryReport(summarizeTurns([]), 24);
  assert.match(report, /Turnos: 0/);
  assert.match(report, /Entrada: sem amostras suficientes \(0 amostras\)/);
  assert.match(report, /Saida: sem amostras suficientes \(0 amostras\)/);
  assert.match(
    report,
    /Duracao do turno: sem amostras suficientes \(0 amostras\)/,
  );
  assert.match(
    report,
    /Ferramentas MCP: sem amostras suficientes \(0 amostras\)/,
  );
  assert.doesNotMatch(report, /p50 0/);
});
