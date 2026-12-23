import { copy, type SavLanguage } from "./savCopy";
import type { ReturnDecision } from "./savReturns";

const transitCopy: Record<SavLanguage, string> = {
  fr: "Votre colis est en cours d’acheminement. Nous avons bien reçu votre message. Merci d’attendre la livraison avant de renvoyer votre article. En cas de changement d’avis, le retour standard se fait en Chine à vos frais. Une fois le colis reçu, répondez à ce message pour obtenir les instructions de retour. Conservez ensuite la preuve de dépôt et transmettez-la-nous pour le traitement du remboursement.",
  es: "Tu pedido está en tránsito. Hemos recibido tu mensaje. Espera a recibir el paquete antes de devolverlo. Si has cambiado de opinión, la devolución estándar a China corre por tu cuenta. Cuando lo recibas, responde a este mensaje para obtener las instrucciones. Después envíanos el justificante de envío para tramitar el reembolso.",
  de: "Ihr Paket ist unterwegs. Wir haben Ihre Nachricht erhalten. Bitte warten Sie mit der Rücksendung bis zur Zustellung. Bei einem Meinungswechsel tragen Sie die Kosten für die Rücksendung nach China. Antworten Sie nach Erhalt auf diese Nachricht, um die Rücksendeanleitung zu erhalten. Schicken Sie uns anschließend den Einlieferungsbeleg zur Bearbeitung der Erstattung.",
  en: "Your parcel is on its way. We’ve received your message. Please wait until delivery before returning it. For a change of mind, you pay for standard return shipping to China. Reply after delivery for return instructions, then send us your proof of postage so we can process the refund.",
  it: "Il pacco è in transito. Abbiamo ricevuto il suo messaggio. Attenda la consegna prima di procedere al reso. In caso di ripensamento, la spedizione di reso in Cina è a suo carico. Dopo la consegna risponda per ricevere le istruzioni, poi ci invii la ricevuta di spedizione per il rimborso.",
  pt: "A encomenda está em trânsito. Recebemos a sua mensagem. Aguarde a entrega antes de devolver o artigo. Em caso de mudança de opinião, o envio para a China fica a seu cargo. Após a entrega, responda para obter as instruções e envie-nos depois o comprovativo de envio para o reembolso.",
  nl: "Uw pakket is onderweg. We hebben uw bericht ontvangen. Wacht met retourneren tot de bezorging. Als u zich bedenkt, betaalt u de retourzending naar China. Antwoord na ontvangst voor de retourinstructies en stuur ons daarna het verzendbewijs voor de terugbetaling.",
};
const messages = {
  fr: {
    legal:
      "Nous avons bien reçu votre demande. Vous disposez de 14 jours après réception pour nous informer de votre rétractation et obtenir un remboursement.",
    credit:
      "Après le délai légal, du 15ᵉ au 30ᵉ jour après réception, nous proposons un avoir du prix payé pour les articles éligibles, complets, inutilisés et dans leur emballage d’origine. Nous l’émettons après réception et vérification. Si vous avez déjà demandé votre rétractation dans le délai légal, votre droit au remboursement reste acquis.",
    cost: "Pour un changement d’avis, le retour en Chine est à votre charge. Voici une estimation pour un envoi standard avec",
    vary: "Le prix dépend du poids du colis emballé, de ses dimensions et du transporteur.",
    offer:
      "Pour vous éviter ces frais, vous pouvez aussi garder l’article et bénéficier d’un remboursement de",
    more: "Merci pour votre retour. Si vous gardez l’article, nous pouvons porter notre proposition de remboursement à",
    last: "À titre exceptionnel, notre dernière proposition si vous gardez l’article est un remboursement de",
    choice:
      "Cette solution vous conviendrait-elle ? Vous restez libre de retourner l’article. Les délais de retour continuent de courir.",
    accepted:
      "Nous avons enregistré votre accord pour conserver l’article avec un remboursement de",
    team: "Votre demande est transmise à notre équipe pour validation et traitement. Vous n’avez rien à renvoyer. Vous recevrez une confirmation une fois le remboursement effectué.",
    address: "Pour nous retourner l’article, envoyez votre colis à l’adresse suivante.",
    send: "Vous avez 14 jours à compter de votre notification de rétractation pour expédier le colis. Merci de nous transmettre le justificatif de dépôt pour que notre équipe puisse traiter le remboursement dès la preuve d’expédition ou la réception du colis, selon la première éventualité.",
    form: "Pour faciliter le traitement, vous pouvez joindre cette fiche au colis.\nNuméro de commande ______\nArticle et quantité ______\nDate de réception ______\nMotif si vous le souhaitez ______",
  },
  es: {
    legal:
      "Gracias por escribirnos. Tienes 14 días desde la recepción para comunicar tu desistimiento y obtener el reembolso.",
    credit:
      "Una vez vencido el plazo legal, del día 15 al 30 desde la recepción ofrecemos un vale por el precio pagado por los artículos aptos, completos, sin usar y en su embalaje original. Se emite tras recibir y revisar el artículo. Si comunicaste el desistimiento a tiempo, mantienes tu derecho al reembolso.",
    cost: "Si has cambiado de opinión, los gastos de devolución a China corren por tu cuenta. Estimación para un envío estándar con",
    vary: "El precio depende del peso con embalaje, las dimensiones y el transportista.",
    offer:
      "Para ahorrarte estos gastos, también puedes quedarte con el artículo y recibir un reembolso del",
    more: "Gracias por tu respuesta. Si te quedas con el artículo, podemos aumentar nuestra propuesta de reembolso al",
    last: "Excepcionalmente, nuestra última propuesta si te quedas con el artículo es un reembolso del",
    choice:
      "¿Te conviene esta opción? Puedes optar por devolver el artículo. Los plazos de devolución siguen corriendo.",
    accepted: "Hemos registrado tu aceptación de conservar el artículo con un reembolso del",
    team: "Nuestro equipo revisará y tramitará tu solicitud. No tienes que devolver el artículo. Recibirás una confirmación cuando se haya efectuado el reembolso.",
    address: "Si devuelves el artículo, envía el paquete a la siguiente dirección.",
    send: "Dispones de 14 días desde que comunicaste tu desistimiento para enviar el paquete. Envíanos el justificante de depósito para tramitar el reembolso en cuanto recibamos el comprobante o el paquete, lo que ocurra primero.",
    form: "Para facilitar la gestión, puedes incluir esta ficha en el paquete.\nNúmero de pedido ______\nArtículo y cantidad ______\nFecha de recepción ______\nMotivo si lo deseas ______",
  },
  de: {
    legal:
      "Vielen Dank für Ihre Nachricht. Sie können den Kauf innerhalb von 14 Tagen nach Erhalt widerrufen und erhalten den Kaufpreis zurück.",
    credit:
      "Nach Ablauf der gesetzlichen Frist können Sie vom 15. bis zum 30. Tag ab Erhalt geeignete, unbenutzte und vollständige Artikel in der Originalverpackung gegen einen Gutschein in Höhe des Kaufpreises zurückgeben. Wir stellen ihn nach Eingang und Prüfung aus. Ihr Erstattungsanspruch bei rechtzeitigem Widerruf bleibt bestehen.",
    cost: "Bei einem Widerruf wegen Nichtgefallens tragen Sie die Rücksendekosten nach China. Geschätzte Kosten für den Standardversand mit",
    vary: "Der Preis hängt von Gewicht, Verpackungsmaßen und Versanddienstleister ab.",
    offer:
      "Um diese Kosten zu sparen, können Sie den Artikel auch behalten. Wir bieten Ihnen eine Erstattung von",
    more: "Vielen Dank für Ihre Rückmeldung. Wenn Sie den Artikel behalten, erhöhen wir unser Erstattungsangebot auf",
    last: "Als letztes Angebot können wir Ihnen ausnahmsweise folgende Erstattung anbieten, wenn Sie den Artikel behalten",
    choice:
      "Wäre das für Sie eine passende Lösung? Die Rücksendung bleibt möglich. Die Fristen laufen weiter.",
    accepted: "Sie möchten den Artikel behalten und haben folgendes Erstattungsangebot angenommen",
    team: "Unser Team prüft und bearbeitet die Erstattung. Sie müssen nichts zurücksenden. Nach der Erstattung erhalten Sie eine Bestätigung.",
    address: "Für die Rücksendung nutzen Sie bitte folgende Adresse.",
    send: "Bitte senden Sie den Artikel innerhalb von 14 Tagen nach Ihrem Widerruf zurück. Schicken Sie uns den Einlieferungsbeleg. Wir bearbeiten die Erstattung, sobald der Beleg oder das Paket eintrifft, je nachdem, was zuerst eintritt.",
    form: "Zur einfacheren Zuordnung können Sie diesen Zettel beilegen.\nBestellnummer ______\nArtikel und Anzahl ______\nLieferdatum ______\nGrund auf Wunsch ______",
  },
  en: {
    legal:
      "Thanks for getting in touch. You have 14 days after delivery to let us know you wish to withdraw from the purchase for a refund.",
    credit:
      "After the statutory period, from day 15 to day 30 after delivery, eligible unused items returned complete in their original packaging qualify for store credit for the price paid. We issue it after receipt and inspection. Timely withdrawal still entitles you to a refund.",
    cost: "For a change of mind, you cover the cost of returning the item to China. Estimated standard postage with",
    vary: "The price depends on packed weight, dimensions and carrier.",
    offer: "To avoid postage, you can also keep the item and receive a refund of",
    more: "Thanks for getting back to us. If you keep the item, we can increase our offer to",
    last: "Our final offer if you keep the item is a refund of",
    choice:
      "Would that work for you? You can still return the item. Return deadlines continue to apply.",
    accepted: "We have recorded your agreement to keep the item with a refund of",
    team: "Our team will review and process your request. You do not need to return anything. We will confirm once the refund has been issued.",
    address: "Please use the following address if returning your item.",
    send: "Please post your parcel within 14 days of notifying us of withdrawal and send us the posting receipt. We will process your refund upon receiving that proof or the parcel, whichever comes first.",
    form: "To help us identify the parcel, you can include this slip.\nOrder number ______\nItem and quantity ______\nDelivery date ______\nReason if you wish ______",
  },
  it: {
    legal:
      "Grazie del messaggio. Può comunicarci il recesso entro 14 giorni dalla consegna per ottenere il rimborso.",
    credit:
      "Scaduto il termine legale, dal 15° al 30° giorno dalla consegna offriamo un buono pari al prezzo pagato per gli articoli idonei, integri, inutilizzati e nella confezione originale. Lo emettiamo dopo la ricezione e la verifica. Resta valido il rimborso per il recesso comunicato in tempo.",
    cost: "In caso di ripensamento, la spedizione di reso in Cina è a Suo carico. Stima per il servizio standard con",
    vary: "Il prezzo dipende dal peso del pacco, dalle dimensioni e dal corriere.",
    offer: "Per evitare queste spese può tenere l’articolo e ricevere un rimborso del",
    more: "Grazie della risposta. Se tiene l’articolo, possiamo aumentare il rimborso proposto al",
    last: "La nostra ultima proposta, se tiene l’articolo, è un rimborso del",
    choice: "Le va bene? Può comunque rendere l’articolo. I termini continuano a decorrere.",
    accepted: "Abbiamo registrato il Suo consenso a tenere l’articolo con un rimborso del",
    team: "Il nostro team verificherà ed elaborerà la richiesta. Non deve restituire nulla. Riceverà conferma a rimborso effettuato.",
    address: "Per il reso utilizzi il seguente indirizzo.",
    send: "Spedisca entro 14 giorni dalla comunicazione del recesso e ci invii la ricevuta di spedizione. Gestiremo il rimborso non appena riceveremo la prova di spedizione o il pacco, a seconda di quale arrivi prima.",
    form: "Per facilitare la gestione può allegare questo modulo.\nOrdine ______\nArticolo e quantità ______\nData di consegna ______\nMotivo se desidera ______",
  },
  pt: {
    legal:
      "Agradecemos a sua mensagem. Pode comunicar a livre resolução da compra nos 14 dias após a entrega para obter o reembolso.",
    credit:
      "Após o prazo legal, do 15.º ao 30.º dia após a entrega, oferecemos um vale pelo valor pago por artigos elegíveis, completos, sem uso e na embalagem original. Será emitido após receção e verificação. A livre resolução comunicada dentro do prazo mantém o direito ao reembolso.",
    cost: "Se mudou de ideias, os portes da devolução para a China ficam a seu cargo. Estimativa para envio normal com",
    vary: "O preço depende do peso embalado, das dimensões e da transportadora.",
    offer: "Para evitar estes custos, pode ficar com o artigo e receber um reembolso de",
    more: "Agradecemos a resposta. Se ficar com o artigo, podemos aumentar a proposta de reembolso para",
    last: "A nossa última proposta se ficar com o artigo é um reembolso de",
    choice: "Concorda? Pode sempre devolver o artigo. Os prazos continuam a contar.",
    accepted: "Registámos a sua aceitação de ficar com o artigo com um reembolso de",
    team: "A nossa equipa vai verificar e processar o pedido. Não precisa de devolver nada. Receberá uma confirmação após o reembolso.",
    address: "Para devolver o artigo, utilize a seguinte morada.",
    send: "Envie o artigo nos 14 dias após comunicar a livre resolução e envie-nos o comprovativo. Trataremos do reembolso assim que recebermos o comprovativo ou a encomenda, consoante o que chegar primeiro.",
    form: "Para facilitar o processo pode incluir esta ficha.\nEncomenda ______\nArtigo e quantidade ______\nData de entrega ______\nMotivo se desejar ______",
  },
  nl: {
    legal:
      "Bedankt voor uw bericht. U kunt de aankoop binnen 14 dagen na ontvangst herroepen voor een terugbetaling.",
    credit:
      "Na de wettelijke termijn kunt u van dag 15 tot en met 30 na ontvangst geschikte, ongebruikte en complete artikelen in de originele verpakking retourneren voor een tegoedbon ter waarde van de betaalde prijs. Wij geven deze na ontvangst en controle uit. Bij tijdige herroeping behoudt u recht op terugbetaling.",
    cost: "Als u van gedachten bent veranderd, betaalt u zelf de retourzending naar China. Geschatte kosten voor standaardverzending met",
    vary: "De prijs hangt af van het gewicht, de afmetingen van het pakket en de vervoerder.",
    offer: "Om deze kosten te vermijden kunt u het artikel ook houden met een terugbetaling van",
    more: "Dank voor uw reactie. Als u het artikel houdt, verhogen wij ons voorstel tot",
    last: "Ons laatste aanbod als u het artikel houdt is een terugbetaling van",
    choice: "Past dit bij u? U kunt het artikel ook retourneren. De termijnen lopen door.",
    accepted: "Wij hebben uw akkoord genoteerd om het artikel te houden met een terugbetaling van",
    team: "Ons team zal uw verzoek beoordelen en verwerken. U hoeft niets terug te sturen. Na terugbetaling ontvangt u een bevestiging.",
    address: "Gebruik voor uw retourzending het volgende adres.",
    send: "Verzend het pakket binnen 14 dagen na uw herroeping en stuur ons het verzendbewijs. Wij verwerken de terugbetaling zodra wij het bewijs of het pakket ontvangen, afhankelijk van wat het eerst aankomt.",
    form: "U kunt dit formulier bijsluiten om de verwerking te vergemakkelijken.\nBestelnummer ______\nArtikel en aantal ______\nOntvangstdatum ______\nReden indien gewenst ______",
  },
};

export function renderReturn(
  language: SavLanguage,
  d: ReturnDecision,
  address: string | undefined,
  firstName?: string,
) {
  const c = messages[language],
    { step, rate } = d;
  const money = (cents: number) =>
    new Intl.NumberFormat(language, { style: "currency", currency: "EUR" }).format(cents / 100);
  const hello =
    copy[language].hello +
    (firstName && /^\p{L}[\p{L}\p{M}'’-]{0,34}$/u.test(firstName) ? ` ${firstName}` : "") +
    ",";
  const parts = [hello];
  if (step.action === "transit") parts.push(transitCopy[language]);
  if (step.action !== "accepted" && (step.action !== "transit" || rate)) {
    if (!rate) return null;
    if (step.action !== "transit" && (!step.offer || step.offer === 20))
      parts.push(step.action === "credit" ? c.credit : c.legal);
    const prices = rate.prices.map(
      ([kg, amount]) =>
        "≤ " +
        kg.toLocaleString(language) +
        " kg" +
        (d.country === "DE" ? (kg === 2 ? " (60 × 30 × 15 cm)" : " (120 × 60 × 60 cm)") : "") +
        " — " +
        money(amount),
    );
    parts.push(`${c.cost} ${rate.carrier}\n${prices.join("\n")}\n${c.vary}`);
  }
  if (step.offer) {
    const accepted = step.action === "accepted";
    parts.push(
      (accepted ? c.accepted : step.offer === 20 ? c.offer : step.offer === 40 ? c.more : c.last) +
        " " +
        step.offer +
        " % (" +
        money(Math.round((step.cents * step.offer) / 100)) +
        ").",
      accepted ? c.team : c.choice,
    );
  }
  if (d.instructions) {
    if (!address?.trim()) return null;
    parts.push(`${c.address}\n${address.trim()}`);
    if (step.action !== "credit") parts.push(c.send);
    parts.push(c.form);
  }
  return [...parts, copy[language].bye].join("\n\n");
}
