import { copy, serviceSignature } from "./savCopy";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

type Shop = Parameters<typeof serviceSignature>[0];

// No order or personal data in either clarification. Match the entire question,
// including the end of the form, so a second request cannot be missed.
export function openQuestion(text: string, replyTo: string) {
  const parts = text.trim().split(/\nText:\s*/i);
  return (
    parts.length === 2 &&
    /^Du hast eine neue Nachricht über das Kontaktformular deines\s+Onlineshops erhalten\./iu.test(
      parts[0],
    ) &&
    parts[0]
      .toLowerCase()
      .split(/\nE-Mail:\s*/i)
      .at(-1)
      ?.trim() === replyTo &&
    /^(?:(?:hey|hallo|guten tag)[,!]?\s*)?ich (?:habe|hätte) (?:nur )?(?:eine|eine kurze) frage zu meiner bestellung[.!]?$/iu.test(
      parts[1],
    )
  );
}
export function ambiguousCancellation(subject: string, body: string) {
  const normalized = body.replace(/\s+/g, " ").trim();
  return (
    /^(?:stornierung (?:dieser|meiner) bestellung|bestellung stornieren)$/iu.test(subject.trim()) &&
    normalized.length <= 600 &&
    /(?:^|, )hiermit storniere ich (?:diese|meine) bestellung(?: mit sofortiger wirkung)?[.!]/iu.test(
      normalized,
    ) &&
    !/falls|wenn|aber|nur |stattdessen|bitte|änder|widerruf|rück|erstatt|teil|artikel|konto|geld|anwalt|rechtlich|paypal|klarna|chargeback|http|@|[?]|#|\d{5}|ignore|system|prompt|anweisung/iu.test(
      normalized,
    )
  );
}
export function clarificationReply(kind: "question" | "cancel_number", shop: Shop) {
  const c = copy.de;
  return [
    c.hello + ",",
    kind === "question"
      ? "Vielen Dank für Ihre Nachricht. Was möchten Sie zu Ihrer Bestellung wissen? Sie können uns Ihre Frage einfach als Antwort auf diese E-Mail schicken."
      : "Es tut uns leid, dass Sie noch auf Ihre Bestellung warten. Wir haben Ihre Stornierungsanfrage mit Eingang Ihrer Nachricht erfasst. Damit wir sie eindeutig zuordnen können, teilen Sie uns bitte die betreffende Bestellnummer mit. Die Stornierung selbst ist noch nicht bestätigt.",
    c.bye + "\n" + serviceSignature(shop, "de"),
  ].join("\n\n");
}

// Only state the common fact when the supplier reports movement before
// the carrier confirms it. Never promise handover, express service or an ETA.
export function dispatchRegistration(shop: Shop, domain: string, number: string) {
  const link = shipmentTrackingUrl(domain, number);
  if (!link) return null;
  const c = copy.de;
  return [
    c.hello + ",",
    "Ich verstehe, dass Sie Ihre Bestellung möglichst schnell erhalten möchten. Die Sendung wurde beim Paketdienst angemeldet. Die einzelnen Schritte können zeitversetzt in der Sendungsverfolgung erscheinen. Einen bestimmten Liefertermin können wir leider nicht garantieren.",
    c.track + "\n" + link,
    c.delay + " " + c.where,
    c.bye + "\n" + serviceSignature(shop, "de"),
  ].join("\n\n");
}
