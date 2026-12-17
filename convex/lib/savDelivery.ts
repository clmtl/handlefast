import { emailBodyText } from "./emailTranslationPolicy";

const privateOrderLink =
  /https?\\?:\/\/[^\s<>"`]+?\/orders\/[^/\s<>"`]+\/authenticate\b[^\s<>"`]*/gi;

export function containsPrivateOrderLink(text: string) {
  return text.search(privateOrderLink) !== -1;
}

export function redactPrivateOrderLinks(text: string) {
  return text.replace(privateOrderLink, "[lien privé retiré]");
}

export function reportedTrackingNumber(message: { text?: string; html?: string }) {
  const body = emailBodyText(message.text, message.html)
    .slice(0, 6000)
    .split(
      /^\s*(?:>|-{2,}\s*(?:original message|forwarded message|message d’origine|message transféré)\b)/im,
    )[0];
  const numbers = new Set(
    Array.from(
      body.matchAll(
        /(?:num[ée]ro\s+de\s+suivi|tracking\s+(?:number|no\.?)|(?:n[úu]mero|c[óo]digo)\s+de\s+seguimiento|sendungsnummer|trackingnummer)\b(?:\s+(?:est|is|es|ist|lautet)\b)?\s*[:#-]?\s*([a-z0-9][a-z0-9-]{5,127})(?![a-z0-9-])/giu,
      ),
      ([, number]) => number.toUpperCase(),
    ).filter((number) => /\d/.test(number)),
  );
  return numbers.size === 1 ? [...numbers][0] : undefined;
}

export function hasDirectTrackingLink(text: string) {
  return /(?:^|[^a-z0-9-])(?:[a-z0-9-]+\.)*17track\.(?:net|com|cn)\b/i.test(text);
}
