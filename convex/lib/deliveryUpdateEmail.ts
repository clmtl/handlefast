import type { Infer } from "convex/values";
import type { deliveryLocale } from "./deliveryPolicy";

export function deliveryUpdateEmail(
  locale: Infer<typeof deliveryLocale>,
  orderName: string,
  shopName: string,
  midpoint: boolean,
  links: string[],
  outForDelivery: boolean,
) {
  const order = orderName.replace(/[\r\n]/g, " ").slice(0, 100);
  const shop = shopName.replace(/[\r\n]/g, " ").slice(0, 100);
  const copy = {
    fr: {
      subject: `Le suivi de votre commande ${order}`,
      greeting: "Bonjour,",
      midpoint: `Votre commande ${order} est en cours d’acheminement et se trouve encore dans le délai de livraison annoncé.`,
      final: `Votre commande ${order} est toujours en cours d’acheminement. Nous sommes désolés que la livraison prenne plus de temps que prévu.`,
      soon: "Le transporteur indique que la livraison est en cours et devrait avoir lieu prochainement.",
      follow:
        "Vous pouvez retrouver les dernières informations sur la page de suivi de notre boutique.",
      reply: "Si vous avez une question, répondez à cet email et notre équipe vous aidera.",
      closing: "À bientôt,",
    },
    es: {
      subject: `Seguimiento de tu pedido ${order}`,
      greeting: "Hola,",
      midpoint: `Tu pedido ${order} está en camino y sigue dentro del plazo de entrega previsto.`,
      final: `Tu pedido ${order} sigue en camino. Sentimos que la entrega esté tardando más de lo previsto.`,
      soon: "El transportista indica que está en reparto y que la entrega debería realizarse pronto.",
      follow:
        "Puedes consultar las últimas novedades en la página de seguimiento de nuestra tienda.",
      reply: "Si tienes alguna pregunta, responde a este correo y te ayudaremos.",
      closing: "Un saludo,",
    },
    de: {
      subject: `Sendungsverfolgung zu Ihrer Bestellung ${order}`,
      greeting: "Guten Tag,",
      midpoint: `Ihre Bestellung ${order} ist unterwegs und befindet sich noch innerhalb der angekündigten Lieferzeit.`,
      final: `Ihre Bestellung ${order} ist weiterhin unterwegs. Es tut uns leid, dass die Zustellung länger dauert als erwartet.`,
      soon: "Der Versanddienstleister meldet, dass die Sendung in Zustellung ist und voraussichtlich bald ankommt.",
      follow: "Auf der Sendungsverfolgungsseite unseres Shops finden Sie den aktuellen Stand.",
      reply:
        "Bei Fragen können Sie direkt auf diese E-Mail antworten. Wir helfen Ihnen gerne weiter.",
      closing: "Freundliche Grüße",
    },
    en: {
      subject: `Tracking update for order ${order}`,
      greeting: "Hello,",
      midpoint: `Your order ${order} is on its way and is still within the estimated delivery timeframe.`,
      final: `Your order ${order} is still on its way. We’re sorry delivery is taking longer than expected.`,
      soon: "The carrier reports that your parcel is out for delivery and should arrive soon.",
      follow: "You can see the latest information on our store’s tracking page.",
      reply: "If you have any questions, reply to this email and our team will help.",
      closing: "Kind regards,",
    },
  }[locale];
  const update = [
    midpoint ? copy.midpoint : copy.final,
    !midpoint && outForDelivery ? copy.soon : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    subject: copy.subject,
    text: [
      copy.greeting,
      update,
      `${copy.follow}\n${links.join("\n")}`,
      copy.reply,
      `${copy.closing}\n${shop}`,
    ].join("\n\n"),
  };
}
