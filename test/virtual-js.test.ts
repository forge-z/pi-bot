import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { Runtime } from "../src/runtime.js";
import { runJS } from "../src/virtual-js.js";

test("js sums pasted rows, compares dates and prints logs then the last value", async () => {
  const result = await runJS(
    `const rows = \`a;10,50
b;20,25
c;3\`.split("\\n").map((r) => r.split(";"));
     console.log(rows.length, "linhas");
     const total = rows.reduce((s, [, v]) => s + Number(v.replace(",", ".")), 0);
     const days = (new Date("2026-03-01") - new Date("2026-02-01")) / 864e5;
     ({ total, days })`,
  );
  assert.deepEqual(result, {
    text: '3 linhas\n{"total":33.75,"days":28}',
    isError: false,
  });
});

test("js exposes no host APIs and cannot load modules", async () => {
  assert.deepEqual(
    await runJS(
      "[typeof fetch, typeof require, typeof process, typeof input, typeof files]",
    ),
    {
      text: '["undefined","undefined","undefined","undefined","undefined"]',
      isError: false,
    },
  );
  for (const code of ['import fs from "node:fs"', 'import("node:fs")']) {
    assert.equal((await runJS(code)).isError, true, code);
  }
});

test("js reports a code error as a readable error result", async () => {
  assert.deepEqual(await runJS('console.log("antes"); undefinedName + 1'), {
    text: "antes\nReferenceError: 'undefinedName' is not defined",
    isError: true,
  });
});

test("js discards the context after each call", async () => {
  assert.equal((await runJS("globalThis.marker = 7")).text, "7");
  assert.equal((await runJS("typeof marker")).text, "undefined");
});

test("js caps UTF-8 output at 16 KiB with a warning", async () => {
  const { text, isError } = await runJS(
    'console.log("prefix"); "🍐".repeat(9000)',
  );
  assert.equal(isError, false);
  assert.ok(Buffer.byteLength(text) <= 16384);
  assert.ok(text.startsWith("prefix\n") && !text.includes("�"));
  assert.match(text, /\[output truncated at 16 KiB\]$/);
  assert.equal((await runJS('"x".repeat(16384)')).text, "x".repeat(16384));
});

test("js rejects a 1 GiB allocation and the next call works", async () => {
  const result = await runJS("new ArrayBuffer(2 ** 30)");
  assert.equal(result.isError, true);
  assert.match(result.text, /out of memory/i);
  assert.equal((await runJS("40 + 2")).text, "42");
});

test("js interrupts an infinite loop after about three seconds", async () => {
  const started = performance.now();
  const result = await runJS("while (true) {}");
  const elapsed = performance.now() - started;
  assert.deepEqual(result, {
    text: "Time limit exceeded (3 s)",
    isError: true,
  });
  assert.ok(elapsed >= 2990 && elapsed < 5000, String(elapsed));
  assert.equal((await runJS("1 + 1")).text, "2");
});

async function agentFor(t: TestContext, config: string) {
  const dir = await mkdtemp(join(tmpdir(), "pi-js-"));
  await writeFile(join(dir, "config.yaml"), config);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const app = await Runtime.open({
    dir,
    env: { DATA_DIR: dir },
    models,
    gateway: { catalog: async () => [] },
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const c = await app.conversation(await app.create());
  return { agent: await c.agent(ctx), c };
}

test("js tool and guide are registered by default", async (t) => {
  const { agent, c } = await agentFor(t, "");
  const tool = agent.tools.find((item) => item.name === "js");
  assert.ok(tool);
  assert.ok(agent.sections.some((s) => s.key === "js-guide"));
  const result = await tool.execute(
    { code: "[1, 2, 3].reduce((a, b) => a + b)" },
    { conversationId: c.id } as ToolExecutionApi,
    ctx,
  );
  assert.deepEqual(result, {
    output: [{ type: "text", text: "6" }],
    isError: false,
  });
});

test("virtual_js.enabled false removes the tool and the guide", async (t) => {
  const { agent } = await agentFor(t, "virtual_js: {enabled: false}\n");
  assert.ok(!agent.tools.some((item) => item.name === "js"));
  assert.ok(!agent.sections.some((s) => s.key === "js-guide"));
});
