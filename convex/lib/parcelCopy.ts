import { copy, type SavLanguage } from "./savCopy";

const replies = {
  fr: [
    "Merci pour votre formulaire. Votre demande est enregistrée. Merci de glisser votre numéro de commande dans le colis et de nous transmettre le justificatif de dépôt. Voici l’adresse de retour.",
    "Quel article de votre commande souhaitez-vous retourner ?",
    "Pour un retour par convenance personnelle, les frais de retour restent à votre charge. Vous pouvez choisir le transporteur de votre choix. Nous vous recommandons un envoi suivi.",
    "Merci pour le justificatif. Nous avons transmis votre dossier à notre équipe pour vérification et traitement du remboursement. Vous recevrez une confirmation une fois le remboursement effectué.",
    "Merci pour le justificatif. Nous avons enregistré le suivi de votre retour. Notre équipe vérifiera le colis à réception et vous tiendra informé de la suite.",
    "Pourriez-vous nous envoyer le justificatif de dépôt ou le numéro de suivi du retour ? Une photo du reçu suffit.",
    "Nous ne parvenons pas à lire le justificatif. Pourriez-vous nous envoyer une photo plus nette ou le numéro de suivi par écrit ?",
    "Votre colis retour est en transit. La dernière mise à jour date du {date}. Nous continuons à suivre son acheminement.",
    "Le transporteur indique que votre colis retour a été livré le {date}. Nous avons transmis cette information à notre équipe pour vérification.",
    "Nous sommes désolés pour cette situation. Le suivi de votre retour n’a pas progressé depuis le {date}. Notre équipe va vérifier ce qui se passe et reviendra vers vous.",
    "Merci pour le numéro de suivi. Nous l’avons transmis à notre équipe pour vérification.",
  ],
  es: [
    "Gracias por el formulario. Hemos registrado tu solicitud. Incluye el número de pedido en el paquete y envíanos el justificante de envío. Esta es la dirección de devolución.",
    "¿Qué artículo del pedido deseas devolver?",
    "Si has cambiado de opinión, los gastos de devolución corren por tu cuenta. Puedes elegir el transportista. Te recomendamos un envío con seguimiento.",
    "Gracias por el justificante. Nuestro equipo revisará tu solicitud y tramitará el reembolso. Recibirás una confirmación cuando se haya efectuado.",
    "Gracias por el justificante. Hemos registrado el seguimiento. Nuestro equipo revisará el paquete cuando llegue y te informará de los próximos pasos.",
    "¿Puedes enviarnos el justificante de envío o el número de seguimiento de la devolución? Basta con una foto del recibo.",
    "No conseguimos leer el justificante. ¿Puedes enviar una foto más clara o escribirnos el número de seguimiento?",
    "Tu devolución sigue en tránsito. La última actualización es del {date}. Seguimos pendientes del envío.",
    "Según el transportista, tu devolución se entregó el {date}. Nuestro equipo lo comprobará.",
    "Sentimos las molestias. El seguimiento de tu devolución no avanza desde el {date}. Nuestro equipo lo revisará y te informará.",
    "Gracias por el número de seguimiento. Lo hemos enviado a nuestro equipo para su revisión.",
  ],
  de: [
    "Vielen Dank für das Formular. Ihre Rückgabe ist erfasst. Bitte legen Sie die Bestellnummer ins Paket und senden Sie uns den Einlieferungsbeleg. Hier ist die Rücksendeadresse.",
    "Welchen Artikel möchten Sie zurücksenden?",
    "Bei einer Rückgabe wegen Nichtgefallens tragen Sie die Rücksendekosten. Sie können den Paketdienst frei wählen. Wir empfehlen einen Versand mit Sendungsverfolgung.",
    "Vielen Dank für den Beleg. Unser Team prüft die Unterlagen und bearbeitet die Erstattung. Sie erhalten eine Bestätigung, sobald die Erstattung erfolgt ist.",
    "Vielen Dank für den Beleg. Wir haben die Sendungsnummer erfasst. Unser Team prüft das Paket nach Eingang und informiert Sie über die nächsten Schritte.",
    "Könnten Sie uns den Einlieferungsbeleg oder die Sendungsnummer der Rücksendung schicken? Ein Foto reicht aus.",
    "Der Beleg ist leider nicht lesbar. Bitte schicken Sie ein schärferes Foto oder die Sendungsnummer als Text.",
    "Ihre Rücksendung ist unterwegs. Die letzte Aktualisierung war am {date}. Wir verfolgen den weiteren Verlauf.",
    "Laut Paketdienst wurde Ihre Rücksendung am {date} zugestellt. Unser Team prüft den Eingang.",
    "Es tut uns leid, dass sich der Status Ihrer Rücksendung seit dem {date} nicht geändert hat. Unser Team prüft dies und meldet sich bei Ihnen.",
    "Vielen Dank für die Sendungsnummer. Unser Team wird sie prüfen.",
  ],
  en: [
    "Thank you for the form. We have recorded your return. Please include your order number in the parcel and send us proof of posting. Here is the return address.",
    "Which item would you like to return?",
    "For a change of mind, you cover the return postage. You can choose any carrier. We recommend a tracked service.",
    "Thank you for the receipt. Our team will check it and process your refund. You will receive confirmation once the refund has been issued.",
    "Thank you for the receipt. We have recorded your tracking details. We will check the parcel on arrival and let you know the next steps.",
    "Could you send us proof of posting or the return tracking number? A photo of the receipt is enough.",
    "We could not read the receipt. Could you send a clearer photo or type the tracking number?",
    "Your return is in transit. The last update was on {date}. We will keep tracking it.",
    "The carrier reports that your return was delivered on {date}. Our team will check it.",
    "We are sorry for the delay. Your return tracking has not changed since {date}. Our team will investigate and get back to you.",
    "Thank you for the tracking number. We have sent it to our team for review.",
  ],
  it: [
    "Grazie per il modulo. Abbiamo registrato il reso. Inserisca il numero d’ordine nel pacco e ci invii la ricevuta di spedizione. Ecco l’indirizzo per il reso.",
    "Quale articolo desidera restituire?",
    "In caso di ripensamento, le spese di reso sono a suo carico. Può scegliere il corriere. Consigliamo una spedizione tracciabile.",
    "Grazie per la ricevuta. Il nostro team verificherà la pratica e gestirà il rimborso. Riceverà una conferma a rimborso effettuato.",
    "Grazie per la ricevuta. Abbiamo registrato la spedizione. Controlleremo il pacco all’arrivo e la terremo informata.",
    "Potrebbe inviarci la ricevuta di spedizione o il numero di tracciamento del reso? Basta una foto.",
    "La ricevuta è illeggibile. Potrebbe inviare una foto più nitida o scrivere il numero di tracciamento?",
    "Il reso è in transito. L’ultimo aggiornamento risale al {date}. Continueremo a monitorarlo.",
    "Secondo il corriere il reso è stato consegnato il {date}. Il nostro team verificherà la consegna.",
    "Ci dispiace per il ritardo. Il tracciamento del reso è fermo dal {date}. Faremo le verifiche e la ricontatteremo.",
    "Grazie per il numero di tracciamento. Il nostro team lo verificherà.",
  ],
  pt: [
    "Obrigado pelo formulário. Registámos a devolução. Inclua o número da encomenda na embalagem e envie-nos o comprovativo de envio. Esta é a morada de devolução.",
    "Que artigo deseja devolver?",
    "Em caso de mudança de opinião, os custos da devolução ficam a seu cargo. Pode escolher a transportadora. Recomendamos o envio com seguimento.",
    "Obrigado pelo comprovativo. A nossa equipa vai verificar o pedido e tratar do reembolso. Receberá uma confirmação quando for efetuado.",
    "Obrigado pelo comprovativo. Registámos o envio. Vamos verificar a encomenda à chegada e informar sobre os próximos passos.",
    "Pode enviar o comprovativo de envio ou o número de seguimento da devolução? Basta uma fotografia.",
    "Não conseguimos ler o comprovativo. Pode enviar uma fotografia mais nítida ou escrever o número de seguimento?",
    "A devolução está em trânsito. A última atualização foi em {date}. Continuaremos a acompanhar o envio.",
    "Segundo a transportadora, a devolução foi entregue em {date}. A nossa equipa vai verificar a entrega.",
    "Lamentamos a demora. O seguimento da devolução não avança desde {date}. Vamos verificar e entrar em contacto.",
    "Obrigado pelo número de seguimento. A nossa equipa vai verificá-lo.",
  ],
  nl: [
    "Bedankt voor het formulier. Uw retour is aangemeld. Voeg het bestelnummer bij het pakket en stuur ons het verzendbewijs. Dit is het retouradres.",
    "Welk artikel wilt u terugsturen?",
    "Als u van gedachten bent veranderd, betaalt u de retourkosten. U kiest zelf de vervoerder. We raden verzending met een volgnummer aan.",
    "Bedankt voor het verzendbewijs. Ons team controleert de gegevens en verwerkt de terugbetaling. U krijgt een bevestiging zodra het bedrag is terugbetaald.",
    "Bedankt voor het bewijs. We hebben de zending geregistreerd. Na ontvangst controleren we het pakket en informeren we u over de volgende stappen.",
    "Kunt u ons het verzendbewijs of het volgnummer van de retourzending sturen? Een foto is voldoende.",
    "Het bewijs is onleesbaar. Kunt u een scherpere foto sturen of het volgnummer typen?",
    "Uw retourzending is onderweg. De laatste update was op {date}. We blijven de zending volgen.",
    "Volgens de vervoerder is uw retourzending op {date} bezorgd. Ons team controleert de ontvangst.",
    "Onze excuses voor de vertraging. De status van uw retourzending is sinds {date} niet veranderd. Ons team zoekt dit uit en neemt contact op.",
    "Bedankt voor het volgnummer. Ons team controleert het.",
  ],
} satisfies Record<SavLanguage, string[]>;
export function parcelCopy(
  lang: SavLanguage,
  i: number,
  timezone: string,
  at?: number,
  address?: string,
) {
  const c = copy[lang];
  const body = i === -1 ? c.number : replies[lang][i];
  if (!body || (!at && body.includes("{date}")) || (!address && i === 0))
    throw Error("MissingFacts");
  return [
    `${c.hello},`,
    body.replace(
      "{date}",
      at ? new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: timezone }).format(at) : "",
    ),
    address,
    c.bye,
  ]
    .filter(Boolean)
    .join("\n\n");
}
