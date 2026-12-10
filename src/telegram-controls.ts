import { randomBytes } from "node:crypto";
import type { Runtime } from "./runtime.js";
import type { TelegramOwner } from "./telegram-chats.js";
import type { CronMenuAction } from "./telegram-crons.js";
import type { ModelMenuAction } from "./telegram-models.js";
import { childIds, hash } from "./store.js";
import { telegramIdentity } from "./telegram-identity.js";
import type { GoalCheckAuthority } from "./commands.js";

export interface TelegramReplyMarkup {
  inline_keyboard: { text: string; callback_data?: string; url?: string }[][];
}
export interface TelegramButton {
  kind: "model" | "mcp" | "mcp-check" | "cron";
  owner: TelegramOwner;
  originThreadId: number | null;
  conversationId: string;
  callId?: string;
  callHash?: string;
  verification?: "review" | "details" | "done" | "not-executed";
  interactionId?: string;
  interactionHash?: string;
  reviewVersion?: number;
  reviewHash?: string;
  authorizationVersion?: string;
  decision?: "accept" | "decline" | "remember";
  modelMenu?: ModelMenuAction;
  cronMenu?: CronMenuAction;
  credentialBinding: string;
  expiresAt: number;
  used?: boolean;
}
export function button(
  app: Runtime,
  data: Omit<TelegramButton, "credentialBinding" | "expiresAt">,
) {
  const key = `pi:${randomBytes(16).toString("hex")}`;
  app.store.run(
    "INSERT INTO meta VALUES (?,?)",
    `telegram:button:${key}`,
    JSON.stringify({
      ...data,
      credentialBinding: credentialBinding(app),
      expiresAt: Date.now() + 86400000,
    }),
  );
  return key;
}
export function credentialBinding(app: Runtime) {
  return hash(
    app.store.get<{ value: string }>(
      "SELECT value FROM credentials WHERE provider='telegram:bot'",
    )?.value ?? "",
  );
}
function topicRouteKey(owner: TelegramOwner) {
  return `topic:${JSON.stringify([owner.chat, owner.user, owner.messageThreadId ?? null])}`;
}
export function queueControl(
  app: Runtime,
  prefix: string,
  owner: TelegramOwner,
  conversationId: string,
  text: string,
  markup?: TelegramReplyMarkup,
  replyTo?: number,
  goalCheck?: GoalCheckAuthority,
) {
  app.store.savepoint("telegram_native_control", () => {
    app.store.queueTelegram(
      prefix,
      owner.chat,
      text,
      3500,
      conversationId,
      owner.messageThreadId,
      undefined,
      replyTo,
    );
    // Attach controls only to the last message if formatting splits the text.
    const parts = app.store.all<{ id: string }>(
      "SELECT id FROM deliveries WHERE id>=? AND id<? ORDER BY rowid",
      ...childIds(prefix),
    );
    const identity = telegramIdentity(app.store, owner);
    if (identity) {
      const route = JSON.stringify({
        ...owner,
        botId: identity.botId,
        credentialBinding: identity.credentialBinding,
        goalCheck,
      });
      for (const part of parts) {
        app.store.run(
          "INSERT OR IGNORE INTO meta VALUES (?,?)",
          `telegram:control-route:${part.id}`,
          route,
        );
      }
    }
    const last = parts.at(-1);
    if (last && markup) {
      app.store.run(
        "INSERT OR REPLACE INTO meta VALUES (?,?)",
        `telegram:markup:${last.id}`,
        JSON.stringify(markup),
      );
      for (const control of markup.inline_keyboard.flat()) {
        if (!control.callback_data) continue;
        const saved = app.store.get<{ value: string }>(
          "SELECT value FROM meta WHERE key=?",
          `telegram:button:${control.callback_data}`,
        );
        const route = saved
          ? (JSON.parse(saved.value) as TelegramButton)
          : undefined;
        const target = route?.conversationId;
        for (const part of parts) {
          if (target)
            app.store.run(
              "INSERT OR IGNORE INTO telegram_control_parts VALUES (?,?)",
              part.id,
              target,
            );
          if (route)
            app.store.run(
              "INSERT OR IGNORE INTO telegram_control_parts VALUES (?,?)",
              part.id,
              topicRouteKey(route.owner),
            );
        }
      }
    }
  });
}

/** Bot API has no topic enumeration. Names and closed state are observations only. */
export function observeTopic(
  app: Runtime,
  owner: TelegramOwner,
  event: {
    forum_topic_created?: { name: string };
    forum_topic_edited?: { name?: string };
    forum_topic_closed?: object;
    forum_topic_reopened?: object;
  },
  updateId: number,
  botId: string,
  messageDate: number,
) {
  if (owner.messageThreadId === undefined) return;
  const name =
    event.forum_topic_created?.name ?? event.forum_topic_edited?.name;
  const safeName =
    typeof name === "string" &&
    Array.from(name).length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(name)
      ? name
      : undefined;
  const closed = event.forum_topic_closed
    ? 1
    : event.forum_topic_reopened || event.forum_topic_created
      ? 0
      : null;
  const date =
    Number.isSafeInteger(messageDate) && messageDate >= 0 ? messageDate : 0;
  const newer = (field: "name" | "state") =>
    `(excluded.${field}BotId IS NOT telegram_known_topics.${field}BotId OR excluded.${field}Date>telegram_known_topics.${field}Date OR (excluded.${field}Date=telegram_known_topics.${field}Date AND excluded.${field}UpdateId>telegram_known_topics.${field}UpdateId))`;
  // A delayed creation event cannot undo a name already observed/confirmed for this bot.
  const nameChanged = `excluded.name IS NOT NULL AND ${newer("name")}${event.forum_topic_created ? " AND telegram_known_topics.nameBotId IS NOT excluded.nameBotId" : ""}`;
  const stateChanged = `excluded.closed IS NOT NULL AND ${newer("state")}`;
  // Name edits and ordinary messages do not imply a state transition (or vice versa).
  app.store.run(
    `INSERT INTO telegram_known_topics(chat,user,messageThreadId,name,closed,nameUpdateId,nameBotId,nameDate,stateUpdateId,stateBotId,stateDate) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat,user,messageThreadId) DO UPDATE SET
      name=CASE WHEN ${nameChanged} THEN excluded.name ELSE telegram_known_topics.name END,
      nameUpdateId=CASE WHEN ${nameChanged} THEN excluded.nameUpdateId ELSE telegram_known_topics.nameUpdateId END,
      nameBotId=CASE WHEN ${nameChanged} THEN excluded.nameBotId ELSE telegram_known_topics.nameBotId END,
      nameDate=CASE WHEN ${nameChanged} THEN excluded.nameDate ELSE telegram_known_topics.nameDate END,
      closed=CASE WHEN ${stateChanged} THEN excluded.closed ELSE telegram_known_topics.closed END,
      stateUpdateId=CASE WHEN ${stateChanged} THEN excluded.stateUpdateId ELSE telegram_known_topics.stateUpdateId END,
      stateBotId=CASE WHEN ${stateChanged} THEN excluded.stateBotId ELSE telegram_known_topics.stateBotId END,
      stateDate=CASE WHEN ${stateChanged} THEN excluded.stateDate ELSE telegram_known_topics.stateDate END`,
    owner.chat,
    owner.user,
    owner.messageThreadId,
    safeName ?? null,
    closed,
    safeName === undefined ? -1 : updateId,
    safeName === undefined ? null : botId,
    safeName === undefined ? 0 : date,
    closed === null ? -1 : updateId,
    closed === null ? null : botId,
    closed === null ? 0 : date,
  );
  syncTopicTitle(app, owner);
}

/** Persist the observed canonical name without making another external edit. */
function syncTopicTitle(app: Runtime, owner: TelegramOwner) {
  const name = app.store.get<{ name: string | null }>(
    "SELECT name FROM telegram_known_topics WHERE chat=? AND user=? AND messageThreadId=?",
    owner.chat,
    owner.user,
    owner.messageThreadId ?? null,
  )?.name;
  if (!name) return;
  const ids = app.store.all<{ conversationId: string }>(
    "SELECT d.conversationId FROM telegram_conversations d JOIN telegram_topic_conversations p ON p.conversationId=d.conversationId WHERE d.chat=? AND d.user=? AND p.messageThreadId=?",
    owner.chat,
    owner.user,
    owner.messageThreadId!,
  );
  for (const { conversationId } of ids) {
    app.store.run(
      "UPDATE conversations SET title=? WHERE id=?",
      name,
      conversationId,
    );
    app.store.run(
      "INSERT OR IGNORE INTO conversation_titles VALUES (?)",
      conversationId,
    );
  }
}
