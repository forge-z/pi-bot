import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { Store } from "../src/store.js";
import { mcpCallIsDeclaredRead, mcpCallIsReadOnly } from "../src/mcp-calls.js";
import {
  executorDecidesApproval,
  globMatch,
  loadHarnessConfig,
} from "../src/harness-config.js";
import { loadManifests } from "../src/job-manifest.js";
import { PendingJobs } from "../src/pending-jobs.js";
import type { Runtime } from "../src/runtime.js";
import { exampleConfigFile } from "./example-config.js";

async function dir() {
  return mkdtemp(join(tmpdir(), "pi-harness-"));
}

test("sqlite busy_timeout waits for the other connection", async () => {
  const root = await dir();
  const store = new Store(root);
  try {
    const row = store.db.prepare("PRAGMA busy_timeout").get() as {
      timeout: number;
    };
    assert.equal(row.timeout, 5000);
  } finally {
    store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("defaults reproduce the old read classification", () => {
  // These were listed by name in config.default.yaml; the verb globs cover them.
  for (const path of [
    "tools.tinyfish.agent.runs.getRunById",
    "tools.tinyfish.agent.runs.listRuns",
    "tools.instabox.machines.readFiles",
    "tools.instabox.machines.list",
    "tools.tinyfish.fetch.root.fetchUrls",
    "tools.tinyfish.search.root.search",
  ])
    assert.equal(
      mcpCallIsDeclaredRead(path, undefined, { server: "executor" }),
      true,
    );
  assert.equal(mcpCallIsReadOnly("tools.instabox.machines.list"), true);
  assert.equal(mcpCallIsReadOnly("tools.tinyfish.fetch.root.fetchUrls"), true);
  assert.equal(mcpCallIsReadOnly("tools.github.repos.get_or_create"), false);
  assert.equal(
    mcpCallIsReadOnly("listRuns", undefined, { server: "mock" }),
    true,
  );
  assert.equal(mcpCallIsReadOnly("tools.instabox.machines.exec"), false);
  assert.equal(mcpCallIsReadOnly("noSuchTool"), false);
  assert.equal(
    globMatch("tools.*.machines.list", "tools.instabox.machines.list"),
    true,
  );
  assert.equal(
    globMatch("tools.*.machines.list", "tools.tinyfish.fetch.root.fetchUrls"),
    false,
  );
});

test("a user file can mark a read as write and a write as read", async () => {
  const root = await dir();
  const writeFilePath = join(root, "write.yaml");
  const readFilePath = join(root, "read.yaml");
  await writeFile(
    writeFilePath,
    [
      "mcp_servers:",
      "  executor:",
      "    tools:",
      "      write:",
      '        - "tools.instabox.machines.list"',
      "",
    ].join("\n"),
  );
  await writeFile(
    readFilePath,
    [
      "mcp_servers:",
      "  executor:",
      "    tools:",
      "      read:",
      '        - "tools.instabox.machines.exec"',
      "",
    ].join("\n"),
  );
  try {
    const asWrite = loadHarnessConfig({ CONFIG_FILE: writeFilePath });
    assert.equal(
      mcpCallIsReadOnly("tools.instabox.machines.list", undefined, {
        config: asWrite,
      }),
      false,
    );
    assert.equal(
      mcpCallIsReadOnly("tools.tinyfish.fetch.root.fetchUrls", undefined, {
        config: asWrite,
      }),
      true,
    );
    const asRead = loadHarnessConfig({ CONFIG_FILE: readFilePath });
    assert.equal(
      mcpCallIsReadOnly("tools.instabox.machines.exec", undefined, {
        config: asRead,
      }),
      true,
    );
    assert.equal(
      mcpCallIsReadOnly("search", undefined, { config: asRead }),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trusted readOnlyHint is a read; untrusted hint and unknown tools are writes", async () => {
  const root = await dir();
  const trusted = join(root, "trusted.yaml");
  const untrusted = join(root, "untrusted.yaml");
  await writeFile(
    trusted,
    ["mcp_servers:", "  notes:", "    trust: trusted", ""].join("\n"),
  );
  await writeFile(
    untrusted,
    ["mcp_servers:", "  notes:", "    trust: untrusted", ""].join("\n"),
  );
  try {
    const trustedConfig = loadHarnessConfig({ CONFIG_FILE: trusted });
    const untrustedConfig = loadHarnessConfig({ CONFIG_FILE: untrusted });
    assert.equal(
      mcpCallIsReadOnly("lookup", undefined, {
        server: "notes",
        readOnlyHint: true,
        config: trustedConfig,
      }),
      true,
    );
    assert.equal(
      mcpCallIsReadOnly("lookup", undefined, {
        server: "notes",
        readOnlyHint: true,
        config: untrustedConfig,
      }),
      false,
    );
    assert.equal(
      mcpCallIsReadOnly("lookup", undefined, {
        server: "notes",
        config: trustedConfig,
      }),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid yaml is logged and the defaults stay", async () => {
  const root = await dir();
  const path = join(root, "broken.yaml");
  await writeFile(path, "mcp_servers: [\n");
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
    original(...args);
  };
  try {
    const config = loadHarnessConfig({ CONFIG_FILE: path });
    assert.match(lines.join("\n"), /invalid/);
    assert.match(lines.join("\n"), /config\.default\.yaml/);
    assert.equal(
      mcpCallIsReadOnly("tools.instabox.machines.list", undefined, { config }),
      true,
    );
    assert.equal(
      mcpCallIsReadOnly("tools.tinyfish.fetch.root.fetchUrls", undefined, {
        config,
      }),
      true,
    );
  } finally {
    console.error = original;
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "an unreadable user config is not replaced with defaults, even after a cached read",
  {
    skip: !process.getuid || process.getuid() === 0,
  },
  async () => {
    const root = await dir();
    const path = join(root, "config.yaml");
    const env = { CONFIG_FILE: path };
    try {
      await writeFile(path, "web: { search: [context] }\n");
      assert.deepEqual(loadHarnessConfig(env).web.search, ["context"]);
      await chmod(path, 0o000);
      assert.throws(
        () => loadHarnessConfig(env),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(path));
          assert.match(
            error.message,
            /Cannot read config.*EACCES.*process UID \d+.*file owner UID \d+/,
          );
          return true;
        },
      );
      await chmod(path, 0o600);
      assert.deepEqual(loadHarnessConfig(env).web.search, ["context"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("executor and a server with no tool list of its own let Executor decide approval", async () => {
  const defaults = loadHarnessConfig({
    CONFIG_FILE: join(tmpdir(), "missing-approval.yaml"),
  });
  assert.equal(executorDecidesApproval(defaults, "executor"), true);
  assert.equal(executorDecidesApproval(defaults, "composio"), false);
  assert.equal(executorDecidesApproval(defaults, "notes"), true);

  const root = await dir();
  const path = join(root, "inherit.yaml");
  await writeFile(
    path,
    ["mcp_servers:", "  notes:", "    trust: trusted", ""].join("\n"),
  );
  try {
    const config = loadHarnessConfig({ CONFIG_FILE: path });
    assert.equal(executorDecidesApproval(config, "notes"), true);
    assert.equal(executorDecidesApproval(config, "composio"), false);
    assert.equal(config.mcpServers.notes?.ownTools, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("no job ships, the docs example loads from config.yaml, and ASYNC_JOB_MANIFESTS replaces the same tool", async () => {
  const empty = await dir();
  assert.deepEqual(loadManifests({ DATA_DIR: empty }), []);
  const CONFIG_FILE = await exampleConfigFile();
  const plain = loadManifests({ CONFIG_FILE });
  const tiny = plain.find(
    (item) => item.tool === "tools.tinyfish.agent.automation.runAsync",
  );
  assert.equal(tiny?.server, "executor");
  assert.equal(tiny?.observe.tool, "tools.tinyfish.agent.runs.getRunById");
  assert.deepEqual(tiny?.observe.args, {
    accountId: "${accountId}",
    input: { path: { id: "${job_id}" } },
  });
  assert.equal(
    plain.some((item) => item.tool === "internal.instabox.codeTask"),
    false,
  );
  const instabox = loadManifests({
    CONFIG_FILE,
    INSTABOX_MACHINE_ID: "machine-123",
    INSTABOX_ACCOUNT_ID: "acc-test",
  }).find((item) => item.tool === "internal.instabox.codeTask");
  assert.equal(instabox?.observe.tool, "tools.instabox.machines.readFiles");
  assert.deepEqual(instabox?.observe.args, {
    accountId: "acc-test",
    input: {
      id: "machine-123",
      path: "/data/home/jobs/${id}/status.json",
    },
  });
  const replaced = loadManifests({
    CONFIG_FILE,
    ASYNC_JOB_MANIFESTS: JSON.stringify([
      {
        tool: "tools.tinyfish.agent.automation.runAsync",
        server: "freestyle",
        observe: { mode: "poll", tool: "getJob" },
      },
    ]),
  }).filter((item) => item.tool === "tools.tinyfish.agent.automation.runAsync");
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0]?.server, "freestyle");
  assert.equal(replaced[0]?.observe.tool, "getJob");
});

test("a freestyle manifest polls its own server and tool", async () => {
  const root = await dir();
  const configPath = join(root, "config.yaml");
  await writeFile(
    configPath,
    [
      "async_jobs:",
      "  freestyle:",
      "    tool: freestyle.jobs.start",
      "    server: freestyle",
      "    dispatch:",
      "      mode: immediate",
      "      idPath: id",
      "    observe:",
      "      mode: poll",
      "      tool: getJob",
      "      args:",
      '        id: "${id}"',
      "      statePath: state",
      "      resultPath: result",
      "",
    ].join("\n"),
  );
  const store = new Store(root);
  const calls: {
    server: string;
    tool: string;
    args: Record<string, unknown>;
  }[] = [];
  const submissions: string[] = [];
  const app = {
    store,
    options: {
      gateway: {
        callDirect: async (
          server: string,
          tool: string,
          args: Record<string, unknown>,
        ) => {
          calls.push({ server, tool, args });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  id: "job-1",
                  state: "DONE",
                  result: { ok: true },
                }),
              },
            ],
          };
        },
      },
    },
    submit: async (
      _conversationId: string,
      _requestId: string,
      text: string,
    ) => {
      submissions.push(text);
      return {};
    },
  };
  const jobs = new PendingJobs(app as unknown as Runtime, {
    CONFIG_FILE: configPath,
    DATA_DIR: root,
  });
  try {
    assert.equal(
      jobs.registerKnown("chat", "freestyle.jobs.start", "job-1", "gerar"),
      true,
    );
    await jobs.tick();
    assert.deepEqual(calls, [
      { server: "freestyle", tool: "getJob", args: { id: "job-1" } },
    ]);
    assert.equal(submissions.length, 1);
    assert.match(submissions[0] ?? "", /"ok":true/);
  } finally {
    jobs.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

const SUBAGENT_DEFAULTS = {
  enabled: false,
  maxParallel: 3,
  maxTurns: 8,
  thinking: "low",
};

test("durable task max_turns accepts the schema ceiling as a configured default", async () => {
  const root = await dir();
  try {
    const path = join(root, "config.yaml");
    await writeFile(path, "durable_tasks: { max_turns: 50 }\n");
    assert.equal(
      loadHarnessConfig({ CONFIG_FILE: path }).durableTasks.maxTurns,
      50,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("M6: removed durable task config fields are reported as unknown", async (t) => {
  const root = await dir();
  try {
    const path = join(root, "config.yaml");
    await writeFile(
      path,
      "durable_tasks: { model: faux-2, effort: medium, max_turns: 23, wall_clock_ms: 5000 }\n",
    );
    const log = t.mock.method(console, "error", () => {});
    assert.deepEqual(loadHarnessConfig({ CONFIG_FILE: path }).durableTasks, {
      maxTurns: 23,
      wallClockMs: 5000,
    });
    assert.deepEqual(
      log.mock.calls.map(({ arguments: args }) => args[0]),
      [
        "Pi-Agent: unknown config field durable_tasks.model.",
        "Pi-Agent: unknown config field durable_tasks.effort.",
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("subagents are off by default, with the documented limits", async () => {
  const root = await dir();
  try {
    const config = loadHarnessConfig({
      CONFIG_FILE: join(root, "missing.yaml"),
    });
    assert.deepEqual(config.subagents, SUBAGENT_DEFAULTS);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("subagent values apply, and an invalid one is logged and keeps its default", async () => {
  const root = await dir();
  const good = join(root, "good.yaml");
  const bad = join(root, "bad.yaml");
  await writeFile(
    good,
    "subagents:\n  enabled: true\n  max_parallel: 2\n  max_turns: 20\n  thinking: minimal\n",
  );
  await writeFile(
    bad,
    "subagents:\n  enabled: yes please\n  max_parallel: 4\n  max_turns: 0\n  thinking: max\n",
  );
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    assert.deepEqual(loadHarnessConfig({ CONFIG_FILE: good }).subagents, {
      enabled: true,
      maxParallel: 2,
      maxTurns: 20,
      thinking: "minimal",
    });
    assert.equal(lines.length, 0);
    assert.deepEqual(
      loadHarnessConfig({ CONFIG_FILE: bad }).subagents,
      SUBAGENT_DEFAULTS,
    );
    for (const field of ["enabled", "max_parallel", "max_turns", "thinking"])
      assert.match(lines.join("\n"), new RegExp(`subagents\\.${field}`));
  } finally {
    console.error = original;
    await rm(root, { recursive: true, force: true });
  }
});

test("roles use their overrides and inherit the configured subagent defaults", async () => {
  const root = await dir();
  try {
    const path = join(root, "roles.yaml");
    await writeFile(
      path,
      `subagents:
  max_turns: 12
  thinking: minimal
roles:
  research:
    instructions: Verify sources.
    readOnly: true
    maxTurns: 1
    thinking: high
    tools: [mcp__server__search]
  coder:
    instructions: Keep changes focused.
    readOnly: false
    maxTurns: 20
    tools: []
  reviewer:
    instructions: Check the diff.
`,
    );
    assert.deepEqual(loadHarnessConfig({ CONFIG_FILE: path }).roles, {
      research: {
        instructions: "Verify sources.",
        readOnly: true,
        maxTurns: 1,
        thinking: "high",
        tools: ["mcp__server__search"],
      },
      coder: {
        instructions: "Keep changes focused.",
        readOnly: false,
        maxTurns: 20,
        thinking: "minimal",
        tools: [],
      },
      reviewer: {
        instructions: "Check the diff.",
        readOnly: true,
        maxTurns: 12,
        thinking: "minimal",
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid roles are logged and ignored while other config applies", async () => {
  const root = await dir();
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const path = join(root, "roles.yaml");
    await writeFile(
      path,
      `subagents:
  enabled: true
roles:
  bad_thinking: { instructions: Look, thinking: max }
  bad_turns: { instructions: Look, maxTurns: 21 }
  empty: { instructions: "   " }
  bad_read_only: { instructions: Look, readOnly: "false" }
  bad_tools: { instructions: Look, tools: [mcp__server__tool, 123] }
  reviewer: { instructions: Check the diff. }
`,
    );
    const config = loadHarnessConfig({ CONFIG_FILE: path });
    assert.equal(config.subagents.enabled, true);
    assert.deepEqual(config.roles, {
      reviewer: {
        instructions: "Check the diff.",
        readOnly: true,
        maxTurns: 8,
        thinking: "low",
      },
    });
    for (const name of [
      "bad_thinking",
      "bad_turns",
      "empty",
      "bad_read_only",
      "bad_tools",
    ])
      assert.match(lines.join("\n"), new RegExp(`roles\\.${name}`));
  } finally {
    console.error = original;
    await rm(root, { recursive: true, force: true });
  }
});

test("a declared read needs the server's own list or a trusted hint, never a name", async () => {
  const root = await dir();
  const path = join(root, "declared.yaml");
  await writeFile(
    path,
    [
      "mcp_servers:",
      "  notes:",
      "    trust: trusted",
      "    tools:",
      '      read: ["notes.get*"]',
      "      write: []",
      "",
    ].join("\n"),
  );
  try {
    const config = loadHarnessConfig({ CONFIG_FILE: path });
    const notes = { server: "notes", config };
    assert.equal(mcpCallIsReadOnly("listNotes", undefined, notes), true);
    assert.equal(mcpCallIsDeclaredRead("listNotes", undefined, notes), false);
    assert.equal(mcpCallIsDeclaredRead("search", undefined, notes), false);
    assert.equal(mcpCallIsDeclaredRead("notes.getOne", undefined, notes), true);
    assert.equal(
      mcpCallIsDeclaredRead("lookup", undefined, {
        ...notes,
        readOnlyHint: true,
      }),
      true,
    );
    const executor = loadHarnessConfig({
      CONFIG_FILE: join(root, "none.yaml"),
    });
    const read = "tools.instabox.machines.list";
    assert.equal(
      mcpCallIsDeclaredRead("call", { path: read }, { config: executor }),
      true,
    );
    assert.equal(
      mcpCallIsDeclaredRead("search", undefined, { config: executor }),
      true,
    );
    assert.equal(
      mcpCallIsDeclaredRead(
        "call",
        { code: `await tools.call({ path: "${read}" })` },
        { config: executor },
      ),
      false,
    );
    assert.equal(
      mcpCallIsDeclaredRead(
        "call",
        { calls: [`tools.call("${read}")`] },
        {
          config: executor,
        },
      ),
      false,
    );
    assert.equal(
      mcpCallIsDeclaredRead(
        "execute",
        { code: `return await tools.call({ path: "${read}" })` },
        { config: executor },
      ),
      false,
    );
    assert.equal(
      mcpCallIsDeclaredRead(
        "call",
        { path: "tools.mail.listAndDelete" },
        {
          config: executor,
        },
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("WhatsApp attachment URLs are off by default and the list applies", async () => {
  const root = await dir();
  const path = join(root, "wa.yaml");
  await writeFile(
    path,
    [
      "whatsapp:",
      "  attachment_urls:",
      '    hosts: ["Files.Example.com"]',
      "    timeout_seconds: 5",
      "    max_mb: 1",
      "",
    ].join("\n"),
  );
  try {
    assert.deepEqual(
      loadHarnessConfig({ CONFIG_FILE: join(root, "none.yaml") })
        .whatsappAttachmentUrls,
      { hosts: [], timeoutMs: 20_000, maxBytes: 16 * 1024 * 1024 },
    );
    assert.deepEqual(
      loadHarnessConfig({ CONFIG_FILE: path }).whatsappAttachmentUrls,
      {
        hosts: ["files.example.com"],
        timeoutMs: 5000,
        maxBytes: 1024 * 1024,
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Memory config keeps Markdown defaults and rejects an invalid selection", async (t) => {
  const root = await dir();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [yaml, expected] of [
    ["", { enabled: true }],
    ["memory: {backend: local}", { enabled: true }],
    ["memory: {enabled: false}", { enabled: false }],
    ["memory: {backend: sqlite}", { enabled: false }],
    ["memory: {backend: null}", { enabled: false }],
    ["memory: {app: foobar}", { enabled: false }],
    ["memory: disabled", { enabled: false }],
    ["memory: {backend: local}\nmcp_servers: []", { enabled: false }],
  ].map(
    ([yaml, expected], index) => [yaml as string, { expected, index }] as const,
  )) {
    const CONFIG_FILE = join(root, `config-${expected.index}.yaml`);
    await writeFile(CONFIG_FILE, yaml);
    assert.deepEqual(
      loadHarnessConfig({ CONFIG_FILE }).memory,
      expected.expected,
      yaml,
    );
  }
});

test("A removed memory backend logs one warning and keeps the local memory", async (t) => {
  const root = await dir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  for (const [yaml, backend, expected] of [
    [
      "memory: {backend: advanced, provider: openai}",
      "advanced",
      { enabled: true },
    ],
    ["memory: {backend: advanced}", "advanced", { enabled: true }],
    [
      "memory: {backend: executor, app: foo-bar}",
      "executor",
      { enabled: true },
    ],
    [
      "memory: {backend: executor, app: Foo-bar}",
      "executor",
      { enabled: true },
    ],
    ["memory: {backend: executor}", "executor", { enabled: true }],
    [
      "memory: {backend: executor, app: foobar, enabled: false}",
      "executor",
      { enabled: false },
    ],
    [
      "memory:\n  backend: advanced\n  provider: openai\n  consolidation: {enabled: true}\n  curator_model: {provider: faux, model_id: cheap}",
      "advanced",
      {
        enabled: true,
        consolidation: { enabled: true },
        curatorModel: { provider: "faux", modelId: "cheap" },
      },
    ],
  ] as const) {
    const CONFIG_FILE = join(root, `legacy-${warn.mock.callCount()}.yaml`);
    await writeFile(CONFIG_FILE, yaml);
    const before = warn.mock.callCount();
    assert.deepEqual(loadHarnessConfig({ CONFIG_FILE }).memory, expected, yaml);
    // A cached reload of the same file does not repeat the warning.
    loadHarnessConfig({ CONFIG_FILE });
    assert.equal(warn.mock.callCount(), before + 1, yaml);
    assert.deepEqual(warn.mock.calls.at(-1)!.arguments, [
      `Pi-Agent: memory.backend "${backend}" was removed. Using the local Markdown memory.`,
    ]);
  }
  assert.equal(error.mock.callCount(), 0);
});

test("code fallbacks match config.default.yaml and wall_clock_ms must be at least 1", async (t) => {
  const root = await dir();
  try {
    const shipped = parse(
      await readFile(
        new URL("../config.default.yaml", import.meta.url),
        "utf8",
      ),
    ) as {
      interactive_turn_budget_seconds: number;
      web: { search: string[]; extract: string[] };
      durable_tasks: { wall_clock_ms: number };
    };
    const log = t.mock.method(console, "error", () => {});
    for (const wall of [0, -5]) {
      const path = join(root, `invalid-${wall}.yaml`);
      // Every value below is invalid, so each field falls back to the code default.
      await writeFile(
        path,
        `interactive_turn_budget_seconds: -1\nweb:\n  search: [local]\n  extract: [brave]\ndurable_tasks: { wall_clock_ms: ${wall} }\n`,
      );
      const config = loadHarnessConfig({ CONFIG_FILE: path });
      assert.equal(
        config.interactiveTurnBudgetMs,
        shipped.interactive_turn_budget_seconds * 1000,
      );
      assert.deepEqual(config.web, {
        search: shipped.web.search,
        extract: shipped.web.extract,
      });
      assert.equal(
        config.durableTasks.wallClockMs,
        shipped.durable_tasks.wall_clock_ms,
      );
    }
    assert.equal(
      log.mock.calls.filter(
        ({ arguments: args }) =>
          args[0] ===
          "Pi-Agent: durable_tasks.wall_clock_ms is invalid. Using the default.",
      ).length,
      2,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
