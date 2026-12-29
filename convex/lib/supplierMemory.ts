// The history is only a veto. It can never authorize a recipient or an order.
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
export function repeatedUpdate(candidate: string, history: string[]) {
  const paragraphs = candidate
    .split(/\n+/)
    .map(normalize)
    .filter((x) => x.length >= 40);
  return history.some((old) => {
    const text = normalize(old);
    return text === normalize(candidate) || paragraphs.some((p) => text.includes(p));
  });
}
export function reminderAt(start: number, count: number, urgent: boolean, last?: number) {
  const hours = (urgent ? [6, 24, 48] : [24, 48])[count];
  if (!hours) return null;
  return Math.max(start + hours * 3600000, last ? last + 18 * 3600000 : 0);
}

// Process 03 has two reminders. Processes 04 and 05 have one urgent reminder.
export function caseReminder(
  w: {
    started: number;
    lastReminder?: number;
    stage: string;
    verifiedPhone?: boolean;
    urgentOnce?: boolean;
    reminders: number;
    paused: boolean;
  },
  now: number,
) {
  const hour = 3600000;
  if (w.paused || now >= w.started + 72 * hour) return null;
  if (w.urgentOnce || w.verifiedPhone || ["Sourcing", "Processing"].includes(w.stage))
    return w.reminders || w.lastReminder ? null : w.started + 6 * hour;
  return reminderAt(w.started, w.reminders, false, w.lastReminder);
}
