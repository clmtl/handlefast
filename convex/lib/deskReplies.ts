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
    .replace(/^(?:hello|hi|bonjour|hola|hallo|contacto|guten tag)[,! ]+/, "");
  const choices = {
    en: /^(?:are you (?:currently |still )?accepting (?:new )?orders|(?:shop )?is anyone here to take my order|is your store (?:currently )?open (?:to|for) new (?:purchases|orders)|can i (?:place an order|order) (?:through|on|via) your (?:website|site)(?: today)?)\s*\?$/,
    fr: /^(?:puis-je|est-ce que je peux) (?:passer (?:une )?commande|commander) sur votre site(?: aujourd.hui)?\s*\?$/,
    es: /^¿?(?:sigues? aceptando pedidos|aceptan (?:nuevos )?pedidos|puedo (?:hacer un pedido|comprar) en (?:su|vuestra) (?:página )?web(?: hoy)?)\s*\?$/,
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

export function instructionsAfterOffer(body: string, prior: string, order: string) {
  if (
    !order ||
    !prior.split(/[\s,.!?;:()]+/).includes(order) ||
    !/\b(?:20|40|60)\s*%/.test(prior) ||
    !/behalten|garder|conservar|keep|quedarte/i.test(prior) ||
    !/retour|rückgabe|rücksend|devolu|return/i.test(prior)
  )
    return false;
  if (
    /(?:retour|rücksend|return|devoluci).{0,15}(?:china|chine)|\b(?:accept\w*|akzeptier\w*|acept\w*|einverstanden|agree|refund|rembours\w*|erstatt\w*|reembols\w*)\b|%|https?:/i.test(
      body,
    )
  )
    return false;
  return /rücksend(?:ung|eadresse|eschein)|zurück(?:schicken|senden)|adresse de retour|je (?:souhaite|veux) (?:le )?renvoyer|return (?:address|instructions|documents)|dirección de devolución|quiero devolver/i.test(
    body,
  );
}
export const followText = {
  fr: [
    "Vous pouvez laisser l’emballage fermé. Souhaitez-vous retourner l’article ? Une confirmation suffit pour que nous vérifiions les modalités de retour. Gardez l’emballage en attendant nos indications.",
    "Pour retrouver votre achat sans divulguer vos informations, pourriez-vous répondre depuis l’adresse utilisée lors de la commande ? Si vous n’y avez plus accès, indiquez uniquement les éléments manquants parmi le numéro de commande, le nom, le code postal, le montant exact et la date d’achat. Aucune donnée bancaire n’est nécessaire.",
  ],
  es: [
    "Puedes dejar el embalaje cerrado. ¿Quieres devolver el artículo? Basta con que nos lo confirmes para revisar las condiciones de devolución. Conserva el embalaje mientras tanto.",
    "Para localizar tu compra de forma segura, ¿puedes escribirnos desde la dirección que utilizaste al comprar? Si ya no tienes acceso, indica solo los datos que falten entre el número de pedido, el nombre, el código postal, el importe exacto y la fecha de compra. No necesitamos datos bancarios.",
  ],
  de: [
    "Sie müssen die Verpackung nicht öffnen. Möchten Sie den Artikel zurücksenden? Eine kurze Bestätigung genügt, damit wir die Rücksendung prüfen können. Bitte bewahren Sie die Verpackung auf.",
    "Könnten Sie uns zur sicheren Zuordnung von der beim Kauf verwendeten E-Mail-Adresse aus schreiben? Falls Sie keinen Zugriff mehr haben, ergänzen Sie bitte nur die noch fehlenden Angaben zu Bestellnummer, Name, Postleitzahl, Kaufbetrag und Kaufdatum. Bankdaten benötigen wir nicht.",
  ],
  en: [
    "You can leave the packaging sealed. Would you like to return the item? A short confirmation is enough for us to check the return instructions. Please keep the packaging for now.",
    "Could you reply from the email address used at checkout so we can identify the order securely? If you no longer have access, please provide only the missing details from the order number, name, postcode, exact total and purchase date. No bank details are needed.",
  ],
};
export function sealedPackage(body: string, prior: string) {
  return (
    /verpackung|emballage|packaging|embalaje/i.test(prior) &&
    /beschädigt|endommag|damaged|dañad/i.test(prior) &&
    /(?:packung|verpackung|paket) nicht geöffnet|nicht ausgepackt|je n.ai pas ouvert|no he abierto|(?:haven.t|have not|didn.t) opened?/i.test(
      body,
    ) &&
    !/möchte .{0,20}zurück|adresse|dirección|address|quiero devolver|je souhaite|please return|refund|rembours|reembols|erstatt|https?:|@|\?/i.test(
      body,
    )
  );
}

// Only for the nine configured storefronts. Match the entire request, not
// a keyword inside an order issue. No promise of stock or delivery date.
export function storefrontQuestion(body: string, subject: string, origin: string) {
  const host = new URL(origin).hostname;
  const name = host.split(".")[0];
  const title = subject.trim().toLowerCase();
  const normalized = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[ &-]/g, "");
  const store = normalized(title) === normalized(name);
  if (
    !store &&
    title &&
    !/^(?:order inquiry|purchase inquiry|product availability|order|commande|pedido|bestellung|question|consulta|anfrage|opening hours|horaires|öffnungszeiten)$/i.test(
      title,
    ) &&
    title !== name + ", " + host + "?"
  )
    return null;
  const t = body.trim().replace(/\s+/g, " ").toLowerCase();
  if (/^(?:hallo[,! ]+)?haben sie (?:heute )?geöffnet\s*\?$/.test(t)) {
    return {
      language: "de" as const,
      text: "Guten Tag,\n\nvielen Dank für Ihre Nachricht! Wir verkaufen ausschließlich online. Sie können in unserem Onlineshop rund um die Uhr bestellen.\n\nFreundliche Grüße",
    };
  }
  const greeting = "hi " + name + ", ";
  const intro =
    "while browsing on my phone, i noticed your online store " +
    host +
    " and was curious if you also have ";
  const question = t.startsWith(greeting) ? t.slice(greeting.length) : t;
  const short = question.startsWith(intro)
    ? "do you have " + question.slice(intro.length)
    : question;
  if (
    /^do you have a physical (?:store|location)(?: where customers can shop in person)?\s*\?$/.test(
      short,
    )
  ) {
    return {
      language: "en" as const,
      text: "Hello,\n\nThanks for your interest! We sell exclusively online and don’t have a physical store. You can place an order on our website at any time.\n\nKind regards,",
    };
  }
  if (
    /^(?:bonjour[,! ]+)?(?:avez-vous (?:une boutique|un magasin) physique|êtes-vous ouverts? (?:aujourd.hui|le dimanche))\s*\?$/.test(
      t,
    )
  )
    return {
      language: "fr" as const,
      text: "Bonjour,\n\nMerci pour votre message ! Nous vendons exclusivement en ligne. Vous pouvez commander sur notre site 24 h/24, tous les jours.\n\nBien cordialement,",
    };
  if (/^(?:hola[,! ]+)?¿?(?:tienen tienda física|están abiertos hoy)\s*\?$/.test(t))
    return {
      language: "es" as const,
      text: "Hola,\n\n¡Gracias por tu interés! Vendemos exclusivamente por internet. Puedes hacer tu pedido en nuestra web las 24 horas del día.\n\nUn saludo,",
    };
  return purchaseQuestion(body);
}
