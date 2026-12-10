import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import {
  WhatsAppGateway,
  type WaConnectionUpdate,
  type WaSocket,
} from "../src/whatsapp.js";

const socketOptions: Array<{ version?: [number, number, number] }> = [];
const socketListeners: Array<(update: WaConnectionUpdate) => void> = [];

export function makeWASocket(
  options: (typeof socketOptions)[number],
): WaSocket {
  socketOptions.push(options);
  let onConnection: ((update: WaConnectionUpdate) => void) | undefined;
  socketListeners.push((update) => onConnection?.(update));
  return {
    ev: {
      on(event: string, listener: unknown) {
        if (event === "connection.update")
          onConnection = listener as (update: WaConnectionUpdate) => void;
      },
    },
    sendMessage: async () => undefined,
  };
}

export async function useMultiFileAuthState() {
  return { state: {}, saveCreds() {} };
}

export async function fetchLatestBaileysVersion(): Promise<never> {
  throw new Error("Expected an injected version fetcher");
}

// Replace the Baileys I/O boundary while exercising the gateway's real opener.
const baileysStub = `data:text/javascript,${encodeURIComponent(
  `export { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } from ${JSON.stringify(import.meta.url)}`,
)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@whiskeysockets/baileys")
      return { shortCircuit: true, url: baileysStub };
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());
beforeEach(() => {
  socketOptions.length = 0;
  socketListeners.length = 0;
});

type FetchVersion = () => Promise<{
  version: [number, number, number];
  isLatest: boolean;
}>;

async function createGateway(
  t: TestContext,
  fetchBaileysVersion: FetchVersion,
  extra: Partial<ConstructorParameters<typeof WhatsAppGateway>[0]> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-wa-version-"));
  const options = {
    sessionDir: join(dir, "auth"),
    allowed: [],
    onMessage: async () => {},
    fetchBaileysVersion,
    ...extra,
  };
  const gateway = new WhatsAppGateway(options);
  t.after(async () => {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });
  return gateway;
}

test("the Baileys socket uses the fetched WhatsApp Web version", async (t) => {
  const gateway = await createGateway(t, async () => ({
    version: [2, 3000, 1058029178],
    isLatest: true,
  }));
  await gateway.start();
  assert.deepEqual(socketOptions.at(-1)?.version, [2, 3000, 1058029178]);
});

test("socket openings share the fetched version for six hours", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const fetchVersion = t.mock.fn<FetchVersion>(async () => ({
    version: [2, 3000, 1058029178],
    isLatest: true,
  }));
  const first = await createGateway(t, fetchVersion);
  const second = await createGateway(t, fetchVersion);
  await first.start();
  t.mock.timers.tick(6 * 60 * 60 * 1000 - 1);
  await second.start();
  assert.deepEqual(
    socketOptions.map(({ version }) => version),
    [
      [2, 3000, 1058029178],
      [2, 3000, 1058029178],
    ],
  );
  assert.equal(fetchVersion.mock.callCount(), 1);

  t.mock.timers.tick(1);
  await second.start();
  assert.equal(fetchVersion.mock.callCount(), 2);
});

const fallbackWarning =
  "WhatsApp: could not fetch the WhatsApp Web version; using the embedded version.";

const failedFetches: Record<string, FetchVersion> = {
  rejects: async () => {
    throw new Error("lookup failed");
  },
  "returns isLatest false": async () => ({
    version: [2, 3000, 1],
    isLatest: false,
  }),
};

for (const [result, fail] of Object.entries(failedFetches)) {
  test(`uses the embedded version and warns once when the fetcher ${result}`, async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const fetchVersion = t.mock.fn(fail);
    const gateway = await createGateway(t, fetchVersion);
    await gateway.start();
    await gateway.start();
    assert.equal(socketOptions.length, 2);
    assert.ok(socketOptions.every((options) => !("version" in options)));
    assert.deepEqual(
      warn.mock.calls.map(({ arguments: args }) => args),
      [[fallbackWarning]],
    );
    assert.equal(fetchVersion.mock.callCount(), 1);
  });
}

test("uses the embedded version after five seconds and warns once", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const warn = t.mock.method(console, "warn", () => {});
  let startLookup!: () => void;
  const started = new Promise<void>((resolve) => {
    startLookup = resolve;
  });
  let finishLookup!: (result: Awaited<ReturnType<FetchVersion>>) => void;
  const lookup = new Promise<Awaited<ReturnType<FetchVersion>>>((resolve) => {
    finishLookup = resolve;
  });
  const fetchVersion = t.mock.fn<FetchVersion>(() => {
    startLookup();
    return lookup;
  });
  const gateway = await createGateway(t, fetchVersion);
  const opening = gateway.start();
  await Promise.race([opening, started]);
  assert.equal(fetchVersion.mock.callCount(), 1);
  t.mock.timers.tick(4999);
  assert.equal(socketOptions.length, 0);
  t.mock.timers.tick(1);
  await opening;
  finishLookup({ version: [2, 3000, 1], isLatest: true });
  await gateway.start();
  assert.equal(socketOptions.length, 2);
  assert.ok(socketOptions.every((options) => !("version" in options)));
  assert.deepEqual(
    warn.mock.calls.map(({ arguments: args }) => args),
    [[fallbackWarning]],
  );
  assert.equal(fetchVersion.mock.callCount(), 1);
});

test("an early 405 refusal invalidates the cached WhatsApp Web version before reconnect", async (t) => {
  const error = t.mock.method(console, "error", () => {});
  const scheduled: Array<() => void> = [];
  let calls = 0;
  const fetchVersion = t.mock.fn<FetchVersion>(async () => {
    calls += 1;
    return { version: [2, 3000, 1000 + calls], isLatest: true };
  });
  const gateway = await createGateway(t, fetchVersion, {
    schedule: (run) => scheduled.push(run),
  });
  await gateway.start();
  assert.deepEqual(socketOptions.at(-1)?.version, [2, 3000, 1001]);

  socketListeners.at(-1)?.({
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 405 } } },
  });
  await Promise.resolve();
  assert.equal(scheduled.length, 1);
  assert.equal(error.mock.callCount(), 1);

  scheduled.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchVersion.mock.callCount(), 2);
  assert.deepEqual(socketOptions.at(-1)?.version, [2, 3000, 1002]);

  // A consecutive 405 before any QR/open must not hammer the version fetcher.
  socketListeners.at(-1)?.({
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 405 } } },
  });
  await Promise.resolve();
  scheduled.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchVersion.mock.callCount(), 2);
});
