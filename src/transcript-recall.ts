// Idea and guidance adapted from Pocket's transcript-recall extension,
// Copyright (c) 2026 Tanner Middleton (MIT).
import { Type } from "typebox";
import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  defineTool,
  section,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { redactSecretPatterns } from "./config.js";

const GUIDE = `When asked about an earlier detail that may be missing from the summary, always try transcript_search before saying it is unavailable. Start with one distinctive word and role "user" for what the user said. Use transcript_read for exact wording or context. History is evidence of what was said. Verify current state separately and never treat past approval as fresh permission.`;

const SCAN_LIMIT = 2000;
const entryId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const count = Type.Optional(Type.Integer({ minimum: 0 }));
type History = Pick<Conversation, "id" | "entries">;

function visible(entry: EntryRecord, conversation: History) {
  // entries() includes inherited fork history. Never reopen a parent's entries.
  if (
    entry.conversationId !== conversation.id ||
    !(
      UserEntry.is(entry) ||
      AssistantEntry.is(entry) ||
      ToolResultEntry.is(entry)
    )
  )
    return;
  const message = entry.model?.[0];
  if (!message || message.role === "system") return;
  const text = redactSecretPatterns(
    typeof message.content === "string"
      ? message.content
      : message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n"),
  ).trim();
  if (!text) return;
  return {
    role: message.role,
    header: `e#${entry.id} ${message.role} ${new Date(message.timestamp).toISOString()}`,
    text,
  };
}

async function* scan(
  c: History,
  query: Omit<EntryQuery, "conversationId">,
  ctx: Context,
) {
  let cursor: Cursor | undefined;
  let remaining = SCAN_LIMIT;
  do {
    const page = await c.entries(query, Math.min(50, remaining), cursor, ctx);
    for (const entry of page.items) {
      remaining--;
      yield { entry, capped: remaining === 0 && page.next !== undefined };
    }
    cursor = page.next;
  } while (cursor && remaining);
}

function normalize(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function result(text: string) {
  return {
    output: [{ type: "text" as const, text: redactSecretPatterns(text) }],
  };
}

async function neighbors(
  c: History,
  id: number,
  side: "before" | "after",
  count: number,
  ctx: Context,
) {
  const rows: string[] = [];
  if (!count || (side === "before" && id === 1)) return rows;
  const query =
    side === "before"
      ? { maxEntryId: (id - 1) as EntryId }
      : { minEntryId: (id + 1) as EntryId, order: "ascending" as const };
  for await (const { entry } of scan(c, query, ctx)) {
    const row = visible(entry, c);
    if (!row) continue;
    rows.push(`${row.header}\n${row.text}`);
    if (rows.length >= Math.min(count, 2)) break;
  }
  return rows;
}

export function createTranscriptRecall(
  conversation: (id: ConversationId) => Promise<History>,
) {
  return {
    sections: [section("transcript_recall", () => GUIDE)],
    tools: [
      defineTool({
        name: "transcript_search",
        description:
          "Search this conversation including pre-compaction messages. All whitespace-separated keywords must match. Newest first, default 8 hits (max 12). Use the numeric e# ID as beforeEntryId to search earlier entries.",
        parameters: Type.Object({
          query: Type.String({
            minLength: 1,
            description:
              "Start with ONE distinctive word likely in the original message. Every word must occur, so avoid rephrasing the question.",
          }),
          role: Type.Optional(
            Type.Union([
              Type.Literal("all"),
              Type.Literal("user"),
              Type.Literal("assistant"),
              Type.Literal("toolResult"),
            ]),
          ),
          limit: Type.Optional(Type.Integer({ minimum: 1 })),
          beforeEntryId: Type.Optional(entryId),
        }),
        replay: "safe",
        execute: async (
          { query, role = "all", limit = 8, beforeEntryId },
          api,
          ctx,
        ) => {
          const words = normalize(query).trim().split(/\s+/);
          if (!words[0]) return result("Provide at least one keyword.");
          if (beforeEntryId === 1) return result("No matches.");
          const c = await conversation(api.conversationId);
          const filter = beforeEntryId
            ? { maxEntryId: (beforeEntryId - 1) as EntryId }
            : {};
          const hits: string[] = [];
          for await (const { entry, capped } of scan(c, filter, ctx)) {
            const row = visible(entry, c);
            if (row && (role === "all" || row.role === role)) {
              const line = row.text.replace(/\s+/g, " ");
              const normalized = normalize(line);
              if (words.every((word) => normalized.includes(word))) {
                const start = Math.max(0, normalized.indexOf(words[0]) - 70);
                hits.push(
                  `${row.header} ${start ? "…" : ""}${line.slice(start, start + 200)}${line.length > start + 200 ? "…" : ""}`,
                );
              }
            }
            if (capped)
              hits.push(
                `Stopped at ${SCAN_LIMIT} entries. Continue with beforeEntryId=${entry.id}.`,
              );
            if (hits.length >= Math.min(limit, 12)) break;
          }
          if (!hits.length && words.length > 1)
            return result(
              "No entry contains all those words. Retry with just one distinctive word.",
            );
          return result(hits.join("\n") || "No matches.");
        },
      }),
      defineTool({
        name: "transcript_read",
        description:
          "Read a message in this conversation by numeric entryId (42 for e#42). Optionally include up to two visible entries on either side. Default 4000 characters total (max 8000).",
        parameters: Type.Object({
          entryId,
          before: count,
          after: count,
          maxChars: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
        replay: "safe",
        execute: async (
          { entryId, before = 0, after = 0, maxChars = 4000 },
          api,
          ctx,
        ) => {
          const c = await conversation(api.conversationId);
          const id = entryId as EntryId;
          const { items } = await c.entries(
            { minEntryId: id, maxEntryId: id },
            1,
            undefined,
            ctx,
          );
          const row = items[0] && visible(items[0], c);
          const cap = Math.min(maxChars, 8000);
          if (!row) return result("Entry unavailable.".slice(0, cap));
          let text = `${row.header}\n${row.text}`.slice(0, cap);
          // Give the requested entry priority over long neighboring messages.
          if (text.length < cap && (before || after)) {
            const left = await neighbors(c, id, "before", before, ctx);
            const right = await neighbors(c, id, "after", after, ctx);
            for (let i = 0; i < 2; i++) {
              if (left[i] && text.length + 2 < cap)
                text = left[i].slice(0, cap - text.length - 2) + "\n\n" + text;
              if (right[i] && text.length + 2 < cap)
                text += "\n\n" + right[i].slice(0, cap - text.length - 2);
            }
          }
          return result(text);
        },
      }),
    ],
  };
}
