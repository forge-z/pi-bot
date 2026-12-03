import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { DIGEST_FILE, MemoryFiles } from "../src/memory-files.js";
import { Memory } from "../src/memory.js";
import { Store } from "../src/store.js";

const DATED = "digest/2026-11-22.md";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-forget-"));
  const memoryDir = join(dir, "memory");
  await mkdir(join(memoryDir, "digest"), { recursive: true });
  const store = new Store(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const unused = async () => {
    throw new Error("No model call expected");
  };
  const memory = new Memory(
    dir,
    store,
    { enabled: true },
    createModels(),
    unused,
    unused,
    () => false,
    () => Date.parse("2026-11-23T12:00:00Z"),
    "UTC",
  );
  const write = (name: string, text: string) =>
    writeFile(join(memoryDir, name), text);
  const read = (name: string) => readFile(join(memoryDir, name), "utf8");
  await write("MEMORY.md", "- Prefers tea\n");
  await write("PROFILE.md", "## Estilo\n- Mora em Lisboa\n- Curto\n");
  await write(DIGEST_FILE, "# Resumo\n- Reuniao com Alice\n- Viagem\n");
  await write(DATED, "# Resumo\n- Mora em Lisboa\n- Reuniao com Alice\n");
  return { dir, memory, files: new MemoryFiles(dir), write, read };
}

test("forget removes a line that only exists in PROFILE.md", async (t) => {
  const f = await fixture(t);
  assert.equal(f.files.forget("mora em lisboa"), 1);
  assert.equal(await f.read("PROFILE.md"), "## Estilo\n- Curto\n");
  assert.equal(await f.read("MEMORY.md"), "- Prefers tea\n");
});

test("forget removes a line that only exists in DIGEST.md when it is passed as extra", async (t) => {
  const f = await fixture(t);
  assert.equal(f.files.forget("alice", [DIGEST_FILE]), 1);
  assert.equal(await f.read(DIGEST_FILE), "# Resumo\n- Viagem\n");
});

test("forget leaves dated digest notes intact", async (t) => {
  const f = await fixture(t);
  const before = await f.read(DATED);
  assert.equal(f.files.forget("mora em lisboa", [DIGEST_FILE]), 1);
  assert.equal(f.files.forget("alice", [DIGEST_FILE]), 1);
  assert.equal(await f.read(DATED), before);
  assert.throws(() => f.files.forget("alice", [DATED]), /kept as history/);
  assert.equal(await f.read(DATED), before);
});

test("forget without a match returns 0 and writes nothing", async (t) => {
  const f = await fixture(t);
  const names = ["MEMORY.md", "PROFILE.md", DIGEST_FILE, DATED];
  const before = await Promise.all(
    names.map(async (name) => {
      const path = join(f.dir, "memory", name);
      return {
        text: await readFile(path, "utf8"),
        ino: (await stat(path)).ino,
      };
    }),
  );
  assert.equal(f.files.forget("coffee", [DIGEST_FILE]), 0);
  const after = await Promise.all(
    names.map(async (name) => {
      const path = join(f.dir, "memory", name);
      return {
        text: await readFile(path, "utf8"),
        ino: (await stat(path)).ino,
      };
    }),
  );
  assert.deepEqual(after, before);
});

test("/forget filters MEMORY.md, PROFILE.md and the current DIGEST.md", async (t) => {
  const f = await fixture(t);
  await f.write("MEMORY.md", "- Reuniao com Alice\n- Prefers tea\n");
  await f.write("PROFILE.md", "## Estilo\n- Fala com Alice\n");
  assert.equal(
    f.memory.forget("alice"),
    "Removed 3 matching memory line(s). The profile and today's digest were filtered too; dated digest notes stay as history.",
  );
  assert.equal(await f.read("MEMORY.md"), "- Prefers tea\n");
  assert.equal(await f.read("PROFILE.md"), "## Estilo\n");
  assert.equal(await f.read(DIGEST_FILE), "# Resumo\n- Viagem\n");
  assert.match(await f.read(DATED), /Reuniao com Alice/);
  assert.equal(f.memory.forget("coffee"), "No matching memory lines.");
});

test("/memory shows the profile with its size and limit after MEMORY.md", async (t) => {
  const f = await fixture(t);
  assert.equal(
    f.memory.show(),
    "- Prefers tea\n\nProfile (34 B of 3,9 KB):\n## Estilo\n- Mora em Lisboa\n- Curto",
  );
  await f.write("MEMORY.md", "");
  assert.equal(
    f.memory.show(),
    "Memory is empty.\n\nProfile (34 B of 3,9 KB):\n## Estilo\n- Mora em Lisboa\n- Curto",
  );
  await f.write("PROFILE.md", "  \n");
  assert.equal(f.memory.show(), "Memory is empty.");
});
