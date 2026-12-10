import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { parse, stringify } from "yaml";

const doc = readFileSync(new URL("../docs/jobs.md", import.meta.url), "utf8");

/**
 * The block docs/jobs.md tells an operator to paste into config.yaml (TinyFish
 * and Instabox). config.default.yaml ships neither, so a test that needs them
 * declares this configuration itself.
 */
export const EXAMPLE_CONFIG =
  /<!-- example-config -->\s*```yaml\n([\s\S]*?)\n```/.exec(doc)?.[1] ?? "";
if (!EXAMPLE_CONFIG) throw new Error("docs/jobs.md lost its example config");

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The config.yaml merge rules: maps merge, lists replace, null removes. */
function merge(base: unknown, over: unknown): unknown {
  if (over === null || !isRecord(base) || !isRecord(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === null) delete out[key];
    else out[key] = merge(out[key], value);
  }
  return out;
}

/** The example with an operator's own edits on top, as one config.yaml. */
export function withExample(config = "") {
  return stringify(merge(parse(EXAMPLE_CONFIG), parse(config) ?? {}));
}

/** A config.yaml holding the example, removed when the test file ends. */
export async function exampleConfigFile(config = EXAMPLE_CONFIG) {
  const dir = await mkdtemp(join(tmpdir(), "pi-example-config-"));
  after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.yaml");
  await writeFile(file, config);
  return file;
}
