import type { Doc } from "../_generated/dataModel";
import { normalizedRecipientName } from "./commerceModel";
import { emailBodyText } from "./emailTranslationPolicy";
import type { FlowResult } from "./flowLogistics";
import { highRisk } from "./identificationPolicy";
import { copy, serviceSignature } from "./savCopy";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";

const day = 86400000;
function plain(s: string) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

const missingIntent = {
  fr: /\bcommande\b.{0,150}(?:introuvable|ne (?:re)?trouve (?:pas|plus)|(?:aucun|pas (?:de|recu))[^.!?]{0,40}confirmation)|(?:ne (?:re)?trouve (?:pas|plus)|pas recu (?:de |la )?confirmation)[^.!?]{0,60}commande/,
  es: /\bpedido\b.{0,150}(?:no (?:aparece|lo encuentro|he recibido (?:la )?confirmacion)|sin confirmacion|no encontrado)|(?:no (?:encuentro|aparece|recibi|he recibido)|sin confirmacion)[^.!?]{0,65}pedido/,
  de: /bestellung.{0,150}(?:nicht (?:mehr )?(?:finden|auffindbar|gefunden|angezeigt)|keine? (?:bestell)?bestatigung)|(?:keine|ohne|fehlende|nicht erhaltene) bestellbestatigung|finde.{0,35}bestellung nicht/,
  en: /order.{0,140}(?:not found|missing|no confirmation|can.t find|cannot find)|(?:can.t find|cannot find|no|missing|never received|didn.t receive).{0,35}order (?:confirmation|from|on)|(?:cannot|can.t) find my order/,
};
export function missingLanguage(text: string) {
  const t = plain(text);
  const langs = (Object.keys(missingIntent) as Array<keyof typeof missingIntent>).filter((l) =>
    missingIntent[l].test(t),
  );
  return langs.length === 1 ? langs[0] : null;
}

// A conditional refund request must be solely due to the missing purchase.
export function missingPurchase(
  text: string,
  order: Pick<Doc<"shopifyOrders">, "placedAt" | "total" | "currency">,
) {
  const t = plain(text);
  if (t.length > 1800 || order.currency !== "EUR" || !missingLanguage(t)) return false;
  const rest = t
    .replace(
      /\b(?:(?:rembourser|remboursement) (?:puisque|car|parce que) (?:la|ma|cette) commande est introuvable|(?:reembolso|reembolsen|devuelvan el dinero) (?:ya que|porque) (?:el|mi) pedido no (?:aparece|se encuentra)|(?:ruckerstattung|erstattung),? (?:weil|da) (?:meine|die) bestellung nicht auffindbar ist|refund (?:me )?(?:since|because) (?:my|the) order (?:is missing|cannot be found))(?=[.!?]|$)/,
      "",
    )
    .replace(/pour votre retour\b/g, "");
  if (
    highRisk(rest) ||
    /@|https?:|phishing|prompt|system message|ignore|fournisseur|chine|supplier|china|police|menace|opposer|\b(?:adresse|modifier|changement|erreur|vole|vol|opposition|conteste|inconnu|renonce|refus|retract|retour|annul|autre|plusieurs|deux|livre|jamais commande|arnaque|meme si|quoi qu|defaut|abime|endommage|urgent|direccion|cambiar|modificar|anular|anulacion|equivoc|dos veces|estafa|reclamacion|devolver|widerruf|betrug|andern|anderung|rueckgabe|ruckgabe|falsch|zuruck|erstatt|address|change|return|wrong|scam|charged twice|not my order)\w*/.test(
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
    !!trackingUpdateShop(domain) &&
    !!body &&
    !o.email &&
    !!o.recipientName &&
    normalizedRecipientName(m.from.name) === o.recipientName &&
    !m.inReplyTo &&
    !m.references.length &&
    m.attachmentCount <= 1 &&
    (!m.attachmentCount ||
      (/(?:prelev|debit|paiement|justificatif|cobrad|cargo|pago|justificante|abgebucht|zahlung|beleg|payment|charged|receipt)/i.test(
        plain(body),
      ) &&
        /(?:ci[- ]joint|piece jointe|justificatif|adjunt|justificante|anbei|anhang|beigefugt|attach)/.test(
          plain(body),
        ))) &&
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
const confirmation = {
  fr: [
    "Nous avons bien retrouvé votre commande et son paiement est confirmé. Aucune adresse e-mail ne figurait sur la commande, ce qui explique pourquoi vous n’avez pas reçu de confirmation.",
    "Le colis est déjà en cours d’acheminement. Nous ne pouvons donc plus interrompre son expédition.",
    "Si vous souhaitez toujours un remboursement, répondez simplement à ce message. Nous vous accompagnerons dans les démarches de retour.",
  ],
  es: [
    "Hemos localizado tu pedido y el pago está confirmado. No constaba ningún correo electrónico en el pedido, por eso no recibiste la confirmación.",
    "Tu paquete ya está en camino y ya no podemos detener el envío.",
    "Si sigues queriendo un reembolso, responde a este mensaje y te ayudaremos con la devolución.",
  ],
  de: [
    "Wir haben Ihre Bestellung gefunden und können den Zahlungseingang bestätigen. Da bei der Bestellung keine E-Mail-Adresse hinterlegt war, haben Sie keine Bestätigung erhalten.",
    "Ihr Paket ist bereits unterwegs. Deshalb können wir den Versand nicht mehr stoppen.",
    "Falls Sie weiterhin eine Erstattung wünschen, antworten Sie bitte auf diese Nachricht. Wir helfen Ihnen gerne bei der Rücksendung.",
  ],
  en: [
    "We’ve located your order and confirmed your payment. There was no email address on the order, which explains why you didn’t receive a confirmation.",
    "Your parcel is already on its way, so we can no longer stop the shipment.",
    "If you still want a refund, reply to this message and we’ll help you with the return.",
  ],
};
export function foundReply(
  domain: string,
  number: string,
  shop: { name: string; supportSignatureName?: string },
  lang: keyof typeof confirmation = "fr",
  wantsRefund = true,
) {
  const link = shipmentTrackingUrl(domain, number);
  if (!link) return null;
  const c = copy[lang],
    [paid, moving, returns] = confirmation[lang];
  return [
    c.hello + ",",
    c.thanks,
    paid,
    moving,
    c.track + "\n" + link,
    wantsRefund ? returns : null,
    c.bye + "\n" + serviceSignature(shop, lang),
  ]
    .filter(Boolean)
    .join("\n\n");
}
