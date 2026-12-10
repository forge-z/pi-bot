import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Runtime } from "./runtime.js";
import { McpGateway, type McpConfig } from "./mcp.js";
import { LongCallHeartbeat } from "./heartbeat.js";
import { healthWriter } from "./health-file.js";
import {
  loadHarnessConfig,
  type HarnessConfig,
  type WhatsAppAgentConfig,
} from "./harness-config.js";
import {
  memoryConsolidationModel,
  runMemoryConsolidation,
} from "./memory-consolidate.js";
import { modelDefaultsKey, type ModelSettings } from "./settings.js";
import {
  readConfig,
  bootstrapModels,
  operatorSecret,
  LLM_PROVIDER_ID,
  preferredVolumeSelection,
  secretRedactor,
  SetupRequiredError,
  startupErrorMessage,
  telegramAllowlistMisconfiguration,
} from "./config.js";
import {
  migrateLegacyOfficialSetup,
  readPhoneGateway,
  readStoredAggregators,
  readStoredSetup,
  readStoredTelegram,
  readStoredWhatsapp,
  readStoredWhatsappAgent,
  resolveWhatsappUsers,
  type PhoneGateway,
  type StoredSetup,
} from "./setup.js";
import { vaultFromStore, withOauthBearer } from "./mcp-oauth.js";
import { Store, SqlCredentials, queueWhatsApp } from "./store.js";
import {
  cancelBaileysDeliveries,
  cancelInactiveGateway,
  flushChannelDeliveries,
  whatsAppOauthChat,
  type InboundMessage,
} from "./channel.js";
import { logFailure } from "./log.js";
import { TelegramBotApi } from "./telegram-api.js";
import { configureTelegram, TelegramPolling } from "./telegram-polling.js";
import { sweepMcpApprovals } from "./telegram-approvals.js";
import { WhatsAppGateway, type WaSocketFactory } from "./whatsapp.js";
import { WhatsAppAgentGateway } from "./whatsapp-agent.js";
import {
  acceptWhatsAppMessage,
  queueWhatsAppUncertainNotices,
  queueWhatsappApprovals,
} from "./whatsapp-inbound.js";

function migrateVolume(dir: string) {
  const file = join(dir, "app.sqlite");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    const migrated = migrateLegacyOfficialSetup(db, process.env);
    if (migrated)
      console.info(
        `Volume: reused the compatible API key for ${migrated.providerId}/${migrated.modelId}.`,
      );
  } catch {
    /* A volume that cannot be migrated keeps the compat path. */
  } finally {
    db.close();
  }
}

function waitMessage(error: SetupRequiredError) {
  if (setupNeedsLogin(error))
    return (
      "ChatGPT subscription is not authenticated yet. Run `npm run login` in the container terminal; " +
      "the bot will start responding once login completes."
    );
  if (/WhatsApp number/i.test(error.message))
    return (
      "The WhatsApp owner number is not configured. Run `npm run setup` in the container terminal and select WhatsApp; " +
      "the bot will remain online and start responding when setup finishes."
    );
  if (/Telegram token/i.test(error.message))
    return (
      "No Telegram token is configured in the environment or on the volume. Run `npm run setup` in the container terminal; " +
      "the bot will remain online and start responding when setup finishes."
    );
  if (/allowed Telegram users/i.test(error.message))
    return (
      "No allowed Telegram users are configured in the environment or on the volume. Run `npm run setup` in the container terminal; " +
      "the bot will remain online and start responding when setup finishes."
    );
  return (
    "No provider is configured. Run `npm run setup` in the container terminal; " +
    "the bot will start responding when setup finishes."
  );
}

/**
 * The gateway this process starts: the one saved by `npm run setup`, unless
 * `whatsapp_agent.enabled: true` in config.yaml turns the Agent Platform on.
 */
export function activeGateway(
  stored: PhoneGateway,
  agent: Pick<WhatsAppAgentConfig, "enabled">,
): PhoneGateway {
  return agent.enabled ? "whatsapp_agent" : stored;
}

/**
 * The agent API key: the env var named by `token_env` when set, otherwise the
 * key `npm run setup` saved on the volume. Empty when neither has one.
 */
export function whatsappAgentToken(
  dir: string,
  agent: Pick<WhatsAppAgentConfig, "tokenEnv">,
  env: NodeJS.ProcessEnv = process.env,
) {
  let fromEnv: string | undefined;
  try {
    fromEnv = operatorSecret(env, agent.tokenEnv);
  } catch {
    /* An unreadable _FILE is not a key; the volume or the setup message stands. */
  }
  return fromEnv || readStoredWhatsappAgent(dir).token || "";
}

/**
 * A bot with no provider cannot answer, and killing the container would take away the
 * terminal needed to run the wizard. Wait instead, re-reading the volume: `npm run
 * setup` finishes and the bot starts on its own a few seconds later.
 */
async function modelsOrWait(dir: string, agent: WhatsAppAgentConfig) {
  let announced = "";
  const writeHealth = healthWriter(dir);
  for (;;) {
    migrateVolume(dir);
    const stored = readStoredSetup(dir);
    let store: Store | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const phone = activeGateway(readPhoneGateway(dir), agent);
      // The Agent Platform channel needs neither a bot token nor a number.
      if (
        phone === "whatsapp" &&
        !resolveWhatsappUsers(process.env, readStoredWhatsapp(dir))?.length
      )
        throw new SetupRequiredError("WhatsApp number");
      const config = readConfig(
        process.env,
        readStoredAggregators(dir),
        readStoredTelegram(dir),
        phone === "telegram" ? undefined : { gateway: "whatsapp" },
      );
      store = new Store(dir);
      const credentials = new SqlCredentials(store);
      const models = await bootstrapModels(credentials, process.env, {
        stored,
      });
      return { models, stored, store, config, phone };
    } catch (error) {
      store?.close();
      if (!(error instanceof SetupRequiredError)) throw error;
      const line = waitMessage(error);
      // One line per distinct gap. Repeating it every poll looks like a crash loop.
      if (line !== announced) {
        console.error(line);
        announced = line;
      }
      // Waiting is the expected state, not a fault: keep the healthcheck green so the
      // platform does not restart the container that holds the terminal you need.
      writeHealth({ waiting: setupNeedsLogin(error) ? "login" : "setup" });
      await new Promise((done) => setTimeout(done, 10_000));
    }
  }
}

function setupNeedsLogin(error: SetupRequiredError) {
  return /login/i.test(error.message);
}

/** True when this file is the process entry. An import (the WhatsApp boot test) must not start the gateway. */
function runningAsMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

/** Redacts the configured secrets and every credential saved on the volume. */
function volumeRedactor(
  store: Store,
  env: Record<string, string | undefined>,
  mcp: McpConfig[],
) {
  return secretRedactor(
    env,
    mcp,
    () => {
      try {
        return store
          .all<{ value: string }>("SELECT value FROM credentials")
          .map((row) => row.value);
      } catch {
        return [];
      }
    },
    () => {
      try {
        return store.changeToken();
      } catch {
        return undefined;
      }
    },
  );
}

type WhatsAppInput = {
  dir: string;
  models: Awaited<ReturnType<typeof bootstrapModels>>;
  store: Store;
  config: ReturnType<typeof readConfig>;
  selection: Awaited<ReturnType<typeof preferredVolumeSelection>>;
};

/**
 * What both WhatsApp gateways share once their own checks are done: MCP with
 * OAuth notices, the runtime, the 1 s flush with health, and an ordered close.
 */
async function runWhatsApp<G extends WhatsAppGateway | WhatsAppAgentGateway>(
  input: WhatsAppInput,
  channel: {
    gateway: (onMessage: (message: InboundMessage) => Promise<void>) => G;
    /** Chat for an MCP OAuth notice; undefined drops the notice. */
    oauthChat: (gateway: G) => string | undefined;
    /** Status lines and progress notes; the Agent Platform sets it from config. */
    progress?: boolean;
    redactEnv: Record<string, string | undefined>;
  },
) {
  let notifyFlush = () => {};
  const started: { app?: Runtime } = {};
  const wa = channel.gateway(async (message) => {
    if (!started.app) return;
    await acceptWhatsAppMessage(started.app, message);
  });
  const mcp = withOauthBearer(
    input.config.mcp,
    vaultFromStore(input.store),
    (text, id) => {
      const chat = channel.oauthChat(wa);
      if (chat === undefined) return;
      queueWhatsApp(input.store, `mcp-oauth:${id}`, chat, text);
      notifyFlush();
    },
  );
  const mcpGateway = new McpGateway(mcp);
  // One status line if a tool runs long. Edits are not supported, so later
  // ticks leave that first line in place. On the Agent Platform each line
  // spends one of 12 sends a minute: off unless configured.
  const heartbeat = new LongCallHeartbeat({
    send: async (chat, text) => {
      if (channel.progress !== false) await wa.sendText(chat, text);
      return { message_id: 1 };
    },
    edit: async () => {},
    delete: async () => {},
  });
  const app = await Runtime.open({
    dir: input.dir,
    store: input.store,
    gateway: mcpGateway,
    heartbeat,
    models: input.models,
    mode: "live",
    phoneGateway: "whatsapp",
    ...(channel.progress === undefined
      ? {}
      : { progressNotes: channel.progress }),
    ...(input.selection
      ? {
          provider: input.selection.provider,
          modelId: input.selection.modelId,
          effort: input.selection.effort,
        }
      : {}),
    redact: volumeRedactor(input.store, channel.redactEnv, mcp),
  });
  started.app = app;
  // Same promise lock as Telegram's flush: a slow chunk must finish before
  // the next tick sends the following one.
  let running: Promise<void> | undefined;
  // health.json, rewritten only when its content changes or every 30 s.
  const writeHealth = healthWriter(input.dir);
  const flush = () => {
    if (!running) {
      running = (async () => {
        try {
          await sweepMcpApprovals(app);
        } catch (error) {
          logFailure("Failed to review WhatsApp approvals", error);
        }
        try {
          queueWhatsappApprovals(app);
        } catch (error) {
          logFailure("Failed to queue WhatsApp approvals", error);
        }
        try {
          queueWhatsAppUncertainNotices(app);
        } catch (error) {
          logFailure("Failed to queue uncertain MCP notices", error);
        }
        try {
          await flushChannelDeliveries(app.store, wa, app.options.redact);
        } catch (error) {
          logFailure("Failed to send WhatsApp messages", error);
        }
      })().finally(() => {
        running = undefined;
      });
    }
    // Connected, polling, waiting for a QR or a new key, or reconnecting.
    // Keep health green so Docker does not restart the process out of that wait.
    if (wa.live) writeHealth({ jobs_poller: app.pendingJobs.health() });
    return running;
  };
  app.pendingJobs.start();
  app.tasks.start();
  app.flushTelegramPending = flush;
  notifyFlush = flush;
  const timer = setInterval(flush, 1000);
  timer.unref?.();
  await wa.start();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      clearInterval(timer);
      rmSync(`${input.dir}/health.json`, { force: true });
      app.pendingJobs.close();
      const tasks = app.tasks.close();
      await app.mcpCalls?.close();
      await tasks;
      // A job closed above can queue one last send. Wait for that flush
      // while the socket is still up, then close it.
      while (running) await running;
      await wa.close();
      await app.close();
      await mcpGateway.close();
    })());
  const onSignal = () => {
    void close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  for (const event of ["SIGTERM", "SIGINT"] as const)
    process.once(event, onSignal);
  flush();
  return {
    gateway: wa,
    app,
    flush,
    close: async () => {
      for (const event of ["SIGTERM", "SIGINT"] as const)
        process.off(event, onSignal);
      await close();
    },
  };
}

export async function startWhatsApp(
  input: WhatsAppInput & {
    /** Tests pass a socket and never open WhatsApp Web. */
    socketFactory?: WaSocketFactory;
  },
) {
  const users = resolveWhatsappUsers(
    process.env,
    readStoredWhatsapp(input.dir),
  );
  if (!users?.length) throw new SetupRequiredError("WhatsApp number");
  cancelInactiveGateway(input.store, "whatsapp");
  rmSync(`${input.dir}/health.json`, { force: true });
  const { close } = await runWhatsApp(input, {
    gateway: (onMessage) =>
      new WhatsAppGateway({
        sessionDir: join(input.dir, "whatsapp-auth"),
        allowed: users,
        onMessage,
        socketFactory: input.socketFactory,
      }),
    oauthChat: (wa) =>
      whatsAppOauthChat(input.store, users[0] ?? "", (chatId) =>
        wa.outboundChat(chatId),
      ),
    redactEnv: process.env,
  });
  console.info("Pi-Agent: WhatsApp gateway started.");
  return { close };
}

/**
 * WhatsApp Agent Platform gateway (docs/whatsapp-agent.md). Turns use the
 * same WhatsApp pipeline as the Baileys gateway; chats are `user:<id>`.
 * Started when `npm run setup` saved it as the gateway, or when
 * `whatsapp_agent.enabled` is true in config.yaml.
 */
export async function startWhatsAppAgent(
  input: WhatsAppInput & {
    agent: WhatsAppAgentConfig;
    /** Tests fake the HTTP layer. */
    fetchImpl?: typeof fetch;
    baseUrl?: string;
    pollSeconds?: number;
  },
) {
  // Telegram and WhatsApp (Baileys) rows cannot leave from this channel.
  cancelInactiveGateway(input.store, "whatsapp");
  cancelBaileysDeliveries(input.store);
  rmSync(`${input.dir}/health.json`, { force: true });
  // Missing everywhere: the gateway stops with the setup message, health green.
  const token = whatsappAgentToken(input.dir, input.agent);
  const started = await runWhatsApp(input, {
    gateway: (onMessage) =>
      new WhatsAppAgentGateway({
        stateDir: join(input.dir, "whatsapp-agent"),
        token,
        config: input.agent,
        fetchImpl: input.fetchImpl,
        baseUrl: input.baseUrl,
        pollSeconds: input.pollSeconds,
        onMessage,
      }),
    // Newest bound agent chat, then the configured or paired creator.
    oauthChat: (wa) =>
      input.store.get<{ chatId: string }>(
        "SELECT chatId FROM channel_chats WHERE channel='whatsapp' AND chatId LIKE 'user:%' ORDER BY rowid DESC LIMIT 1",
      )?.chatId ||
      wa.ownerChat() ||
      undefined,
    progress: input.agent.progressMessages,
    redactEnv: {
      ...process.env,
      // The key is redacted whatever token_env is called (the redactor
      // matches *_TOKEN names, so the value rides a fixed one here).
      PI_WHATSAPP_AGENT_TOKEN: token,
    },
  });
  console.info(
    "Pi-Agent: WhatsApp Agent Platform gateway started. These chats are not end-to-end encrypted.",
  );
  return started;
}

async function consolidateMemoryFromConsole(
  dir: string,
  memory: HarnessConfig["memory"],
) {
  if (!memory.enabled)
    throw new Error("Memory consolidation requires memory to be enabled.");
  if (!existsSync(join(dir, "app.sqlite")))
    throw new Error(
      "Memory consolidation requires an initialized bot data directory.",
    );
  const store = new Store(dir, { initialize: false });
  try {
    const result = await runMemoryConsolidation({
      dir,
      store,
      complete: async (context, signal) => {
        const stored = readStoredSetup(dir);
        const credentials = new SqlCredentials(store);
        const models = await bootstrapModels(credentials, process.env, {
          stored,
        });
        signal.throwIfAborted();
        const complete = memoryConsolidationModel(models, async () => {
          if (memory.curatorModel) return memory.curatorModel;
          const row = store.get<{ value: string }>(
            "SELECT value FROM meta WHERE key=?",
            modelDefaultsKey(),
          );
          if (row?.value) {
            try {
              const saved = JSON.parse(row.value) as ModelSettings;
              if (models.getModel(saved.provider, saved.modelId)) return saved;
            } catch {
              // A malformed default falls through to the setup selection.
            }
          }
          const selected = await preferredVolumeSelection(
            models,
            credentials,
            stored,
          );
          if (selected) return selected;
          const provider = models.getProviders()[0]?.id ?? LLM_PROVIDER_ID;
          const modelId = models.getModels(provider)[0]?.id;
          if (!modelId)
            throw new Error("Memory consolidation model unavailable");
          return { provider, modelId };
        });
        return complete(context, signal);
      },
    });
    console.log(JSON.stringify(result));
  } finally {
    store.close();
  }
}

async function startProcess() {
  process.umask(0o077);
  try {
    const harness = loadHarnessConfig();
    const dir = resolve((process.env.DATA_DIR ?? "data").trim() || "data");
    if (process.argv[2] === "memory:consolidate") {
      await consolidateMemoryFromConsole(dir, harness.memory);
      return;
    }
    const {
      models,
      stored,
      store: bootstrapStore,
      config,
      phone,
    }: {
      models: Awaited<ReturnType<typeof bootstrapModels>>;
      stored: StoredSetup;
      store: Store;
      config: ReturnType<typeof readConfig>;
      phone: PhoneGateway;
    } = await modelsOrWait(dir, harness.whatsappAgent);
    // Safe deploy hint: endpoint and catalog only, never credentials.
    const selection = await preferredVolumeSelection(
      models,
      new SqlCredentials(bootstrapStore),
      stored,
    );
    const llm = models.getProvider(LLM_PROVIDER_ID);
    const llmCatalog = llm ? models.getModels(LLM_PROVIDER_ID) : [];
    const active = selection?.provider;
    const activeProvider = active ? models.getProvider(active) : undefined;
    const activeCatalog = active ? models.getModels(active) : [];
    console.info(
      active && active !== LLM_PROVIDER_ID && activeProvider
        ? `Pi-Agent: provider ${active} (${activeProvider.baseUrl ?? "official catalog"}) — ${activeCatalog.length} model(s) from the pi-ai catalog, reasoning enabled for ${activeCatalog.filter((model) => model.reasoning).length}.`
        : llm
          ? `Pi-Agent: compatible provider ${LLM_PROVIDER_ID} (${llm.baseUrl ?? "no endpoint"}) — ${llmCatalog.length} model(s), reasoning enabled for ${llmCatalog.filter((model) => model.reasoning).length}.`
          : `Pi-Agent: ChatGPT subscription via ${
              models
                .getProviders()
                .filter(
                  (provider) =>
                    provider.id === "openai" || provider.id === "openai-codex",
                )
                .map((provider) => provider.id)
                .join(", ") || "openai"
            }.`,
    );
    if (phone === "whatsapp_agent") {
      await startWhatsAppAgent({
        dir,
        models,
        store: bootstrapStore,
        config,
        selection,
        agent: { ...harness.whatsappAgent, enabled: true },
      });
    } else if (phone === "whatsapp") {
      await startWhatsApp({
        dir,
        models,
        store: bootstrapStore,
        config,
        selection,
      });
    } else {
      const api = new TelegramBotApi(config.token);
      const bot = (await api.call("getMe")) as {
        id: number;
        username?: string;
      };
      const allowlistMisconfig = telegramAllowlistMisconfiguration(
        bot.id,
        config,
      );
      if (allowlistMisconfig) throw new Error(allowlistMisconfig);
      cancelInactiveGateway(bootstrapStore, "telegram");
      rmSync(`${dir}/health.json`, { force: true });
      let notifyFlush = () => {};
      const mcp = withOauthBearer(
        config.mcp,
        vaultFromStore(bootstrapStore),
        (text, id) => {
          const chat = config.users[0];
          if (!chat) return;
          bootstrapStore.queueTelegram(`mcp-oauth:${id}`, chat, text);
          notifyFlush();
        },
      );
      const gateway = new McpGateway(mcp);
      // Status for a tool call that outlives a minute; best effort, never durable.
      const heartbeat = new LongCallHeartbeat({
        send: async (chat, text, options) =>
          (await api.call("sendMessage", {
            chat_id: chat,
            text,
            ...(options.messageThreadId === undefined
              ? {}
              : { message_thread_id: options.messageThreadId }),
          })) as { message_id?: number },
        edit: async (chat, messageId, text) => {
          await api.call("editMessageText", {
            chat_id: chat,
            message_id: messageId,
            text,
          });
        },
        delete: async (chat, messageId) => {
          await api.call("deleteMessage", {
            chat_id: chat,
            message_id: messageId,
          });
        },
      });
      const app = await Runtime.open({
        dir,
        store: bootstrapStore,
        gateway,
        heartbeat,
        models,
        mode: "live",
        // Bootstrap only: the choice from `npm run setup` seeds the default once;
        // /model and /thinking own it afterwards.
        ...(selection
          ? {
              provider: selection.provider,
              modelId: selection.modelId,
              effort: selection.effort,
            }
          : {}),
        redact: volumeRedactor(
          bootstrapStore,
          {
            ...process.env,
            // The token may come from the volume. Clear _FILE so a placeholder file
            // does not hide that value from the redactor.
            TELEGRAM_BOT_TOKEN: config.token,
            TELEGRAM_BOT_TOKEN_FILE: "",
          },
          mcp,
        ),
        initialize: (store) => configureTelegram(store, config, bot),
      });
      const polling = new TelegramPolling(app, api, config, bot);
      // Jobs that outlive the turn: the poller wakes a turn when one finishes.
      app.pendingJobs.start();
      app.flushTelegramPending = () => polling.engine.flush();
      notifyFlush = () => app.flushTelegramPending?.();
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= (async () => {
          rmSync(`${dir}/health.json`, { force: true });
          const draining = polling.close();
          app.pendingJobs.close();
          const tasks = app.tasks.close();
          await app.mcpCalls?.close();
          await draining;
          await tasks;
          await app.close();
          await gateway.close();
        })());
      // Exit after the drain. `npm run setup` signals this process; the container
      // restart policy (unless-stopped) starts it again so it re-reads the volume.
      // A handler that only closes leaves the event loop up, and the old token,
      // allowlist, and MCP gateway stay in memory.
      for (const event of ["SIGTERM", "SIGINT"] as const)
        process.once(event, () => {
          void close().then(
            () => process.exit(0),
            () => process.exit(1),
          );
        });
      polling.start(() => {
        void close().finally(() => {
          process.exitCode = 1;
        });
      });
      void polling.engine.flush();
      console.info("Pi-Agent: Telegram polling started.");
    }
  } catch (error) {
    console.error(startupErrorMessage(error));
    process.exitCode = 1;
  }
}

if (runningAsMain()) await startProcess();
