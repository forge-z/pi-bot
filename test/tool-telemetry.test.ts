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
    { name: "read", bytes: 100, calls: 2, errors: 0 },
    { name: "write", bytes: 300, calls: 1, errors: 1 },
    { name: "large", bytes: 200, calls: 0, errors: 0 },
    { name: "small", bytes: 50, calls: 0, errors: 0 },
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
    { name: "b", bytes: 30, calls: 0, errors: 0 },
    { name: "a", bytes: 10, calls: 0, errors: 0 },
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
