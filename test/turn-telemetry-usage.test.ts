import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { Runtime } from "../src/runtime.js";
import {
  TURN_TELEMETRY_LINE,
  TurnTelemetry,
  type TurnRecord,
} from "../src/turn-telemetry.js";

function capture() {
  const records: TurnRecord[] = [];
  const telemetry = new TurnTelemetry({
    sink: (record) => records.push(record),
  });
  return { records, telemetry };
}

function usageOf(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  reasoning?: number,
): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning === undefined ? {} : { reasoning }),
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

test("two message usages add input, output, cacheRead and cacheWrite", () => {
  const { records, telemetry } = capture();
  telemetry.start("7", "req-usage", "web");
  telemetry.usage("7:req-usage", usageOf(10, 3, 5, 2, 1));
  telemetry.usage("7:req-usage", usageOf(20, 4, 6, 3, 2));
  telemetry.end("7:req-usage");
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].usage, {
    input: 30,
    output: 7,
    cacheRead: 11,
    cacheWrite: 5,
    reasoning: 3,
  });
});

test("a turn without usage records usage as null", () => {
  const { records, telemetry } = capture();
  telemetry.start("8", "req-no-usage", "web");
  telemetry.end("8:req-no-usage");
  assert.equal(records.length, 1);
  assert.equal(records[0].usage, null);
});

test("a throwing usage read does not propagate and leaves usage null", () => {
  const { records, telemetry } = capture();
  const poisonous = {} as Usage;
  Object.defineProperty(poisonous, "input", {
    get() {
      throw new Error("usage read failed");
    },
  });
  telemetry.start("9", "req-poison-usage", "web");
  telemetry.usage("9:req-poison-usage", poisonous);
  telemetry.end("9:req-poison-usage");
  assert.equal(records.length, 1);
  assert.equal(records[0].usage, null);
});

test("the emitted turn_telemetry JSON carries usage from the turn messages", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-turn-usage-"));
  const lines: string[] = [];
  const debug = console.debug;
  t.mock.method(console, "debug", (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith(`${TURN_TELEMETRY_LINE} `)) lines.push(line);
    else debug(...parts);
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("usage answer")]);
  const app = await Runtime.open({
    dir,
    models,
    gateway: { catalog: async () => [] },
  });
  try {
    const id = await app.create();
    await app.submit(id, "usage-e2e", "hello", "web");
    for (let i = 0; i < 300 && !lines.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(lines.length, 1, lines.join("\n"));
    const line = lines[0];
    const record = JSON.parse(
      line.slice(TURN_TELEMETRY_LINE.length + 1),
    ) as TurnRecord;
    const snapshot = await app.snapshot(id);
    const usages = snapshot.view.entries.flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        message.role === "assistant" && message.usage ? [message.usage] : [],
      ),
    );
    const expected = usages.reduce(
      (sum, usage) => ({
        input: sum.input + usage.input,
        output: sum.output + usage.output,
        cacheRead: sum.cacheRead + usage.cacheRead,
        cacheWrite: sum.cacheWrite + usage.cacheWrite,
      }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    );
    assert.ok(usages.length > 0);
    assert.deepEqual(record.usage, expected);
    assert.match(line, /^turn_telemetry \{.*"usage":/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
