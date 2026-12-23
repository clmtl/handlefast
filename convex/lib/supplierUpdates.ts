import type { FlowResult } from "./flowLogistics";
import { copy, type SavLanguage } from "./savCopy";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

// Never insert supplier text, dates, instructions or third-party URLs into mail.
const templates = {
  stock: [
    "L’article commandé est en rupture de stock. Nous sommes désolés pour cette attente. Nous ne remplacerons pas l’article sans votre accord. Souhaitez-vous que nous vérifiions les alternatives disponibles ou préférez-vous demander un remboursement à notre équipe ?",
    "El artículo que pediste está agotado. Sentimos la espera. No lo cambiaremos sin tu permiso. ¿Quieres que consultemos otras opciones disponibles o prefieres solicitar el reembolso a nuestro equipo?",
    "Der bestellte Artikel ist leider nicht verfügbar. Das tut uns leid. Ohne Ihre Zustimmung versenden wir keinen Ersatz. Sollen wir nach Alternativen suchen oder möchten Sie eine Erstattung beantragen?",
    "Your item is out of stock. We’re sorry for the delay. We won’t substitute it without your consent. Would you like us to check alternatives or would you prefer to request a refund?",
    "L’articolo è esaurito. Ci scusiamo per l’attesa. Non lo sostituiremo senza il suo consenso. Preferisce valutare le alternative o richiedere un rimborso?",
    "O artigo está esgotado. Pedimos desculpa pela demora. Não faremos substituições sem autorização. Prefere conhecer as alternativas ou pedir o reembolso?",
    "Het artikel is uitverkocht. Onze excuses voor de vertraging. Zonder uw toestemming sturen we geen vervangend artikel. Wilt u alternatieven bekijken of een terugbetaling aanvragen?",
  ],
  returned: [
    "Notre entrepôt nous confirme le retour de votre colis. Nous sommes désolés pour ce contretemps. Pouvez-vous nous confirmer si l’adresse de livraison indiquée lors de votre commande est toujours correcte ?",
    "Nuestro almacén nos confirma que el paquete ha sido devuelto. Sentimos las molestias. ¿Puedes confirmarnos si la dirección de entrega de tu pedido sigue siendo correcta?",
    "Unser Lager hat die Rücksendung Ihres Pakets bestätigt. Wir bedauern die Unannehmlichkeiten. Stimmt die Lieferadresse Ihrer Bestellung noch?",
    "Our warehouse has confirmed your parcel was returned. We’re sorry for the inconvenience. Is the shipping address on your order still correct?",
    "Il magazzino ha confermato il rientro del pacco. Ci scusiamo per il disagio. L’indirizzo di consegna è ancora corretto?",
    "O armazém confirmou a devolução da encomenda. Lamentamos o transtorno. A morada de entrega continua correta?",
    "Ons magazijn bevestigt dat uw pakket is teruggekomen. Onze excuses voor het ongemak. Klopt uw afleveradres nog?",
  ],
  expedite: [
    "Notre équipe logistique va relancer le transporteur pour accélérer la livraison. Nous sommes désolés pour cette attente. Nous n’avons pas encore de date de livraison confirmée.",
    "Nuestro equipo de logística va a contactar con el transportista para agilizar la entrega. Sentimos la espera. Aún no tenemos una fecha de entrega confirmada.",
    "Unser Logistikteam wird den Versanddienstleister bitten, die Zustellung zu beschleunigen. Wir bedauern die Wartezeit. Ein Liefertermin steht noch nicht fest.",
    "Our logistics team will ask the carrier to expedite delivery. We’re sorry for the wait. There’s no confirmed delivery date yet.",
    "Il nostro team logistico solleciterà il corriere. Ci scusiamo per l’attesa. Non abbiamo ancora una data di consegna confermata.",
    "A nossa equipa de logística vai pedir ao transportador que agilize a entrega. Pedimos desculpa pela demora. Ainda não há data de entrega confirmada.",
    "Ons logistieke team zal de vervoerder vragen de bezorging te versnellen. Excuses voor de vertraging. Er is nog geen bevestigde bezorgdatum.",
  ],
  phone: [
    "Le transporteur a confirmé la mise à jour du numéro de téléphone pour la livraison.",
    "El transportista ha confirmado la actualización del teléfono de entrega.",
    "Der Versanddienstleister hat die Änderung der Telefonnummer für die Zustellung bestätigt.",
    "The carrier has confirmed the update to your delivery phone number.",
    "Il corriere ha confermato la modifica del telefono per la consegna.",
    "O transportador confirmou a alteração do telefone para a entrega.",
    "De vervoerder heeft de wijziging van het telefoonnummer voor de bezorging bevestigd.",
  ],
  shipping: [
    "Notre équipe logistique nous indique que l’envoi a été préparé. Le suivi ne confirme pas encore la prise en charge par le transporteur. Nous ne pouvons donc pas encore confirmer la date de livraison.",
    "El equipo de logística nos indica que el envío está preparado. El seguimiento aún no confirma la recogida por el transportista, por lo que todavía no podemos confirmar la fecha de entrega.",
    "Unser Logistikteam meldet die Versandvorbereitung. Die Übernahme durch den Versanddienstleister ist in der Sendungsverfolgung noch nicht bestätigt. Ein Liefertermin steht somit noch nicht fest.",
    "Our logistics team reports the parcel is prepared. Tracking does not yet confirm carrier pickup or a delivery date.",
    "Il pacco è stato preparato. Il tracciamento non conferma ancora il ritiro né la data di consegna.",
    "A encomenda foi preparada. O seguimento ainda não confirma a recolha nem a data de entrega.",
    "Het pakket is voorbereid. De vervoerder heeft de afhaling en de bezorgdatum nog niet bevestigd.",
  ],
} as const;
export type UpdateKind = keyof typeof templates | "moving";
export function supplierFact(raw: string, flow: FlowResult): UpdateKind | null {
  const s = raw
    .replace(/<\/?(?:p|span|b|br)(?:\s[^>]*)?>/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.; ]+$/, "");
  const p = flow.parcels.length === 1 ? flow.parcels[0] : null;
  if (
    flow.ticketUnavailable ||
    flow.stage === "Cancel" ||
    flow.parcels.length > 1 ||
    p?.status === "Delivered" ||
    p?.status === "D"
  )
    return null;
  if (
    /^(?:the )?(?:product|(?:this |the )?item)(?: is)? (?:currently )?out of stock(?:\. (?:Please ask client to change or we could just refund|Could you send a different color instead\?))?$/i.test(
      s,
    ) &&
    (!p || p.status === "InfoReceived")
  )
    return "stock";
  if (
    /^(?:This|The) package has been returned to our warehouse(?:; how would you like us to handle it\?)?$/i.test(
      s,
    ) &&
    p &&
    ["Exception", "Returned", "R"].includes(p.status)
  )
    return "returned";
  if (
    /^(?:The )?(?:carrier|courier) (?:has )?(?:(?:confirmed|accepted) (?:the )?(?:delivery )?phone(?: number)? (?:update|change)|confirmed (?:that )?(?:the )?(?:delivery )?phone number (?:has been|was) (?:successfully )?(?:updated|changed)|(?:successfully )?(?:updated|changed) (?:the )?(?:delivery )?phone number)$/i.test(
      s,
    )
  )
    return "phone";
  if (!p || flow.trackingUnavailable || p.degraded) return null;
  if (
    /^(?:We will urge the carrier to expedite the process|We will ask the carrier to expedite delivery)$/i.test(
      s,
    ) &&
    ["Exception", "InTransit", "InfoReceived"].includes(p.status)
  )
    return "expedite";
  if (
    /^(?:(?:the|your|this) (?:package|parcel) (?:is (?:currently )?in transit|has been shipped|was shipped yesterday)|[a-z0-9]{10,35})$/i.test(
      s,
    ) &&
    (s === p.number || s.includes(" ")) &&
    p.status === "InTransit" &&
    p.lastScan
  )
    return "moving";
  if (
    /^(?:Your package has been shipped; please keep attation to logistics updates in these two days|The order was shipped yesterday, and the logistics information will be updated within 12 hours)$/i.test(
      s,
    ) &&
    p.status === "InfoReceived"
  )
    return "shipping";
  return null;
}
export function updateText(kind: string, language: SavLanguage, domain: string, number?: string) {
  const i = ["fr", "es", "de", "en", "it", "pt", "nl"].indexOf(language),
    c = copy[language];
  if (i < 0 || !(kind === "moving" || Object.hasOwn(templates, kind))) return null;
  const body = kind === "moving" ? c.moving : templates[kind as keyof typeof templates][i];
  const link = number && shipmentTrackingUrl(domain, number);
  if ((kind === "moving" || kind === "shipping") && !link) return null;
  return [c.hello + ",", body, link ? c.track + "\n" + link : null, c.bye]
    .filter(Boolean)
    .join("\n\n");
}
