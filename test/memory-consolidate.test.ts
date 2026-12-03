import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  AssistantMessage,
  Context,
  ToolCall,
} from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Store } from "../src/store.js";

const NOW = Date.parse("2026-11-26T03:00:00Z");
const FACT = "- Prefers tea";
const ORIGINAL = `${FACT}\n${FACT}\n`;
const DUPLICATE = {
  text: FACT,
  kind: "duplicate",
  reason: "The same fact appears twice.",
};

function pendingResponse() {
  let resolve!: (response: AssistantMessage) => void;
  const promise = new Promise<AssistantMessage>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function plan(
  replacement: string,
  removed: ToolCall["arguments"]["removed"] = [],
  extra: Record<string, unknown> = {},
) {
  return fauxAssistantMessage(
    [fauxToolCall("consolidate_memory", { replacement, removed, ...extra })],
    { stopReason: "toolUse" },
  );
}

const PROFILE = `## Contexto de vida
- Mora em Lisboa
- Trabalha com software
- Tem dois gatos

## Autonomia
- Age sem perguntar em tarefas reversiveis
- Pergunta antes de enviar mensagens a terceiros
- Pergunta antes de gastar dinheiro

## Estilo
- Respostas curtas
- Sem tabelas
- Portugues informal
`;

async function fixture(t: TestContext, original = ORIGINAL) {
  // Load inside each test so the base-tree RED run reports all test names.
  const { runMemoryConsolidation } =
    await import("../src/memory-consolidate.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-consolidate-"));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const memory = join(dir, "memory", "MEMORY.md");
  const backups = join(dir, "memory", "backups");
  await mkdir(join(dir, "memory"));
  await writeFile(memory, original);
  const note = (file: string, content: string) =>
    writeFile(join(dir, "memory", file), content);
  const run = (
    model:
      | AssistantMessage
      | ((context: Context, signal: AbortSignal) => Promise<AssistantMessage>),
    overrides: { store?: Store; now?: () => number } = {},
  ) =>
    runMemoryConsolidation({
      dir,
      store,
      now: () => NOW,
      complete: typeof model === "function" ? model : async () => model,
      ...overrides,
    });
  async function unchanged() {
    assert.equal(await readFile(memory, "utf8"), original);
    assert.deepEqual(await readdir(join(dir, "memory")), ["MEMORY.md"]);
  }
  const profile = join(dir, "memory", "PROFILE.md");
  return { dir, memory, backups, profile, note, run, unchanged };
}

test("writes nothing when the model throws or reports an error", async (t) => {
  const f = await fixture(t);
  const thrown = await f.run(async () => {
    throw new Error("fake model failure");
  });
  assert.equal(thrown.status, "noop");
  assert.equal(thrown.reason, "model_error");
  const reported = await f.run({
    ...plan(`${FACT}\n`, [DUPLICATE]),
    stopReason: "error",
  });
  assert.equal(reported.reason, "model_error");
  await f.unchanged();
});

test("times out after 120 seconds and discards a late model result", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = pendingResponse();
  let signal!: AbortSignal;
  const running = f.run(async (_, requestSignal) => {
    signal = requestSignal;
    return response.promise;
  });
  t.mock.timers.tick(119_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal((await running).reason, "timeout");
  assert.equal(signal.aborted, true);
  response.resolve(plan(`${FACT}\n`, [DUPLICATE]));
  await f.unchanged();
});

test("writes nothing when the backup cannot be created", async (t) => {
  const f = await fixture(t);
  await writeFile(f.backups, "a file blocks the backups directory");
  const result = await f.run(plan(`${FACT}\n`, [DUPLICATE]));
  assert.equal(result.status, "noop");
  assert.equal(result.reason, "backup_failed");
  assert.equal(result.backupPath, null);
  assert.equal(await readFile(f.memory, "utf8"), ORIGINAL);
  assert.equal(
    await readFile(f.backups, "utf8"),
    "a file blocks the backups directory",
  );
});

test("rejects a replacement over 8000 UTF-8 bytes", async (t) => {
  const f = await fixture(t, `${FACT}\n`);
  const result = await f.run(plan(`${FACT}\n- ${"é".repeat(4000)}\n`));
  assert.equal(result.status, "noop");
  assert.equal(result.reason, "over_cap");
  await f.unchanged();
});

test("merges an exact duplicate and reports the applied diff and model usage", async (t) => {
  const f = await fixture(t);
  const proposed = plan(`${FACT}\n`, [DUPLICATE]);
  const result = await f.run(proposed);
  assert.equal(result.status, "applied");
  assert.equal(result.bytesBefore, 28);
  assert.equal(result.bytesAfter, 14);
  assert.equal(result.removed, 1);
  assert.equal(result.added, 0);
  assert.deepEqual(result.usage, proposed.usage);
  // A plan without a profile reports neither a profile write nor a skip.
  assert.equal("profile_written" in result, false);
  assert.equal("profile_skipped" in result, false);
  assert.equal(await readFile(f.memory, "utf8"), `${FACT}\n`);
});

test("replaces a superseded fact with the newer fact from a daily note", async (t) => {
  const f = await fixture(t, `${FACT}\n`);
  const newer = "- Now prefers coffee instead of tea";
  const file = "2026-11-25.md";
  await f.note(file, `${newer}\n`);
  const result = await f.run(
    plan(`${newer}\n`, [
      {
        text: FACT,
        kind: "superseded",
        reason: "The newer preference explicitly replaces the older one.",
        replacement: newer,
        evidence: { file, text: newer },
      },
    ]),
  );
  assert.equal(result.status, "applied");
  assert.equal(result.removed, 1);
  assert.equal(result.added, 1);
  assert.equal(await readFile(f.memory, "utf8"), `${newer}\n`);
  assert.equal(
    await readFile(join(f.dir, "memory", file), "utf8"),
    `${newer}\n`,
  );
});

test("removes a contradicted fact when a supplied daily note is cited", async (t) => {
  const f = await fixture(t, `# Memory\n${FACT}\n`);
  const file = "2026-11-25.md";
  const correction = "- The earlier note about enjoying tea was a mistake.";
  await f.note(file, `${correction}\n`);
  const result = await f.run(
    plan("# Memory\n", [
      {
        text: FACT,
        kind: "contradicted",
        reason: "The user retracted the earlier claim.",
        evidence: { file, text: correction },
      },
    ]),
  );
  assert.equal(result.status, "applied");
  assert.equal(result.removed, 1);
  assert.equal(result.added, 0);
  assert.equal(await readFile(f.memory, "utf8"), "# Memory\n");
});

test("rejects a removed line with a missing or blank reason", async (t) => {
  const f = await fixture(t);
  for (const removal of [
    { text: FACT, kind: "duplicate" },
    { ...DUPLICATE, reason: " " },
  ]) {
    const result = await f.run(plan(`${FACT}\n`, [removal]));
    assert.equal(result.reason, "invalid_plan");
  }
  await f.unchanged();
});

test("refuses unlisted deletions, false duplicates and unsupported removal types", async (t) => {
  const f = await fixture(t, `${FACT}\n- Prefers coffee\n`);
  for (const removed of [
    [],
    [DUPLICATE],
    [{ ...DUPLICATE, kind: "outdated" }],
    [
      {
        ...DUPLICATE,
        kind: "contradicted",
        evidence: {
          file: "2026-11-25.md",
          text: "- Does not like tea",
        },
      },
    ],
    [{ ...DUPLICATE, kind: "superseded", replacement: "- Prefers juice" }],
  ]) {
    const result = await f.run(plan("- Prefers coffee\n", removed));
    assert.equal(result.reason, "invalid_plan");
  }
  await f.unchanged();
});

test("skips a concurrent run from a second SQLite connection before calling its model", async (t) => {
  const f = await fixture(t);
  const other = new Store(f.dir, { initialize: false });
  t.after(() => other.close());
  const response = pendingResponse();
  const first = f.run(async () => response.promise);
  try {
    let calls = 0;
    const second = await f.run(
      async () => {
        calls++;
        return plan(`${FACT}\n`, [DUPLICATE]);
      },
      { store: other },
    );
    assert.equal(second.status, "skipped");
    assert.equal(second.reason, "locked");
    assert.equal(calls, 0);
    await f.unchanged();
  } finally {
    response.resolve(plan(`${FACT}\n`, [DUPLICATE]));
    assert.equal((await first).status, "applied");
  }
});

test("takes over a lease older than 30 minutes without letting the old owner write", async (t) => {
  const f = await fixture(t);
  const response = pendingResponse();
  const first = f.run(async () => response.promise);
  try {
    const second = await f.run(plan(`${FACT}\n`, [DUPLICATE]), {
      now: () => NOW + 30 * 60_000 + 1,
    });
    assert.equal(second.status, "applied");
  } finally {
    response.resolve(plan(`${FACT}\n`, [DUPLICATE]));
    assert.equal((await first).reason, "lost_lock");
  }
});

test("leaves memory untouched when there is nothing to consolidate", async (t) => {
  const f = await fixture(t, `${FACT}\n`);
  for (const response of [fauxAssistantMessage(""), plan(`${FACT}\n`)]) {
    const result = await f.run(response);
    assert.equal(result.status, "noop");
    assert.equal(result.reason, "no_changes");
    assert.equal(result.bytesBefore, result.bytesAfter);
  }
  await f.unchanged();
});

test("writes a timestamped backup byte-identical to the prior memory", async (t) => {
  const original = `# Mémoire\r\n${FACT}\r\n${FACT}\r\n`;
  const f = await fixture(t, original);
  const result = await f.run(plan(`# Mémoire\n${FACT}\n`, [DUPLICATE]));
  assert.equal(result.status, "applied");
  assert.equal(
    result.backupPath,
    join(f.backups, "MEMORY-2026-11-26-030000.md"),
  );
  assert.deepEqual(await readFile(result.backupPath), Buffer.from(original));
});

test("offers exactly one consolidation tool and supplies only the latest seven daily files", async (t) => {
  const f = await fixture(t);
  for (let day = 18; day <= 25; day++)
    await f.note(`2026-11-${day}.md`, `Daily note ${day}\n`);
  await f.note("misc.md", "Not a daily note");
  let calls = 0;
  await f
    .run(async (context) => {
      calls++;
      assert.deepEqual(
        context.tools?.map(({ name }) => name),
        ["consolidate_memory"],
      );
      const wire = JSON.stringify(context.messages);
      assert.ok(wire.includes("Prefers tea"));
      for (let day = 19; day <= 25; day++)
        assert.ok(wire.includes(`Daily note ${day}`));
      assert.ok(!wire.includes("Daily note 18"));
      assert.ok(!wire.includes("Not a daily note"));
      return plan(`${FACT}\n`, [DUPLICATE]);
    })
    .then((result) => assert.equal(result.status, "applied"));
  assert.equal(calls, 1);
});

test("does not overwrite a durable edit made while the model is running", async (t) => {
  const f = await fixture(t);
  const edited = `${ORIGINAL}- Leaves early on Friday\n`;
  const result = await f.run(async () => {
    await writeFile(f.memory, edited);
    return plan(`${FACT}\n`, [DUPLICATE]);
  });
  assert.equal(result.reason, "stale_snapshot");
  assert.equal(await readFile(f.memory, "utf8"), edited);
  assert.deepEqual(await readdir(join(f.dir, "memory")), ["MEMORY.md"]);
});

test("defaults the nightly schedule off and accepts an explicit local-memory opt-in", async (t) => {
  const { loadHarnessConfig } = await import("../src/harness-config.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-consolidation-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, "config.yaml");
  const env = { CONFIG_FILE: config };
  assert.deepEqual(loadHarnessConfig(env).memory, { enabled: true });
  await writeFile(config, "memory:\n  consolidation:\n    enabled: true\n");
  assert.deepEqual(loadHarnessConfig(env).memory, {
    enabled: true,
    consolidation: { enabled: true },
  });
});

test("the existing scheduler admits one nightly run at 03:00 local time across a restart", async (t) => {
  const { Tasks } = await import("../src/tasks.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-consolidation-scheduler-"));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const unused = async () => {
    throw new Error("No chat turn expected");
  };
  const runtime = {
    store,
    create: unused,
    conversation: unused,
    submit: unused,
  };
  let now = Date.parse("2026-11-26T07:59:59Z");
  let calls = 0;
  const scheduler = () => {
    const tasks = new Tasks(runtime, () => now);
    tasks.scheduleMemoryConsolidation("America/New_York", async () => {
      calls++;
    });
    return tasks;
  };
  const first = scheduler();
  await first.tick();
  assert.equal(calls, 0);
  now += 1000;
  await first.tick();
  await first.close();
  assert.equal(calls, 1);

  const second = scheduler();
  await second.tick();
  assert.equal(calls, 1);
  now += 24 * 60 * 60_000;
  await second.tick();
  await second.close();
  assert.equal(calls, 2);
});

test("writes PROFILE.md from the same consolidation call and keeps MEMORY.md correct", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const result = await f.run(async (context) => {
    calls++;
    assert.deepEqual(
      context.tools?.map(({ name }) => name),
      ["consolidate_memory"],
    );
    return plan(`${FACT}\n`, [DUPLICATE], { profile: PROFILE });
  });
  assert.equal(calls, 1);
  assert.equal(result.status, "applied");
  assert.equal(result.reason, undefined);
  assert.equal("profile_skipped" in result, false);
  assert.equal(result.profile_written, true);
  assert.equal(await readFile(f.memory, "utf8"), `${FACT}\n`);
  assert.equal(await readFile(f.profile, "utf8"), PROFILE);
  assert.deepEqual(await readdir(f.backups), ["MEMORY-2026-11-26-030000.md"]);
});

test("writes no PROFILE.md for an invalid plan or when neither file would change", async (t) => {
  const f = await fixture(t, `${FACT}\n`);
  const kept = await f.run(
    plan(`${FACT}\n`, [], { profile: PROFILE.replace("## Estilo", "## X") }),
  );
  assert.equal(kept.status, "noop");
  assert.equal(kept.reason, "no_changes");
  const invalid = await f.run(plan("", [], { profile: PROFILE }));
  assert.equal(invalid.reason, "invalid_plan");
  await f.unchanged();
});

test("rejects an empty, invalid or over-limit profile but still applies memory", async (t) => {
  const { PROFILE_LIMIT } = await import("../src/memory-files.js");
  assert.equal(PROFILE_LIMIT, 4_000);
  const oversized = PROFILE.replace(
    "- Respostas curtas",
    `- Respostas curtas ${"é".repeat(2_000)}`,
  );
  assert.ok(Buffer.byteLength(oversized) > PROFILE_LIMIT);
  const reordered = PROFILE.replace("## Autonomia", "## Temp")
    .replace("## Estilo", "## Autonomia")
    .replace("## Temp", "## Estilo");
  const short = PROFILE.replace("- Sem tabelas\n- Portugues informal\n", "");
  for (const [profile, cause] of [
    [oversized, "over_cap"],
    ["  \n", "empty"],
    [reordered, "invalid"],
    [short, "invalid"],
    [42, "invalid"],
  ] as const) {
    const f = await fixture(t);
    await writeFile(f.profile, "old profile\n");
    const result = await f.run(plan(`${FACT}\n`, [DUPLICATE], { profile }));
    assert.equal(result.status, "applied", String(profile).slice(0, 40));
    assert.equal(result.profile_skipped, cause);
    assert.equal("profile_written" in result, false);
    assert.equal(await readFile(f.memory, "utf8"), `${FACT}\n`);
    assert.equal(await readFile(f.profile, "utf8"), "old profile\n");
    assert.deepEqual(await readdir(f.backups), ["MEMORY-2026-11-26-030000.md"]);
  }
});

test("backs up a previous PROFILE.md byte-identical before replacing it", async (t) => {
  const f = await fixture(t);
  const previous = "## Contexto de vida\r\n- Antigo é\r\n";
  await writeFile(f.profile, previous);
  const result = await f.run(
    plan(`${FACT}\n`, [DUPLICATE], { profile: PROFILE }),
  );
  assert.equal(result.status, "applied");
  assert.equal("profile_skipped" in result, false);
  assert.deepEqual((await readdir(f.backups)).sort(), [
    "MEMORY-2026-11-26-030000.md",
    "PROFILE-2026-11-26-030000.md",
  ]);
  assert.deepEqual(
    await readFile(join(f.backups, "PROFILE-2026-11-26-030000.md")),
    Buffer.from(previous),
  );
  assert.equal(await readFile(f.profile, "utf8"), PROFILE);
});

test("drops a profile line carrying a secret and writes the remaining lines", async (t) => {
  const f = await fixture(t);
  const leaky = PROFILE.replace(
    "- Tem dois gatos\n",
    "- Tem dois gatos\n- senha: hunter22\n",
  ).replace(
    "- Sem tabelas\n",
    "- Sem tabelas\n- api key: sk-abcdefghijklmnop\n",
  );
  const result = await f.run(
    plan(`${FACT}\n`, [DUPLICATE], { profile: leaky }),
  );
  assert.equal(result.status, "applied");
  assert.equal("profile_skipped" in result, false);
  const written = await readFile(f.profile, "utf8");
  assert.equal(written, PROFILE);
  assert.doesNotMatch(written, /hunter22|sk-abcdef/);
});

test("refreshes PROFILE.md when the memory plan has no delta, without touching MEMORY.md", async (t) => {
  const original = `${FACT}\n`;
  const f = await fixture(t, original);
  const before = await readFile(f.memory);
  const result = await f.run(plan(original, [], { profile: PROFILE }));
  assert.equal(await readFile(f.profile, "utf8"), PROFILE);
  assert.deepEqual(await readFile(f.memory), before);
  assert.equal(result.status, "applied");
  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.backupPath, null);
  assert.equal(result.profile_skipped, undefined);
  assert.equal(result.profile_written, true);
  assert.deepEqual(
    (await readdir(join(f.dir, "memory"))).filter(
      (name) => name !== "MEMORY.md" && name !== "PROFILE.md",
    ),
    [],
  );
  // Neither file would change on the next run: no write, no backup.
  const again = await f.run(plan(original, [], { profile: PROFILE }));
  assert.equal(again.status, "noop");
  assert.equal("profile_written" in again, false);
  assert.equal(again.reason, "no_changes");
  assert.deepEqual(await readFile(f.memory), before);
  assert.deepEqual((await readdir(join(f.dir, "memory"))).sort(), [
    "MEMORY.md",
    "PROFILE.md",
  ]);
});

test("checks the unchanged MEMORY.md, not a reordered no-delta replacement, before a profile write", async (t) => {
  const original = `${FACT}\n- Lives in Lisbon\n`;
  const f = await fixture(t, original);
  const result = await f.run(
    plan(`- Lives in Lisbon\n${FACT}\n`, [], { profile: PROFILE }),
  );
  assert.equal(result.status, "applied");
  assert.equal(result.profile_skipped, undefined);
  assert.equal(await readFile(f.memory, "utf8"), original);
  assert.equal(await readFile(f.profile, "utf8"), PROFILE);
  assert.deepEqual((await readdir(join(f.dir, "memory"))).sort(), [
    "MEMORY.md",
    "PROFILE.md",
  ]);
});

test("writes no profile-only refresh after a memory or daily edit during the model call", async (t) => {
  const f = await fixture(t, `${FACT}\n`);
  const edited = `${FACT}\n- Leaves early on Friday\n`;
  const memory = await f.run(async () => {
    await writeFile(f.memory, edited);
    return plan(`${FACT}\n`, [], { profile: PROFILE });
  });
  assert.equal(memory.status, "noop");
  assert.equal(memory.reason, "stale_snapshot");
  assert.equal(await readFile(f.memory, "utf8"), edited);
  const daily = await f.run(async () => {
    await f.note("2026-11-25.md", "- Met Alice\n");
    return plan(edited, [], { profile: PROFILE });
  });
  assert.equal(daily.status, "noop");
  assert.equal(daily.reason, "stale_snapshot");
  assert.equal(await readFile(f.memory, "utf8"), edited);
  assert.deepEqual((await readdir(join(f.dir, "memory"))).sort(), [
    "2026-11-25.md",
    "MEMORY.md",
  ]);
});
