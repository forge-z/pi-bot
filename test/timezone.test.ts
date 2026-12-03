import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryTimeZone } from "../src/runtime.js";

// Each case passes its own env object and system zone, so process.env is never touched.
function resolve(
  env: Record<string, string | undefined>,
  system: string | undefined,
) {
  const lines: string[] = [];
  const zone = memoryTimeZone(
    env,
    () => system,
    (line) => lines.push(line),
  );
  return { zone, lines };
}

test("a valid TZ wins over the system zone and logs nothing", () => {
  assert.deepEqual(resolve({ TZ: "America/Sao_Paulo" }, "Europe/Lisbon"), {
    zone: "America/Sao_Paulo",
    lines: [],
  });
  assert.deepEqual(resolve({ TZ: "  UTC  " }, "Europe/Lisbon"), {
    zone: "UTC",
    lines: [],
  });
});

test("without TZ the system zone is used, then UTC", () => {
  assert.deepEqual(resolve({}, "Europe/Lisbon"), {
    zone: "Europe/Lisbon",
    lines: [],
  });
  assert.deepEqual(resolve({ TZ: "   " }, "Asia/Tokyo"), {
    zone: "Asia/Tokyo",
    lines: [],
  });
  // Node reports Etc/Unknown or nothing when its own zone cannot be read.
  assert.deepEqual(resolve({}, "Etc/Unknown"), { zone: "UTC", lines: [] });
  assert.deepEqual(resolve({}, undefined), { zone: "UTC", lines: [] });
  assert.equal(
    memoryTimeZone(
      {},
      () => {
        throw new Error("no zone");
      },
      () => assert.fail("nothing to log"),
    ),
    "UTC",
  );
});

test("an invalid TZ falls back to the system zone with one log line", () => {
  const typo = resolve({ TZ: "America/Sao_Paolo" }, "Europe/Lisbon");
  assert.equal(typo.zone, "Europe/Lisbon");
  assert.equal(typo.lines.length, 1);
  assert.match(typo.lines[0]!, /TZ "America\/Sao_Paolo" ignored/);
  assert.match(typo.lines[0]!, /Europe\/Lisbon/);

  // Fixed offsets are refused, as task schedules refuse them.
  assert.equal(
    resolve({ TZ: "+03:00" }, "Europe/Lisbon").zone,
    "Europe/Lisbon",
  );

  const both = resolve({ TZ: "Not/AZone" }, "Etc/Unknown");
  assert.equal(both.zone, "UTC");
  assert.equal(both.lines.length, 1);
  assert.match(both.lines[0]!, /ignored.*UTC/);
});
