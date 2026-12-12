import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { Runtime } from "../src/runtime.js";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

for (const source of ["telegram", "whatsapp", "job", "task"] as const) {
  test(
    `${source} input during abort starts a fresh turn`,
    { timeout: 10000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "pi-abort-"));
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const app = await Runtime.open({
        dir,
        models,
        gateway: { catalog: async () => [] },
      });
      const started = barrier();
      const aborted = barrier();
      const blocked = barrier();
      faux.setResponses([
        async (_, options) => {
          options!.signal!.addEventListener("abort", aborted.release, {
            once: true,
          });
          started.release();
          await blocked.promise;
          return fauxAssistantMessage("cancelled");
        },
        fauxAssistantMessage("fresh answer"),
      ]);
      try {
        const id = await app.create();
        const conversation = await app.conversation(id);
        await app.submit(id, "old", "original");
        await started.promise;
        const stopping = conversation.abort(context);
        await aborted.promise;
        const chat =
          source === "telegram"
            ? "42"
            : source === "whatsapp"
              ? "15551234567@s.whatsapp.net"
              : null;
        const arriving = app.submit(id, "next", "second", source, chat);
        // Let admission run while the old provider is still unwinding.
        await setImmediate(undefined, { signal: t.signal });
        blocked.release();
        const [, next] = await Promise.all([stopping, arriving]);
        await conversation.waitForIdle(context);
        const receipt = await app.harness.commit(
          (tx) => tx.submission(next.submissionId),
          context,
        );
        assert.equal(receipt?.status, "done");
        if (chat) {
          while (app.isTurnBusy(id))
            await setImmediate(undefined, { signal: t.signal });
          assert.equal(
            app.store.all(
              "SELECT id FROM deliveries WHERE chat=? AND text LIKE '%fresh answer%'",
              chat,
            ).length,
            1,
          );
        }
      } finally {
        blocked.release();
        await app.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}
