import type { Store } from "./store.js";

/**
 * The silence marker of a background result: a routine, durable task, goal or
 * job whose text is exactly this (after trim, case-sensitive) delivers nothing.
 * A reply to the owner's own message is never read for it.
 */
export const PROACTIVE_SILENCE = "NOTHING";

function isProactiveSilence(text: string | null | undefined) {
  return (text ?? "").trim() === PROACTIVE_SILENCE;
}

/** True while `/proactivity off` holds for this conversation. No expiry. */
export function proactivityMuted(store: Store, conversationId: string) {
  return !!store.get(
    "SELECT 1 FROM proactive_mute WHERE conversationId=?",
    conversationId,
  );
}

export function setProactivityMuted(
  store: Store,
  conversationId: string,
  muted: boolean,
  now = Date.now(),
) {
  if (muted)
    store.run(
      "INSERT OR IGNORE INTO proactive_mute(conversationId,mutedAt) VALUES (?,?)",
      conversationId,
      now,
    );
  else
    store.run(
      "DELETE FROM proactive_mute WHERE conversationId=?",
      conversationId,
    );
}

/**
 * Whether a background announcement must not be delivered, and why. Logs the
 * one suppression line when it is held back; undefined means deliver.
 */
export function suppressProactive(
  store: Store,
  conversationId: string,
  key: string,
  text?: string | null,
): "silence" | "muted" | undefined {
  const reason = isProactiveSilence(text)
    ? "silence"
    : proactivityMuted(store, conversationId)
      ? "muted"
      : undefined;
  if (reason === "silence")
    console.info(
      `Pi-Agent: announcement suppressed by ${PROACTIVE_SILENCE} (${key})`,
    );
  else if (reason === "muted")
    console.info(
      `Pi-Agent: announcement suppressed by /proactivity off (${key})`,
    );
  return reason;
}

/** The `/proactivity` reply: the state after the command, or the current one. */
export function proactivityLine(store: Store, conversationId: string) {
  return proactivityMuted(store, conversationId)
    ? "Proactivity: off. Routines, tasks, goals and jobs in this conversation stay silent until /proactivity on."
    : "Proactivity: on. Routines, tasks, goals and jobs in this conversation may message you.";
}
