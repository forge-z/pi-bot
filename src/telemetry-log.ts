import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TurnRecord, TurnUsage } from "./turn-telemetry.js";

interface PercentileStats {
  samples: number;
  p50: number;
  p95: number;
}

interface TurnStats {
  total: number;
  model: number;
  internal: number;
  withUsage: number;
  withoutUsage: number;
  contextPerRequest: PercentileStats;
  input: PercentileStats;
  output: PercentileStats;
  totalMs: PercentileStats;
  mcpTotalMs: PercentileStats;
  /** Calls and result bytes per tool over the model turns, most called first. */
  toolCalls: [name: string, calls: number, resultBytes: number][];
}

const TELEMETRY_DEFAULT_HOURS = 24;
const TELEMETRY_MAX_HOURS = 168;
const HOUR_MS = 3_600_000;
const MAX_READ_DAYS = 8;
/** Tool names shown on the tool calls line; the rest become `+K more`. */
const MAX_TOOL_CALL_NAMES = 8;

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
  // An open window (sinceMs = 0) cannot scan back to 1970: the reader covers
  // at most MAX_READ_DAYS daily files.
  const floor = today.getTime() - (MAX_READ_DAYS - 1) * 86_400_000;
  const first = new Date(Math.max(sinceMs, Math.min(today.getTime(), floor)));
  const days: Date[] = [];
  for (
    const cursor = new Date(
      first.getFullYear(),
      first.getMonth(),
      first.getDate(),
    );
    cursor <= today && days.length < MAX_READ_DAYS;
    cursor.setDate(cursor.getDate() + 1)
  ) {
    days.push(new Date(cursor));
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

function internalTurn(record: TurnRecord) {
  return finite(record.requests) && record.requests === 0;
}

function toolCallTotals(records: TurnRecord[]): TurnStats["toolCalls"] {
  const totals = new Map<string, [calls: number, resultBytes: number]>();
  for (const record of records) {
    // Records written before the tool list existed have none.
    if (!Array.isArray(record.toolList)) continue;
    for (const tool of record.toolList) {
      if (typeof tool?.name !== "string" || !finite(tool.calls)) continue;
      if (tool.calls <= 0) continue;
      // Records written before resultBytes existed add 0.
      const bytes = finite(tool.resultBytes) ? tool.resultBytes : 0;
      const [calls, resultBytes] = totals.get(tool.name) ?? [0, 0];
      totals.set(tool.name, [calls + tool.calls, resultBytes + bytes]);
    }
  }
  return [...totals]
    .map(([name, [calls, resultBytes]]): TurnStats["toolCalls"][number] => [
      name,
      calls,
      resultBytes,
    ])
    .sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB));
}

export function summarizeTurns(records: TurnRecord[]): TurnStats {
  const modelTurns = records.filter((record) => !internalTurn(record));
  const usages = modelTurns.flatMap((record) =>
    record.usage ? [record.usage] : [],
  );
  const contextValues = modelTurns.flatMap((record) => {
    if (!record.usage || !(record.requests > 0)) return [];
    return [
      Math.round(
        (record.usage.input +
          record.usage.cacheRead +
          record.usage.cacheWrite) /
          record.requests,
      ),
    ];
  });
  return {
    total: records.length,
    model: modelTurns.length,
    internal: records.length - modelTurns.length,
    withUsage: usages.length,
    withoutUsage: modelTurns.length - usages.length,
    contextPerRequest: percentileStats(contextValues),
    input: percentileStats(usages.map((usage) => usage.input)),
    output: percentileStats(usages.map((usage) => usage.output)),
    totalMs: percentileStats(modelTurns.map((record) => record.totalMs)),
    mcpTotalMs: percentileStats(
      modelTurns.map((record) => record.mcpCalls.totalMs),
    ),
    toolCalls: toolCallTotals(modelTurns),
  };
}

function metric(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function sampleCount(samples: number) {
  return samples === 1 ? "1 sample" : `${samples} samples`;
}

function metricLine(label: string, stats: PercentileStats, unit: string) {
  if (!stats.samples) return `${label}: not enough samples (${sampleCount(0)})`;
  return `${label}: ${sampleCount(stats.samples)}; p50 ${metric(stats.p50)} ${unit}; p95 ${metric(stats.p95)} ${unit}`;
}

function toolCallsLine(calls: TurnStats["toolCalls"]): string[] {
  if (!calls.length) return [];
  const shown = calls
    .slice(0, MAX_TOOL_CALL_NAMES)
    .map(
      ([name, count, bytes]) =>
        `${name}×${count}${bytes > 0 ? ` (${(bytes / 1024).toFixed(1)} KB)` : ""}`,
    );
  const more = calls.length - shown.length;
  if (more > 0) shown.push(`+${more} more`);
  return [`Tool calls: ${shown.join(", ")}`];
}

export function formatTelemetryReport(
  stats: TurnStats,
  windowHours: number,
): string {
  return [
    `Telemetry for the last ${metric(windowHours)} hours`,
    `Turns: ${stats.total}; ${stats.model} model turns; ${stats.internal} internal turns skipped; ${stats.withUsage} with usage reported; ${stats.withoutUsage} without usage`,
    metricLine("Context per request", stats.contextPerRequest, "tokens"),
    metricLine("Uncached input per turn", stats.input, "tokens"),
    metricLine("Output per turn", stats.output, "tokens"),
    metricLine("Turn duration", stats.totalMs, "ms"),
    metricLine("MCP tools", stats.mcpTotalMs, "ms"),
    ...toolCallsLine(stats.toolCalls),
  ].join("\n");
}

function parseTelemetryHours(argument: string) {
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
    return `Invalid format. Use /telemetry [hours], with a whole number from 1 to ${TELEMETRY_MAX_HOURS}. Example: /telemetry ${TELEMETRY_DEFAULT_HOURS}.`;
  const sinceMs = Date.now() - hours * HOUR_MS;
  return formatTelemetryReport(
    summarizeTurns(readTurnRecords(dir, sinceMs)),
    hours,
  );
}
