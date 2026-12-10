import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
  ChannelNotSent,
  ChannelOffline,
  flushChannelDeliveries,
  whatsappRequestId,
  type InboundMessage,
} from "../src/channel.js";
import { readConfig } from "../src/config.js";
import {
  loadHarnessConfig,
  WHATSAPP_AGENT_DEFAULTS,
  whatsappAgentFrom,
  type WhatsAppAgentConfig,
} from "../src/harness-config.js";
import {
  activeGateway,
  startWhatsAppAgent,
  whatsappAgentToken,
} from "../src/main.js";
import {
  readPhoneGateway,
  writePhoneGateway,
  writeStoredWhatsappAgent,
} from "../src/setup.js";
import { queueWhatsApp, Store } from "../src/store.js";
import { checkAgentKey, classifyStatus } from "../src/whatsapp-agent-api.js";
import {
  AGENT_TEXT_LIMIT,
  digestMatches,
  RateBudget,
  splitAgentText,
  WhatsAppAgentGateway,
} from "../src/whatsapp-agent.js";

const USER = "user:Abc123xyz";
const BASE = "https://api.whatsapp.com/agent/v1";

interface Call {
  method: string;
  url: URL;
  path: string;
  body?: Record<string, unknown>;
  auth: string | null;
}

type Handler = (call: Call) => Response | Promise<Response>;

/** Faked HTTP layer: every request is recorded and answered by `handler`. */
function fakeHttp(handler: Handler) {
  const calls: Call[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    else if (init?.body instanceof FormData)
      body = Object.fromEntries(
        [...init.body.entries()].map(([key, value]) => [
          key,
          typeof value === "string" ? value : "<file>",
        ]),
      );
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      path: url.href.startsWith(BASE)
        ? url.pathname.replace("/agent/v1", "")
        : url.href,
      body,
      auth: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function updates(next: number, messages: object[]) {
  return json(200, {
    object: "whatsapp_agent_platform",
    next_offset: next,
    entry: [{ changes: [{ field: "messages", value: { messages } }] }],
  });
}

function textMessage(
  id: string,
  seconds: number | undefined,
  body: string,
  from = USER,
) {
  return {
    from,
    id,
    type: "text",
    ...(seconds === undefined ? {} : { timestamp: String(seconds) }),
    text: { body },
  };
}

function setup(
  dir: string,
  handler: Handler,
  config: Partial<WhatsAppAgentConfig> = {},
  token = "agent-key-123456",
) {
  const http = fakeHttp(handler);
  const received: InboundMessage[] = [];
  const logs: string[] = [];
  const clock = { now: 1_800_000_000_500 };
  const log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  const make = () =>
    new WhatsAppAgentGateway({
      stateDir: join(dir, "whatsapp-agent"),
      token,
      config: { ...WHATSAPP_AGENT_DEFAULTS, enabled: true, ...config },
      onMessage: async (message) => {
        received.push(message);
      },
      fetchImpl: http.fetchImpl,
      autoPoll: false,
      now: () => clock.now,
      // Fake time: a wait moves the clock instead of sleeping.
      sleep: async (ms) => {
        clock.now += ms;
      },
      log: { info: log, warn: log, error: log },
    });
  return {
    ...http,
    received,
    logs,
    clock,
    make,
    seconds: () => Math.floor(clock.now / 1000),
  };
}

async function readState(dir: string) {
  return JSON.parse(
    await readFile(join(dir, "whatsapp-agent", "state.json"), "utf8"),
  ) as { offset: number; startedAt: number; owner?: string; key: string };
}

async function withDir(prefix: string, run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("whatsapp_agent is off by default and invalid fields keep defaults", () => {
  const config = loadHarnessConfig({ DATA_DIR: "/nonexistent-pi-agent" });
  assert.equal(config.whatsappAgent.enabled, false);
  assert.equal(config.whatsappAgent.tokenEnv, "WA_AGENT_TOKEN");
  assert.equal(config.whatsappAgent.progressMessages, false);
  assert.equal(config.whatsappAgent.retryAmbiguousSends, false);
  const errors: string[] = [];
  const original = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    const parsed = whatsappAgentFrom({
      enabled: true,
      token_env: "lower-case",
      allowed_users: [USER, "15551234567"],
      max_media_mb: 40,
      retry_ambiguous_sends: "yes",
    });
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.tokenEnv, "WA_AGENT_TOKEN");
    assert.deepEqual(parsed.allowedUsers, [USER]);
    assert.equal(parsed.maxMediaBytes, 16 * 1024 * 1024);
    assert.equal(parsed.retryAmbiguousSends, false);
    assert.equal(errors.length, 4);
  } finally {
    console.error = original;
  }
});

test("first run skips history, admits new messages, saves the cursor and dedupes after a restart", async () => {
  await withDir("pi-wa-agent-cursor-", async (dir) => {
    let polls = 0;
    const h = setup(dir, (call) => {
      if (call.path.startsWith("/updates")) {
        polls += 1;
        const now = h.seconds();
        if (polls === 1)
          return updates(3, [
            textMessage("wamid.old", now - 120, "before install"),
            textMessage("wamid.notime", undefined, "no timestamp"),
            textMessage("wamid.new", now, "hello"),
            {
              from: USER,
              id: "wamid.react",
              type: "reaction",
              timestamp: String(now),
              reaction: { message_id: "wamid.new", emoji: "👍" },
            },
          ]);
        // A redelivery of an id already handled.
        return updates(4, [textMessage("wamid.new", now, "hello")]);
      }
      if (call.path === "/statuses") return json(200, { success: true });
      return json(404, {});
    });
    const first = h.make();
    await first.start();
    assert.equal((await readState(dir)).offset, 0);
    assert.equal(await first.pollOnce(), 0);
    assert.deepEqual(
      h.received.map((message) => [message.chatId, message.text]),
      [[USER, "hello"]],
    );
    const state = await readState(dir);
    assert.equal(state.offset, 3);
    assert.equal(state.owner, USER);
    assert.ok(!JSON.stringify(state).includes("agent-key-123456"));
    assert.equal(h.calls[0]!.url.searchParams.get("offset"), "0");
    assert.equal(h.calls[0]!.auth, "Bearer agent-key-123456");
    const receipt = h.calls.find((call) => call.path === "/statuses");
    assert.equal(receipt?.body?.message_id, "wamid.new");
    assert.equal(receipt?.body?.status, "read");
    await first.close();

    const second = h.make();
    await second.start();
    assert.equal(await second.pollOnce(), 0);
    const lastPoll = h.calls
      .filter((call) => call.path.startsWith("/updates"))
      .at(-1)!;
    assert.equal(lastPoll.url.searchParams.get("offset"), "3");
    assert.equal(
      h.received.length,
      1,
      "a redelivered id does not start a second turn",
    );
    assert.equal((await readState(dir)).offset, 4);
    await second.close();
  });
});

test("a cursor that cannot be saved stops the channel without acknowledging", async () => {
  await withDir("pi-wa-agent-save-", async (dir) => {
    const h = setup(dir, (call) =>
      call.path.startsWith("/updates")
        ? updates(9, [textMessage("wamid.a", h.seconds(), "hi")])
        : json(200, { success: true }),
    );
    const gateway = h.make();
    await gateway.start();
    // The temporary file is a directory, so the atomic write fails.
    await mkdir(join(dir, "whatsapp-agent", `state.json.${process.pid}.tmp`));
    assert.equal(await gateway.pollOnce(), "stop");
    assert.match(
      gateway.stoppedReason ?? "",
      /could not save .*Stopped before acknowledging/,
    );
    assert.equal((await readState(dir)).offset, 0);
    const before = h.calls.length;
    assert.equal(await gateway.pollOnce(), "stop");
    assert.equal(
      h.calls.length,
      before,
      "no poll acknowledges the unsaved offset",
    );
    await assert.rejects(gateway.sendText(USER, "x"), ChannelOffline);
    await gateway.close();
  });
});

test("an empty poll leaves state.json alone; a poll with news saves it", async () => {
  await withDir("pi-wa-agent-idle-", async (dir) => {
    let next: Response | undefined;
    const h = setup(dir, (call) =>
      call.path.startsWith("/updates")
        ? (next ?? new Response(null, { status: 204 }))
        : json(200, { success: true }),
    );
    const gateway = h.make();
    try {
      await gateway.start();
      // Any write now fails: the temporary file is a directory.
      const tmp = join(dir, "whatsapp-agent", `state.json.${process.pid}.tmp`);
      await mkdir(tmp);
      for (let n = 0; n < 3; n++) assert.equal(await gateway.pollOnce(), 0);
      assert.equal(gateway.stoppedReason, undefined);
      await rm(tmp, { recursive: true });
      next = updates(5, [textMessage("wamid.a", h.seconds(), "hi")]);
      assert.equal(await gateway.pollOnce(), 0);
      assert.equal((await readState(dir)).offset, 5);
    } finally {
      await gateway.close();
    }
  });
});

test("long text is split at 4096 and only the first part quotes", async () => {
  const flat = "a".repeat(9000);
  const parts = splitAgentText(flat);
  assert.deepEqual(
    parts.map((part) => part.length),
    [4096, 4096, 808],
  );
  const lines = `${"x".repeat(3000)}\n${"y".repeat(3000)}`;
  assert.deepEqual(
    splitAgentText(lines).map((part) => part.length),
    [3001, 3000],
  );
  const emoji = `${"a".repeat(4095)}😀b`;
  const cut = splitAgentText(emoji);
  assert.equal(cut.join(""), emoji);
  assert.ok(cut.every((part) => part.length <= AGENT_TEXT_LIMIT));
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut[0]!), "a surrogate pair stays whole");

  await withDir("pi-wa-agent-split-", async (dir) => {
    let sent = 0;
    const h = setup(dir, (call) => {
      if (call.path.startsWith("/updates"))
        return updates(1, [
          textMessage("wamid.Q1", h.seconds(), "write a lot"),
        ]);
      if (call.path === "/messages") {
        sent += 1;
        return json(200, { messages: [{ id: `wamid.out${sent}` }] });
      }
      return json(200, { success: true });
    });
    const gateway = h.make();
    await gateway.start();
    await gateway.pollOnce();
    const reply = `${"word ".repeat(1800)}end`;
    const deliveryId = `7:${whatsappRequestId("wamid.Q1")}:0`;
    const result = await gateway.sendText(USER, reply, { deliveryId });
    assert.equal(result.messageId, "wamid.out1");
    const posts = h.calls.filter((call) => call.path === "/messages");
    assert.equal(posts.length, 3);
    assert.deepEqual(posts[0]!.body?.context, { message_id: "wamid.Q1" });
    assert.equal(posts[1]!.body?.context, undefined);
    assert.equal(posts[2]!.body?.context, undefined);
    const bodies = posts.map(
      (call) => (call.body?.text as { body: string }).body,
    );
    assert.ok(bodies.every((body) => body.length <= 4096));
    assert.equal(bodies.join(""), reply);
    assert.equal(posts[0]!.body?.to, USER);
    assert.equal(posts[0]!.body?.messaging_product, "whatsapp");
    // A later row of the same reply never quotes.
    await gateway.sendText(USER, "tail", {
      deliveryId: `7:${whatsappRequestId("wamid.Q1")}:1`,
    });
    assert.equal(h.calls.at(-1)!.body?.context, undefined);
    await gateway.close();
  });
});

test("429 and 503 are retried within budget; an ambiguous 500 is not, unless configured", async () => {
  await withDir("pi-wa-agent-retry-", async (dir) => {
    const replies: Array<() => Response> = [];
    const h = setup(dir, (call) => {
      if (call.path === "/messages") {
        const next = replies.shift();
        if (next) return next();
        return json(200, { messages: [{ id: "wamid.ok" }] });
      }
      if (call.path.startsWith("/updates"))
        return updates(1, [textMessage("wamid.in", h.seconds(), "hi")]);
      return json(200, { success: true });
    });
    const gateway = h.make();
    await gateway.start();
    await gateway.pollOnce();
    const sends = () =>
      h.calls.filter((call) => call.path === "/messages").length;

    // 429 with Retry-After: waited, retried, delivered.
    replies.push(() =>
      json(
        429,
        { error: { code: 130429, message: "rate" } },
        { "retry-after": "7" },
      ),
    );
    const before = h.clock.now;
    const ok = await gateway.sendText(USER, "one");
    assert.equal(ok.messageId, "wamid.ok");
    assert.equal(sends(), 2);
    assert.ok(h.clock.now - before >= 7000);

    // A plain 500 is an unknown outcome: one attempt, and not "not sent".
    replies.push(() => json(500, { error: { code: 2, message: "internal" } }));
    const ambiguous = await gateway.sendText(USER, "two").then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(ambiguous instanceof Error);
    assert.ok(
      !(ambiguous instanceof ChannelNotSent) &&
        !(ambiguous instanceof ChannelOffline),
    );
    assert.match(ambiguous.message, /outcome unknown/);
    assert.equal(sends(), 3);

    // A dropped connection is the same: one attempt, outcome unknown.
    replies.push(() => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(gateway.sendText(USER, "dropped"), /outcome unknown/);
    assert.equal(sends(), 4);

    // 400 is refused: nothing was sent and it will not be retried.
    replies.push(() => json(400, { error: { code: 100, message: "bad" } }));
    await assert.rejects(gateway.sendText(USER, "three"), ChannelNotSent);
    assert.equal(sends(), 5);

    // 503 on every attempt: 1 + send_retries tries, then the row waits.
    for (let index = 0; index < 4; index++)
      replies.push(() =>
        json(503, { error: { code: 131016, message: "busy" } }),
      );
    await assert.rejects(gateway.sendText(USER, "four"), ChannelOffline);
    assert.equal(sends(), 9);
    // Paused: the next flush does not spend budget until the pause ends.
    await assert.rejects(gateway.sendText(USER, "five"), ChannelOffline);
    assert.equal(sends(), 9);
    await gateway.close();
  });
});

test("retry_ambiguous_sends resends after a 500 and a dropped connection", async () => {
  await withDir("pi-wa-agent-ambiguous-", async (dir) => {
    const failures = [
      () => json(502, {}),
      () => {
        throw new TypeError("fetch failed");
      },
    ];
    const h = setup(
      dir,
      (call) => {
        if (call.path === "/messages") {
          const next = failures.shift();
          if (next) return next();
          return json(200, { messages: [{ id: "wamid.ok" }] });
        }
        if (call.path.startsWith("/updates"))
          return updates(1, [textMessage("wamid.in", h.seconds(), "hi")]);
        return json(200, { success: true });
      },
      { retryAmbiguousSends: true },
    );
    const gateway = h.make();
    await gateway.start();
    await gateway.pollOnce();
    assert.equal(
      (await gateway.sendText(USER, "dup ok")).messageId,
      "wamid.ok",
    );
    assert.equal(h.calls.filter((call) => call.path === "/messages").length, 3);
    await gateway.close();
  });
});

test("delivery rows: 500 is uncertain, 400 failed, an exhausted 429 stays pending", async () => {
  await withDir("pi-wa-agent-rows-", async (dir) => {
    const replies: Array<() => Response> = [
      () => json(500, {}),
      () => json(400, { error: { code: 100 } }),
      ...Array.from({ length: 4 }, () => () => json(429, {})),
    ];
    const h = setup(dir, (call) => {
      if (call.path === "/messages")
        return (
          replies.shift() ?? (() => json(200, { messages: [{ id: "x" }] }))
        )();
      if (call.path.startsWith("/updates"))
        return updates(1, [textMessage("wamid.in", h.seconds(), "hi")]);
      return json(200, { success: true });
    });
    const store = new Store(dir);
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    const gateway = h.make();
    try {
      await gateway.start();
      await gateway.pollOnce();
      queueWhatsApp(store, "r1", USER, "first");
      queueWhatsApp(store, "r2", USER, "second");
      queueWhatsApp(store, "r3", USER, "third");
      queueWhatsApp(store, "r4", "15551234567@s.whatsapp.net", "baileys row");
      await flushChannelDeliveries(store, gateway);
      const state = (id: string) =>
        store.get<{ state: string }>(
          "SELECT state FROM deliveries WHERE id=?",
          id,
        )?.state;
      assert.equal(state("r1:0"), "uncertain");
      assert.equal(state("r2:0"), "failed");
      assert.equal(state("r3:0"), "pending");
      assert.equal(
        state("r4:0"),
        "pending",
        "the flush stopped at the offline row",
      );
      assert.ok(errors.every((line) => !line.includes("agent-key-123456")));
    } finally {
      console.error = original;
      await gateway.close();
      store.close();
    }
  });
});

test("each method is paced under its own per-minute budget", () => {
  let now = 0;
  const budget = new RateBudget(() => now);
  for (let index = 0; index < 12; index++)
    assert.equal(budget.tryTake("send"), true);
  assert.equal(budget.tryTake("send"), false);
  assert.equal(budget.waitMs("send"), 60_000);
  // Another method keeps its own window.
  for (let index = 0; index < 15; index++)
    assert.equal(budget.tryTake("poll"), true);
  assert.equal(budget.tryTake("poll"), false);
  assert.equal(budget.tryTake("status"), true);
  now = 60_001;
  assert.equal(budget.tryTake("send"), true);
});

test("inbound media is handed over only when its digest matches", async () => {
  const png = Buffer.from("89504e470d0a1a0a-fake-image-bytes", "utf8");
  const hex = createHash("sha256").update(png).digest("hex");
  const b64 = createHash("sha256").update(png).digest("base64");
  assert.equal(digestMatches(png, hex), true);
  assert.equal(digestMatches(png, b64), true);
  assert.equal(digestMatches(png, "00".repeat(32)), false);
  assert.equal(digestMatches(png, ""), false);

  await withDir("pi-wa-agent-media-", async (dir) => {
    let reported = hex;
    const h = setup(dir, (call) => {
      if (call.path.startsWith("/updates")) {
        const now = h.seconds();
        return updates(5, [
          {
            from: USER,
            id: "wamid.img1",
            type: "image",
            timestamp: String(now),
            image: {
              id: "media1",
              mime_type: "image/png",
              sha256: b64,
              caption: "look",
            },
          },
          {
            from: USER,
            id: "wamid.big",
            type: "sticker",
            timestamp: String(now),
            sticker: {
              id: "media2",
              mime_type: "image/webp",
              sha256: b64,
              file_size: 600 * 1024,
            },
          },
          {
            from: USER,
            id: "wamid.vid",
            type: "video",
            timestamp: String(now),
            video: { id: "media3", mime_type: "video/mp4", sha256: b64 },
          },
        ]);
      }
      if (call.path === "/media/media1")
        return json(200, {
          url: "https://lookaside.fbsbx.com/whatsapp/m1",
          mime_type: "image/png",
          sha256: reported,
          file_size: png.length,
        });
      if (call.path === "https://lookaside.fbsbx.com/whatsapp/m1")
        return new Response(png, { status: 200 });
      return json(200, { success: true });
    });
    const gateway = h.make();
    await gateway.start();
    await gateway.pollOnce();
    const [image, sticker, video] = h.received;
    assert.equal(image?.image?.data, png.toString("base64"));
    assert.equal(image?.text, "look");
    assert.equal(sticker?.unsupported, true);
    assert.match(sticker?.text ?? "", /larger than 500 KB/);
    assert.equal(video?.unsupported, true);
    assert.match(video?.text ?? "", /images, voice messages, and stickers/i);
    assert.doesNotMatch(video?.text ?? "", /PDF|Office|I can read text files/);
    assert.ok(
      !h.calls.some((call) => call.path === "/media/media2"),
      "an oversized sticker is not downloaded",
    );
    assert.ok(
      !h.calls.some((call) => call.path === "/media/media3"),
      "video spends no media budget",
    );
    const download = h.calls.find((call) =>
      call.path.startsWith("https://lookaside"),
    );
    assert.equal(download?.auth, "Bearer agent-key-123456");
    await gateway.close();

    // Same file, but the platform reports another digest: discarded.
    reported = "ff".repeat(32);
    const tampered = setup(dir, (call) => {
      if (call.path.startsWith("/updates"))
        return updates(6, [
          {
            from: USER,
            id: "wamid.img2",
            type: "image",
            timestamp: String(tampered.seconds()),
            image: { id: "media1", mime_type: "image/png", caption: "again" },
          },
        ]);
      if (call.path === "/media/media1")
        return json(200, {
          url: "https://lookaside.fbsbx.com/whatsapp/m1",
          mime_type: "image/png",
          sha256: reported,
        });
      if (call.path === "https://lookaside.fbsbx.com/whatsapp/m1")
        return new Response(png, { status: 200 });
      return json(200, { success: true });
    });
    const again = tampered.make();
    await again.start();
    await again.pollOnce();
    assert.equal(tampered.received.length, 1);
    assert.equal(tampered.received[0]!.image, undefined);
    assert.equal(tampered.received[0]!.unsupported, true);
    assert.match(tampered.received[0]!.text, /did not match its checksum/);
    await again.close();
  });
});

test("an outbound file is uploaded, then sent as the matching type; audio is a plain attachment", async () => {
  await withDir("pi-wa-agent-upload-", async (dir) => {
    let uploads = 0;
    const h = setup(dir, (call) => {
      if (call.path.startsWith("/updates"))
        return updates(1, [textMessage("wamid.in", h.seconds(), "send files")]);
      if (call.path === "/media" && call.method === "POST") {
        uploads += 1;
        return json(200, { id: `up${uploads}` });
      }
      if (call.path === "/messages")
        return json(200, { messages: [{ id: "wamid.f" }] });
      return json(200, { success: true });
    });
    const gateway = h.make();
    await gateway.start();
    await gateway.pollOnce();
    const data = Buffer.from("file-bytes").toString("base64");
    await gateway.sendMedia(USER, {
      kind: "photo",
      data,
      mimeType: "image/png",
      caption: "chart",
    });
    await gateway.sendMedia(USER, {
      kind: "voice",
      data,
      mimeType: "audio/ogg",
      caption: "listen",
    });
    await gateway.sendMedia(USER, {
      kind: "document",
      data,
      mimeType: "application/pdf",
      filename: "r.pdf",
    });
    const posts = h.calls
      .filter((call) => call.path === "/messages")
      .map((call) => call.body!);
    assert.deepEqual(posts[0]!.image, { id: "up1", caption: "chart" });
    assert.deepEqual(posts[1]!.audio, { id: "up2" });
    assert.equal(
      (posts[2]!.text as { body: string }).body,
      "listen",
      "an audio caption follows as text",
    );
    assert.deepEqual(posts[3]!.document, { id: "up3", filename: "r.pdf" });
    const upload = h.calls.find((call) => call.path === "/media");
    assert.equal(upload?.body?.type, "image/png");
    assert.equal(upload?.body?.file, "<file>");
    await assert.rejects(
      gateway.sendMedia(USER, {
        kind: "document",
        data: Buffer.alloc(17 * 1024 * 1024).toString("base64"),
        mimeType: "application/zip",
      }),
      ChannelNotSent,
    );
    await gateway.close();
  });
});

test("an invalid or rotated key stops the channel with an actionable message", async () => {
  await withDir("pi-wa-agent-auth-", async (dir) => {
    const h = setup(dir, () =>
      json(401, {
        error: { code: 190, message: "Invalid OAuth access token" },
      }),
    );
    const gateway = h.make();
    await gateway.start();
    assert.equal(await gateway.pollOnce(), "stop");
    assert.match(
      gateway.stoppedReason ?? "",
      /rejected .*rotated in WhatsApp.*WA_AGENT_TOKEN/,
    );
    assert.ok(h.logs.some((line) => /channel stopped/.test(line)));
    const calls = h.calls.length;
    assert.equal(await gateway.pollOnce(), "stop");
    await assert.rejects(gateway.sendText(USER, "x"), ChannelOffline);
    assert.equal(h.calls.length, calls, "nothing is retried");
    assert.equal(
      gateway.live,
      true,
      "health stays green while it waits for a new key",
    );
    await gateway.close();
    assert.equal(gateway.live, false);
  });
  await withDir("pi-wa-agent-nokey-", async (dir) => {
    const h = setup(dir, () => json(200, {}), {}, "");
    const gateway = h.make();
    await gateway.start();
    assert.match(
      gateway.stoppedReason ?? "",
      /no API key\. Set WA_AGENT_TOKEN/,
    );
    assert.equal(h.calls.length, 0);
    await gateway.close();
  });
});

test("a second poller (409) backs off with a clear log; a stranger is dropped", async () => {
  await withDir("pi-wa-agent-409-", async (dir) => {
    let conflict = true;
    const h = setup(
      dir,
      (call) => {
        if (call.path.startsWith("/updates")) {
          if (conflict) return json(409, { error: { code: 1752041 } });
          return updates(2, [
            textMessage("wamid.s", h.seconds(), "hi", "user:Stranger"),
          ]);
        }
        return json(200, { success: true });
      },
      { allowedUsers: [USER] },
    );
    const gateway = h.make();
    await gateway.start();
    const wait = await gateway.pollOnce();
    assert.equal(typeof wait, "number");
    assert.ok((wait as number) >= 30_000);
    assert.equal(gateway.stoppedReason, undefined);
    assert.ok(
      h.logs.some((line) =>
        /HTTP 409\). Only one poller may run per key/.test(line),
      ),
    );
    conflict = false;
    assert.equal(await gateway.pollOnce(), 0);
    assert.equal(h.received.length, 0);
    assert.ok(
      h.logs.some(
        (line) => line.includes("user:***nger") && /not allowed/.test(line),
      ),
    );
    await assert.rejects(
      gateway.sendText("user:Stranger", "x"),
      ChannelNotSent,
    );
    await assert.rejects(
      gateway.sendText("15551234567@s.whatsapp.net", "x"),
      ChannelNotSent,
    );
    await gateway.close();
  });
});

test("status mapping matches the delivery rules", () => {
  assert.equal(classifyStatus(401, undefined), "auth");
  assert.equal(classifyStatus(400, 100, true), "auth");
  assert.equal(classifyStatus(400, 100, false), "rejected");
  assert.equal(classifyStatus(403, 131005), "forbidden");
  assert.equal(classifyStatus(409, 1752041), "conflict");
  assert.equal(classifyStatus(429, undefined), "rate-limited");
  assert.equal(classifyStatus(503, undefined), "not-accepted");
  assert.equal(classifyStatus(500, 2), "ambiguous");
  assert.equal(classifyStatus(504, undefined), "ambiguous");
});

test("agent boot answers in the same chat, quoting the message", async () => {
  await withDir("pi-wa-agent-boot-", async (dir) => {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("pong")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const provider = faux.provider.id;
    const model = models.getModels(provider)[0];
    assert.ok(model, "faux catalog");
    let delivered = false;
    const http = fakeHttp(async (call) => {
      if (call.path.startsWith("/updates")) {
        if (!delivered) {
          delivered = true;
          return updates(1, [
            textMessage(
              "wamid.ping",
              Math.floor(Date.now() / 1000) + 1,
              "ping",
            ),
          ]);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new Response(null, { status: 204 });
      }
      if (call.path === "/messages")
        return json(200, { messages: [{ id: "wamid.pong" }] });
      return json(200, { success: true });
    });
    const previous = process.env.PI_TEST_WA_AGENT_TOKEN;
    process.env.PI_TEST_WA_AGENT_TOKEN = "boot-key-abcdef";
    const info = console.info;
    console.info = () => {};
    let booted: Awaited<ReturnType<typeof startWhatsAppAgent>> | undefined;
    try {
      const store = new Store(dir);
      booted = await startWhatsAppAgent({
        dir,
        models,
        store,
        config: readConfig({ DATA_DIR: dir }, undefined, undefined, {
          gateway: "whatsapp",
        }),
        selection: { provider, modelId: model.id },
        agent: {
          ...WHATSAPP_AGENT_DEFAULTS,
          enabled: true,
          tokenEnv: "PI_TEST_WA_AGENT_TOKEN",
        },
        fetchImpl: http.fetchImpl,
        pollSeconds: 1,
      });
      const text = (call: Call) =>
        (call.body?.text as { body?: string } | undefined)?.body ?? "";
      const answered = () =>
        http.calls.find(
          (call) => call.path === "/messages" && /pong/.test(text(call)),
        );
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !answered())
        await new Promise((resolve) => setTimeout(resolve, 20));
      const reply = answered();
      assert.ok(reply, "a reply was sent");
      assert.equal(reply.body?.to, "user:Abc123xyz");
      assert.deepEqual(reply.body?.context, { message_id: "wamid.ping" });
      // The one-time model notice is not the answer and does not quote.
      for (const call of http.calls)
        if (call.path === "/messages" && call !== reply)
          assert.equal(call.body?.context, undefined);
      assert.equal(reply.auth, "Bearer boot-key-abcdef");
      const tools = booted.app.options.progressNotes;
      assert.equal(tools, false, "progress notes are off by default");
    } finally {
      await booted?.close();
      console.info = info;
      if (previous === undefined) delete process.env.PI_TEST_WA_AGENT_TOKEN;
      else process.env.PI_TEST_WA_AGENT_TOKEN = previous;
    }
  });
});

test("the setup key check is one cheap GET and tells a bad key from a busy one or a network error", async () => {
  const cases: Array<[Handler, string]> = [
    [() => new Response(null, { status: 204 }), "ok"],
    [() => updates(3, []), "ok"],
    [() => json(401, { error: { code: 190 } }), "invalid"],
    [() => json(400, { error: { code: 100 } }), "invalid"],
    [() => json(403, { error: { code: 10 } }), "forbidden"],
    [() => json(409, { error: { code: 1752041 } }), "conflict"],
    [() => json(429, {}), "rate-limited"],
    [() => json(503, {}), "unreachable"],
    [() => json(500, {}), "unreachable"],
    [
      () => {
        throw new TypeError("fetch failed");
      },
      "unreachable",
    ],
    [() => json(400, { error: { code: 2 } }), "error"],
  ];
  for (const [handler, expected] of cases) {
    const http = fakeHttp(handler);
    const check = await checkAgentKey("check-key-abcdef", {
      fetchImpl: http.fetchImpl,
    });
    assert.equal(check.result, expected);
    assert.equal(http.calls.length, 1, "never retried");
    const [call] = http.calls;
    assert.equal(call?.method, "GET");
    assert.equal(call?.path, "/updates");
    assert.equal(call?.url.search, "?offset=0&limit=1&timeout=0");
    assert.equal(call?.auth, "Bearer check-key-abcdef");
  }
});

async function bootAgent(
  dir: string,
  handler: Handler,
  agent: Partial<WhatsAppAgentConfig> = {},
) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const provider = faux.provider.id;
  const model = models.getModels(provider)[0];
  assert.ok(model, "faux catalog");
  const http = fakeHttp(handler);
  const booted = await startWhatsAppAgent({
    dir,
    models,
    store: new Store(dir),
    config: readConfig({ DATA_DIR: dir }, undefined, undefined, {
      gateway: "whatsapp",
    }),
    selection: { provider, modelId: model.id },
    agent: {
      ...WHATSAPP_AGENT_DEFAULTS,
      enabled: true,
      tokenEnv: "PI_TEST_WA_AGENT_TOKEN",
      ...agent,
    },
    fetchImpl: http.fetchImpl,
    pollSeconds: 1,
  });
  return { ...http, booted };
}

async function quietly<T>(run: () => Promise<T>) {
  const { info, log, error } = console;
  console.info = console.log = console.error = () => {};
  const previous = process.env.PI_TEST_WA_AGENT_TOKEN;
  delete process.env.PI_TEST_WA_AGENT_TOKEN;
  try {
    return await run();
  } finally {
    Object.assign(console, { info, log, error });
    if (previous !== undefined) process.env.PI_TEST_WA_AGENT_TOKEN = previous;
  }
}

test("the booted redactor reads saved credentials once until one changes", async () => {
  await withDir("pi-wa-agent-redact-", async (dir) => {
    await quietly(async () => {
      const run = await bootAgent(dir, async (call) => {
        if (call.path.startsWith("/updates")) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return new Response(null, { status: 204 });
        }
        return json(200, { success: true });
      });
      try {
        const { store, options } = run.booted.app;
        const redact = options.redact!;
        let reads = 0;
        const all = store.all.bind(store);
        store.all = ((sql: string, ...args: (string | number | null)[]) => {
          if (sql === "SELECT value FROM credentials") reads++;
          return all(sql, ...args);
        }) as typeof store.all;
        store.run(
          "INSERT INTO credentials (provider, value) VALUES (?, ?)",
          "first",
          "plain-first-credential",
        );
        assert.equal(redact("a plain-first-credential"), "a [REDACTED]");
        assert.equal(redact("b plain-first-credential"), "b [REDACTED]");
        assert.equal(reads, 1);
        store.run(
          "INSERT INTO credentials (provider, value) VALUES (?, ?)",
          "second",
          "plain-second-credential",
        );
        assert.equal(redact("c plain-second-credential"), "c [REDACTED]");
        assert.equal(reads, 2);
      } finally {
        await run.booted.close();
      }
    });
  });
});

test("boot dispatch: the gateway saved by setup starts the agent channel with the volume key", async () => {
  const off = { enabled: false };
  assert.equal(activeGateway("whatsapp_agent", off), "whatsapp_agent");
  assert.equal(activeGateway("whatsapp", off), "whatsapp");
  assert.equal(activeGateway("telegram", off), "telegram");
  assert.equal(
    activeGateway("telegram", { enabled: true }),
    "whatsapp_agent",
    "config.yaml still turns it on by hand",
  );
  await withDir("pi-wa-agent-dispatch-", async (dir) => {
    assert.equal(readPhoneGateway(dir), "telegram");
    const seed = new Store(dir);
    writePhoneGateway(seed.db, "whatsapp_agent");
    writeStoredWhatsappAgent(seed.db, "volume-key-abcdef");
    seed.queueTelegram(
      "tg:1",
      "42",
      "telegram row",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "telegram",
    );
    queueWhatsApp(seed, "wa:1", "15551234567@s.whatsapp.net", "baileys row");
    queueWhatsApp(seed, "agent:1", USER, "agent row");
    seed.close();
    assert.equal(readPhoneGateway(dir), "whatsapp_agent");
    // No Telegram token and no Baileys number are needed for this gateway.
    assert.equal(
      readConfig({ DATA_DIR: dir }, undefined, undefined, {
        gateway: "whatsapp",
      }).token,
      "",
    );
    const agent = { tokenEnv: "PI_TEST_WA_AGENT_TOKEN" };
    assert.equal(whatsappAgentToken(dir, agent, {}), "volume-key-abcdef");
    assert.equal(
      whatsappAgentToken(dir, agent, {
        PI_TEST_WA_AGENT_TOKEN: "env-key-abcdef",
      }),
      "env-key-abcdef",
      "the environment overrides the volume",
    );
    await quietly(async () => {
      const run = await bootAgent(
        dir,
        async (call) => {
          if (call.path.startsWith("/updates")) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return new Response(null, { status: 204 });
          }
          return json(200, { messages: [{ id: "wamid.out" }] });
        },
        { allowedUsers: [USER] },
      );
      try {
        const deadline = Date.now() + 5000;
        while (
          Date.now() < deadline &&
          !run.calls.some((call) => call.path === "/updates")
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        const poll = run.calls.find((call) => call.path === "/updates");
        assert.equal(poll?.auth, "Bearer volume-key-abcdef");
        const rows = new Map(
          run.booted.app.store
            .all<{
              chat: string;
              state: string;
            }>("SELECT chat, state FROM deliveries")
            .map((row) => [row.chat, row.state]),
        );
        assert.equal(rows.get("42"), "cancelled", "Telegram row");
        assert.equal(
          rows.get("15551234567@s.whatsapp.net"),
          "cancelled",
          "WhatsApp (Baileys) row",
        );
        assert.notEqual(rows.get(USER), "cancelled", "agent row");
      } finally {
        await run.booted.close();
      }
    });
  });
});

test("boot with no key anywhere stops the agent channel with the setup message and keeps health green", async () => {
  await withDir("pi-wa-agent-boot-nokey-", async (dir) => {
    await quietly(async () => {
      const run = await bootAgent(dir, () => json(200, {}));
      try {
        assert.match(
          run.booted.gateway.stoppedReason ?? "",
          /no API key\. Set PI_TEST_WA_AGENT_TOKEN .*run `npm run setup` and choose WhatsApp via API/,
        );
        assert.equal(run.booted.gateway.live, true);
        assert.equal(run.calls.length, 0);
      } finally {
        await run.booted.close();
      }
    });
  });
});
