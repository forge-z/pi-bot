// A large MCP catalog with no explicit mode is deferred by default. The fixture
// is synthetic: 40 GitHub-style tools with realistic schemas, served through the
// real McpGateway.catalog() (only discovery and the call are stubbed) and
// measured with the same measurePrompt that writes the turn_telemetry line.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";
import type { Registry } from "@earendil-works/pi-durable";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { readConfig } from "../src/config.js";
import { loadHarnessConfig } from "../src/harness-config.js";
import {
  MCP_DEFER_ABOVE_BYTES,
  McpGateway,
  mcpHideableCatalog,
  mcpToolName,
  projectDeferredCatalog,
  resolveMcpServerMode,
  type McpCatalog,
  type McpConfig,
} from "../src/mcp.js";
import { Runtime } from "../src/runtime.js";
import { measurePrompt, type PromptSize } from "../src/turn-telemetry.js";

const SERVER = "github";
const RESOURCES = [
  "issue",
  "pull_request",
  "branch",
  "release",
  "workflow_run",
  "label",
  "milestone",
  "comment",
] as const;
const ACTIONS = ["list", "get", "create", "update", "delete"] as const;

type FixtureTool = McpCatalog["tools"][number];

/** Owner/repo/pagination plus resource fields: the shape of a real GitHub MCP tool. */
function fixtureTool(
  action: (typeof ACTIONS)[number],
  resource: string,
): Omit<FixtureTool, "operation"> {
  const label = resource.replace(/_/g, " ");
  const properties: Record<string, object> = {
    owner: {
      type: "string",
      description: "Account that owns the repository, user or organization.",
    },
    repo: {
      type: "string",
      description: "Repository name without the owner prefix.",
    },
  };
  const required = ["owner", "repo"];
  if (action === "list") {
    Object.assign(properties, {
      state: {
        type: "string",
        enum: ["open", "closed", "all"],
        description: `Filter ${label}s by state.`,
      },
      sort: {
        type: "string",
        enum: ["created", "updated", "comments"],
        description: "Sort field.",
      },
      direction: { type: "string", enum: ["asc", "desc"] },
      since: {
        type: "string",
        format: "date-time",
        description: "Only results updated at or after this ISO 8601 time.",
      },
      per_page: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Results per page (max 100).",
      },
      page: { type: "integer", minimum: 1, description: "Page number." },
    });
  } else {
    properties[`${resource}_id`] = {
      type: "integer",
      description: `Number or id of the ${label}.`,
    };
    if (action !== "create") required.push(`${resource}_id`);
  }
  if (action === "create" || action === "update") {
    Object.assign(properties, {
      title: { type: "string", description: `Title of the ${label}.` },
      body: {
        type: "string",
        description: `Markdown body of the ${label}. Supports GitHub-flavored Markdown.`,
      },
      labels: {
        type: "array",
        items: { type: "string" },
        description: "Label names to set. Replaces the existing labels.",
      },
      assignees: {
        type: "array",
        items: { type: "string" },
        description: "Logins to assign.",
      },
    });
    if (action === "create") required.push("title");
  }
  return {
    name: `${action}_${resource}`,
    description: `${action[0]!.toUpperCase()}${action.slice(1)} ${label}${
      action === "list" ? "s" : ""
    } in a GitHub repository. Requires a token with repo scope; private repositories need the account to be a collaborator.`,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

const LARGE = RESOURCES.flatMap((resource) =>
  ACTIONS.map((action) => fixtureTool(action, resource)),
);
const SMALL = LARGE.slice(0, 3);

function registryOf(app: Runtime) {
  return (app as unknown as { registry: Registry }).registry;
}

interface Fixture {
  app: Runtime;
  gateway: McpGateway;
  faux: ReturnType<typeof fauxProvider>;
  calls: string[];
  close: () => Promise<void>;
}

/** Real McpGateway.catalog() over stubbed discovery; Runtime with the faux provider. */
async function open(
  config: Omit<McpConfig, "name" | "url">,
  tools = LARGE,
  yaml?: string,
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-auto-defer-"));
  if (yaml !== undefined) await writeFile(join(dir, "config.yaml"), yaml);
  const gateway = new McpGateway([
    { name: SERVER, url: "http://127.0.0.1:1/mcp", ...config },
  ]);
  const calls: string[] = [];
  gateway.discover = async () => tools.map((tool) => ({ ...tool }));
  gateway.connectionBinding = async () => "fixture";
  gateway.callDirect = async (_server, tool) => {
    calls.push(tool);
    return { content: [{ type: "text", text: `${tool} ok` }] };
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  // Our own config path (absent unless `yaml`): never a local data/config.yaml.
  const env = { ...process.env, CONFIG_FILE: join(dir, "config.yaml") };
  const app = await Runtime.open({ dir, models, gateway, env });
  return {
    app,
    gateway,
    faux,
    calls,
    close: async () => {
      await app.close();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** One user turn. `first` sees the request the provider received. */
async function turn(
  fixture: Fixture,
  responses: Parameters<Fixture["faux"]["setResponses"]>[0],
) {
  const id = await fixture.app.create();
  fixture.faux.setResponses(responses);
  await fixture.app.submit(id, `turn-${id}`, "Work on the repository.");
  await (await fixture.app.conversation(id)).waitForIdle(context);
  return id;
}

/** The provider request measured exactly as turn_telemetry measures it. */
async function measure(fixture: Fixture): Promise<PromptSize> {
  let size: PromptSize | undefined;
  await turn(fixture, [
    (transcript: { messages: Message[] }) => {
      size = measurePrompt(
        transcript.messages,
        fixture.app.mcpStatus,
        mcpToolName,
      );
      return fauxAssistantMessage("done");
    },
  ]);
  assert.ok(size, "the provider received a request");
  return size;
}

function catalogOf(size: PromptSize) {
  return (
    size.catalogs.find((catalog) => catalog.server === SERVER) ?? {
      server: SERVER,
      tools: 0,
      bytes: 0,
      tokens: 0,
      deferred: 0,
    }
  );
}

function report(t: TestContext, label: string, size: PromptSize) {
  const catalog = catalogOf(size);
  const promptBytes = size.systemBytes + size.toolBytes;
  const promptTokens = size.systemTokens + size.toolTokens;
  t.diagnostic(
    `${label}: github tools in prompt=${catalog.tools} deferred=${catalog.deferred} ` +
      `catalogBytes=${catalog.bytes} catalogTokens=${catalog.tokens} ` +
      `toolBytes=${size.toolBytes} toolTokens=${size.toolTokens} ` +
      `systemBytes=${size.systemBytes} systemTokens=${size.systemTokens} ` +
      `promptBytes=${promptBytes} promptTokens=${promptTokens} ` +
      `catalogShareBytes=${((100 * catalog.bytes) / promptBytes).toFixed(1)}% ` +
      `catalogShareTokens=${((100 * catalog.tokens) / promptTokens).toFixed(1)}%`,
  );
}

test("measurement: the synthetic 40-tool catalog before and after auto-defer", async (t) => {
  const direct = await open({ mode: "direct" });
  let before: PromptSize;
  try {
    before = await measure(direct);
  } finally {
    await direct.close();
  }
  report(t, "before (40 tools, direct)", before);
  assert.equal(catalogOf(before).tools, 40);
  assert.ok(catalogOf(before).bytes > 0);

  const auto = await open({});
  let after: PromptSize;
  try {
    after = await measure(auto);
  } finally {
    await auto.close();
  }
  report(t, "after (40 tools, mode omitted)", after);
  assert.equal(catalogOf(after).tools, 0);
  assert.equal(catalogOf(after).bytes, 0);
  assert.equal(catalogOf(after).deferred, 40);
  assert.ok(after.toolBytes < before.toolBytes);
});

test("(a) a catalog above the limit with no mode is deferred until tool_search loads it", async () => {
  const fixture = await open({});
  try {
    const [row] = fixture.app.mcpStatus;
    assert.equal(row?.mode, "deferred");
    assert.equal(row?.tools.length, 40, "no tool is removed from the server");
    assert.ok(row?.tools.every((tool) => tool.deferred === true));

    const id = await fixture.app.create();
    const agent = await (await fixture.app.conversation(id)).agent(context);
    const getIssue = mcpToolName(SERVER, "get_issue");
    assert.equal(
      agent.tools.some((tool) => tool.name.startsWith(`mcp_${SERVER}_`)),
      false,
      "no github schema is offered before tool_search",
    );
    assert.equal(agent.deferred.length, 40);
    assert.ok(agent.tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME));

    const size = await measure(fixture);
    assert.equal(catalogOf(size).tools, 0);
    assert.equal(catalogOf(size).bytes, 0);
    assert.equal(catalogOf(size).deferred, 40);

    const loaded = await turn(fixture, [
      fauxAssistantMessage(
        fauxToolCall(
          TOOL_SEARCH_TOOL_NAME,
          { query: "get_issue" },
          { id: "load" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall(
          getIssue,
          { owner: "o", repo: "r", issue_id: 1 },
          { id: "read" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("read the issue"),
    ]);
    assert.deepEqual(fixture.calls, ["get_issue"]);
    const after = await (await fixture.app.conversation(loaded)).agent(context);
    assert.ok(after.tools.some((tool) => tool.name === getIssue));
  } finally {
    await fixture.close();
  }
});

test("(b) an explicit mode: direct stays direct above the limit", async () => {
  const fixture = await open({ mode: "direct" });
  try {
    const [row] = fixture.app.mcpStatus;
    assert.equal(row?.mode, "direct");
    assert.ok(row?.tools.every((tool) => tool.deferred !== true));
    assert.equal(
      registryOf(fixture.app).snapshot().extension("tool-search"),
      undefined,
    );
    const size = await measure(fixture);
    assert.equal(catalogOf(size).tools, 40);
    assert.equal(catalogOf(size).deferred, 0);
  } finally {
    await fixture.close();
  }
});

test("(c) alwaysLoad stays direct inside an auto-deferred server", async () => {
  const fixture = await open({ alwaysLoad: ["list_issue", "get_issue"] });
  try {
    const [row] = fixture.app.mcpStatus;
    assert.equal(row?.mode, "deferred");
    const direct = row?.tools.filter((tool) => tool.deferred !== true);
    assert.deepEqual(direct?.map((tool) => tool.name).sort(), [
      "get_issue",
      "list_issue",
    ]);
    const size = await measure(fixture);
    assert.equal(catalogOf(size).tools, 2);
    assert.equal(catalogOf(size).deferred, 38);
  } finally {
    await fixture.close();
  }
});

test("(d) a small catalog with no mode stays direct", async () => {
  const fixture = await open({}, SMALL);
  try {
    const [row] = fixture.app.mcpStatus;
    assert.equal(row?.mode, "direct");
    assert.ok(row?.tools.every((tool) => tool.deferred !== true));
    assert.equal(
      registryOf(fixture.app).snapshot().extension("tool-search"),
      undefined,
    );
    const size = await measure(fixture);
    assert.equal(catalogOf(size).tools, 3);
    assert.equal(catalogOf(size).deferred, 0);
  } finally {
    await fixture.close();
  }
});

test("resolveMcpServerMode: explicit mode wins, omitted defers only above the limit", () => {
  const size = { toolCount: 40, catalogBytes: MCP_DEFER_ABOVE_BYTES + 1 };
  const limitBytes = MCP_DEFER_ABOVE_BYTES;
  assert.equal(
    resolveMcpServerMode({ mode: undefined, ...size, limitBytes }),
    "deferred",
  );
  assert.equal(
    resolveMcpServerMode({ mode: "direct", ...size, limitBytes }),
    "direct",
  );
  assert.equal(
    resolveMcpServerMode({
      mode: "deferred",
      toolCount: 1,
      catalogBytes: 10,
      limitBytes,
    }),
    "deferred",
  );
  assert.equal(
    resolveMcpServerMode({
      mode: undefined,
      toolCount: 40,
      catalogBytes: MCP_DEFER_ABOVE_BYTES,
      limitBytes,
    }),
    "direct",
    "exactly at the limit stays direct",
  );
  assert.equal(
    resolveMcpServerMode({ mode: undefined, ...size, limitBytes: 0 }),
    "direct",
    "0 turns the rule off",
  );
  assert.equal(
    resolveMcpServerMode({
      mode: undefined,
      toolCount: 0,
      catalogBytes: 0,
      limitBytes: 0,
    }),
    "direct",
  );

  const all = mcpHideableCatalog(LARGE, undefined);
  assert.equal(all.toolCount, 40);
  assert.ok(all.catalogBytes > MCP_DEFER_ABOVE_BYTES);
  const kept = mcpHideableCatalog(LARGE, ["get_issue", "absent_tool"]);
  assert.equal(
    kept.toolCount,
    39,
    "alwaysLoad names not in the catalog are ignored",
  );
  assert.ok(kept.catalogBytes < all.catalogBytes);
  assert.deepEqual(
    mcpHideableCatalog(
      LARGE,
      LARGE.map((tool) => tool.name),
    ),
    { toolCount: 0, catalogBytes: 0 },
    "every tool in alwaysLoad leaves nothing to hide",
  );
});

test("projection: an all-alwaysLoad or errored server keeps its catalog object", () => {
  const server: McpCatalog = {
    server: SERVER,
    mode: "direct",
    tools: LARGE.map((tool) => ({ ...tool, operation: "direct" as const })),
  };
  const catalog = [server];
  assert.equal(
    projectDeferredCatalog(catalog, [
      { name: SERVER, alwaysLoad: LARGE.map((tool) => tool.name) },
    ]),
    catalog,
  );
  const failed = [
    { server: SERVER, mode: "direct" as const, tools: [], error: "x" },
  ];
  assert.equal(projectDeferredCatalog(failed, [{ name: SERVER }]), failed);
  assert.equal(
    projectDeferredCatalog(catalog, [{ name: SERVER }], 0),
    catalog,
    "limit 0 leaves an omitted mode direct",
  );
  const projected = projectDeferredCatalog(catalog, [{ name: SERVER }]);
  assert.equal(projected[0]?.mode, "deferred");
  assert.equal(projected[0]?.tools.length, 40);
});

test("mcp_defer_above_bytes comes from config.yaml; 0 is off and invalid keeps the default", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-defer-config-"));
  const file = join(dir, "config.yaml");
  const errors: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  });
  try {
    assert.equal(
      loadHarnessConfig({ CONFIG_FILE: file }).mcpDeferAboveBytes,
      MCP_DEFER_ABOVE_BYTES,
    );
    for (const [text, expected] of [
      ["mcp_defer_above_bytes: 0\n", 0],
      ["mcp_defer_above_bytes: 2000\n", 2000],
      ["mcp_defer_above_bytes: -1\n", MCP_DEFER_ABOVE_BYTES],
      ["mcp_defer_above_bytes: 1.5\n", MCP_DEFER_ABOVE_BYTES],
      ['mcp_defer_above_bytes: "lots"\n', MCP_DEFER_ABOVE_BYTES],
    ] as const) {
      await writeFile(file, text);
      assert.equal(
        loadHarnessConfig({ CONFIG_FILE: file }).mcpDeferAboveBytes,
        expected,
        text,
      );
    }
    assert.equal(
      errors.filter((line) => line.includes("mcp_defer_above_bytes")).length,
      3,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const off = await open({}, LARGE, "mcp_defer_above_bytes: 0\n");
  try {
    assert.equal(off.app.mcpStatus[0]?.mode, "direct");
    assert.ok(off.app.mcpStatus[0]?.tools.every((tool) => !tool.deferred));
  } finally {
    await off.close();
  }
  const low = await open({}, SMALL, "mcp_defer_above_bytes: 1000\n");
  try {
    assert.equal(low.app.mcpStatus[0]?.mode, "deferred");
    assert.ok(low.app.mcpStatus[0]?.tools.every((tool) => tool.deferred));
  } finally {
    await low.close();
  }
});

test("operator MCP list keeps an omitted mode omitted and an explicit one as written", () => {
  const mcp = readConfig({
    TELEGRAM_BOT_TOKEN: "123:mock",
    TELEGRAM_ALLOWED_USERS: "42",
    MCP_SERVERS_JSON: JSON.stringify([
      { name: "a", url: "https://a.example/mcp" },
      { name: "b", url: "https://b.example/mcp", mode: "direct" },
      { name: "c", url: "https://c.example/mcp", mode: "deferred" },
    ]),
  }).mcp;
  assert.equal("mode" in mcp[0]!, false);
  assert.equal(mcp[1]?.mode, "direct");
  assert.equal(mcp[2]?.mode, "deferred");
});
