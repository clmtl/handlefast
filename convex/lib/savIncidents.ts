import type { Doc } from "../_generated/dataModel";
import { deliveryBusinessDay, deliveryDeadline } from "./deliveryPolicy";
import { corroboratedStatus, type FlowResult } from "./flowLogistics";
import type { IncidentReason, IncidentStep } from "./incidentModel";
import { copy, type SavLanguage } from "./savCopy";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

const hour = 3600000;
type Calendar = { timezone: string; holidays: string[] };
export function reminderDue(start: number, calendar: Calendar) {
  // Count 48 elapsed hours, pausing the clock on the shop's weekends and holidays.
  let at = start,
    left = 48 * hour;
  const policy = { ...calendar, calendar: "business" as const };
  while (left > 0) {
    const chunk = Math.min(left, hour - (at % hour));
    if (deliveryBusinessDay(at, policy)) left -= chunk;
    at += chunk;
  }
  while (!deliveryBusinessDay(at, policy)) at += hour - (at % hour);
  return at;
}
export function flowFingerprint(f: FlowResult) {
  return JSON.stringify([
    f.stage,
    f.trackingUnavailable,
    f.parcels.map((p) => [p.number, p.localNumber, p.status, p.lastScan, p.degraded]),
  ]);
}
export function incidentRisk(text: string) {
  return /rembours|annul|retourn|rétract|retract|renvoi|réexpédi|changement d.adresse|modifi|refund|cancel|chargeback|return to sender|replac|reembolso|devolu|cambio|reenvi|storn|entschädig|erstatt|rücksend|widerruf|umtausch|anwalt|avocat|abogado|dgccrf|consumo|denuncia|plainte|arnaque|scam|betrug|estafa|paypal|litig|fraud|mise en demeure|juridi|cassé|broken|defect|defekt|endommag|中国|fournisseur|proveedor|lieferant/i.test(
    text,
  );
}

export const incidentPhrases = {
  fr: [
    "Je comprends votre inquiétude concernant la livraison de votre commande.",
    "Le suivi peut rester inchangé plusieurs jours entre deux étapes du transport.",
    "Nous avons demandé à notre équipe logistique de vérifier la situation. Nous reviendrons vers vous dès que nous aurons de nouvelles informations.",
    "Nous vous présentons nos excuses pour le dépassement du délai annoncé.",
    "Le point affiché sur la carte peut correspondre à l’adresse de destination. Les étapes du suivi indiquent les derniers mouvements enregistrés.",
    "Jours ouvrés écoulés depuis votre achat",
    "Dernière mise à jour",
    "Le suivi indique que votre colis est disponible au retrait. Consultez les instructions du transporteur dans le suivi.",
    "Le transporteur signale une tentative de livraison infructueuse.",
    "Une vérification est déjà en cours auprès de notre équipe logistique.",
  ],
  es: [
    "Entendemos tu preocupación por la entrega de tu pedido.",
    "Pueden pasar varios días sin actualizaciones entre dos etapas del transporte.",
    "Hemos pedido a nuestro equipo de logística que revise la situación. Te informaremos en cuanto tengamos novedades.",
    "Te pedimos disculpas por haber superado el plazo anunciado.",
    "El punto del mapa puede corresponder al destino. Los eventos del seguimiento indican los últimos movimientos registrados.",
    "Días laborables transcurridos desde la compra",
    "Última actualización",
    "Tu paquete figura como disponible para recoger. Consulta las instrucciones del transportista en el seguimiento.",
    "El transportista indica que no pudo realizar la entrega.",
    "Nuestro equipo de logística ya está revisando la situación.",
  ],
  de: [
    "Wir verstehen Ihre Sorge um die Lieferung Ihrer Bestellung.",
    "Zwischen zwei Transportabschnitten können mehrere Tage ohne Aktualisierung vergehen.",
    "Wir haben unser Logistikteam um eine Prüfung gebeten. Sobald uns neue Informationen vorliegen, melden wir uns bei Ihnen.",
    "Bitte entschuldigen Sie, dass die angegebene Lieferzeit überschritten wurde.",
    "Der Punkt auf der Karte kann den Zielort darstellen. Die Sendungsereignisse zeigen die zuletzt erfassten Schritte.",
    "Werktage seit Ihrer Bestellung",
    "Letzte Aktualisierung",
    "Ihre Sendung ist laut Sendungsverfolgung abholbereit. Bitte beachten Sie dort die Hinweise des Zustellers.",
    "Der Zusteller meldet einen erfolglosen Zustellversuch.",
    "Unser Logistikteam prüft den Vorgang bereits.",
  ],
  en: [
    "We understand your concern about your delivery.",
    "Several days can pass between tracking updates.",
    "We have asked our logistics team to investigate. We will get back to you as soon as we have an update.",
    "We apologise for exceeding the stated delivery time.",
    "The map pin may show the destination. The tracking events show the most recent recorded movements.",
    "Working days since your purchase",
    "Last update",
    "Your parcel is listed as ready for collection. Please check the carrier’s instructions in the tracking details.",
    "The carrier reports an unsuccessful delivery attempt.",
    "Our logistics team is already looking into this.",
  ],
  it: [
    "Comprendiamo la sua preoccupazione per la consegna.",
    "Tra due aggiornamenti possono trascorrere alcuni giorni.",
    "Abbiamo chiesto una verifica al nostro team logistico. La aggiorneremo appena avremo novità.",
    "Ci scusiamo per aver superato i tempi di consegna indicati.",
    "Il punto sulla mappa può indicare la destinazione. Gli eventi mostrano gli ultimi movimenti registrati.",
    "Giorni lavorativi trascorsi dall’acquisto",
    "Ultimo aggiornamento",
    "Il pacco risulta disponibile per il ritiro. Consulti le istruzioni del corriere nel tracciamento.",
    "Il corriere segnala un tentativo di consegna non riuscito.",
    "Il nostro team logistico sta già verificando la situazione.",
  ],
  pt: [
    "Compreendemos a sua preocupação com a entrega.",
    "Podem decorrer vários dias entre atualizações.",
    "Pedimos à nossa equipa de logística que verifique a situação. Entraremos em contacto assim que tivermos novidades.",
    "Pedimos desculpa por termos ultrapassado o prazo indicado.",
    "O ponto no mapa pode indicar o destino. Os eventos mostram os últimos movimentos registados.",
    "Dias úteis desde a compra",
    "Última atualização",
    "A encomenda está disponível para levantamento. Consulte as instruções da transportadora no seguimento.",
    "A transportadora comunicou uma tentativa de entrega sem sucesso.",
    "A nossa equipa de logística já está a verificar a situação.",
  ],
  nl: [
    "We begrijpen uw bezorgdheid over de bezorging.",
    "Tussen twee updates kunnen enkele dagen zitten.",
    "We hebben ons logistieke team gevraagd dit te onderzoeken. Zodra we meer weten, nemen we contact met u op.",
    "Onze excuses dat de aangegeven levertijd is verstreken.",
    "De kaart kan de bestemming tonen. De tracking geeft de laatste geregistreerde stappen weer.",
    "Werkdagen sinds uw bestelling",
    "Laatste update",
    "Uw pakket ligt klaar om afgehaald te worden. Bekijk de instructies van de vervoerder in de tracking.",
    "De vervoerder meldt een mislukte bezorgpoging.",
    "Ons logistieke team onderzoekt dit al.",
  ],
} satisfies Record<SavLanguage, string[]>;

// Some carriers advance eventAt when polling even if the last physical event is unchanged.
export function lastMovement(s?: Pick<Doc<"orderShipments">, "events" | "eventAt">) {
  return s?.events?.find((e) => e.time !== null)?.time ?? s?.eventAt;
}

export function decideIncident(opts: {
  order: Doc<"shopifyOrders">;
  shipment?: Doc<"orderShipments">;
  flow: FlowResult;
  domain: string;
  calendar: Calendar;
  language: SavLanguage;
  intent: string;
  now: number;
  policy: boolean;
  reported?: string;
  allowSourcing?: boolean;
  previousScan?: number | null;
  firstName?: string;
}) {
  const { order, flow, domain, shipment: s, language, intent, calendar, now } = opts;
  if (
    !["incident", "incident_link", "incident_map", "incident_repeat", "incident_missing"].includes(
      intent,
    ) ||
    flow.ticketUnavailable ||
    flow.trackingUnavailable ||
    flow.ticket ||
    flow.checkedAt > now ||
    now - flow.checkedAt > 90000 ||
    order.cancelled ||
    order.financialStatus !== "PAID" ||
    Number(order.refunded) !== 0 ||
    order.placedAt > now ||
    order.placedAt < now - 90 * 24 * hour
  )
    return null;
  const policy = { ...calendar, calendar: "business" as const };
  const late = now > deliveryDeadline(order.placedAt, { ...policy, maxDays: 15 });
  const prep = now > deliveryDeadline(order.placedAt, { ...policy, maxDays: 3 });
  const p = flow.parcels[0];
  const movement = lastMovement(s);
  const c = copy[language],
    t = incidentPhrases[language];
  let reason: IncidentReason | undefined;
  let detail = "",
    url: string | null = null;
  if (!s) {
    if (
      (flow.stage !== "Processing" && !(opts.allowSourcing && flow.stage === "Sourcing")) ||
      order.fulfillmentStatus !== "UNFULFILLED" ||
      p ||
      opts.reported ||
      intent === "incident_missing"
    )
      return null;
    if (prep) reason = 7;
    else detail = c.prep.replace("{order}", order.name);
  } else {
    if (
      flow.stage !== "Shipped" ||
      flow.parcels.length !== 1 ||
      !p ||
      p.degraded ||
      (p.confirmLocally && (!movement || movement < order.placedAt)) ||
      !p.lastScan ||
      p.lastScan < order.placedAt ||
      p.lastScan > now ||
      s.error ||
      order.fulfillmentStatus !== "FULFILLED" ||
      p.number !== s.number ||
      (opts.reported &&
        ![p.number, p.localNumber].some((n) => n && n.toUpperCase() === opts.reported)) ||
      s.status !==
        corroboratedStatus(
          p,
          movement && s.registered && s.syncedAt && s.syncedAt >= movement && s.syncedAt <= now
            ? { number: s.number, status: s.status, time: movement }
            : undefined,
        ) ||
      !s.syncedAt ||
      (!["Delivered", "Returned"].includes(s.status) && now - s.syncedAt > 12 * hour)
    )
      return null;
    url = shipmentTrackingUrl(domain, p.number);
    if (!url) return null;
    const last = Math.max(movement ?? 0, p.lastScan);
    if (last > now) return null;
    const idle = (now - last) / (24 * hour);
    const local = !!s.milestones?.localCourier;
    if (intent === "incident_missing") {
      if (s.status !== "Delivered") return null;
      reason = 5;
    } else if (s.status === "AvailableForPickup") detail = t[7];
    else if (s.status === "DeliveryFailure") {
      detail = t[8];
      reason = 3;
    } else if (s.status === "Exception") reason = 3;
    else if (s.status === "InfoReceived") {
      if (late || idle > 7) reason = 8;
      else detail = c.label;
    } else if (s.status === "InTransit" || s.status === "OutForDelivery") {
      if (late || idle > 7 || (local && now > deliveryDeadline(last, { ...policy, maxDays: 3 })))
        reason = 3;
      else if (s.status === "OutForDelivery" && idle >= 1) return null;
      else detail = s.status === "OutForDelivery" ? c.today : local ? c.local : c.moving;
    } else return null;
    if (
      !reason &&
      s.status !== "AvailableForPickup" &&
      (intent === "incident_repeat" || opts.previousScan !== undefined) &&
      (!opts.previousScan || last <= opts.previousScan)
    ) {
      reason = s.status === "InfoReceived" ? 8 : 3;
      detail = "";
    }
    if (!reason)
      detail += `\n${t[6]} · ${new Intl.DateTimeFormat(language, { timeZone: calendar.timezone, dateStyle: "long" }).format(last)}`;
  }
  if (intent === "incident_link" && !url && !reason) return null;
  const name =
    opts.firstName && /^\p{L}[\p{L}\p{M}'’-]{0,34}$/u.test(opts.firstName)
      ? ` ${opts.firstName}`
      : "";
  const parts = [`${c.hello}${name},`, c.thanks, t[0]];
  if (late && reason !== 5) parts.push(t[3]);
  if (detail) parts.push(detail);
  if (reason) {
    if (opts.policy) parts.push(`${c.delay} ${c.where}`);
    parts.push(t[2]);
  } else if (s?.status !== "AvailableForPickup") {
    if (intent === "incident_map") parts.push(t[4]);
    if (s && s.status !== "OutForDelivery") parts.push(t[1]);
    let days = 0;
    while (days < 15 && now > deliveryDeadline(order.placedAt, { ...policy, maxDays: days + 1 }))
      days++;
    const today =
      deliveryBusinessDay(now, policy) &&
      new Intl.DateTimeFormat("en-CA", { timeZone: calendar.timezone }).format(order.placedAt) !==
        new Intl.DateTimeFormat("en-CA", { timeZone: calendar.timezone }).format(now);
    parts.push(`${c.delay} ${c.where}`, `${t[5]} · ${days + (today ? 1 : 0)}. ${c.within}`);
  }
  if (url) parts.push(`${c.track} · ${url}`);
  parts.push(c.bye);
  const step: IncidentStep = {
    input: { shopId: order.shopId, domain, gid: order.gid, name: order.name },
    fingerprint: flowFingerprint(flow),
    number: s?.number,
    status: s?.status,
    lastScan: p?.lastScan ? Math.max(movement ?? 0, p.lastScan) : undefined,
    reason,
  };
  return { step, text: parts.join("\n\n") };
}
