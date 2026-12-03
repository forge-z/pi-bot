/**
 * The silence marker of a background result: a routine, durable task, goal or
 * job whose text is exactly this (after trim, case-sensitive) delivers nothing.
 * A reply to the owner's own message is never read for it.
 */
export const PROACTIVE_SILENCE = "NOTHING";

export function isProactiveSilence(text: string | null | undefined) {
  return (text ?? "").trim() === PROACTIVE_SILENCE;
}

/**
 * Whether a background announcement must not be delivered. Logs the one
 * suppression line when it is held back.
 */
export function suppressProactive(key: string, text?: string | null) {
  if (!isProactiveSilence(text)) return false;
  console.info(
    `Pi-Agent: announcement suppressed by ${PROACTIVE_SILENCE} (${key})`,
  );
  return true;
}
