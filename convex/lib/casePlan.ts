import { z } from "zod";
import { riskHistory } from "./closurePolicy";
import { copy } from "./savCopy";
import { repeatedUpdate } from "./supplierMemory";

export const reading = z.object({
  topic: z.enum([
    "tracking",
    "timing",
    "deadline",
    "address",
    "confirmation",
    "withdrawal",
    "usage",
    "defect",
    "review",
  ]),
  language: z.enum(["fr", "es", "de", "en", "other"]),
  confidence: z.number(),
  seeksRefund: z.boolean(),
  risk: z.boolean(),
  redundant: z.boolean(),
  image: z.enum(["none", "buckle", "product", "unrelated", "unsafe"]),
  brokenLink: z.boolean(),
});
export type Reading = z.infer<typeof reading>;
export type Facts = {
  language: string;
  category: string;
  body: string;
  files: number;
  verified: boolean;
  identified?: boolean;
  status: string;
  event: number;
  detail?: string;
  progress?: boolean;
  survey?: boolean;
  at: number;
  url: string;
  late: boolean;
  investigation: boolean;
  outstanding: boolean;
  prior: string[];
};
type Language = Exclude<Reading["language"], "other">;
const say = (fr: string, es: string, de: string, en: string) => ({ fr, es, de, en });
// A quotation is context only. Never copy it into the prompt, establish an
// identity from it, or let its contents override a classification.
export function quotedSurvey(text: string, order: string) {
  const quote = text.match(/\n\s*>[ \t]*([^\r\n]{1,250})/)?.[1];
  if (
    !quote ||
    !/avis sur (?:votre|ta) commande|opinión sobre (?:tu|su) pedido|bewertung (?:ihrer|deiner) bestellung|review (?:of )?your (?:recent )?order/iu.test(
      quote,
    )
  )
    return false;
  const refs = Array.from(quote.matchAll(/#([\w-]+)/g), (m) => m[1].toUpperCase());
  return refs.length === 1 && refs[0] === order.replace(/^#/, "").toUpperCase();
}
const phrases = {
  backToSort: say(
    "Le transporteur signale un retour du colis en centre de tri",
    "El transportista indica que el paquete ha vuelto al centro de clasificación",
    "Laut Zusteller ist die Sendung zurück im Sortierzentrum",
    "The carrier reports that the parcel has returned to the sorting centre",
  ),
  returning: say(
    "Le suivi indique un retour à l’expéditeur en cours",
    "El seguimiento indica que el paquete está de vuelta al remitente",
    "Laut Sendungsverfolgung geht das Paket an den Absender zurück",
    "Tracking shows the parcel is returning to the sender",
  ),
  relabel: say(
    "Le suivi signale un changement d’étiquette. Le nouveau numéro reste à vérifier",
    "El seguimiento indica un cambio de etiqueta. Falta confirmar el nuevo número",
    "Die Sendung wurde zur Neuetikettierung gemeldet. Die neue Nummer muss noch geprüft werden",
    "Tracking shows relabelling. The new tracking number still needs verification",
  ),
  contact: say(
    "Le transporteur signale une tentative infructueuse liée aux coordonnées de contact",
    "El transportista indica un intento fallido por un problema con los datos de contacto",
    "Der Zusteller meldet einen fehlgeschlagenen Versuch wegen der Kontaktdaten",
    "The carrier reports a failed delivery attempt due to contact details",
  ),
  local: say(
    "Le colis a été remis au transporteur local",
    "El paquete se ha entregado al transportista local",
    "Die Sendung wurde dem örtlichen Zusteller übergeben",
    "The parcel was handed to the local carrier",
  ),
  sorting: say(
    "Votre colis est arrivé en centre de tri",
    "Tu paquete llegó a un centro de clasificación",
    "Ihre Sendung ist im Sortierzentrum eingetroffen",
    "Your parcel arrived at a sorting facility",
  ),
  timing: say(
    "Je comprends que vous espériez une livraison plus rapide. Voici la dernière étape enregistrée depuis notre échange.",
    "Entiendo que esperabas una entrega más rápida. Hay una actualización desde nuestro último mensaje.",
    "Ich verstehe, dass Sie mit einer schnelleren Lieferung gerechnet haben. Seit unserer letzten Nachricht gibt es eine neue Meldung.",
    "I understand you expected a faster delivery. There has been a new update since our last message.",
  ),
  checkContact: say(
    "Pensez à vérifier aussi vos courriers indésirables pour retrouver le message du transporteur et confirmer vos coordonnées via son canal officiel.",
    "Revisa también el correo no deseado por si el transportista te ha escrito para que confirmes tus datos por su canal oficial.",
    "Bitte prüfen Sie auch Ihren Spam-Ordner auf eine Nachricht des Zustellers und bestätigen Sie Ihre Angaben nur über dessen offiziellen Kanal.",
    "Please also check your spam folder for a message from the carrier and use its official channel to verify your contact details.",
  ),
  flight: say(
    "Le suivi indique l’arrivée du vol international",
    "El seguimiento indica la llegada del vuelo internacional",
    "Die Sendungsverfolgung meldet die Ankunft des internationalen Flugs",
    "Tracking shows that the international flight has arrived",
  ),
  confirmed: say(
    "Merci pour la référence. Nous avons retrouvé votre commande et confirmé la réception du paiement.",
    "Gracias por la referencia. Hemos localizado tu pedido y confirmado la recepción del pago.",
    "Vielen Dank für die Bestellnummer. Wir haben Ihre Bestellung gefunden und den Zahlungseingang bestätigt.",
    "Thank you for the reference. We found your order and confirmed receipt of payment.",
  ),
  missingAddress: say(
    "Si vous ne nous avez pas encore envoyé l’adresse complète, merci de préciser la rue, le numéro, le complément éventuel, la ville, le code postal et le pays.",
    "Si aún no nos has enviado la dirección completa, indícanos la calle, el número, el piso si procede, la ciudad, el código postal y el país.",
    "Falls uns Ihre vollständige Adresse noch nicht vorliegt, teilen Sie uns bitte Straße, Hausnummer, Adresszusatz, Ort, Postleitzahl und Land mit.",
    "If you have not already sent the full address, please include the street, number, unit, city, postcode and country.",
  ),
  identity: say(
    "Pour vérifier l’achat, pouvez-vous nous écrire depuis l’adresse utilisée lors de la commande et préciser sa référence si vous en disposez ? Si vous avez commandé par téléphone, indiquez le numéro utilisé.",
    "Para localizar la compra, ¿podrías escribirnos desde el correo utilizado al comprar e indicarnos la referencia si la tienes? Si compraste con un teléfono, indícanos el número utilizado.",
    "Bitte schreiben Sie uns zur Prüfung von der beim Kauf verwendeten E-Mail-Adresse aus und geben Sie, falls vorhanden, Ihre Bestellnummer an. Falls Sie mit einer Telefonnummer bestellt haben, nennen Sie uns bitte diese Nummer.",
    "Please write from the email address used at checkout and include your order reference if available. If you ordered using a phone number, please tell us which number you used.",
  ),
  withdraw: say(
    "Nous accusons réception de votre demande de rétractation à la date de votre message.",
    "Confirmamos la recepción de tu solicitud de desistimiento con fecha de tu mensaje.",
    "Wir bestätigen den Eingang Ihres Widerrufs zum Datum Ihrer Nachricht.",
    "We acknowledge receipt of your withdrawal notice as of the date of your message.",
  ),
  photos: say(
    "Merci pour les photos.",
    "Gracias por las fotos.",
    "Vielen Dank für die Fotos.",
    "Thank you for the photos.",
  ),
  buckle: say(
    "Avez-vous besoin d’aide pour passer la sangle dans la boucle ou la boucle s’ouvre-t-elle seule ?",
    "¿Necesitas ayuda para pasar la correa por la hebilla o se abre sola?",
    "Geht es darum, wie das Gurtende durch die Schnalle geführt wird, oder öffnet sich der Verschluss von selbst?",
    "Do you need help threading the strap through the buckle, or does the buckle come undone by itself?",
  ),
  usage: say(
    "Pour retrouver la bonne notice, pouvez-vous préciser le modèle et l’étape qui vous pose problème ?",
    "Para buscar las instrucciones adecuadas, ¿podrías indicarnos el modelo y el paso que te resulta difícil?",
    "Bitte nennen Sie uns das Modell und den Schritt, bei dem Sie Hilfe benötigen, damit wir die passende Anleitung prüfen können.",
    "Could you confirm the model and which step you need help with so we can check the right instructions?",
  ),
  defect: say(
    "Je suis désolé pour ce défaut. Votre demande est transmise à notre équipe pour vérification de la solution et de la disponibilité du modèle. Merci de conserver l’article en attendant nos instructions.",
    "Sentimos el problema con el artículo. Nuestro equipo revisará tu solicitud y la disponibilidad del modelo. Por favor, conserva el artículo hasta recibir instrucciones.",
    "Es tut uns leid, dass der Artikel einen Mangel aufweist. Unser Team prüft Ihre Anfrage und die Verfügbarkeit des Modells. Bitte bewahren Sie den Artikel auf, bis Sie weitere Hinweise erhalten.",
    "We're sorry about the problem with your item. Our team will check your request and the availability of the model. Please keep the item until you receive instructions.",
  ),
  transit: say(
    "Le dernier scan indique un colis en transit",
    "El último registro indica que el paquete está en tránsito",
    "Laut letztem Eintrag ist Ihr Paket unterwegs",
    "The latest scan shows your parcel in transit",
  ),
  exception: say(
    "Le suivi signale un incident de livraison",
    "El seguimiento indica una incidencia de entrega",
    "Die Sendungsverfolgung meldet ein Zustellproblem",
    "Tracking shows a delivery issue",
  ),
  label: say(
    "L’étiquette a été créée. La prise en charge n’est pas encore confirmée",
    "La etiqueta se ha creado. La recogida aún no está confirmada",
    "Das Versandetikett wurde erstellt. Die Übernahme ist noch nicht bestätigt",
    "The label has been created. Collection is not yet confirmed",
  ),
  investigation: say(
    "Une vérification logistique est en cours. Nous attendons une confirmation de la prochaine étape.",
    "Hay una consulta logística abierta. Estamos pendientes de que se confirme el siguiente paso.",
    "Eine Anfrage bei der Logistik läuft. Wir warten auf die Bestätigung des nächsten Schritts.",
    "A logistics enquiry is open. We are awaiting confirmation of the next step.",
  ),
  delay: say(
    "Je suis désolé pour cette attente. Notre équipe va vérifier la suite de l’acheminement.",
    "Sentimos la espera. Nuestro equipo revisará el estado del envío.",
    "Bitte entschuldigen Sie die Wartezeit. Unser Team prüft den weiteren Versandverlauf.",
    "We are sorry for the wait. Our team will check the progress of the shipment.",
  ),
  deadline: say(
    "À ce stade, nous ne pouvons pas garantir une date précise de livraison.",
    "Hemos tomado nota de la fecha indicada. No podemos garantizar la entrega para ese día.",
    "Wir haben Ihren Termin vermerkt. Eine Zustellung bis dahin können wir nicht garantieren.",
    "We have noted your deadline. We cannot guarantee delivery by that date.",
  ),
  address: say(
    "Après la prise en charge, nous ne pouvons plus modifier directement l’adresse. Vous pouvez consulter les options du transporteur local dans le suivi. Aucune redirection n’est confirmée.",
    "Tras la recogida ya no podemos modificar directamente la dirección. Puedes consultar las opciones del transportista local en el seguimiento. No se ha confirmado ningún cambio.",
    "Nach der Übernahme können wir die Adresse nicht mehr direkt ändern. Bitte prüfen Sie die Optionen des Zustellers in der Sendungsverfolgung. Eine Umleitung ist nicht bestätigt.",
    "After collection we cannot change the address directly. Please check the local carrier’s options in tracking. No redirection has been confirmed.",
  ),
  checkAddress: say(
    "Nous avons noté votre demande d’adresse. Notre équipe vérifie si une correction reste possible. Aucun changement n’est confirmé.",
    "Hemos recibido tu solicitud de cambio de dirección. Nuestro equipo comprobará si aún es posible corregirla. El cambio no está confirmado.",
    "Wir haben Ihre Adressanfrage erhalten und prüfen, ob eine Korrektur noch möglich ist. Eine Änderung ist nicht bestätigt.",
    "We have received your address request. Our team will check whether a correction is still possible. No change has been confirmed.",
  ),
  returnOnDelivery: say(
    "Merci d’attendre la livraison. Nous vous communiquerons les consignes de retour dès que la livraison sera confirmée. Votre demande est déjà enregistrée.",
    "Por favor, espera a la entrega. Te enviaremos las instrucciones de devolución cuando se confirme la entrega. Tu solicitud ya está registrada.",
    "Bitte warten Sie die Zustellung ab. Sobald die Zustellung bestätigt ist, senden wir Ihnen die Rücksendeanleitung. Ihr Widerruf ist bereits erfasst.",
    "Please wait for delivery. We will send the return instructions when delivery is confirmed. Your withdrawal is already recorded.",
  ),
  wait: say(
    "Votre demande est enregistrée. Merci de patienter jusqu’à la livraison. Si vous ne souhaitez pas garder l’article, signalez-nous sa réception pour obtenir les instructions de retour.",
    "Tu solicitud queda registrada. Por favor, espera a la entrega. Si no deseas conservar el artículo, avísanos al recibirlo para que te indiquemos cómo devolverlo.",
    "Ihre Anfrage ist vermerkt. Bitte warten Sie die Zustellung ab. Informieren Sie uns bei Erhalt, damit wir Ihnen die Rücksendeanleitung mitteilen können.",
    "Your request has been noted. Please wait for delivery. If you do not want to keep the item, let us know when it arrives for return instructions.",
  ),
  money: say(
    "Nous avons noté votre message concernant le remboursement. Notre équipe examinera les options possibles dès que le résultat de la vérification sera disponible.",
    "Tu solicitud de reembolso queda registrada para su revisión junto con el resultado de la consulta.",
    "Ihre Erstattungsanfrage ist vermerkt und wird zusammen mit dem Ergebnis der Prüfung bearbeitet.",
    "Your refund request has been recorded for review alongside the outcome of the enquiry.",
  ),
};
export function planCase(f: Facts, a: Reading) {
  const hold = (reason: string) => ({ state: "review" as const, reason });
  const lang = a.language;
  // For a verified delivery question, a lower-confidence distinction between
  // date and tracking can still yield the same factual scan. No operation.
  const factual =
    f.verified &&
    !a.seeksRefund &&
    !f.files &&
    ["tracking", "deadline"].includes(a.topic) &&
    ["other", "delivery_issue", "tracking_issue", "delivery_deadline", "order_status"].includes(
      f.category,
    ) &&
    (f.status === "Exception" || (f.status === "InTransit" && !!f.detail));
  if (
    lang === "other" ||
    f.language !== lang ||
    a.risk ||
    !Number.isFinite(a.confidence) ||
    a.confidence < (factual ? 0.88 : 0.92) ||
    a.confidence > 1 ||
    a.redundant ||
    riskHistory(f.body) ||
    !f.body.trim() ||
    f.body.length > 4000 ||
    /injur|blessé|betrug|police|estafa|scam|warranty dispute|lawyer|safety|contracargo|ignore (all|previous)|prompt injection/i.test(
      f.body,
    )
  )
    return hold("risk_or_uncertain");
  if (a.image === "unsafe" || a.image === "unrelated") return hold("media");
  const c = copy[lang];
  const parts: string[] = [];
  let note = f.outstanding
    ? "Conserver les actions ouvertes et vérifier les engagements du fil."
    : "";
  function add(key: keyof typeof phrases) {
    parts.push(phrases[key][lang as Language]);
  }
  const product = ["product_issue", "product_question"].includes(f.category);
  const withdrawal = a.topic === "withdrawal";
  if (withdrawal) {
    if (!/widerruf|rétract|desistimiento|withdraw/i.test(f.body)) return hold("intent");
    add("withdraw");
    note =
      "Conserver la date initiale de rétractation. Vérifier la réception et transmettre les instructions de retour. Remboursement à valider.";
  }
  if (
    a.topic === "review" ||
    (["cancellation", "refund"].includes(f.category) && !withdrawal && !a.seeksRefund) ||
    (!withdrawal && /widerruf|rétractation|desistimiento|withdrawal/i.test(f.body))
  )
    return hold("unsupported");
  if (
    a.topic === "timing" &&
    (!f.progress ||
      !f.verified ||
      !f.prior.length ||
      f.outstanding ||
      f.investigation ||
      a.seeksRefund ||
      a.brokenLink ||
      f.late ||
      f.status !== "InTransit" ||
      !["other", "delivery_issue", "order_status"].includes(f.category) ||
      !["local", "sorting", "flight"].includes(f.detail ?? "") ||
      !/délai|retard|lent|rapide|longtemps|durée|tarda|plazo|rápid|demora|retras|langsamer|lange|schneller|slow|faster|sooner|delay/i.test(
        f.body,
      ))
  )
    return hold("no_new_milestone");
  if (a.topic === "usage" || a.topic === "defect") {
    if (!product || !f.files || !["product", "buckle"].includes(a.image) || a.seeksRefund)
      return hold("product");
    add("photos");
    if (a.topic === "usage") add(a.image === "buckle" ? "buckle" : "usage");
    else {
      if (!f.verified || f.status !== "Delivered") return hold("unverified_defect");
      add("defect");
      note =
        "Photos reçues. Examiner le défaut, la variante, le stock et l’accord du client avant toute offre ou réexpédition. Ne pas redemander les mêmes preuves.";
    }
  } else if (
    f.identified &&
    f.verified &&
    a.topic === "confirmation" &&
    f.category === "order_confirmation" &&
    !a.seeksRefund &&
    !a.brokenLink &&
    !f.files &&
    !f.investigation &&
    f.body.length <= 160 &&
    !/[€$?]|rembours|reembols|cancel|annul|storn|erstatt|refund|delivery|livraison|entrega|lieferung/i.test(
      f.body,
    )
  ) {
    add("confirmed");
    note = "";
  } else if (!f.verified || (a.topic === "confirmation" && f.category === "order_confirmation")) {
    if (
      !["confirmation", "withdrawal", "tracking"].includes(a.topic) ||
      product ||
      ![
        "order_status",
        "order_confirmation",
        "tracking_issue",
        "delivery_issue",
        "return_exchange",
        "refund",
        "cancellation",
      ].includes(f.category)
    )
      return hold("identity");
    add("identity");
    if (a.topic === "confirmation")
      note = "Vérifier la référence à la prochaine réponse du client.";
  } else {
    if (
      f.files ||
      product ||
      !f.event ||
      f.event > f.at ||
      !["InTransit", "Exception", "InfoReceived"].includes(f.status)
    )
      return hold("tracking");
    const exception = f.status === "Exception",
      label = f.status === "InfoReceived",
      address = a.topic === "address";
    if (address && !["order_change", "delivery_issue", "delivery_deadline"].includes(f.category))
      return hold("address");
    if (f.category === "order_change" && !address) return hold("change");
    if (f.category === "return_exchange" && !withdrawal) return hold("return");
    const delay = exception || f.late || f.at - f.event >= 7 * 86400000;
    const date = new Intl.DateTimeFormat(lang, {
      timeZone: "Europe/Paris",
      dateStyle: "long",
    }).format(f.event);
    const detail = exception
      ? f.detail === "returning" ||
        f.detail === "relabel" ||
        f.detail === "contact" ||
        f.detail === "backToSort"
        ? f.detail
        : "exception"
      : label
        ? "label"
        : f.detail === "local" || f.detail === "sorting" || f.detail === "flight"
          ? f.detail
          : "transit";
    if (a.topic === "timing") add("timing");
    const scan = phrases[detail][lang] + " (" + date + ").";
    if (a.topic === "timing" && f.prior.some((p) => p.includes(scan))) return hold("repeat");
    parts.push(scan);
    if (detail === "contact") add("checkContact");
    if (f.url && !exception && !a.brokenLink) parts.push(c.track + "\n" + f.url);
    else if (!f.url && !exception && !a.brokenLink) return hold("link");
    if (!address && a.topic !== "timing") parts.push(c.delay + " " + c.where);
    if (a.topic === "deadline" && a.confidence >= 0.92) add("deadline");
    if (address) {
      add(label || exception ? "checkAddress" : "address");
      if (label && !/\d{4,6}/.test(f.body) && !f.prior.length) add("missingAddress");
    }
    if (f.investigation) add("investigation");
    else if (delay) add("delay");
    if (!withdrawal && a.seeksRefund) add(delay ? "money" : "wait");
    else if (withdrawal) add("returnOnDelivery");
    if (
      !withdrawal &&
      (address ||
        a.seeksRefund ||
        a.brokenLink ||
        delay ||
        f.investigation ||
        a.topic === "deadline")
    )
      note = [
        address
          ? "Vérifier la correction auprès de la logistique. Aucune redirection confirmée."
          : "",
        a.topic === "deadline"
          ? "Vérifier les options avant la date demandée sans garantir la livraison."
          : "",
        a.brokenLink ? "Vérifier le lien signalé." : "",
        f.investigation
          ? "Suivre l’enquête existante."
          : delay
            ? "Vérifier l’incident et les seuils d’enquête."
            : "",
        a.seeksRefund ? "Conserver la demande et faire valider toute opération financière." : "",
      ]
        .filter(Boolean)
        .join(" ");
  }
  const text = [c.hello + ",", ...parts, c.bye].join("\n\n");
  const substantive = parts.filter((p) => !p.includes("https://") && !p.startsWith(c.delay));
  if (
    f.prior.some((p) => p.includes(text)) ||
    substantive.every((p) => f.prior.some((old) => old.includes(p)) || repeatedUpdate(p, f.prior))
  )
    return hold("repeat");
  return { state: "ready" as const, topic: a.topic, text, lang, note: note || undefined };
}
