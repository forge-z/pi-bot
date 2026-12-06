/**
 * Event loop lag, sampled in the background.
 *
 * The expensive part of a slow turn is invisible today: the collector records
 * how long the turn took, not how much the process was blocked while it ran.
 * A histogram with a 20 ms resolution costs one timer, never touches the hot
 * path, and answers "was the loop stuck?" with a number instead of a guess.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";

export interface LoopLag {
  p95Ms: number;
  maxMs: number;
}

const histogram = monitorEventLoopDelay({ resolution: 20 });
let running = false;

/** Starts the sampler once. Safe to call on every construction. */
export function startLoopLag(): void {
  if (running) return;
  try {
    histogram.enable();
    running = true;
  } catch {
    running = false;
  }
}

/**
 * Lag since the sampler started. Cumulative on purpose: turns overlap, so
 * resetting per turn would zero the window for whoever is still in flight.
 * `null` when the sampler is unavailable -- absence of measurement is not zero.
 */
export function loopLag(): LoopLag | null {
  if (!running) return null;
  try {
    return {
      p95Ms: round(histogram.percentile(95) / 1e6),
      maxMs: round(histogram.max / 1e6),
    };
  } catch {
    return null;
  }
}

function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}
