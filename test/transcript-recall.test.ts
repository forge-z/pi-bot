import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AssistantEntry,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { Runtime } from "../src/runtime.js";

function user(content: string) {
  return {
    kind: UserEntry.kind,
    model: [
      { role: "user" as const, content, timestamp: Date.UTC(2026, 0, 2) },
    ],
  };
}

async function fixture(t: TestContext, enabled = true) {
  const dir = await mkdtemp(join(tmpdir(), "pi-recall-"));
  const config = "context: {keep_recent_tokens: 50}\n";
  await writeFile(
    join(dir, "config.yaml"),
    config + (enabled ? "" : "transcript_recall: {enabled: false}\n"),
  );
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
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
  const id = await app.create();
  const c = await app.conversation(id);
  const agent = await c.agent(ctx);
  async function call(name: string, args: Record<string, unknown>) {
    const tool = agent.extensions
      .flatMap((e) => e.tools ?? [])
      .find((t) => t.name === name);
    assert.ok(tool, `missing ${name}`);
    const result = await tool.execute(
      args,
      { conversationId: c.id } as ToolExecutionApi,
      ctx,
    );
    const part = result.output?.[0];
    assert.equal(part?.type, "text");
    return part.text;
  }
  return {
    app,
    id,
    c,
    faux,
    agent,
    search: (query: string, args = {}) =>
      call("transcript_search", { query, ...args }),
    read: (entryId: number, args = {}) =>
      call("transcript_read", { entryId, ...args }),
  };
}

test("search reopens an original entry missing from the compacted context", async (t) => {
  const { c, app, id, faux, search, agent } = await fixture(t);
  const old = await c.commit(async (tx) => {
    const first = await tx.appendEntry(
      c.id,
      user("Orçamento da Metalpar de R$ 18.430"),
    );
    await tx.appendEntry(c.id, user("Metalpar sem preço"));
    await tx.appendEntry(c.id, user("Inventário ".repeat(300)));
    return first.id;
  }, ctx);
  faux.setResponses([fauxAssistantMessage("Check inventory.")]);
  assert.match(await app.compactConversation(id), /^Compacted/);
  assert.doesNotMatch(
    JSON.stringify((await c.context(ctx)).messages),
    /18\.430/,
  );
  const text = await search("metalpar ORCAMENTO");
  assert.match(text, new RegExp(`e#${old} user 2026-01-02`));
  assert.match(text, /18\.430/);
  assert.doesNotMatch(text, /sem preço/);
  assert.ok(agent.sections.some((s) => s.key === "transcript_recall"));
});

test("role filters, text-only extraction and redaction precede clipping", async (t) => {
  const { c, read, search } = await fixture(t);
  const [a, b, d] = await c.commit(
    async (tx) => [
      await tx.appendEntry(c.id, {
        kind: AssistantEntry.kind,
        model: [
          fauxAssistantMessage([
            fauxThinking("hidden"),
            fauxText("ledger reply"),
          ]),
        ],
      }),
      await tx.appendEntry(c.id, {
        kind: SystemEntry.kind,
        model: [{ role: "system", content: "hidden prompt", timestamp: 0 }],
      }),
      await tx.appendEntry(c.id, {
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolName: "lookup",
            toolCallId: "id",
            isError: false,
            content: [
              fauxText("password=" + "x".repeat(400) + " ledger output"),
            ],
            timestamp: 0,
          },
        ],
      }),
    ],
    ctx,
  );
  assert.match(await search("ledger", { role: "assistant" }), /reply/);
  assert.doesNotMatch(await search("ledger", { role: "user" }), /ledger/);
  const tool = await search("ledger", { role: "toolResult" });
  assert.match(tool, /\[REDACTED\] ledger output/);
  assert.doesNotMatch(tool, /reply|xxx/);
  assert.doesNotMatch(await search("hidden"), /e#/);
  assert.doesNotMatch(await read(a.id, { after: 2 }), /hidden|xxx/);
  assert.doesNotMatch(await read(b.id), /prompt/);
  assert.match(await read(d.id, { maxChars: 100 }), /\[REDACTED\]/);
});

test("a foreign entry cannot be searched or used to anchor a window", async (t) => {
  const { c, app, search, read } = await fixture(t);
  const other = await app.conversation(await app.create());
  const foreign = await other.commit(
    (tx) => tx.appendEntry(other.id, user("foreign")),
    ctx,
  );
  await c.commit((tx) => tx.appendEntry(c.id, user("local")), ctx);
  assert.doesNotMatch(
    await search("foreign", { conversationId: other.id }),
    /foreign/,
  );
  assert.doesNotMatch(
    await read(foreign.id, { after: 2, conversationId: other.id }),
    /foreign|local/,
  );
});

test("read bounds both sides, preserves the target and caps total characters", async (t) => {
  const { c, read } = await fixture(t);
  const ids = await c.commit(async (tx) => {
    const ids = [];
    for (const text of [
      "zero",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "x".repeat(9500),
      "target",
    ])
      ids.push((await tx.appendEntry(c.id, user(text))).id);
    return ids;
  }, ctx);
  const window = await read(ids[3], { before: 8, after: 8 });
  assert.match(window, /one.*two.*three.*four.*five/s);
  assert.doesNotMatch(window, /zero|six/);
  assert.equal((await read(ids[7])).length, 4000);
  assert.equal((await read(ids[7], { maxChars: 9900 })).length, 8000);
  const small = await read(ids[8], { before: 1, maxChars: 100 });
  assert.match(small, /target/);
  assert.ok(small.length <= 100);
});

test("search paginates newest first and stops after 2000 raw entries", async (t) => {
  const { c, search } = await fixture(t);
  const ids = await c.commit(async (tx) => {
    const ids = [];
    await tx.appendEntry(c.id, user("needle"));
    for (let i = 0; i < 2000; i++)
      ids.push(
        (
          await tx.appendEntry(
            c.id,
            user(i < 1980 ? "other" : "x".repeat(500) + " match " + i),
          )
        ).id,
      );
    return ids;
  }, ctx);
  const capped = await search("needle");
  assert.match(capped, /2000/);
  assert.doesNotMatch(capped, /needle/);
  assert.match(await search("needle", { beforeEntryId: ids[0] }), /needle/);
  const first = await search("match");
  assert.equal(first.match(/e#\d+/g)?.length, 8);
  assert.match(first, /match 1999.*match 1998/s);
  assert.ok(first.length < 8 * 260);
  const next = await search("match", { beforeEntryId: ids[1992], limit: 99 });
  assert.equal(next.match(/e#\d+/g)?.length, 12);
  assert.doesNotMatch(next, /match 1992/);
});

test("disabling recall removes tools and guidance", async (t) => {
  const { agent } = await fixture(t, false);
  assert.ok(!agent.tools.some((t) => t.name.startsWith("transcript_")));
  assert.ok(!agent.sections.some((s) => s.key === "transcript_recall"));
});
