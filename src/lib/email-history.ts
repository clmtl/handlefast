const historySeparator =
  /^-{2,}\s*(?:original message|forwarded message|message d['’]origine|message transféré|mensaje original|mensaje reenviado|ursprüngliche nachricht|weitergeleitete nachricht)(?:\s*-{2,}|\s*:)?$/i;
const senderHeader = /^(?:from|de|von)\s*:/i;
const dateHeader =
  /^(?:sent|envoyé(?: le)?|enviado(?: el)?|gesendet(?: am)?|date|fecha|datum)\s*:/i;
const subjectHeader = /^(?:subject|objet|asunto|betreff)\s*:/i;
const attributionStart = /^(?:on|le|el|am)\s/i;
const attributionEnd = /\b(?:wrote|a écrit|escribió|schrieb(?:\s+[^:]+)?)\s*:\s*$/i;
const attributionContext = /\S+@\S+|\b\d{4}\b|\b\d{1,2}[./-]\d{1,2}\b/;

export function splitEmailHistory(body: string) {
  const text = body.trim();
  const lines = text.split(/\r?\n/);
  const trimmed = lines.map((line) => line.trim());
  let quotedTail = trimmed.length;
  while (quotedTail > 0 && (!trimmed[quotedTail - 1] || trimmed[quotedTail - 1].startsWith(">"))) {
    quotedTail -= 1;
  }
  if (quotedTail === 0) return { text, history: "" };

  for (let index = 1; index < lines.length; index += 1) {
    const line = trimmed[index];
    if (
      historySeparator.test(line) ||
      hasEmailHeaders(trimmed, index) ||
      isReplyAttribution(trimmed, index, quotedTail) ||
      (index >= quotedTail && line.startsWith(">"))
    ) {
      return {
        text: lines.slice(0, index).join("\n").trimEnd(),
        history: lines.slice(index).join("\n").trim(),
      };
    }
  }
  return { text, history: "" };
}

function hasEmailHeaders(lines: string[], index: number) {
  const start = /^_{3,}$/.test(lines[index]) ? index + 1 : index;
  if (!senderHeader.test(lines[start] ?? "")) return false;
  const headers = lines.slice(start + 1, start + 7);
  return (
    headers.some((line) => dateHeader.test(line)) &&
    headers.some((line) => subjectHeader.test(line))
  );
}

function isReplyAttribution(lines: string[], start: number, quotedTail: number) {
  if (!attributionStart.test(lines[start])) return false;
  let attribution = lines[start];
  for (let end = start; end < Math.min(start + 4, lines.length - 1); end += 1) {
    if (attributionEnd.test(attribution)) {
      const firstQuote = lines.slice(end + 1).findIndex(Boolean);
      if (firstQuote === -1) return false;
      const next = end + 1 + firstQuote;
      // Keep replies written inline between quoted paragraphs visible.
      if (lines[next].startsWith(">")) return next >= quotedTail;
      return attributionContext.test(attribution);
    }
    const next = lines[end + 1];
    if (!next || next.startsWith(">") || attributionStart.test(next)) return false;
    attribution += ` ${next}`;
  }
  return false;
}
