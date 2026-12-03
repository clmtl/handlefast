import { emailBodyText } from "./emailTranslationPolicy";
import { supportedEmailLanguage } from "./shopLanguage";

export const deliveryTimeframe = {
  preparationAndDispatch: "1–3",
  transit: "7–12",
  total: "8–15",
  unit: "business days",
} as const;

const { preparationAndDispatch, transit, total } = deliveryTimeframe;
const timeframeCopy = {
  fr: `Le délai annoncé est de ${total} jours ouvrés au total : ${preparationAndDispatch} pour la préparation et l’expédition, puis ${transit} pour la livraison.`,
  en: `Our stated delivery timeframe is ${total} business days in total: ${preparationAndDispatch} to prepare and dispatch your order, then ${transit} for delivery.`,
  es: `El plazo de entrega anunciado es de ${total} días laborables en total: ${preparationAndDispatch} para preparar y enviar el pedido y, después, ${transit} para la entrega.`,
  de: `Die angegebene Lieferzeit beträgt insgesamt ${total} Arbeitstage: ${preparationAndDispatch} für die Vorbereitung und den Versand, danach ${transit} für die Zustellung.`,
};

export function deliveryTimeframeCopy(locale: string) {
  const language = supportedEmailLanguage(locale);
  return language ? timeframeCopy[language] : "";
}

export function preparingDeliveryReply(locale: string, orderName: string) {
  const language = supportedEmailLanguage(locale);
  if (!language) return null;
  const order = orderName.replace(/[\r\n]/g, " ").trim();
  const copy = {
    fr: {
      confirmation: `Bonjour,\n\nVotre commande ${order} a bien été reçue et est en préparation.`,
      tracking:
        "Dès que votre commande sera expédiée, vous recevrez un e-mail avec votre numéro de suivi.",
    },
    en: {
      confirmation: `Hello,\n\nWe’ve received your order ${order} and are preparing it for shipment.`,
      tracking: "As soon as your order ships, you’ll receive an email with your tracking number.",
    },
    es: {
      confirmation: `Hola:\n\nHemos recibido tu pedido ${order} y lo estamos preparando.`,
      tracking:
        "En cuanto enviemos tu pedido, recibirás un correo electrónico con el número de seguimiento.",
    },
    de: {
      confirmation: `Guten Tag,\n\nIhre Bestellung ${order} ist bei uns eingegangen und wird für den Versand vorbereitet.`,
      tracking:
        "Sobald Ihre Bestellung verschickt wird, erhalten Sie eine E-Mail mit Ihrer Sendungsnummer.",
    },
  }[language];
  return [copy.confirmation, deliveryTimeframeCopy(locale), copy.tracking].join("\n\n");
}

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

export function carrierTrackingUrl(number: string) {
  return `https://t.17track.net/en#nums=${encodeURIComponent(number)}`;
}
