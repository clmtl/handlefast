import type { Action } from "./identificationPolicy";
import { copy, type SavLanguage } from "./savCopy";

const text = {
  corrected: [
    "Nous vous confirmons que l’adresse depuis laquelle vous nous écrivez est désormais enregistrée pour les notifications de votre commande.",
    "Confirmamos que el correo desde el que nos escribes ya está registrado para las notificaciones de tu pedido.",
    "Die E-Mail-Adresse, von der Sie uns schreiben, ist jetzt für Ihre Bestellbenachrichtigungen hinterlegt.",
    "The email address you’re writing from is now registered for your order notifications.",
    "L’indirizzo da cui ci scrivi è ora registrato per le notifiche del tuo ordine.",
    "O endereço de e-mail que utilizou para nos escrever está agora registado para as notificações da sua encomenda.",
    "Het e-mailadres waarmee u ons schrijft, is nu geregistreerd voor uw bestelmeldingen.",
  ],
  paid: [
    "Rassurez-vous, votre commande {n} a bien été enregistrée et son paiement est confirmé.",
    "Tu pedido {n} se ha registrado correctamente y el pago está confirmado.",
    "Ihre Bestellung {n} ist bei uns eingegangen und die Zahlung wurde bestätigt.",
    "Your order {n} was received and payment has been confirmed.",
    "Il tuo ordine {n} è stato registrato e il pagamento è confermato.",
    "A sua encomenda {n} foi registada e o pagamento foi confirmado.",
    "Uw bestelling {n} is ontvangen en de betaling is bevestigd.",
  ],
  spam: [
    "Si vous n’avez pas reçu la confirmation, pensez à vérifier vos courriers indésirables et l’onglet Promotions.",
    "Si no has recibido la confirmación, revisa las carpetas de correo no deseado y Promociones.",
    "Bitte prüfen Sie auch Ihren Spam-Ordner und den Tab Werbung, falls die Bestätigung fehlt.",
    "If the confirmation is missing, please check your spam and Promotions folders.",
    "Se non hai ricevuto la conferma, controlla le cartelle Spam e Promozioni.",
    "Se não recebeu a confirmação, verifique as pastas de spam e promoções.",
    "Kijk ook in uw spammap en bij Reclame als de bevestiging ontbreekt.",
  ],
  prep: [
    "Elle est en cours de préparation. Vous recevrez un e-mail avec votre numéro de suivi lors de son expédition.",
    "Estamos preparando tu pedido. Recibirás un correo con el número de seguimiento cuando se envíe.",
    "Wir bereiten Ihre Bestellung vor. Beim Versand erhalten Sie eine E-Mail mit der Sendungsnummer.",
    "We’re preparing your order. You’ll receive a tracking number by email when it ships.",
    "Stiamo preparando il tuo ordine. Al momento della spedizione riceverai un’e-mail con il numero di tracciamento.",
    "Estamos a preparar a encomenda. Receberá por e-mail o número de seguimento quando for enviada.",
    "We maken uw bestelling klaar. Bij verzending ontvangt u per e-mail een volgnummer.",
  ],
  account: [
    "Même si votre commande n’apparaît pas dans votre espace client, elle est bien prise en compte.",
    "Aunque no aparezca en tu cuenta, hemos recibido tu pedido.",
    "Auch wenn die Bestellung in Ihrem Konto nicht sichtbar ist, liegt sie uns vor.",
    "Your order is on file even if it doesn’t appear in your account.",
    "Anche se non compare nel tuo account, il tuo ordine è stato ricevuto.",
    "Mesmo que não apareça na sua conta, a encomenda foi recebida.",
    "Ook als uw bestelling niet in uw account staat, hebben we die ontvangen.",
  ],
  recap: [
    "Voici le récapitulatif de votre commande du {d}.",
    "Este es el resumen de tu pedido del {d}.",
    "Hier ist die Übersicht Ihrer Bestellung vom {d}.",
    "Here’s a summary of your order placed on {d}.",
    "Ecco il riepilogo del tuo ordine del {d}.",
    "Segue o resumo da sua encomenda de {d}.",
    "Hier is het overzicht van uw bestelling van {d}.",
  ],
  ask: [
    "Pour poursuivre nos recherches, pourriez-vous nous communiquer les éléments suivants ?",
    "Para localizar tu pedido, ¿podrías facilitarnos estos datos?",
    "Können Sie uns zur Suche bitte folgende Angaben schicken?",
    "Could you share the following details to help us find your order?",
    "Per aiutarci a trovare il tuo ordine, potresti inviarci questi dati?",
    "Para localizarmos a encomenda, pode enviar-nos os seguintes dados?",
    "Kunt u ons de volgende gegevens sturen om uw bestelling te vinden?",
  ],
  name: [
    "Votre nom et prénom",
    "Nombre y apellidos",
    "Vor- und Nachname",
    "Full name",
    "Nome e cognome",
    "Nome completo",
    "Voor- en achternaam",
  ],
  date: [
    "La date approximative de l’achat",
    "Fecha aproximada de compra",
    "Ungefähres Kaufdatum",
    "Approximate purchase date",
    "Data indicativa di acquisto",
    "Data aproximada da compra",
    "Geschatte aankoopdatum",
  ],
  zip: [
    "Le code postal de livraison",
    "Código postal de entrega",
    "Postleitzahl der Lieferadresse",
    "Delivery postcode",
    "CAP di consegna",
    "Código postal de entrega",
    "Postcode van het bezorgadres",
  ],
  desired: [
    "L’adresse e-mail à utiliser pour vos notifications",
    "Correo electrónico para las notificaciones",
    "Gewünschte E-Mail-Adresse für Benachrichtigungen",
    "Preferred email for your notifications",
    "Indirizzo e-mail per le notifiche",
    "Endereço de e-mail para as notificações",
    "Gewenst e-mailadres voor meldingen",
  ],
  contact: [
    "L’adresse e-mail ou le téléphone utilisé lors de l’achat",
    "Correo electrónico o teléfono usado en la compra",
    "E-Mail-Adresse oder Telefonnummer bei der Bestellung",
    "Email or phone number used at checkout",
    "E-mail o telefono usato per l’acquisto",
    "E-mail ou telefone utilizado na compra",
    "E-mailadres of telefoonnummer bij de aankoop",
  ],
  change: [
    "Nous vérifierons votre identité et les coordonnées de la commande avant toute modification.",
    "Verificaremos tu identidad y los datos del pedido antes de realizar cambios.",
    "Vor einer Änderung prüfen wir Ihre Identität und die Kontaktdaten der Bestellung.",
    "Our team will check your identity and the order contact details before making any changes.",
    "Verificheremo la tua identità e i contatti dell’ordine prima di ogni modifica.",
    "Vamos verificar a sua identidade e os contactos da encomenda antes de qualquer alteração.",
    "We controleren uw identiteit en de contactgegevens van de bestelling voordat we iets wijzigen.",
  ],
  proof: [
    "Nous comprenons votre inquiétude. Nous n’avons pas encore retrouvé votre commande. Pourriez-vous nous envoyer une capture de la transaction montrant uniquement la date, le montant et le libellé du paiement ? Merci de masquer toutes les autres informations personnelles et bancaires.",
    "Entendemos tu preocupación. Aún no hemos localizado el pedido. ¿Podrías enviarnos una captura que muestre solo la fecha, el importe y el concepto del pago? Oculta todos los demás datos personales y bancarios.",
    "Wir verstehen Ihre Sorge und konnten die Bestellung bisher nicht finden. Bitte senden Sie einen Screenshot, der nur Datum, Betrag und Buchungstext der Zahlung zeigt. Verdecken Sie alle anderen persönlichen Daten und Bankangaben.",
    "We understand your concern. We haven’t located the order yet. Could you send a screenshot showing only the payment date, amount and transaction description? Please hide all other personal and banking details.",
    "Comprendiamo la tua preoccupazione. Non abbiamo ancora trovato l’ordine. Puoi inviarci un’immagine con solo data, importo e causale del pagamento? Oscura tutti gli altri dati personali e bancari.",
    "Compreendemos a sua preocupação. Ainda não localizámos a encomenda. Pode enviar uma captura só com a data, o montante e a descrição do pagamento? Oculte os restantes dados pessoais e bancários.",
    "We begrijpen uw bezorgdheid. We hebben de bestelling nog niet gevonden. Kunt u een schermafbeelding sturen met alleen de datum, het bedrag en de omschrijving van de betaling? Verberg alle andere persoonlijke gegevens en bankgegevens.",
  ],
  shop: [
    "Nous n’avons pas pu retrouver la commande. Pourriez-vous vérifier le nom du site sur lequel vous avez effectué votre achat ainsi que le libellé du paiement ? Il pourrait s’agir d’une autre boutique.",
    "No hemos localizado el pedido. ¿Podrías comprobar el nombre de la web y el concepto del pago? Podría tratarse de otra tienda.",
    "Wir konnten die Bestellung nicht finden. Bitte prüfen Sie den Namen der Website und den Buchungstext. Möglicherweise handelt es sich um einen anderen Shop.",
    "We couldn’t locate the order. Could you check the website name and the payment description? The purchase may have been made at another store.",
    "Non abbiamo trovato l’ordine. Puoi controllare il nome del sito e la causale del pagamento? Potrebbe trattarsi di un altro negozio.",
    "Não encontrámos a encomenda. Pode verificar o nome do site e a descrição do pagamento? A compra pode ter sido feita noutra loja.",
    "We hebben de bestelling niet gevonden. Kunt u de naam van de website en de omschrijving van de betaling controleren? Misschien gaat het om een andere winkel.",
  ],
} as const;
export type Field = "desired" | "name" | "date" | "contact" | "zip";
export function renderLookup(
  lang: SavLanguage,
  action: Action,
  missing: Field[],
  order?: { name: string; placedAt: number; zone: string; status: string; link?: string },
  alreadyChecked = false,
) {
  const index = ["fr", "es", "de", "en", "it", "pt", "nl"].indexOf(lang);
  const c = copy[lang];
  const t = (key: keyof typeof text) => text[key][index];
  const parts = [`${c.hello},`, c.thanks];
  if (action === "manual") return null;
  if (action === "shop" || action === "proof") parts.push(t(action));
  else if (action === "ask" || action === "change") {
    if (!missing.length) return null;
    if (action === "change") parts.push(t("change"));
    parts.push(`${t("ask")}\n${missing.map((f) => `• ${t(f)}`).join("\n")}`);
  } else {
    if (!order || !/^#?[A-Za-z0-9_-]{1,60}$/.test(order.name)) return null;
    if (action === "corrected") parts.push(t("corrected"));
    if (action === "recap" || action === "corrected")
      parts.push(
        t("recap").replace(
          "{d}",
          new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: order.zone }).format(
            order.placedAt,
          ),
        ),
      );
    parts.push(t("paid").replace("{n}", order.name));
    if (action === "account") parts.push(t("account"));
    if (!alreadyChecked && action !== "recap" && action !== "corrected") parts.push(t("spam"));
    if (order.status === "UNFULFILLED") parts.push(t("prep"));
    else if (order.link)
      parts.push(
        order.status === "OutForDelivery" ? c.today : c.moving,
        `${c.track}\n${order.link}`,
      );
    else return null;
    parts.push(c.delay);
  }
  return [...parts, c.bye].join("\n\n");
}
