import type { Choice } from "./claimPolicy";
import { copy, type SavLanguage } from "./savCopy";

const messages = {
  ask: [
    "Nous sommes désolés que votre article soit arrivé dans cet état. Pourriez-vous nous envoyer une photo ou une courte vidéo montrant le défaut ?",
    "Sentimos que tu artículo haya llegado así. ¿Podrías enviarnos una foto o un vídeo breve en el que se vea el defecto?",
    "We’re sorry your item arrived in this condition. Could you send us a photo or short video showing the defect?",
    "Es tut uns leid, dass Ihr Artikel in diesem Zustand angekommen ist. Können Sie uns ein Foto oder ein kurzes Video des Mangels schicken?",
    "Ci dispiace che l’articolo sia arrivato così. Potresti inviarci una foto o un breve video del difetto?",
    "Lamentamos que o artigo tenha chegado assim. Pode enviar uma fotografia ou um vídeo curto do defeito?",
    "Wat vervelend dat het artikel zo is aangekomen. Kunt u ons een foto of korte video van het defect sturen?",
  ],
  label: [
    "Nous sommes désolés pour cette erreur. Pourriez-vous nous envoyer une photo de l’article reçu et de son étiquette produit, sans montrer vos coordonnées ?",
    "Sentimos la confusión. ¿Podrías enviarnos una foto del artículo recibido y de su etiqueta de producto, sin mostrar tus datos personales?",
    "We’re sorry for the mix-up. Could you send a photo of the item and its product label, without any personal details?",
    "Entschuldigen Sie bitte die Verwechslung. Können Sie uns ein Foto des Artikels und des Produktetiketts ohne persönliche Daten schicken?",
    "Ci scusiamo per l’errore. Potresti inviarci una foto dell’articolo e dell’etichetta del prodotto, senza dati personali?",
    "Lamentamos o engano. Pode enviar uma fotografia do artigo e da etiqueta do produto, sem dados pessoais?",
    "Onze excuses voor de verwisseling. Kunt u een foto van het artikel en het productetiket zonder persoonsgegevens sturen?",
  ],
  missing: [
    "Nous sommes désolés qu’il manque un article. Si vous avez encore l’emballage, une photo du contenu et du colis, sans vos coordonnées, nous aiderait à vérifier. Si vous ne l’avez plus, dites-le-nous simplement.",
    "Sentimos que falte un artículo. Si conservas el embalaje, nos ayudaría una foto del paquete y del contenido sin datos personales. Si ya no lo tienes, basta con decírnoslo.",
    "We’re sorry an item is missing. If you still have the packaging, a photo of it and the contents without personal details would help. Otherwise, just let us know.",
    "Es tut uns leid, dass ein Artikel fehlt. Ein Foto der Verpackung und des Inhalts ohne persönliche Daten wäre hilfreich. Falls Sie die Verpackung nicht mehr haben, geben Sie uns einfach Bescheid.",
    "Ci dispiace che manchi un articolo. Se hai ancora l’imballaggio, ci sarebbe utile una foto della confezione e del contenuto senza dati personali. Altrimenti basta dircelo.",
    "Lamentamos que falte um artigo. Se ainda tiver a embalagem, uma fotografia da mesma e do conteúdo sem dados pessoais seria útil. Caso contrário, basta avisar.",
    "Het spijt ons dat er een artikel ontbreekt. Een foto van de verpakking en de inhoud zonder persoonsgegevens zou ons helpen. Als u de verpakking niet meer hebt, laat het ons gerust weten.",
  ],
  wear: [
    "Nous sommes désolés pour ce problème. Pourriez-vous préciser quand et dans quelles circonstances le défaut est apparu et, si possible, joindre une photo ? Notre équipe examinera votre demande.",
    "Sentimos el problema. ¿Podrías indicarnos cuándo y cómo apareció el defecto y, si es posible, adjuntar una foto? Nuestro equipo revisará tu caso.",
    "We’re sorry for the trouble. Could you tell us when and how the issue appeared and include a photo if possible? Our team will review your case.",
    "Das tut uns leid. Wann und unter welchen Umständen ist der Mangel aufgetreten? Wenn möglich, senden Sie uns bitte ein Foto. Unser Team prüft Ihren Fall.",
    "Ci dispiace per il problema. Quando e come si è manifestato il difetto? Se possibile, allega una foto. Il nostro team esaminerà il caso.",
    "Lamentamos o problema. Quando e em que circunstâncias surgiu o defeito? Se possível, envie uma fotografia. A nossa equipa irá analisar o caso.",
    "Wat vervelend. Wanneer en onder welke omstandigheden is het defect ontstaan? Stuur indien mogelijk een foto mee. Ons team bekijkt uw melding.",
  ],
  description: [
    "Nous sommes désolés pour cet écart. Nous allons vérifier la fiche produit. Une photo illustrant la différence nous aiderait à faire la comparaison.",
    "Sentimos la diferencia. Vamos a revisar la ficha del producto. Una foto que muestre la diferencia nos ayudaría a compararlo.",
    "We’re sorry about the discrepancy. We’ll review the product page. A photo showing the difference would help us compare the two.",
    "Die Abweichung tut uns leid. Wir prüfen die Produktseite. Ein Foto des Unterschieds würde uns beim Vergleich helfen.",
    "Ci dispiace per la discrepanza. Controlleremo la scheda prodotto. Una foto della differenza ci aiuterebbe nel confronto.",
    "Lamentamos a diferença. Vamos verificar a página do produto. Uma fotografia da diferença ajudaria na comparação.",
    "Het spijt ons dat het artikel afwijkt. We controleren de productpagina. Een foto van het verschil helpt ons bij de vergelijking.",
  ],
  opened: [
    "Merci pour ces précisions. Nous sommes désolés pour ce désagrément. Nous avons ouvert un dossier pour vérifier ce qui s’est passé et reviendrons vers vous dès que nous aurons du nouveau.",
    "Gracias por los detalles. Sentimos las molestias. Hemos abierto una incidencia para investigar lo ocurrido y te avisaremos en cuanto tengamos novedades.",
    "Thank you for the details. We’re sorry for the inconvenience. We’ve opened a case to investigate and will get back to you as soon as we have an update.",
    "Vielen Dank für die Informationen. Wir entschuldigen uns für die Unannehmlichkeiten. Wir haben eine Prüfung eingeleitet und melden uns, sobald wir mehr wissen.",
    "Grazie per i dettagli. Ci scusiamo per il disagio. Abbiamo aperto una pratica per verificare l’accaduto e ti aggiorneremo appena possibile.",
    "Agradecemos os detalhes. Lamentamos o incómodo. Abrimos um processo para verificar o sucedido e entraremos em contacto assim que tivermos novidades.",
    "Bedankt voor de informatie. Onze excuses voor het ongemak. We hebben een onderzoek gestart en nemen contact met u op zodra er nieuws is.",
  ],
  extra: [
    "Merci de nous avoir prévenus ! Vous pouvez conserver le surplus reçu par erreur, sans frais ni retour.",
    "¡Gracias por avisarnos! Puedes quedarte con lo que has recibido de más, sin coste ni devolución.",
    "Thank you for letting us know! You can keep the extra items at no charge. There’s no need to return them.",
    "Vielen Dank für den Hinweis! Sie können die zu viel erhaltene Ware kostenlos behalten. Eine Rücksendung ist nicht nötig.",
    "Grazie per averci avvisato! Puoi tenere ciò che hai ricevuto in più senza costi né restituzione.",
    "Agradecemos o aviso! Pode ficar com o que recebeu a mais, sem custos nem devolução.",
    "Bedankt voor het melden! U mag het teveel geleverde gratis houden en hoeft het niet terug te sturen.",
  ],
  second: [
    "Votre commande a été expédiée en plusieurs colis. L’article attendu est encore en chemin. Vous pouvez suivre son acheminement ici.",
    "Tu pedido se ha enviado en varios paquetes. El artículo que falta sigue en camino. Puedes seguirlo aquí.",
    "Your order was split into separate parcels. The remaining item is still on its way. You can track it here.",
    "Ihre Bestellung wurde auf mehrere Pakete aufgeteilt. Der fehlende Artikel ist noch unterwegs. Hier können Sie ihn verfolgen.",
    "L’ordine è stato spedito in più pacchi. L’articolo mancante è ancora in viaggio. Puoi seguirlo qui.",
    "A encomenda foi dividida em vários volumes. O artigo em falta está a caminho. Pode acompanhá-lo aqui.",
    "Uw bestelling is in meerdere pakketten verzonden. Het ontbrekende artikel is nog onderweg. U kunt het hier volgen.",
  ],
  offer: [
    "Nous pouvons vous renvoyer le même article à l’adresse initiale, sans frais et sans retour. Confirmez-vous que vous acceptez ce remplacement ?",
    "Podemos reenviarte el mismo artículo a la dirección original sin gastos ni devolución. ¿Confirmas que aceptas el reemplazo?",
    "We can send the same item to the original address free of charge, with no return required. Do you accept this replacement?",
    "Wir können Ihnen denselben Artikel kostenlos an die ursprüngliche Adresse schicken. Eine Rücksendung ist nicht nötig. Sind Sie mit der Ersatzlieferung einverstanden?",
    "Possiamo rispedire lo stesso articolo all’indirizzo originale senza costi né restituzione. Confermi di accettare la sostituzione?",
    "Podemos reenviar o mesmo artigo para a morada inicial sem custos nem devolução. Confirma que aceita a substituição?",
    "We kunnen hetzelfde artikel gratis naar het oorspronkelijke adres sturen. Terugsturen is niet nodig. Gaat u akkoord met deze vervanging?",
  ],
  booked: [
    "Votre remplacement gratuit est confirmé. Nous vous communiquerons le nouveau lien de suivi dès l’expédition.",
    "Tu reemplazo gratuito está confirmado. Te enviaremos el nuevo enlace de seguimiento cuando salga el paquete.",
    "Your free replacement is confirmed. We’ll send you a new tracking link once it ships.",
    "Ihre kostenlose Ersatzlieferung ist bestätigt. Nach dem Versand senden wir Ihnen den neuen Link zur Sendungsverfolgung.",
    "La sostituzione gratuita è confermata. Ti invieremo il nuovo link di tracciamento alla spedizione.",
    "A substituição gratuita está confirmada. Enviaremos o novo link de seguimento após o envio.",
    "Uw gratis vervanging is bevestigd. Na verzending sturen we u de nieuwe volglink.",
  ],
  tracking: [
    "Votre article de remplacement a été expédié. Voici votre nouveau lien de suivi.",
    "Tu reemplazo ya se ha enviado. Aquí tienes el nuevo enlace de seguimiento.",
    "Your replacement has shipped. Here’s the new tracking link.",
    "Ihr Ersatzartikel wurde versandt. Hier ist Ihr neuer Link zur Sendungsverfolgung.",
    "L’articolo sostitutivo è stato spedito. Ecco il nuovo link di tracciamento.",
    "O artigo de substituição foi enviado. Aqui está o novo link de seguimento.",
    "Uw vervangende artikel is verzonden. Hier is uw nieuwe volglink.",
  ],
  refund: [
    "Nous avons bien reçu votre demande de remboursement. Notre équipe va examiner votre dossier et reviendra vers vous.",
    "Hemos recibido tu solicitud de reembolso. Nuestro equipo revisará tu caso y te contactará.",
    "We’ve received your refund request. Our team will review your case and get back to you.",
    "Wir haben Ihre Erstattungsanfrage erhalten. Unser Team prüft Ihren Fall und meldet sich bei Ihnen.",
    "Abbiamo ricevuto la richiesta di rimborso. Il nostro team esaminerà il caso e ti ricontatterà.",
    "Recebemos o pedido de reembolso. A nossa equipa vai analisar o caso e entrar em contacto.",
    "We hebben uw verzoek om terugbetaling ontvangen. Ons team bekijkt uw melding en neemt contact met u op.",
  ],
};
export function message(lang: SavLanguage, key: Exclude<Choice, "manual">, link?: string) {
  const index = ["fr", "es", "en", "de", "it", "pt", "nl"].indexOf(lang);
  return [`${copy[lang].hello},`, messages[key][index], link, copy[lang].bye]
    .filter(Boolean)
    .join("\n\n");
}
