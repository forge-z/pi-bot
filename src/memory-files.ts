import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { hash } from "./store.js";

export const MEMORY_FILE = "MEMORY.md";
export const MEMORY_LIMIT = 8_000;
export const PROFILE_FILE = "PROFILE.md";
export const PROFILE_LIMIT = 4_000;
export const DIGEST_FILE = "DIGEST.md";
const DAILY_CONTEXT_LIMIT = 2_000;
const DAILY_TRUNCATED = "[Earlier daily notes truncated]\n";
export const FILE_LIMIT = 64_000;
export const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;
/** How many recent daily notes the nightly memory jobs read. */
export const DAILY_NOTES = 7;
/** Deadline for one model call made by the nightly memory jobs. */
export const MODEL_TIMEOUT = 120_000;
const DIGEST_DIRECTORY = "digest";
const DIGEST_DAILY = /^digest\/\d{4}-\d{2}-\d{2}\.md$/;
/**
 * A file timestamp is only as fine as the filesystem clock tick. A stamp this
 * close to now may still be shared by a same-size rewrite in the same tick.
 */
const SETTLE_MS = 2_000;

export interface MemoryWrite {
  name: string;
  before: string;
  after: string;
}

export function memoryKey(line: string) {
  return line
    .replace(/^\s*[-*+]\s+/, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function syncDirectory(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAtomically(
  path: string,
  content: string | Buffer,
  exclusive = false,
) {
  const directory = dirname(path);
  const temp = join(directory, `.write-${randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) {
      linkSync(temp, path);
      try {
        unlinkSync(temp);
        syncDirectory(directory);
      } catch (error) {
        unlinkSync(path);
        throw error;
      }
    } else {
      renameSync(temp, path);
      syncDirectory(directory);
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

export class MemoryFiles {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = join(dir, "memory");
  }

  private directory(create: boolean) {
    if (create) {
      try {
        mkdirSync(this.dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    try {
      if (!lstatSync(this.dir).isDirectory())
        throw new Error("Unsafe memory directory");
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  private path(name: string) {
    if (
      name !== MEMORY_FILE &&
      name !== PROFILE_FILE &&
      name !== DIGEST_FILE &&
      !DAILY.test(name) &&
      !DIGEST_DAILY.test(name)
    )
      throw new Error("Invalid memory file name");
    return join(this.dir, name);
  }

  /** Checks the directory holding `name`; dated digests live in a real digest/ directory. */
  private parent(name: string, create: boolean) {
    if (!this.directory(create)) return false;
    if (!DIGEST_DAILY.test(name)) return true;
    const directory = join(this.dir, DIGEST_DIRECTORY);
    if (create) {
      try {
        mkdirSync(directory, { mode: 0o700 });
        syncDirectory(this.dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    try {
      if (!lstatSync(directory).isDirectory())
        throw new Error("Unsafe memory digest directory");
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  private readFile(name: string, limit = FILE_LIMIT, fromEnd = false) {
    const path = this.path(name);
    if (!this.parent(name, false)) return;
    let fd: number;
    try {
      fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error("Unsafe memory file");
      if (limit === FILE_LIMIT && stat.size > FILE_LIMIT)
        throw new Error("Memory file too large");
      const truncated = fromEnd && stat.size > limit;
      const budget = truncated ? limit - DAILY_TRUNCATED.length : limit;
      const data = Buffer.alloc(Math.min(stat.size, budget));
      const offset = fromEnd ? stat.size - data.length : 0;
      let length = 0;
      while (length < data.length) {
        const count = readSync(
          fd,
          data,
          length,
          data.length - length,
          offset + length,
        );
        if (!count) break;
        length += count;
      }
      let start = 0;
      let end = length;
      if (truncated) {
        while (start < end && (data[start] & 0xc0) === 0x80) start++;
      } else if (!fromEnd && stat.size > budget && end > 0) {
        // Trim any trailing incomplete multi-byte UTF-8 sequence split at `budget`.
        let lead = end - 1;
        while (lead > 0 && (data[lead] & 0xc0) === 0x80) lead--;
        const first = data[lead]!;
        const needed =
          first < 0x80
            ? 1
            : (first & 0xe0) === 0xc0
              ? 2
              : (first & 0xf0) === 0xe0
                ? 3
                : (first & 0xf8) === 0xf0
                  ? 4
                  : 1;
        if (lead + needed > end) end = lead;
      }
      return { bytes: data.subarray(start, end), truncated };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Where `names` stand on disk, from lstat: the directory's inode and type, and
   * each file's inode, type, links, size, mtime and ctime (or absence). read()
   * depends on nothing else, so an equal key means it returns the same text.
   * `settled` is false while a stamp is within SETTLE_MS of now: a same-size
   * rewrite in the same clock tick would keep the key, so it must not be reused.
   * Throws when lstat fails for another reason than a missing file.
   */
  signature(names: readonly string[]) {
    const settledBefore = BigInt(Date.now() - SETTLE_MS) * 1_000_000n;
    let settled = true;
    const stamp = (path: string, times: boolean) => {
      let stat;
      try {
        stat = lstatSync(path, { bigint: true });
      } catch (error) {
        if (missing(error)) return "-";
        throw error;
      }
      if (!times) return `${stat.ino}:${stat.mode}`;
      // A later write moves both; one old stamp is enough to see it.
      const older = stat.mtimeNs < stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
      if (older > settledBefore) settled = false;
      return `${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    };
    const parts = [stamp(this.dir, false)];
    for (const name of names) parts.push(name, stamp(this.path(name), true));
    return { key: parts.join("|"), settled };
  }

  read(name: string, limit = FILE_LIMIT, fromEnd = false) {
    const file = this.readFile(name, limit, fromEnd);
    return file
      ? (file.truncated ? DAILY_TRUNCATED : "") + file.bytes.toString("utf8")
      : "";
  }

  readDailyContext(name: string) {
    return this.read(name, DAILY_CONTEXT_LIMIT, true);
  }

  private dailyNames() {
    if (!this.directory(false)) return [];
    return readdirSync(this.dir)
      .filter((name) => DAILY.test(name))
      .sort()
      .reverse();
  }

  recentDailyNotes(count: number) {
    return Object.fromEntries(
      this.dailyNames()
        .slice(0, count)
        .map((name) => [name, this.read(name)]),
    );
  }

  backupDurable(expected: string, timestamp: number, name = MEMORY_FILE) {
    if (name !== MEMORY_FILE && name !== PROFILE_FILE)
      throw new Error("Invalid memory backup name");
    const current = this.readFile(name)?.bytes;
    if (!current?.equals(Buffer.from(expected))) return null;
    const directory = join(this.dir, "backups");
    let created = false;
    try {
      mkdirSync(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      if (!lstatSync(directory).isDirectory())
        throw new Error("Unsafe memory backup directory");
      const iso = new Date(timestamp).toISOString();
      const stamp = `${iso.slice(0, 10)}-${iso.slice(11, 19).replaceAll(":", "")}`;
      const path = join(directory, `${name.slice(0, -3)}-${stamp}.md`);
      syncDirectory(this.dir);
      writeAtomically(path, current, true);
      return path;
    } catch (error) {
      if (created) {
        try {
          rmdirSync(directory);
        } catch {
          // Preserve the backup error if cleanup is blocked or the directory is in use.
        }
      }
      throw error;
    }
  }

  apply({ name, before, after }: MemoryWrite) {
    const path = this.path(name);
    const current = this.read(name);
    if (current === after || hash(current) !== before) return false;
    this.parent(name, true);
    writeAtomically(path, after);
    return true;
  }

  search(query: string) {
    const words =
      query
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!words.length) return [];
    const results: { file: string; text: string }[] = [];
    for (const name of this.dailyNames()) {
      let lines: string[];
      try {
        lines = this.read(name).split(/\r?\n/);
      } catch {
        continue;
      }
      for (const line of lines) {
        const tokens = new Set(
          line
            .normalize("NFKC")
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu),
        );
        if (words.every((word) => tokens.has(word)))
          results.push({ file: name, text: line.slice(0, 500) });
        if (results.length === 12) return results;
      }
    }
    return results;
  }

  /**
   * Removes every non-heading line containing `text` from MEMORY.md, PROFILE.md,
   * any `extra` files and the daily notes. Dated digest notes
   * (digest/YYYY-MM-DD.md) are never scanned: they stay as history.
   */
  forget(text: string, extra: readonly string[] = []) {
    if (extra.some((name) => DIGEST_DAILY.test(name)))
      throw new Error("Dated digest notes are kept as history");
    const query = memoryKey(text);
    if (!query || query.startsWith("#")) return 0;
    let removed = 0;
    const names = new Set([
      MEMORY_FILE,
      PROFILE_FILE,
      ...extra,
      ...this.dailyNames(),
    ]);
    for (const name of names) {
      const before = this.read(name);
      let matches = 0;
      const after = before
        .split(/\r?\n/)
        .filter((line) => {
          const key = memoryKey(line);
          if (key.startsWith("#") || !key.includes(query)) return true;
          matches++;
          return false;
        })
        .join("\n");
      if (matches) this.apply({ name, before: hash(before), after });
      removed += matches;
    }
    return removed;
  }
}
