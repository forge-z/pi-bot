import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Longest time a health.json write is skipped while its content stays the same.
 * The healthcheck (src/healthcheck.ts) accepts an `at` up to 90 s old.
 */
export const HEALTH_REFRESH_MS = 30_000;

/**
 * Writer of `<dir>/health.json`: `{ at, ...state }`, published by rename with
 * mode 0600. A call writes only when `state` differs from the last write or
 * HEALTH_REFRESH_MS has passed since it, whichever comes first; otherwise the
 * file is left alone. `at` is the time of the write. Returns whether it wrote.
 * A failed write is not remembered, so the next call tries again.
 */
export function healthWriter(dir: string, clock: () => number = Date.now) {
  let last: { at: number; state: string } | undefined;
  return (state: Record<string, unknown>) => {
    const at = clock();
    const key = JSON.stringify(state);
    if (last && last.state === key && at - last.at < HEALTH_REFRESH_MS)
      return false;
    const path = join(dir, "health.json");
    writeFileSync(`${path}.tmp`, JSON.stringify({ at, ...state }), {
      mode: 0o600,
    });
    renameSync(`${path}.tmp`, path);
    last = { at, state: key };
    return true;
  };
}
