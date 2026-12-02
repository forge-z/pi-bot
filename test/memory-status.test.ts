import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryFiles } from "../src/memory-files.js";
import { memoryFilesStatus } from "../src/memory.js";

function dir() {
  const base = mkdtempSync(join(tmpdir(), "mem-status-"));
  mkdirSync(join(base, "memory"));
  return base;
}

test("memory status says the files are empty", () => {
  assert.equal(
    memoryFilesStatus(new MemoryFiles(dir())),
    "local \u00b7 MEMORY.md empty \u00b7 no profile yet",
  );
});

test("memory status reports the size of memory and profile", () => {
  const base = dir();
  writeFileSync(join(base, "memory", "MEMORY.md"), "- fato grande\n");
  writeFileSync(join(base, "memory", "PROFILE.md"), "## Estilo\n- curto\n");
  assert.equal(
    memoryFilesStatus(new MemoryFiles(base)),
    "local \u00b7 MEMORY.md 13 B \u00b7 profile 17 B",
  );
});

test("memory status reports a profile only when MEMORY.md is empty", () => {
  const base = dir();
  writeFileSync(join(base, "memory", "PROFILE.md"), "## Estilo\n- curto\n");
  assert.equal(
    memoryFilesStatus(new MemoryFiles(base)),
    "local \u00b7 MEMORY.md empty \u00b7 profile 17 B",
  );
});
