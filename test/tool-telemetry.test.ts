// Per-tool telemetry: which native tools of the prompt a turn carries, their
// schema size, and how often each was called (and failed) in the turn.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { McpGateway, mcpToolName } from "../src/mcp.js";
import { Runtime } from "../src/runtime.js";
import {
  TURN_TELEMETRY_LINE,
  TurnCollector,
  measurePrompt,
  toolResultBytes,
  type PromptSize,
  type TurnRecord,
} from "../src/turn-telemetry.js";

function prompt(toolList: { name: string; bytes: number }[]): PromptSize {
  return {
    systemBytes: 10,
    systemTokens: 3,
    toolCount: toolList.length,
    toolBytes: toolList.reduce((sum, tool) => sum + tool.bytes, 0),
    toolTokens: 1,
    catalogs: [],
    catalogsDropped: 0,
    toolList,
  };
}

test("measurePrompt sizes every tool of the prompt, and the sizes add up to the tool total", () => {
  const tool = (name: string, description: string): Tool => ({
    name,
    description,
    parameters: { type: "object", properties: {} } as Tool["parameters"],
  });
  const messages: Message[] = [
    {
      role: "system",
      content: "Base prompt.",
      toolsAdded: [
        tool("notify", "Send a notice."),
        tool("weather", "Forecast for a place, with ação."),
        tool("mcp_alpha_read", "Read."),
      ],
      timestamp: 0,
    },
    { role: "user", content: "hello", timestamp: 1 },
  ];
  const size = measurePrompt(
    messages,
    [{ server: "alpha", tools: [{ name: "read" }] }],
    (server, name) => `mcp_${server}_${name}`,
  );
  assert.deepEqual(
    size.toolList.map((entry) => entry.name),
    ["notify", "weather", "mcp_alpha_read"],
  );
  for (const entry of size.toolList)
    assert.ok(entry.bytes > 0, `${entry.name} has no bytes`);
  assert.equal(
    size.toolList.reduce((sum, entry) => sum + entry.bytes, 0),
    size.toolBytes,
  );
});

test("the collector counts calls and errors per tool and sorts by calls, then bytes", () => {
  const collector = new TurnCollector("1:r", "web", 0, { queries: 0, ms: 0 });
  collector.request(
    prompt([
      { name: "small", bytes: 50 },
      { name: "read", bytes: 100 },
      { name: "write", bytes: 300 },
      { name: "large", bytes: 200 },
    ]),
  );
  collector.toolCall("read", true);
  collector.toolCall("read", true);
  collector.toolCall("write", false);
  collector.settled("done");
  collector.end(10, { queries: 0, ms: 0 }, false);
  collector.toolCall("read", true); // after the turn ended: not counted
  assert.deepEqual(collector.record().toolList, [
    { name: "read", bytes: 100, calls: 2, errors: 0, resultBytes: 0 },
    { name: "write", bytes: 300, calls: 1, errors: 1, resultBytes: 0 },
    { name: "large", bytes: 200, calls: 0, errors: 0, resultBytes: 0 },
    { name: "small", bytes: 50, calls: 0, errors: 0, resultBytes: 0 },
  ]);
});

test("a turn without calls lists every tool with zero calls; a turn without a prompt lists none", () => {
  const collector = new TurnCollector("1:r", "web", 0, { queries: 0, ms: 0 });
  collector.request(
    prompt([
      { name: "a", bytes: 10 },
      { name: "b", bytes: 30 },
    ]),
  );
  assert.deepEqual(collector.record().toolList, [
    { name: "b", bytes: 30, calls: 0, errors: 0, resultBytes: 0 },
    { name: "a", bytes: 10, calls: 0, errors: 0, resultBytes: 0 },
  ]);
  const empty = new TurnCollector("1:s", "web", 0, { queries: 0, ms: 0 });
  assert.deepEqual(empty.record().toolList, []);
});

test("a real turn records two calls to one tool and a failing tool as a call and an error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tool-telemetry-"));
  const lines: string[] = [];
  const debug = console.debug;
  t.mock.method(console, "debug", (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith(`${TURN_TELEMETRY_LINE} `)) lines.push(line);
    else debug(...parts);
  });
  const gateway = new McpGateway([
    { name: "search-fixture", url: "https://example.test/mcp" },
  ]);
  gateway.connectionBinding = async () => "fixture";
  gateway.catalog = async () => [
    {
      server: "search-fixture",
      mode: "direct",
      tools: [
        {
          name: "search",
          operation: "direct",
          description: "Search the fixture.",
          inputSchema: { type: "object" },
        },
      ],
    },
  ];
  gateway.callDirect = async () => ({
    content: [{ type: "text", text: "fixture failure" }],
    isError: true,
  });
  const search = mcpToolName("search-fixture", "search");
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("mcp_tools", {}, { id: "first" }),
        fauxToolCall("mcp_tools", {}, { id: "second" }),
        fauxToolCall(search, { query: "x" }, { id: "third" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  const app = await Runtime.open({ dir, models, gateway });
  try {
    const id = await app.create();
    await app.submit(id, "tools-turn", "a question", "web");
    for (let i = 0; i < 400 && !lines.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(lines.length, 1, lines.join("\n"));
    const record = JSON.parse(
      lines[0].slice(TURN_TELEMETRY_LINE.length + 1),
    ) as TurnRecord;
    const byName = new Map(record.toolList.map((tool) => [tool.name, tool]));
    assert.equal(record.toolList.length, record.tools!.count);
    assert.equal(byName.get("mcp_tools")?.calls, 2);
    assert.equal(byName.get("mcp_tools")?.errors, 0);
    assert.equal(byName.get(search)?.calls, 1);
    assert.equal(byName.get(search)?.errors, 1);
    assert.deepEqual(
      record.toolList.slice(0, 2).map((tool) => tool.name),
      ["mcp_tools", search],
    );
    for (const tool of record.toolList) {
      assert.ok(tool.bytes > 0, `${tool.name} has no bytes`);
      if (tool.name !== "mcp_tools" && tool.name !== search)
        assert.equal(tool.calls, 0, tool.name);
    }
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the collector sums the result bytes of each tool's calls, errors included", () => {
  const collector = new TurnCollector("1:r", "web", 0, { queries: 0, ms: 0 });
  collector.request(
    prompt([
      { name: "read", bytes: 100 },
      { name: "write", bytes: 300 },
      { name: "idle", bytes: 50 },
    ]),
  );
  collector.toolCall("read", true, 1000);
  collector.toolCall("write", true, 1000);
  collector.toolCall("write", true, 234);
  collector.toolCall("write", false, 17);
  collector.end(10, { queries: 0, ms: 0 }, false);
  collector.toolCall("read", true, 5000); // after the turn ended: not counted
  assert.deepEqual(collector.record().toolList, [
    { name: "write", bytes: 300, calls: 3, errors: 1, resultBytes: 1251 },
    { name: "read", bytes: 100, calls: 1, errors: 0, resultBytes: 1000 },
    { name: "idle", bytes: 50, calls: 0, errors: 0, resultBytes: 0 },
  ]);
});

test("toolResultBytes measures the text the model keeps, other parts as JSON, and a thrown error's message", () => {
  const text = (value: string) => ({ type: "text" as const, text: value });
  assert.equal(toolResultBytes({ output: [text("x".repeat(1000))] }), 1000);
  assert.equal(toolResultBytes({ output: [text("ação"), text("é")] }), 8);
  const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  assert.equal(
    toolResultBytes({ output: [text("ab"), image] }),
    2 + Buffer.byteLength(JSON.stringify(image)),
  );
  assert.equal(toolResultBytes({}), 0);
  assert.equal(toolResultBytes({ error: new Error("tool failed: ç") }), 15);
  assert.equal(toolResultBytes({ error: "plain" }), 5);
  // The harness bounds the text to the tool's limits before the model sees it.
  assert.equal(
    toolResultBytes(
      { output: [text("y".repeat(70_000))] },
      { maxBytes: 65536 },
    ),
    65536,
  );
  assert.equal(
    toolResultBytes({ output: [text("y".repeat(70_000))] }),
    50 * 1024,
  );
  assert.equal(
    toolResultBytes({ output: [text("line\n".repeat(3000))] }),
    Buffer.byteLength("line\n".repeat(2000)),
  );
});

test("a real turn records the bytes of the tool results the model received", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tool-result-bytes-"));
  const lines: string[] = [];
  const debug = console.debug;
  t.mock.method(console, "debug", (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith(`${TURN_TELEMETRY_LINE} `)) lines.push(line);
    else debug(...parts);
  });
  const gateway = new McpGateway([
    { name: "big-fixture", url: "https://example.test/mcp" },
  ]);
  gateway.connectionBinding = async () => "fixture";
  gateway.catalog = async () => [
    {
      server: "big-fixture",
      mode: "direct",
      tools: ["small", "large", "broken"].map((name) => ({
        name,
        operation: "direct",
        description: `The ${name} fixture.`,
        inputSchema: { type: "object" },
      })),
    },
  ];
  gateway.callDirect = (async (_server: string, tool: string) =>
    tool === "broken"
      ? { content: [{ type: "text", text: "fixture failure" }], isError: true }
      : {
          content: [
            {
              type: "text",
              text: tool === "small" ? "s".repeat(1000) : "L".repeat(200_000),
            },
          ],
        }) as unknown as McpGateway["callDirect"];
  const small = mcpToolName("big-fixture", "small");
  const large = mcpToolName("big-fixture", "large");
  const broken = mcpToolName("big-fixture", "broken");
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let received: Message[] = [];
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall(small, {}, { id: "one" }),
        fauxToolCall(small, {}, { id: "two" }),
        fauxToolCall(large, {}, { id: "three" }),
        fauxToolCall(broken, {}, { id: "four" }),
      ],
      { stopReason: "toolUse" },
    ),
    (context) => {
      received = context.messages;
      return fauxAssistantMessage("done");
    },
  ]);
  const app = await Runtime.open({ dir, models, gateway });
  try {
    const id = await app.create();
    await app.submit(id, "bytes-turn", "a question", "web");
    for (let i = 0; i < 400 && !lines.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(lines.length, 1, lines.join("\n"));
    const record = JSON.parse(
      lines[0].slice(TURN_TELEMETRY_LINE.length + 1),
    ) as TurnRecord;
    const actual = measurePrompt(received, [], mcpToolName);
    assert.deepEqual(record.tools, {
      count: actual.toolCount,
      bytes: actual.toolBytes,
      tokens: actual.toolTokens,
    });
    assert.deepEqual(record.systemPrompt, {
      bytes: actual.systemBytes,
      tokens: actual.systemTokens,
    });
    for (const hidden of ["notify", "goal_reached"])
      assert.ok(!record.toolList.some((tool) => tool.name === hidden));
    // What the model got back per tool, without the harness's own notes.
    const seen = new Map<string, number>();
    for (const message of received) {
      if (message.role !== "toolResult") continue;
      for (const part of message.content) {
        if (part.type !== "text" || part.text.startsWith("<harness>")) continue;
        seen.set(
          message.toolName,
          (seen.get(message.toolName) ?? 0) + Buffer.byteLength(part.text),
        );
      }
    }
    const byName = new Map(record.toolList.map((tool) => [tool.name, tool]));
    for (const name of [small, large, broken]) {
      assert.ok((seen.get(name) ?? 0) > 0, `${name} returned nothing`);
      assert.equal(byName.get(name)?.resultBytes, seen.get(name), name);
    }
    assert.equal(byName.get(small)?.resultBytes, 2000);
    assert.ok(byName.get(large)!.resultBytes <= 65536);
    assert.equal(byName.get(broken)?.errors, 1);
    for (const tool of record.toolList)
      if (tool.calls === 0) assert.equal(tool.resultBytes, 0, tool.name);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
