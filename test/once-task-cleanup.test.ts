import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runtime } from "../src/runtime.js";
import { Store } from "../src/store.js";
import { Tasks } from "../src/tasks.js";

const epoch = Date.parse("2026-10-07T12:00:00Z");
const once = {
  title: "Lembrete",
  prompt: "Lembre da reunião",
  kind: "once",
  schedule: "2026-10-07T12:00:01Z",
};
const cron = { ...once, kind: "cron", schedule: "* * * * *" };

async function fixture(policy: string | undefined) {
  const previous = process.env.ONCE_TASK_CLEANUP;
  if (policy === undefined) delete process.env.ONCE_TASK_CLEANUP;
  else process.env.ONCE_TASK_CLEANUP = policy;
  const dir = await mkdtemp(join(tmpdir(), "pi-once-cleanup-"));
  const store = new Store(dir);
  let now = epoch;
  let creates = 0;
  const runtime = {
    store,
    options: { dir },
    create: async () => {
      const id = String(++creates);
      store.run("INSERT INTO conversations VALUES (?,?)", id, "Task");
      return id;
    },
    conversation: async () => ({}),
    submit: async (
      conversationId: string,
      requestId: string,
      text: string,
      source: string,
      chat: string | null,
    ) => {
      store.run(
        "INSERT OR IGNORE INTO requests(conversationId,requestId,text,source,chat) VALUES (?,?,?,?,?)",
        conversationId,
        requestId,
        text,
        source,
        chat,
      );
      return { requestId, conversationId, submissionId: 1 };
    },
  };
  const tasks = new Tasks(runtime as unknown as Runtime, () => now);
  return {
    store,
    tasks,
    set time(value: number) {
      now = value;
    },
    /** Runs one scheduled occurrence of `id` to the end with `status`. */
    async occur(id: string, status = "done") {
      now = store.get<{ nextRun: number }>(
        "SELECT nextRun FROM tasks WHERE id=?",
        id,
      )!.nextRun;
      await tasks.tick();
      store.run("UPDATE requests SET status=? WHERE status='pending'", status);
      await tasks.tick();
    },
    row(id: string) {
      return store.get<{
        enabled: number;
        nextRun: number | null;
        deleted: number;
      }>("SELECT enabled,nextRun,deleted FROM tasks WHERE id=?", id)!;
    },
    runs(id: string) {
      return store.all<{ state: string; scheduled: number }>(
        "SELECT state,scheduled FROM task_runs WHERE taskId=? ORDER BY rowid",
        id,
      );
    },
    async close() {
      await tasks.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
      if (previous === undefined) delete process.env.ONCE_TASK_CLEANUP;
      else process.env.ONCE_TASK_CLEANUP = previous;
    },
  };
}

for (const outcome of ["done", "failed"])
  test(`delete: a finished one-off (${outcome}) is soft-deleted and keeps its runs`, async () => {
    const f = await fixture("delete");
    try {
      const task = await f.tasks.create(once);
      await f.occur(task.id, outcome);
      assert.equal(f.row(task.id).deleted, 1);
      assert.equal(f.row(task.id).enabled, 0);
      assert.equal(f.row(task.id).nextRun, null);
      const runs = f.runs(task.id);
      assert.equal(runs.length, 1, "the task_runs row stays for history");
      assert.equal(runs[0]!.state, outcome);
      assert.equal(f.tasks.get(task.id), undefined);
    } finally {
      await f.close();
    }
  });

test("delete waits for the terminal state: a pending occurrence keeps its task", async () => {
  const f = await fixture("delete");
  try {
    const task = await f.tasks.create(once);
    f.time = task.nextRun!;
    await f.tasks.tick();
    assert.equal(f.runs(task.id)[0]!.state, "pending");
    assert.equal(f.row(task.id).deleted, 0);
  } finally {
    await f.close();
  }
});

test("delete also applies when the runtime settles the run with finishRun", async () => {
  const f = await fixture("delete");
  try {
    const task = await f.tasks.create(once);
    f.time = task.nextRun!;
    await f.tasks.tick();
    const run = f.store.get<{ conversationId: string; requestId: string }>(
      "SELECT conversationId,requestId FROM task_runs WHERE taskId=?",
      task.id,
    )!;
    f.tasks.finishRun(run.conversationId, run.requestId, {
      status: "ok",
      summary: "feito",
      external: null,
    });
    assert.equal(f.row(task.id).deleted, 1);
    assert.equal(f.runs(task.id).length, 1);
  } finally {
    await f.close();
  }
});

test("delete leaves a manual run of a one-off alone", async () => {
  const f = await fixture("delete");
  try {
    const task = await f.tasks.create(once);
    await f.tasks.runNow(task.id);
    f.store.run("UPDATE requests SET status='done'");
    await f.tasks.tick();
    assert.equal(f.runs(task.id)[0]!.scheduled, 0);
    assert.equal(f.row(task.id).deleted, 0);
  } finally {
    await f.close();
  }
});

for (const policy of [undefined, "disable", "keep"])
  test(`${policy ?? "default"}: a finished one-off stays as today (disabled, not deleted)`, async () => {
    const f = await fixture(policy);
    try {
      const task = await f.tasks.create(once);
      await f.occur(task.id);
      assert.deepEqual(
        { ...f.row(task.id) },
        {
          enabled: 0,
          nextRun: null,
          deleted: 0,
        },
      );
      assert.equal(f.runs(task.id).length, 1);
    } finally {
      await f.close();
    }
  });

for (const policy of [undefined, "keep", "disable", "delete", "banana"])
  test(`${policy ?? "default"}: a cron is never touched`, async (t) => {
    t.mock.method(console, "warn", () => {});
    const f = await fixture(policy);
    try {
      const task = await f.tasks.create(cron);
      for (const outcome of ["done", "failed"]) await f.occur(task.id, outcome);
      const row = f.row(task.id);
      assert.equal(row.deleted, 0);
      assert.equal(row.enabled, 1);
      assert.ok(row.nextRun !== null);
      assert.equal(f.runs(task.id).length, 2);
    } finally {
      await f.close();
    }
  });

test("an unknown ONCE_TASK_CLEANUP value falls back to disable and warns", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = await fixture("banana");
  try {
    const task = await f.tasks.create(once);
    await f.occur(task.id);
    assert.deepEqual(
      { ...f.row(task.id) },
      { enabled: 0, nextRun: null, deleted: 0 },
    );
    assert.ok(
      warn.mock.calls.some((call) =>
        /ONCE_TASK_CLEANUP/.test(String(call.arguments[0])),
      ),
      "a warning names the variable",
    );
  } finally {
    await f.close();
  }
});

test("delete also applies to a one-off whose precheck skipped the turn", async (t) => {
  t.mock.method(console, "info", () => {});
  const f = await fixture("delete");
  try {
    const task = await f.tasks.create({
      ...once,
      precheck: [
        process.execPath,
        "-e",
        "process.stdout.write('{\"run\":false}')",
      ],
    });
    f.time = task.nextRun!;
    await f.tasks.tick();
    assert.equal(f.runs(task.id)[0]!.state, "done");
    assert.equal(f.row(task.id).deleted, 1);
  } finally {
    await f.close();
  }
});
