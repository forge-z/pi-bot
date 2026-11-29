#!/usr/bin/env node
/**
 * Prints the test files for one shard, so CI can split the suite across jobs.
 *
 *   node scripts/test-shard.mjs 1 2   # shard 1 of 2
 *
 * Files are packed by size, largest first, into the currently lightest shard.
 * A plain modulo split looks fair and is not: one file here is a third of the
 * suite, so the shard that happened to get it ran twice as long as the other.
 * Size is a proxy for duration, and a stable one: the same tree always produces
 * the same split, which keeps logs comparable between runs.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [shardArg, totalArg] = process.argv.slice(2);
const shard = Number(shardArg);
const total = Number(totalArg);
if (
  !Number.isInteger(shard) ||
  !Number.isInteger(total) ||
  total < 1 ||
  shard < 1 ||
  shard > total
) {
  console.error("usage: node scripts/test-shard.mjs <shard 1..total> <total>");
  process.exit(2);
}
const dir = join(process.cwd(), "test");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => ({
    path: join("test", name),
    bytes: statSync(join(dir, name)).size,
  }))
  .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1));

const load = new Array(total).fill(0);
const buckets = Array.from({ length: total }, () => []);
for (const file of files) {
  let target = 0;
  for (let index = 1; index < total; index += 1) {
    if (load[index] < load[target]) target = index;
  }
  buckets[target].push(file.path);
  load[target] += file.bytes;
}
const mine = buckets[shard - 1];
if (!mine.length) {
  console.error(`shard ${shard}/${total} selected no test file`);
  process.exit(3);
}
process.stdout.write(mine.sort().join(" "));
