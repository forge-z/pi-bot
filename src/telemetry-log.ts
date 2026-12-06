import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TurnRecord, TurnUsage } from "./turn-telemetry.js";

export interface PercentileStats {
  samples: number;
  p50: number;
  p95: number;
}

export interface TurnStats {
  total: number;
  comUsage: number;
  semUsage: number;
  input: PercentileStats;
  output: PercentileStats;
  totalMs: PercentileStats;
  mcpTotalMs: PercentileStats;
}

export const TELEMETRY_DEFAULT_HOURS = 24;
export const TELEMETRY_MAX_HOURS = 168;
const HOUR_MS = 3_600_000;
const MAX_READ_DAYS = 8;

function telemetryFileName(day: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `turns-${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.jsonl`;
}

export function appendTurnRecord(dir: string, record: TurnRecord): void {
  try {
    const telemetryDir = join(dir, "telemetry");
    mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(telemetryDir, telemetryFileName(new Date())),
      `${JSON.stringify({ ...record, at: Date.now() })}\n`,
      "utf8",
    );
  } catch {
    // Telemetry is observational: a failed write must not affect the turn.
  }
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validUsage(value: unknown): value is TurnUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as TurnUsage;
  return (
    finite(usage.input) &&
    finite(usage.output) &&
    finite(usage.cacheRead) &&
    finite(usage.cacheWrite) &&
    (usage.reasoning === undefined || finite(usage.reasoning))
  );
}

function validStoredRecord(
  value: unknown,
): value is TurnRecord & { at: number } {
  if (!value || typeof value !== "object") return false;
  const record = value as TurnRecord & { at?: unknown };
  return (
    finite(record.at) &&
    finite(record.totalMs) &&
    !!record.mcpCalls &&
    typeof record.mcpCalls === "object" &&
    finite(record.mcpCalls.totalMs) &&
    (record.usage === null || validUsage(record.usage))
  );
}

export function readTurnRecords(dir: string, sinceMs: number): TurnRecord[] {
  const records: TurnRecord[] = [];
  const today = new Date();
  // Uma janela aberta (sinceMs = 0) nao pode varrer desde 1970: o leitor
  // cobre no maximo MAX_READ_DAYS arquivos diarios.
  const piso = today.getTime() - (MAX_READ_DAYS - 1) * 86_400_000;
  const first = new Date(Math.max(sinceMs, Math.min(today.getTime(), piso)));
  const days: Date[] = [];
  for (
    let cursor = new Date(first);
    cursor <= today && days.length < MAX_READ_DAYS;
    cursor = new Date(cursor.getTime() + 86_400_000)
  ) {
    days.push(cursor);
  }
  for (const day of days) {
    let text: string;
    try {
      text = readFileSync(
        join(dir, "telemetry", telemetryFileName(day)),
        "utf8",
      );
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!validStoredRecord(parsed) || parsed.at < sinceMs) continue;
        const record = { ...parsed } as Partial<TurnRecord> & { at?: number };
        delete record.at;
        records.push(record as TurnRecord);
      } catch {
        // One malformed line does not invalidate the rest of the file.
      }
    }
  }
  return records;
}

function percentileStats(values: number[]): PercentileStats {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (percentile: number) => {
    if (!sorted.length) return 0;
    const index = Math.ceil((percentile / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, index))]!;
  };
  return { samples: sorted.length, p50: pick(50), p95: pick(95) };
}

export function summarizeTurns(records: TurnRecord[]): TurnStats {
  const usages = records.flatMap((record) =>
    record.usage ? [record.usage] : [],
  );
  return {
    total: records.length,
    comUsage: usages.length,
    semUsage: records.length - usages.length,
    input: percentileStats(usages.map((usage) => usage.input)),
    output: percentileStats(usages.map((usage) => usage.output)),
    totalMs: percentileStats(records.map((record) => record.totalMs)),
    mcpTotalMs: percentileStats(
      records.map((record) => record.mcpCalls.totalMs),
    ),
  };
}

function metric(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function sampleCount(samples: number) {
  return samples === 1 ? "1 amostra" : `${samples} amostras`;
}

function metricLine(label: string, stats: PercentileStats, unit: string) {
  if (!stats.samples)
    return `${label}: sem amostras suficientes (${sampleCount(0)})`;
  return `${label}: ${sampleCount(stats.samples)}; p50 ${metric(stats.p50)} ${unit}; p95 ${metric(stats.p95)} ${unit}`;
}

export function formatTelemetryReport(
  stats: TurnStats,
  janelaHoras: number,
): string {
  return [
    `Telemetria da janela de ${metric(janelaHoras)} horas`,
    `Turnos: ${stats.total}; ${stats.comUsage} com uso reportado; ${stats.semUsage} sem uso reportado`,
    metricLine("Entrada", stats.input, "tokens"),
    metricLine("Saida", stats.output, "tokens"),
    metricLine("Duracao do turno", stats.totalMs, "ms"),
    metricLine("Ferramentas MCP", stats.mcpTotalMs, "ms"),
  ].join("\n");
}

export function parseTelemetryHours(argument: string) {
  const text = argument.trim();
  if (!text) return TELEMETRY_DEFAULT_HOURS;
  if (!/^\d+$/.test(text)) return undefined;
  const hours = Number(text);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > TELEMETRY_MAX_HOURS)
    return undefined;
  return hours;
}

export function commandTelemetry(dir: string, argument: string): string {
  const hours = parseTelemetryHours(argument);
  if (hours === undefined)
    return `Formato inválido. Use /telemetria [horas], com horas inteiro de 1 a ${TELEMETRY_MAX_HOURS}. Exemplo: /telemetria ${TELEMETRY_DEFAULT_HOURS}.`;
  const sinceMs = Date.now() - hours * HOUR_MS;
  return formatTelemetryReport(
    summarizeTurns(readTurnRecords(dir, sinceMs)),
    hours,
  );
}
