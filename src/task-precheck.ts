import { spawn } from "node:child_process";

/**
 * Deterministic gate run before a scheduled occurrence is admitted. Only an
 * exit code 0 whose stdout parses to an object with `run === false` skips the
 * turn; every other outcome runs it (fail-open).
 */
const PRECHECK_TIMEOUT_MS = 20_000;
const PRECHECK_ITEM_MAX = 500;
const PRECHECK_REASON_MAX = 200;
/** stdout beyond this is not a verdict; the run fails open. */
const PRECHECK_STDOUT_MAX = 64 * 1024;

export type PrecheckOutcome =
  | { decision: "skip"; reason: string }
  | { decision: "run" }
  | { decision: "fail-open"; note: string };

/** Validates a precheck argv and returns the JSON stored in tasks.precheck. */
export function precheckColumn(value: unknown): string {
  if (!Array.isArray(value) || !value.length)
    throw new Error(
      "precheck must be a non-empty array of strings (argv, no shell)",
    );
  for (const item of value as unknown[]) {
    if (typeof item !== "string")
      throw new Error("precheck items must all be strings");
    if (item.length > PRECHECK_ITEM_MAX)
      throw new Error(
        `precheck items are limited to ${PRECHECK_ITEM_MAX} characters`,
      );
  }
  return JSON.stringify(value);
}

function precheckTimeoutMs() {
  const ms = Number(process.env.PRECHECK_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : PRECHECK_TIMEOUT_MS;
}

function verdict(code: number | null, stdout: string): PrecheckOutcome {
  if (code !== 0) return { decision: "fail-open", note: `exit code ${code}` };
  const text = stdout.trim();
  if (!text) return { decision: "fail-open", note: "empty stdout" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { decision: "fail-open", note: "stdout is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return { decision: "fail-open", note: "stdout is not a JSON object" };
  const { run, reason } = parsed as { run?: unknown; reason?: unknown };
  if (run === true) return { decision: "run" };
  if (run !== false)
    return { decision: "fail-open", note: "run is missing or not a boolean" };
  return {
    decision: "skip",
    reason: (typeof reason === "string" ? reason : "").slice(
      0,
      PRECHECK_REASON_MAX,
    ),
  };
}

/**
 * Runs the stored argv with no shell, the inherited environment and `cwd`.
 * Never rejects: a bad column, spawn error, timeout or abort fails open.
 */
export function runPrecheck(
  column: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<PrecheckOutcome> {
  let argv: string[];
  try {
    argv = JSON.parse(column) as string[];
    precheckColumn(argv);
  } catch {
    return Promise.resolve({
      decision: "fail-open",
      note: "stored argv is invalid",
    });
  }
  const timeoutMs = precheckTimeoutMs();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: PrecheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: process.env,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      signal,
      killSignal: "SIGKILL",
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ decision: "fail-open", note: `timeout after ${timeoutMs} ms` });
    }, timeoutMs);
    let stdout = "";
    let overflow = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (overflow) return;
      stdout += chunk;
      if (stdout.length > PRECHECK_STDOUT_MAX) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({
        decision: "fail-open",
        note: `spawn failed${error.code ? ` (${error.code})` : ` (${error.name})`}`,
      }),
    );
    child.on("close", (code) =>
      finish(
        overflow
          ? { decision: "fail-open", note: "stdout too large" }
          : verdict(code, stdout),
      ),
    );
  });
}
