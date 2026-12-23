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
