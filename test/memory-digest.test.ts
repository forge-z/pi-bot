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
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Store } from "../src/store.js";

const NOW = Date.parse("2026-12-02T23:30:00Z");
const TODAY = "2026-12-02";
const MEMORY = "- Mora em Lisboa\n- Trabalha com software de reservas\n";
const NOTE =
  "- Marcou dentista para sexta as 10h\n- Pediu para lembrar do IRS ate dia 15\n";
const VALID = `Mudou hoje
- Consulta no dentista marcada [2026-12-02.md: Marcou dentista para sexta as 10h]
Atenção
- Prazo do IRS se aproxima [2026-12-02.md: Pediu para lembrar do IRS ate dia 15]
- Contexto de trabalho [MEMORY.md: Trabalha com software de reservas]
`;

async function fixture(t: TestContext) {
  // Load inside each test so the base-tree RED run reports all test names.
  const digest = await import("../src/memory-digest.js");
  const { MemoryFiles } = await import("../src/memory-files.js");
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-digest-"));
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const memory = join(dir, "memory");
  await mkdir(memory);
  await writeFile(join(memory, "MEMORY.md"), MEMORY);
  await writeFile(join(memory, `${TODAY}.md`), NOTE);
  const contexts: Context[] = [];
  const run = (
    model:
      | string
      | AssistantMessage
      | ((context: Context) => Promise<AssistantMessage>),
  ) =>
    digest.runMemoryDigest({
      dir,
      store,
      now: () => NOW,
      complete: async (context) => {
        contexts.push(context);
        if (typeof model === "function") return model(context);
        return typeof model === "string" ? fauxAssistantMessage(model) : model;
      },
    });
  const files = new MemoryFiles(dir);
  async function nothingWritten() {
    assert.deepEqual((await readdir(memory)).sort(), [
      `${TODAY}.md`,
      "MEMORY.md",
    ]);
  }
  return { digest, files, dir, memory, run, contexts, nothingWritten };
}

test("writes a valid digest to DIGEST.md and the dated copy", async (t) => {
  const f = await fixture(t);
  const result = await f.run(VALID);
  assert.equal(result.status, "written");
  assert.equal(result.text, VALID);
  assert.equal(result.path, join(f.memory, "digest", `${TODAY}.md`));
  assert.equal(await readFile(join(f.memory, "DIGEST.md"), "utf8"), VALID);
  assert.equal(
    await readFile(join(f.memory, "digest", `${TODAY}.md`), "utf8"),
    VALID,
  );
  // Memory sources stay untouched and the model was called once.
  assert.equal(await readFile(join(f.memory, "MEMORY.md"), "utf8"), MEMORY);
  assert.equal(f.contexts.length, 1);
  const prompt = JSON.stringify(f.contexts[0]);
  assert.match(prompt, /Marcou dentista/);
  assert.match(prompt, /MEMORY\.md/);

  // A second run on the same day overwrites both files.
  const again = `Atenção\n- Prazo do IRS [2026-12-02.md: lembrar do IRS ate dia 15]\n`;
  assert.equal((await f.run(again)).status, "written");
  assert.equal(await readFile(join(f.memory, "DIGEST.md"), "utf8"), again);
  assert.equal(
    await readFile(join(f.memory, "digest", `${TODAY}.md`), "utf8"),
    again,
  );
  assert.deepEqual(await readdir(join(f.memory, "digest")), [`${TODAY}.md`]);
});

test("the prompt states the two-section, cite-everything contract", async (t) => {
  const f = await fixture(t);
  const prompt = f.digest.digestPrompt({
    memory: MEMORY,
    notes: { [`${TODAY}.md`]: NOTE },
  });
  assert.match(prompt, /Mudou hoje/);
  assert.match(prompt, /Atenção/);
  assert.match(prompt, /only the supplied files/i);
  assert.match(prompt, /never invent/i);
  assert.match(prompt, /literal excerpt/i);
  assert.match(prompt, /\bnada\b/);
  assert.match(prompt, /2026-12-02\.md/);
  assert.match(prompt, /Trabalha com software de reservas/);
});

test("nada is empty and writes nothing", async (t) => {
  const f = await fixture(t);
  const result = await f.run("  NADA \n");
  assert.equal(result.status, "empty");
  assert.equal(result.text, undefined);
  await f.nothingWritten();
});

test("a bullet without a citation is invalid", async (t) => {
  const f = await fixture(t);
  const result = await f.run("Mudou hoje\n- Consulta no dentista marcada\n");
  assert.equal(result.status, "invalid");
  await f.nothingWritten();
});

test("an excerpt absent from the named file is unverified", async (t) => {
  const f = await fixture(t);
  // The excerpt is real, but it lives in the daily note, not MEMORY.md.
  const wrongFile = await f.run(
    "Mudou hoje\n- Dentista [MEMORY.md: Marcou dentista para sexta as 10h]\n",
  );
  assert.equal(wrongFile.status, "unverified");
  const invented = await f.run(
    "Mudou hoje\n- Dentista [2026-12-02.md: Marcou dentista para sabado]\n",
  );
  assert.equal(invented.status, "unverified");
  const short = await f.run("Mudou hoje\n- Dentista [2026-12-02.md: Marcou]\n");
  assert.equal(short.status, "unverified");
  const missingNote = await f.run(
    "Mudou hoje\n- Dentista [2026-11-30.md: Marcou dentista para sexta]\n",
  );
  assert.equal(missingNote.status, "unverified");
  await f.nothingWritten();
});

test("a bullet citing PROFILE.md or any other file is invalid", async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.memory, "PROFILE.md"),
    "## Estilo\n- Respostas curtas e diretas\n",
  );
  for (const file of [
    "PROFILE.md",
    "DIGEST.md",
    "digest/2026-12-02.md",
    "notes.md",
  ]) {
    const result = await f.run(
      `Atenção\n- Estilo [${file}: Respostas curtas e diretas]\n`,
    );
    assert.equal(result.status, "invalid", file);
  }
  await rm(join(f.memory, "PROFILE.md"));
  await f.nothingWritten();
});

test("four bullets, unknown headings or bad bullet lines are invalid", async (t) => {
  const f = await fixture(t);
  const bullet =
    "- Dentista [2026-12-02.md: Marcou dentista para sexta as 10h]";
  const cases = [
    `Mudou hoje\n${bullet}\n${bullet}\n${bullet}\n${bullet}\n`,
    `## Mudou hoje\n${bullet}\n`,
    `Resumo\n${bullet}\n`,
    `Mudou hoje\n* Dentista [2026-12-02.md: Marcou dentista para sexta as 10h]\n`,
    `Mudou hoje\n${bullet}\nTexto solto\n`,
    `${bullet}\n`,
    `Mudou hoje\n${bullet}\nMudou hoje\n${bullet}\n`,
  ];
  for (const raw of cases) {
    assert.equal((await f.run(raw)).status, "invalid", raw);
  }
  await f.nothingWritten();
});

test("text above 1500 UTF-8 bytes is over_cap", async (t) => {
  const f = await fixture(t);
  const long = `${"ç".repeat(240)} [2026-12-02.md: Marcou dentista para sexta as 10h]`;
  const raw = `Mudou hoje\n- ${long}\n- ${long}\n- ${long}\n`;
  assert.ok(raw.length < 1_500 && Buffer.byteLength(raw) > 1_500);
  const result = await f.run(raw);
  assert.equal(result.status, "over_cap");
  assert.equal(f.digest.DIGEST_LIMIT, 1_500);
  await f.nothingWritten();
});

test("a bullet carrying a secret is dropped and the rest is written", async (t) => {
  const f = await fixture(t);
  const raw = `Mudou hoje
- Guardou password: hunter2xyz [MEMORY.md: Trabalha com software de reservas]
Atenção
- Prazo do IRS se aproxima [2026-12-02.md: Pediu para lembrar do IRS ate dia 15]
`;
  const result = await f.run(raw);
  assert.equal(result.status, "written");
  const expected = `Atenção
- Prazo do IRS se aproxima [2026-12-02.md: Pediu para lembrar do IRS ate dia 15]
`;
  assert.equal(result.text, expected);
  assert.equal(await readFile(join(f.memory, "DIGEST.md"), "utf8"), expected);
  assert.doesNotMatch(
    await readFile(join(f.memory, "digest", `${TODAY}.md`), "utf8"),
    /hunter2/,
  );

  // Only secret bullets left means there is nothing to report.
  const onlySecret = f.digest.digestText(
    "Mudou hoje\n- Guardou api key: sk-abcdefghijkl [MEMORY.md: Trabalha com software de reservas]\n",
    f.files,
  );
  assert.deepEqual(onlySecret, { skip: "empty" });
});

test("digestText reports each skip without touching disk", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.digest.digestText("nada", f.files), { skip: "empty" });
  assert.deepEqual(f.digest.digestText(VALID, f.files), { text: VALID });
  assert.deepEqual(f.digest.digestText("Mudou hoje\n- sem fonte\n", f.files), {
    skip: "invalid",
  });
  await f.nothingWritten();
});

test("model failures and read failures write nothing", async (t) => {
  const f = await fixture(t);
  const failed = await f.run(async () => {
    throw new Error("fake model failure");
  });
  assert.equal(failed.status, "model_error");
  const errored = await f.run({
    ...fauxAssistantMessage(VALID),
    stopReason: "error",
  });
  assert.equal(errored.status, "model_error");
  await f.nothingWritten();
  await writeFile(join(f.memory, "MEMORY.md"), "x".repeat(64_001));
  assert.equal((await f.run(VALID)).status, "read_failed");
});

test("the allowlist accepts DIGEST.md and digest/YYYY-MM-DD.md only", async (t) => {
  const f = await fixture(t);
  const { hash } = await import("../src/store.js");
  const write = (name: string) =>
    f.files.apply({ name, before: hash(""), after: "x\n" });
  for (const name of [
    "digest/2026-1-02.md",
    "digest/2026-12-02.txt",
    "digest/2026-12-02",
    "digest/../MEMORY.md",
    "digest/sub/2026-12-02.md",
    "../digest/2026-12-02.md",
    "digest/DIGEST.md",
    "DIGEST.txt",
    "notes.md",
    "backups/MEMORY.md",
  ]) {
    assert.throws(() => write(name), /Invalid memory file name/, name);
  }
  assert.equal(write("DIGEST.md"), true);
  assert.equal(write("digest/2026-12-03.md"), true);
  assert.equal(f.files.read("digest/2026-12-03.md"), "x\n");
});

test("a symlinked digest directory is refused", async (t) => {
  const f = await fixture(t);
  const { symlink } = await import("node:fs/promises");
  const outside = await mkdtemp(join(tmpdir(), "pi-memory-digest-out-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(f.memory, "digest"));
  const result = await f.run(VALID);
  assert.equal(result.status, "write_failed");
  assert.deepEqual(await readdir(outside), []);
});
