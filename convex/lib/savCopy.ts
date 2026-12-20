// Process SAV 01. Only vetted copy is rendered. The model never supplies customer-facing text.
export const copy = {
  fr: {
    hello: "Bonjour",
    thanks: "Nous vous remercions pour votre message.",
    prep: "Rassurez-vous, votre commande {order} a bien été enregistrée et est actuellement en cours de préparation. Dès son expédition, vous recevrez un e-mail contenant votre numéro de suivi.",
    label:
      "Les informations d’expédition de votre commande ont bien été enregistrées auprès du transporteur. Le suivi sera actualisé dès la prise en charge de votre colis.",
    moving:
      "Rassurez-vous, votre commande a bien été expédiée et votre colis poursuit son acheminement.",
    local:
      "Bonne nouvelle ! Votre colis est arrivé dans votre pays et a été pris en charge par le transporteur chargé de la livraison finale. Il approche de sa destination !",
    today:
      "Bonne nouvelle ! Après vérification, votre colis est actuellement en cours de livraison. Vous devriez donc le recevoir très prochainement !",
    track: "Suivre mon colis",
    where:
      "Ces délais sont indiqués sur toutes nos fiches produits et dans notre politique de livraison. Une estimation de livraison figure également sous le bouton d’ajout au panier.",
    delay:
      "Pour rappel, nos délais habituels sont de 1 à 3 jours ouvrés pour la préparation et l’expédition, puis de 7 à 12 jours ouvrés pour la livraison, soit 8 à 15 jours ouvrés au total.",
    within: "Votre commande est toujours dans les délais annoncés.",
    missing:
      "Afin de vérifier l’avancement de votre commande, pourriez-vous nous communiquer votre numéro de commande ainsi que l’adresse e-mail utilisée lors de votre achat ?",
    number: "Pourriez-vous nous communiquer votre numéro de commande ?",
    email: "Pourriez-vous nous confirmer l’adresse e-mail utilisée lors de votre achat ?",
    help: "Dès réception de cette information, nous pourrons vérifier l’avancement de votre commande et vous renseigner plus précisément.",
    lost: "Nous sommes sincèrement désolés d’apprendre que vous n’avez pas reçu votre colis. Le suivi indique qu’il a été livré le {date}. Pourriez-vous vérifier votre boîte aux lettres et les alentours de votre domicile, puis vous renseigner auprès de vos voisins, des membres de votre foyer et, le cas échéant, de votre gardien ?",
    lostNext:
      "Si vous ne retrouvez toujours pas votre colis, nous vous invitons à revenir vers nous afin que nous puissions effectuer les démarches nécessaires auprès du transporteur.",
    origin:
      "Effectivement, votre colis a été expédié depuis la Chine. Nous sélectionnons nous-mêmes nos partenaires avec soin et effectuons des contrôles qualité afin de nous assurer que nos articles répondent à nos exigences.",
    quality:
      "Nous comprenons votre inquiétude. Une expédition depuis la Chine n’est pas synonyme de mauvaise qualité. Si vous rencontrez le moindre problème à la réception de votre article, notre équipe reste à votre disposition.",
    closing: "Nous vous remercions pour votre patience et vous souhaitons une excellente journée.",
    service: "Service client",
    bye: "Bien cordialement,",
  },
  es: {
    hello: "Hola",
    thanks: "Muchas gracias por contactar con nosotros.",
    prep: "Te confirmamos que hemos recibido tu pedido {order} y que estamos preparándolo. En cuanto lo enviemos, recibirás un correo con el número de seguimiento.",
    label:
      "El transportista ya ha registrado los datos del envío. El seguimiento se actualizará en cuanto reciba el paquete.",
    moving: "Puedes estar tranquilo, tu pedido ya se ha enviado y sigue en camino.",
    local:
      "¡Buenas noticias! Tu paquete ya ha llegado a tu país y lo ha recibido el transportista encargado de la entrega final. ¡Ya queda menos!",
    today:
      "¡Buenas noticias! Hemos comprobado que tu paquete está en reparto. ¡Deberías recibirlo muy pronto!",
    track: "Seguir mi pedido",
    where:
      "Estos plazos se indican en todas nuestras fichas de producto y en nuestra política de envíos. También puedes consultar una estimación de entrega debajo del botón de añadir al carrito.",
    delay:
      "Te recordamos que el plazo habitual es de 1 a 3 días laborables para preparar y enviar el pedido y de 7 a 12 días laborables para la entrega, es decir, de 8 a 15 días laborables en total.",
    within: "Tu pedido sigue dentro del plazo indicado.",
    missing:
      "¿Podrías facilitarnos tu número de pedido y la dirección de correo electrónico que utilizaste al realizar la compra?",
    number: "¿Podrías facilitarnos tu número de pedido?",
    email:
      "¿Podrías confirmarnos la dirección de correo electrónico que utilizaste al realizar la compra?",
    help: "En cuanto tengamos esa información, podremos comprobar el estado de tu pedido e informarte con mayor precisión.",
    lost: "Sentimos mucho que no hayas recibido tu paquete. Según el seguimiento, figura como entregado el {date}. ¿Podrías revisar tu buzón y los alrededores de tu domicilio y preguntar a tus vecinos, a las personas que viven contigo y, si procede, en conserjería?",
    lostNext:
      "Si no lo encuentras, vuelve a escribirnos para que podamos hacer las comprobaciones necesarias con el transportista.",
    origin:
      "Sí, tu paquete se ha enviado desde China. Seleccionamos personalmente a nuestros colaboradores y realizamos controles de calidad para asegurarnos de que nuestros artículos cumplan nuestros requisitos.",
    quality:
      "Entendemos tu preocupación. Que un producto se envíe desde China no significa que sea de mala calidad. Si tienes algún problema al recibirlo, estamos a tu disposición.",
    closing: "Muchas gracias por tu paciencia. ¡Que tengas un buen día!",
    service: "Atención al cliente",
    bye: "Un cordial saludo,",
  },
  de: {
    hello: "Guten Tag",
    thanks: "Vielen Dank für Ihre Nachricht.",
    prep: "Wir haben Ihre Bestellung {order} erhalten und bereiten sie gerade vor. Sobald sie versendet wurde, erhalten Sie eine E-Mail mit Ihrer Sendungsnummer.",
    label:
      "Die Versanddaten wurden bereits an den Paketdienst übermittelt. Sobald er das Paket übernommen hat, wird die Sendungsverfolgung aktualisiert.",
    moving:
      "Wir können Sie beruhigen. Ihre Bestellung wurde bereits versendet und Ihr Paket ist unterwegs.",
    local:
      "Gute Nachrichten! Ihr Paket ist in Ihrem Land angekommen und wurde vom örtlichen Zustelldienst übernommen. Es ist also schon ganz in Ihrer Nähe.",
    today:
      "Gute Nachrichten! Laut Sendungsverfolgung befindet sich Ihr Paket in der Zustellung. Sie sollten es schon sehr bald erhalten.",
    track: "Sendung verfolgen",
    where:
      "Diese Fristen finden Sie auf allen unseren Produktseiten und in unseren Versandbedingungen. Eine voraussichtliche Lieferzeit sehen Sie auch unter der Schaltfläche „In den Warenkorb“.",
    delay:
      "Vorbereitung und Versand dauern in der Regel 1 bis 3 Arbeitstage. Für die Lieferung kommen 7 bis 12 Arbeitstage hinzu. Insgesamt sind es also 8 bis 15 Arbeitstage.",
    within: "Ihre Bestellung liegt noch im angegebenen Zeitrahmen.",
    missing:
      "Könnten Sie uns bitte Ihre Bestellnummer und die beim Kauf verwendete E-Mail-Adresse mitteilen?",
    number: "Könnten Sie uns bitte Ihre Bestellnummer mitteilen?",
    email: "Könnten Sie uns bitte die beim Kauf verwendete E-Mail-Adresse bestätigen?",
    help: "Sobald uns diese Angaben vorliegen, können wir den Stand Ihrer Bestellung prüfen und Ihnen genauer Auskunft geben.",
    lost: "Es tut uns sehr leid, dass Sie Ihr Paket nicht erhalten haben. Laut Sendungsverfolgung wurde es am {date} zugestellt. Bitte überprüfen Sie Ihren Briefkasten und den Eingangsbereich und fragen Sie bei Ihren Nachbarn, in Ihrem Haushalt und gegebenenfalls beim Hausmeister nach.",
    lostNext:
      "Falls Sie Ihr Paket weiterhin nicht finden, melden Sie sich bitte bei uns, damit wir den Vorgang mit dem Paketdienst klären können.",
    origin:
      "Ja, Ihr Paket wurde aus China versendet. Wir wählen unsere Partner selbst sorgfältig aus und führen Qualitätskontrollen durch, damit unsere Artikel unseren Anforderungen entsprechen.",
    quality:
      "Wir verstehen Ihre Bedenken. Ein Versand aus China bedeutet keineswegs, dass die Qualität schlecht ist. Sollten Sie nach Erhalt ein Problem feststellen, helfen wir Ihnen gerne weiter.",
    closing: "Vielen Dank für Ihre Geduld. Wir wünschen Ihnen einen schönen Tag.",
    service: "Kundenservice",
    bye: "Mit freundlichen Grüßen",
  },
  en: {
    hello: "Hello",
    thanks: "Thank you for getting in touch.",
    prep: "We’ve received your order {order} and are preparing it for dispatch. As soon as it ships, we’ll email you your tracking number.",
    label:
      "The carrier has received the shipping details for your order. Tracking will update once the carrier takes possession of your parcel.",
    moving:
      "We’ve checked your order and can confirm that it has shipped. Your parcel is on its way.",
    local:
      "Good news! Your parcel has arrived in your country and the local carrier has taken it on for final delivery.",
    today:
      "Good news! We’ve checked the tracking and your parcel is out for delivery. It should be with you very soon!",
    track: "Track my parcel",
    where:
      "These time frames are listed on all our product pages and in our shipping policy. An estimated delivery date also appears below the Add to cart button.",
    delay:
      "We usually allow 1 to 3 business days for preparation and dispatch, followed by 7 to 12 business days for delivery. That’s 8 to 15 business days in total.",
    within: "Your order is still within the expected delivery window.",
    missing:
      "Could you please send us your order number and the email address you used at checkout?",
    number: "Could you please send us your order number?",
    email: "Could you please confirm the email address you used at checkout?",
    help: "Once we have this information, we can check your order and give you a more precise update.",
    lost: "We’re very sorry you haven’t received your parcel. Tracking shows it was delivered on {date}. Could you check your mailbox and around your property, and ask your neighbours, anyone in your household and, if applicable, your building’s reception desk?",
    lostNext:
      "If you still can’t find your parcel, please let us know so we can follow up with the carrier.",
    origin:
      "Yes, your parcel was shipped from China. We carefully select our partners ourselves and carry out quality checks to make sure our products meet our standards.",
    quality:
      "We understand your concern. Shipping from China does not imply poor quality. If you have any issues when your item arrives, our team will be happy to help.",
    closing: "Thank you for your patience. Have a lovely day.",
    service: "Customer Service",
    bye: "Kind regards,",
  },
  it: {
    hello: "Buongiorno",
    thanks: "Grazie per averci contattato.",
    prep: "Abbiamo ricevuto il suo ordine {order} e lo stiamo preparando. Al momento della spedizione riceverà un’e-mail con il numero di tracciamento.",
    label:
      "Il corriere ha ricevuto i dati della spedizione. Il tracciamento si aggiornerà non appena il corriere prenderà in carico il pacco.",
    moving: "Le confermiamo che l’ordine è stato spedito e che il pacco è in transito.",
    local:
      "Buone notizie! Il pacco è arrivato nel suo Paese ed è stato preso in carico dal corriere locale per la consegna finale.",
    today:
      "Buone notizie! Abbiamo verificato che il pacco è in consegna. Dovrebbe riceverlo molto presto!",
    track: "Segui il pacco",
    where:
      "Questi tempi sono indicati su tutte le nostre pagine prodotto e nella nostra politica di spedizione. La consegna stimata è visibile anche sotto il pulsante di aggiunta al carrello.",
    delay:
      "Di norma occorrono da 1 a 3 giorni lavorativi per la preparazione e la spedizione e da 7 a 12 giorni lavorativi per la consegna, per un totale di 8–15 giorni lavorativi.",
    within: "Il suo ordine rientra ancora nei tempi previsti.",
    missing:
      "Potrebbe comunicarci il numero dell’ordine e l’indirizzo e-mail utilizzato per l’acquisto?",
    number: "Potrebbe comunicarci il numero dell’ordine?",
    email: "Potrebbe confermarci l’indirizzo e-mail utilizzato per l’acquisto?",
    help: "Con queste informazioni potremo verificare lo stato dell’ordine e darle indicazioni più precise.",
    lost: "Ci dispiace che non abbia ricevuto il pacco. Secondo il tracciamento, risulta consegnato il {date}. Potrebbe controllare la cassetta della posta e l’ingresso e chiedere ai vicini, ai familiari e, se presente, al portiere?",
    lostNext:
      "Se non trova il pacco, ci ricontatti per consentirci di fare le verifiche necessarie con il corriere.",
    origin:
      "Sì, il suo pacco è stato spedito dalla Cina. Selezioniamo personalmente i nostri partner ed effettuiamo controlli di qualità per assicurarci che gli articoli soddisfino i nostri requisiti.",
    quality:
      "Comprendiamo la sua preoccupazione. La spedizione dalla Cina non è sinonimo di scarsa qualità. Se riscontrasse problemi alla consegna, siamo a sua disposizione.",
    closing: "La ringraziamo per la pazienza e le auguriamo una buona giornata.",
    service: "Servizio clienti",
    bye: "Cordiali saluti,",
  },
  pt: {
    hello: "Olá",
    thanks: "Agradecemos a sua mensagem.",
    prep: "Recebemos a sua encomenda {order} e estamos a prepará-la. Assim que for enviada, receberá um e-mail com o código de seguimento.",
    label:
      "A transportadora já registou os dados do envio. O seguimento será atualizado assim que a transportadora receber a encomenda.",
    moving: "Confirmamos que a sua encomenda já foi enviada e se encontra em trânsito.",
    local:
      "Boas notícias! A sua encomenda chegou ao seu país e já está com a transportadora local responsável pela entrega final.",
    today:
      "Boas notícias! Verificámos que a sua encomenda já saiu para entrega. Deverá recebê-la muito em breve!",
    track: "Seguir a minha encomenda",
    where:
      "Estes prazos estão indicados em todas as nossas páginas de produto e na nossa política de envios. A estimativa de entrega também aparece por baixo do botão de adicionar ao carrinho.",
    delay:
      "Os prazos habituais são de 1 a 3 dias úteis para a preparação e o envio e de 7 a 12 dias úteis para a entrega, num total de 8 a 15 dias úteis.",
    within: "A sua encomenda continua dentro do prazo previsto.",
    missing: "Pode indicar-nos o número da encomenda e o endereço de e-mail utilizado na compra?",
    number: "Pode indicar-nos o número da encomenda?",
    email: "Pode confirmar o endereço de e-mail utilizado na compra?",
    help: "Com estes dados poderemos verificar o estado da encomenda e dar-lhe informações mais precisas.",
    lost: "Lamentamos que ainda não tenha recebido a encomenda. Segundo o seguimento, foi entregue a {date}. Pode verificar a caixa do correio e a entrada da sua casa e perguntar aos seus vizinhos, às pessoas que vivem consigo e, se aplicável, na portaria?",
    lostNext:
      "Se ainda não encontrar a encomenda, contacte-nos para que possamos verificar a situação junto da transportadora.",
    origin:
      "Sim, a sua encomenda foi enviada da China. Selecionamos pessoalmente os nossos parceiros e realizamos controlos de qualidade para garantir que os artigos cumprem os nossos requisitos.",
    quality:
      "Compreendemos a sua preocupação. O envio a partir da China não é sinónimo de má qualidade. Se encontrar algum problema ao receber o artigo, estamos ao seu dispor.",
    closing: "Agradecemos a sua paciência e desejamos-lhe um excelente dia.",
    service: "Apoio ao Cliente",
    bye: "Com os melhores cumprimentos,",
  },
  nl: {
    hello: "Goedendag",
    thanks: "Bedankt voor uw bericht.",
    prep: "We hebben uw bestelling {order} ontvangen en maken deze klaar voor verzending. Zodra de bestelling is verzonden, ontvangt u een e-mail met uw volgnummer.",
    label:
      "De vervoerder heeft de verzendgegevens ontvangen. De tracking wordt bijgewerkt zodra de vervoerder het pakket heeft ontvangen.",
    moving: "We hebben het voor u nagekeken. Uw bestelling is verzonden en uw pakket is onderweg.",
    local:
      "Goed nieuws! Uw pakket is in uw land aangekomen en overgedragen aan de plaatselijke bezorgdienst voor de laatste stap van de bezorging.",
    today: "Goed nieuws! Uw pakket is onderweg met de bezorger. U kunt het binnenkort verwachten!",
    track: "Mijn pakket volgen",
    where:
      "U vindt deze termijnen op al onze productpagina’s en in ons verzendbeleid. Een geschatte leverdatum staat ook onder de bestelknop.",
    delay:
      "Voor het klaarmaken en verzenden rekenen we doorgaans 1 tot 3 werkdagen en voor de bezorging 7 tot 12 werkdagen. In totaal duurt dit 8 tot 15 werkdagen.",
    within: "Uw bestelling valt nog binnen de aangegeven termijn.",
    missing:
      "Kunt u ons uw bestelnummer en het e-mailadres waarmee u de bestelling hebt geplaatst doorgeven?",
    number: "Kunt u ons uw bestelnummer doorgeven?",
    email: "Kunt u het e-mailadres waarmee u de bestelling hebt geplaatst bevestigen?",
    help: "Met deze gegevens kunnen we uw bestelling nakijken en u meer informatie geven.",
    lost: "Het spijt ons dat u uw pakket nog niet hebt ontvangen. Volgens de tracking is het op {date} bezorgd. Wilt u uw brievenbus en de omgeving van uw voordeur controleren en navraag doen bij uw buren, huisgenoten en eventueel de huismeester?",
    lostNext:
      "Als u het pakket nog steeds niet kunt vinden, laat het ons dan weten zodat we dit met de vervoerder kunnen uitzoeken.",
    origin:
      "Ja, uw pakket is vanuit China verzonden. We kiezen onze partners zelf zorgvuldig uit en voeren kwaliteitscontroles uit om ervoor te zorgen dat onze producten aan onze eisen voldoen.",
    quality:
      "We begrijpen uw bezorgdheid. Verzending vanuit China betekent niet dat de kwaliteit slecht is. Als u na ontvangst een probleem ondervindt, helpen we u graag.",
    closing: "Bedankt voor uw geduld. We wensen u een fijne dag.",
    service: "Klantenservice",
    bye: "Met vriendelijke groet,",
  },
} as const;
export type SavLanguage = keyof typeof copy;
export function savLanguage(locale: string | null | undefined): SavLanguage | null {
  const key = locale?.split("-")[0]?.toLowerCase();
  return key && Object.hasOwn(copy, key) ? (key as SavLanguage) : null;
}
export function serviceSignature(
  shop: { name: string; supportSignatureName?: string },
  language: SavLanguage,
) {
  const name = shop.supportSignatureName?.trim();
  return [name, `${copy[language].service} | ${shop.name.trim()}`].filter(Boolean).join("\n");
}
