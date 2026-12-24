const messages = {
  en: "Hello,\n\nYou can place an order directly on our website. Select the item and the available option you want, add it to your basket and enter your delivery address at checkout. You can review the total and delivery options before paying.\n\nKind regards,",
  fr: "Bonjour,\n\nVous pouvez commander directement sur notre site. Sélectionnez un article disponible, ajoutez-le au panier puis indiquez votre adresse de livraison. Vous pourrez vérifier le montant total et les options de livraison avant de payer.\n\nBien cordialement,",
  es: "Hola,\n\nPuedes hacer tu pedido en nuestra web. Elige un artículo disponible, añádelo a la cesta e introduce tu dirección de entrega. Antes de pagar podrás consultar el importe total y las opciones de envío.\n\nUn saludo,",
  de: "Guten Tag,\n\nSie können direkt auf unserer Website bestellen. Legen Sie den verfügbaren Artikel in den Warenkorb und geben Sie Ihre Lieferadresse ein. Vor der Zahlung können Sie den Gesamtbetrag und die Versandoptionen prüfen.\n\nFreundliche Grüße",
};
export function purchaseQuestion(body: string) {
  const t = body
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^(?:hello|hi|bonjour|hola|hallo|guten tag)[,! ]+/, "");
  const choices = {
    en: /^(?:is your store (?:currently )?open (?:to|for) new (?:purchases|orders)|can i (?:place an order|order) (?:through|on|via) your (?:website|site)(?: today)?)\s*\?$/,
    fr: /^(?:puis-je|est-ce que je peux) (?:passer (?:une )?commande|commander) sur votre site(?: aujourd.hui)?\s*\?$/,
    es: /^¿?puedo (?:hacer un pedido|comprar) en (?:su|vuestra) (?:página )?web(?: hoy)?\s*\?$/,
    de: /^kann ich (?:heute )?(?:auf|über) (?:ihrer?|eurer?) (?:webseite|website) bestellen\s*\?$/,
  };
  for (const l of Object.keys(choices) as (keyof typeof choices)[])
    if (choices[l].test(t)) return { language: l, text: messages[l] };
  return null;
}
export function acknowledgeOnly(body: string) {
  const t = body
    .split(
      /\n(?:_{6,}|>|Le .+ écrit\s?:|On .+ wrote:|Am .+ schrieb|El .+ escribió:|Enviado desde Outlook para Android<https:\/\/aka\.ms\/\w+>\s*\n_{5,})/i,
    )[0]
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  return /^(?:(?:bonjour|buenas tardes|hola|hello|hallo)[,!. ]+)?(?:merci(?: pour (?:votre réponse|ces informations))?|gracias(?: por la actualización)?|thank you(?: for the update)?|vielen dank(?: für die information)?)[.! ]*(?:seguiré a la espera|j.attends votre retour|i will wait|ich warte auf ihre rückmeldung)?[.! ]*$/.test(
    t,
  );
}
