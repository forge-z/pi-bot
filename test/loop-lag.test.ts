import assert from "node:assert/strict";
import { test } from "node:test";
import { loopLag, startLoopLag } from "../src/loop-lag.js";

test("loopLag mede o bloqueio sincrono e nunca lanca", async () => {
  startLoopLag();
  const antes = loopLag();
  assert.ok(antes === null || Number.isFinite(antes.p95Ms));

  // Bloqueia o loop de proposito por ~80 ms: e o que o histograma precisa ver.
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, 80);
  await new Promise((resolve) => setTimeout(resolve, 60));

  const depois = loopLag();
  assert.ok(depois !== null, "o sampler deveria estar ativo");
  assert.ok(
    depois.maxMs > 5,
    `maxMs deveria acusar o bloqueio, veio ${depois.maxMs}`,
  );
  assert.ok(depois.p95Ms <= depois.maxMs, "p95 nao pode passar do maximo");
});
