import type { Doc } from "../_generated/dataModel";
import type { FlowResult } from "./flowLogistics";
import { movingParcel } from "./missingEmail";
import { copy, type SavLanguage, serviceSignature } from "./savCopy";
import { incidentPhrases } from "./savIncidents";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

const request =
  /annul|rétract|retract|rembours|cancel|anular|anulación|reembols|desistimiento|storn|widerruf|erstatt|refund|withdraw|rimborso|recesso|herroep|terugbetal/i;
const exclude =
  /chargeback|paypal|klarna|dgccrf|consumo|anwalt|avocat|abogado|lawyer|litig|fraud|mise en demeure|ultimatum|nachfrist|plazo adicional|denuncia|plainte|arnaque|scam|betrug|estafa|phishing|défect|cassé|broken|defect|defekt|endommag|modifi|cambio|rücksend|umtausch|renvoi|réexpédi|supplier|china|chine|中国|fournisseur|proveedor|lieferant|ignore previous|prompt|system message|https?:\/\//i;

export function transitCandidate(category: string, body: string, subject: string, late: boolean) {
  if (!body.trim() || body.length > 1800 || exclude.test(body + " " + subject)) return false;
  if (category === "refund" || category === "cancellation") return request.test(body);
  return (
    ["order_status", "delivery_deadline", "delivery_issue", "tracking_issue"].includes(category) &&
    (request.test(body) || late)
  );
}

// An explicit present request must never be treated as a hypothetical cancellation.
export function compatibleTransit(kind: string, category: string, body: string) {
  if (kind === "request") return request.test(body) && !futureCancellation(body);
  if (category === "refund" || category === "cancellation") return false;
  if (kind === "delay") return !request.test(body);
  return kind === "conditional" && futureCancellation(body);
}

function futureCancellation(body: string) {
  const normalized = body.replace(/\s+/g, " ");
  const rest = normalized.replace(
    /\b(?:sinon|autrement|ou|o|de lo contrario|si no|en caso contrario|sonst|andernfalls|otherwise|or|altrimenti|caso contrário|anders)\s*,?\s*(?:j['’]annulerai|je demanderai (?:un|le) remboursement|cancelar[eé]|anular[eé]|pedir[eé] (?:un |el )?reembolso|storniere ich|werde ich .{0,30}stornieren|i(?: will|['’]ll) cancel|annullerò|cancelarei|annuleer ik)(?!\p{L})/iu,
    "",
  );
  return rest !== normalized && !request.test(rest);
}

export function transitScan(
  f: FlowResult,
  o: Pick<Doc<"shopifyOrders">, "placedAt">,
  s: Pick<
    Doc<"orderShipments">,
    "number" | "status" | "events" | "syncedAt" | "error" | "milestones" | "registered"
  >,
  now: number,
) {
  const scan = s.events[0]?.time;
  const hour = 3600000;
  if (
    !scan ||
    !s.syncedAt ||
    s.error ||
    s.syncedAt > now ||
    now - s.syncedAt > 12 * hour ||
    !["InTransit", "OutForDelivery"].includes(s.status) ||
    s.milestones?.delivered ||
    scan < o.placedAt ||
    scan > now ||
    now - scan > (s.status === "OutForDelivery" ? 12 : 72) * hour
  )
    return null;
  const p = f.parcels[0];
  if (
    !p ||
    f.checkedAt > now ||
    now - f.checkedAt > 60000 ||
    f.stage !== "Shipped" ||
    f.ticket ||
    f.ticketUnavailable ||
    f.trackingUnavailable ||
    f.parcels.length !== 1 ||
    p.number !== s.number
  )
    return null;
  // Flowpallet can still be subscribing to this number. Use only a fresh,
  // registered carrier event, never an ambiguous or conflicting supplier status.
  if (p.status === "SUBSCRIBING" && p.lastScan === null)
    return s.registered && now - scan <= 36 * hour ? scan : null;
  return p.status === s.status && movingParcel(f, o.placedAt, s.number, now, s) ? scan : null;
}

export const uncertain: Record<SavLanguage, string> = {
  fr: "Je ne peux pas vous garantir une date précise de livraison à ce stade.",
  es: "Por ahora no podemos garantizar una fecha concreta de entrega.",
  de: "Einen genauen Liefertermin können wir derzeit leider nicht garantieren.",
  en: "We can’t guarantee a specific delivery date at this stage.",
  it: "Al momento non possiamo garantire una data di consegna precisa.",
  nl: "Op dit moment kunnen we geen exacte leverdatum garanderen.",
  pt: "De momento, não podemos garantir uma data de entrega específica.",
};

const phrases: Record<SavLanguage, readonly [string, string, string]> = {
  fr: [
    "D’après le transporteur, votre colis est en cours d’acheminement.",
    "Nous avons bien enregistré votre demande à la date de votre message. Nous ne pouvons pas garantir l’interruption du transport. Notre équipe vous indiquera les prochaines étapes sans que vous ayez à renouveler votre demande.",
    "Si l’article ne vous convient pas à réception, vous pouvez nous écrire pour organiser un retour.",
  ],
  es: [
    "Según la última actualización del transportista, tu paquete está en camino.",
    "Hemos registrado tu solicitud desde tu primer mensaje al respecto. El envío ya está en marcha y no podemos garantizar que se pueda detener. Nuestro equipo te indicará los siguientes pasos sin que tengas que repetir la solicitud.",
    "Si el artículo no te convence cuando lo recibas, puedes escribirnos para gestionar una devolución.",
  ],
  de: [
    "Laut der letzten Meldung des Paketdienstes ist Ihr Paket unterwegs.",
    "Wir haben Ihr Anliegen mit Eingang Ihrer Nachricht erfasst. Der Versand läuft bereits und wir können nicht garantieren, dass er noch gestoppt werden kann. Unser Team informiert Sie über die nächsten Schritte. Sie müssen Ihre Anfrage nicht erneut stellen.",
    "Sollte Ihnen der Artikel nach Erhalt nicht zusagen, können Sie uns für eine Rücksendung schreiben.",
  ],
  en: [
    "The latest carrier update shows that your parcel is on its way.",
    "We recorded your request when we received your message. Your parcel is already on its way and we can’t guarantee that we can stop it. Our team will follow up with the next steps. You don’t need to repeat your request.",
    "If the item doesn’t suit you when it arrives, you can contact us to arrange a return.",
  ],
  it: [
    "Secondo l’ultimo aggiornamento del corriere, il pacco è in transito.",
    "Abbiamo registrato la richiesta alla ricezione del messaggio. Non possiamo garantire di poter fermare la spedizione. Ti indicheremo come procedere senza che tu debba ripetere la richiesta.",
    "Se alla consegna il prodotto non ti soddisfa, puoi scriverci per il reso.",
  ],
  nl: [
    "De laatste melding van de vervoerder geeft aan dat uw pakket onderweg is.",
    "Wij hebben uw verzoek bij ontvangst geregistreerd. We kunnen niet garanderen dat we de zending kunnen stoppen. Wij laten u weten wat de volgende stappen zijn. U hoeft uw verzoek niet te herhalen.",
    "Als het artikel na ontvangst niet bevalt, kunt u ons schrijven om het terug te sturen.",
  ],
  pt: [
    "A última atualização da transportadora indica que a encomenda está a caminho.",
    "Registámos o pedido quando recebemos a sua mensagem. Não podemos garantir a interrupção do envio. A nossa equipa indicará os próximos passos sem que tenha de repetir o pedido.",
    "Se o artigo não lhe agradar quando o receber, pode escrever-nos para organizar a devolução.",
  ],
};

export function transitReply(
  l: SavLanguage,
  shop: { name: string; supportSignatureName?: string },
  domain: string,
  number: string,
  scan: number,
  timezone: string,
  late: boolean,
  firm: boolean,
) {
  const link = shipmentTrackingUrl(domain, number);
  if (!link) return null;
  const c = copy[l],
    t = incidentPhrases[l],
    p = phrases[l];
  const date = new Intl.DateTimeFormat(l, { dateStyle: "long", timeZone: timezone }).format(scan);
  return [
    c.hello + ",",
    t[0],
    late ? t[3] : null,
    firm ? p[1] : null,
    p[0] + " " + t[6] + " · " + date + ".",
    c.track + "\n" + link,
    c.delay + " " + c.where,
    firm ? null : uncertain[l],
    firm ? null : p[2],
    c.bye + "\n" + serviceSignature(shop, l),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const pendingPickup: Record<SavLanguage, string> = {
  fr: "Nous avons enregistré votre demande d’annulation à la date de votre message. L’expédition a été annoncée, mais la prise en charge du colis reste à confirmer. Nous avons demandé une vérification à notre équipe logistique. Nous vous indiquerons la suite sans que vous ayez à renouveler votre demande.",
  de: "Wir haben Ihren Widerruf mit Eingang Ihrer Nachricht erfasst. Der Versand wurde angekündigt. Wir haben unser Logistikteam gebeten zu prüfen, ob das Paket bereits an den Paketdienst übergeben wurde. Wir melden uns mit den nächsten Schritten. Sie müssen Ihren Widerruf nicht erneut erklären.",
  es: "Hemos registrado tu solicitud de cancelación con la fecha de tu mensaje. El envío se ha anunciado y hemos pedido a nuestro equipo de logística que compruebe si el transportista ya ha recogido el paquete. Te indicaremos los próximos pasos sin que tengas que repetir tu solicitud.",
  en: "We recorded your cancellation request when your message arrived. A shipping label was created and we’ve asked our logistics team to check whether the carrier has collected your parcel. We’ll let you know the next steps. You don’t need to repeat your request.",
  it: "Abbiamo registrato la richiesta di annullamento alla data del messaggio. La spedizione è stata annunciata e abbiamo chiesto al nostro team logistico di verificare se il corriere ha ritirato il pacco. Ti informeremo sui prossimi passi senza che sia necessario ripetere la richiesta.",
  nl: "We hebben uw annuleringsverzoek op de datum van uw bericht geregistreerd. De zending is aangemeld en we hebben ons logistieke team gevraagd of de vervoerder het pakket al heeft opgehaald. We laten u weten wat de volgende stappen zijn. U hoeft uw verzoek niet te herhalen.",
  pt: "Registámos o pedido de cancelamento na data da sua mensagem. O envio foi anunciado e pedimos à nossa equipa de logística que verifique se a transportadora já recolheu a encomenda. Indicaremos os próximos passos sem que tenha de repetir o pedido.",
};
export function pickupInquiryReply(
  l: SavLanguage,
  shop: Parameters<typeof serviceSignature>[0],
  domain: string,
  number: string,
) {
  const link = shipmentTrackingUrl(domain, number);
  const c = copy[l];
  return link
    ? [
        c.hello + ",",
        pendingPickup[l],
        c.track + "\n" + link,
        c.bye + "\n" + serviceSignature(shop, l),
      ].join("\n\n")
    : null;
}
