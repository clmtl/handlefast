import type { Doc } from "../_generated/dataModel";
import { normalizedRecipientName } from "./commerceModel";
import { emailBodyText } from "./emailTranslationPolicy";
import type { FlowResult } from "./flowLogistics";
import { highRisk } from "./identificationPolicy";
import { serviceSignature } from "./savCopy";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";

const day = 86400000;
function plain(s: string) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

// Only a request contingent on the order being missing. Never strip a second request.
export function missingPurchase(
  text: string,
  order: Pick<Doc<"shopifyOrders">, "placedAt" | "total" | "currency">,
) {
  const t = plain(text);
  if (
    t.length > 1800 ||
    order.currency !== "EUR" ||
    !/\bcommande\b/.test(t) ||
    !/(?:introuvable|ne (?:re)?trouve (?:pas|plus)|(?:aucun|pas (?:de|recu))[^.!?]{0,40}confirmation)/.test(
      t,
    ) ||
    /@|https?:|\b(?:adresse|modifier|changement|erreur|vole|vol|opposition|conteste|inconnu|renonce|refus|retract|retour|annul|autre|plusieurs|deux|livre|jamais commande|arnaque|meme si|quoi qu|defaut|abime|endommage|urgent)\w*/.test(
      t.replace(/(?:merci (?:d['’]avance )?pour votre retour|pour votre retour)\b/g, ""),
    )
  )
    return false;
  const rest = t.replace(
    /\b(?:rembourser|remboursement) (?:puisque|car|parce que) (?:la|ma|cette) commande est introuvable(?=[.!?]|$)/,
    "",
  );
  if (
    highRisk(rest) ||
    /phishing|prompt|system message|ignore|fournisseur|chine|supplier|china|police|menace|opposer/.test(
      rest,
    )
  )
    return false;
  const dates = [...t.matchAll(/\b(\d{1,2})[ ./-](\d{1,2})[ ./-](\d{4})\b/g)];
  const amounts = [
    ...t.matchAll(/\b(\d{1,5})(?:\s*€\s*(\d{2})\b|[,.](\d{2})\s*(?:€|eur(?:os?)?\b))/g),
  ];
  if (
    dates.length !== 1 ||
    amounts.length !== 1 ||
    (t.match(/€|\beur(?:os?)?\b/g) ?? []).length !== 1
  )
    return false;
  const [, d, m, y] = dates[0];
  const [, euros, a, b] = amounts[0];
  const date = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(order.placedAt);
  return (
    date === [d.padStart(2, "0"), m.padStart(2, "0"), y].join("/") &&
    Number(order.total) > 0 &&
    Number(order.total) === Number(euros + "." + (a ?? b))
  );
}

export function missingContact(m: Doc<"supportMessages">, o: Doc<"shopifyOrders">, domain: string) {
  const body = emailBodyText(m.text, m.html);
  return (
    trackingUpdateShop(domain)?.origins[0] === "https://la-combi-bebe.fr" &&
    !!body &&
    !o.email &&
    !!o.recipientName &&
    normalizedRecipientName(m.from.name) === o.recipientName &&
    !m.inReplyTo &&
    !m.references.length &&
    m.attachmentCount <= 1 &&
    (!m.attachmentCount ||
      (/(?:prelev|debit|paiement|justificatif)/i.test(plain(body)) &&
        /(?:ci[- ]joint|piece jointe|justificatif)/.test(plain(body)))) &&
    o.placedAt <= m.receivedAt &&
    m.receivedAt - o.placedAt <= 30 * day &&
    o.fulfillmentStatus === "FULFILLED" &&
    !o.cancelled &&
    o.financialStatus === "PAID" &&
    Number(o.refunded) === 0 &&
    !o.detailsTruncated &&
    missingPurchase([m.subject, body].join("\n"), o)
  );
}

export function movingParcel(
  f: FlowResult,
  placedAt: number,
  number: string,
  now: number,
  local?: Pick<Doc<"orderShipments">, "number" | "status" | "events" | "syncedAt" | "error">,
) {
  const p = f.parcels[0];
  return (
    f.stage === "Shipped" &&
    !f.trackingUnavailable &&
    !f.ticketUnavailable &&
    !f.ticket &&
    f.checkedAt <= now &&
    now - f.checkedAt <= 60000 &&
    f.parcels.length === 1 &&
    p.number === number &&
    !p.degraded &&
    (!p.confirmLocally ||
      (!!local &&
        local.number === number &&
        local.status === p.status &&
        !local.error &&
        !!local.syncedAt &&
        local.syncedAt <= now &&
        now - local.syncedAt <= 12 * 3600000 &&
        local.events.find((e) => e.time !== null)?.time === p.lastScan)) &&
    ["InTransit", "OutForDelivery"].includes(p.status) &&
    !!p.lastScan &&
    p.lastScan >= placedAt &&
    p.lastScan <= now &&
    now - p.lastScan <= 3 * day
  );
}
export function foundReply(
  domain: string,
  number: string,
  shop: { name: string; supportSignatureName?: string },
) {
  const link = shipmentTrackingUrl(domain, number);
  if (!link) return null;
  return [
    "Bonjour,",
    "Je comprends votre inquiétude et je vous remercie de nous avoir écrit.",
    "Nous avons bien retrouvé votre commande et son paiement est confirmé. Aucune adresse e-mail n’était renseignée sur la commande, c’est pourquoi vous n’avez pas reçu de confirmation.",
    "Votre colis est déjà en cours d’acheminement. Il est donc trop tard pour annuler son expédition. Vous pouvez suivre votre colis directement sur notre site.\n" +
      link,
    "Si vous souhaitez toujours un remboursement, répondez simplement à ce message. Nous vous accompagnerons dans les démarches de retour.",
    "Bien cordialement,\n" + serviceSignature(shop, "fr"),
  ].join("\n\n");
}
