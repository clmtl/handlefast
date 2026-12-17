import type { SavLanguage } from "./savCopy";

type Text = {
  date: string;
  bands: Record<0 | 8 | 12 | 16, string>;
  unknown: string;
  estimate: string;
  check: string;
  condition: string;
  transit: string;
  thanks: string;
};
export const deadlineCopy = {
  fr: {
    date: "Je comprends que vous souhaitiez recevoir votre colis au plus tard le @.",
    bands: {
      16: "Si les délais habituels sont respectés, vous devriez recevoir votre colis à temps. Nous ne pouvons toutefois pas garantir une date précise.",
      12: "Vous avez de bonnes chances de recevoir votre colis à temps, sans que nous puissions le garantir.",
      8: "Une livraison à temps reste possible, mais le délai est serré. Nous ne pouvons pas vous la garantir.",
      0: "Une livraison à temps paraît très peu probable. Nous préférons vous en informer pour vous éviter une déception.",
    },
    unknown:
      "Nous ne disposons pas encore d’une estimation suffisamment précise pour vous confirmer une livraison à temps.",
    estimate:
      "Le transporteur prévoit actuellement une livraison le @. Cette date reste indicative.",
    check:
      "Nous avons demandé à notre équipe logistique de vérifier si cette date est possible et si le traitement peut être accéléré sans frais. Nous reviendrons vers vous dès que nous aurons une réponse.",
    condition:
      "Nous avons bien noté votre demande d’annulation si cette date est impossible à respecter. L’annulation n’est pas encore confirmée.",
    transit:
      "Le transporteur a déjà pris en charge votre colis. Nous ne pouvons plus interrompre la livraison. S’il arrive trop tard, vous pourrez nous recontacter dès réception pour organiser un retour.",
    thanks: "Merci pour votre intérêt pour nos produits !",
  },
  es: {
    date: "Entendemos que necesitas recibir tu paquete como muy tarde el @.",
    bands: {
      16: "Con los plazos habituales, deberías recibirlo a tiempo, aunque no podemos garantizar una fecha exacta.",
      12: "Hay buenas posibilidades de que llegue a tiempo, pero no podemos garantizarlo.",
      8: "Podría llegar a tiempo, aunque el plazo es ajustado y no podemos garantizarlo.",
      0: "Es muy poco probable que llegue a tiempo. Preferimos avisarte para evitarte una decepción.",
    },
    unknown: "Aún no disponemos de una estimación fiable para confirmar la entrega a tiempo.",
    estimate: "El transportista prevé la entrega el @. La fecha es orientativa.",
    check:
      "Hemos pedido a nuestro equipo de logística que compruebe si es posible cumplir esa fecha y agilizar el trámite sin coste. Te avisaremos en cuanto tengamos noticias.",
    condition:
      "Hemos anotado tu solicitud de cancelación si resulta imposible cumplir esa fecha. La cancelación aún no está confirmada.",
    transit:
      "El transportista ya tiene tu paquete y no podemos detener la entrega. Si llega tarde, contacta con nosotros al recibirlo para organizar una devolución.",
    thanks: "¡Gracias por tu interés en nuestros productos!",
  },
  de: {
    date: "Wir verstehen, dass Sie Ihr Paket spätestens am @ benötigen.",
    bands: {
      16: "Bei den üblichen Lieferzeiten sollten Sie Ihr Paket rechtzeitig erhalten. Eine Garantie können wir leider nicht geben.",
      12: "Die Chancen für eine rechtzeitige Zustellung stehen gut, eine Garantie gibt es jedoch nicht.",
      8: "Eine rechtzeitige Lieferung ist möglich, aber die Zeit ist knapp. Wir können sie nicht garantieren.",
      0: "Eine rechtzeitige Lieferung ist sehr unwahrscheinlich. Wir möchten Ihnen eine Enttäuschung ersparen.",
    },
    unknown:
      "Ohne eine verlässliche Prognose können wir die rechtzeitige Zustellung nicht bestätigen.",
    estimate: "Der Zusteller erwartet die Lieferung am @. Dieser Termin ist unverbindlich.",
    check:
      "Wir haben unser Logistikteam gebeten, den Termin und eine mögliche kostenfreie Beschleunigung zu prüfen. Wir melden uns, sobald wir eine Antwort haben.",
    condition:
      "Falls dieser Termin unmöglich ist, wünschen Sie eine Stornierung. Diese ist noch nicht bestätigt.",
    transit:
      "Ihr Paket wurde bereits dem Zusteller übergeben. Wir können den Versand nicht mehr stoppen. Sollte es zu spät ankommen, helfen wir Ihnen nach Erhalt bei der Rücksendung.",
    thanks: "Vielen Dank für Ihr Interesse an unseren Produkten!",
  },
  en: {
    date: "We understand you need your parcel by @.",
    bands: {
      16: "With our usual delivery times it should arrive in time, although we can’t guarantee an exact date.",
      12: "There’s a good chance it will arrive in time, but we can’t guarantee it.",
      8: "It may arrive in time, but it’s a tight window and we can’t guarantee it.",
      0: "It’s very unlikely to arrive in time. We wanted to let you know to avoid disappointment.",
    },
    unknown: "We don’t have a reliable estimate yet to confirm delivery in time.",
    estimate: "The carrier currently expects delivery on @. This is an estimate.",
    check:
      "We’ve asked our logistics team whether this date is feasible and whether processing can be expedited at no cost. We’ll get back to you as soon as we hear from them.",
    condition:
      "We’ve noted your request to cancel if meeting that date is impossible. Cancellation hasn’t been confirmed yet.",
    transit:
      "Your parcel is already with the carrier and we can no longer stop delivery. If it arrives too late, please contact us when you receive it so we can help with a return.",
    thanks: "Thank you for your interest in our products!",
  },
  it: {
    date: "Comprendiamo che desidera ricevere il pacco entro il @.",
    bands: {
      16: "Con i tempi abituali dovrebbe arrivare in tempo, ma non possiamo garantire una data precisa.",
      12: "Ci sono buone probabilità che arrivi in tempo, senza garanzia.",
      8: "Potrebbe arrivare in tempo, ma i tempi sono stretti e non possiamo garantirlo.",
      0: "È molto improbabile che arrivi in tempo. Preferiamo avvisarla per evitare delusioni.",
    },
    unknown: "Non abbiamo ancora una stima affidabile per confermare la consegna in tempo.",
    estimate: "Il corriere prevede la consegna il @. La data è indicativa.",
    check:
      "Abbiamo chiesto al reparto logistico di verificare la data e la possibilità di accelerare la procedura senza costi. La aggiorneremo appena possibile.",
    condition:
      "Abbiamo preso nota della richiesta di annullamento se la data fosse impossibile da rispettare. L’annullamento non è ancora confermato.",
    transit:
      "Il pacco è già stato affidato al corriere e non possiamo fermarlo. Se arriva tardi, ci contatti alla consegna per organizzare il reso.",
    thanks: "Grazie per il suo interesse nei nostri prodotti!",
  },
  pt: {
    date: "Compreendemos que precisa de receber a encomenda até @.",
    bands: {
      16: "Dentro dos prazos habituais deverá chegar a tempo, mas não podemos garantir uma data exata.",
      12: "Há boas hipóteses de chegar a tempo, mas não é garantido.",
      8: "Poderá chegar a tempo, mas o prazo é apertado e não podemos garantir a entrega nessa data.",
      0: "É muito pouco provável que chegue a tempo. Preferimos avisar para evitar uma desilusão.",
    },
    unknown: "Ainda não temos uma estimativa fiável para confirmar a entrega a tempo.",
    estimate: "A transportadora prevê a entrega para @. A data é indicativa.",
    check:
      "Pedimos à logística que verifique o prazo e a possibilidade de acelerar o processo sem custos. Voltaremos a contactar assim que houver resposta.",
    condition:
      "Registámos o pedido de cancelamento se for impossível cumprir este prazo. O cancelamento ainda não foi confirmado.",
    transit:
      "A encomenda já está com a transportadora e não podemos interromper a entrega. Se chegar tarde, contacte-nos após a receção para organizar a devolução.",
    thanks: "Agradecemos o seu interesse nos nossos produtos!",
  },
  nl: {
    date: "We begrijpen dat u uw pakket uiterlijk op @ nodig hebt.",
    bands: {
      16: "Bij de gebruikelijke levertijden zou het op tijd moeten aankomen, maar we kunnen geen exacte datum garanderen.",
      12: "De kans is groot dat het op tijd aankomt, maar we kunnen dit niet garanderen.",
      8: "Het kan nog op tijd aankomen, maar de tijd is krap en we kunnen dit niet garanderen.",
      0: "Het is erg onwaarschijnlijk dat het op tijd aankomt. We willen u graag een teleurstelling besparen.",
    },
    unknown: "We hebben nog geen betrouwbare schatting om tijdige bezorging te bevestigen.",
    estimate: "De vervoerder verwacht uw pakket op @ te bezorgen. Dit is een schatting.",
    check:
      "We hebben ons logistieke team gevraagd of de datum haalbaar is en of de verwerking kosteloos kan worden versneld. We nemen contact op zodra we antwoord hebben.",
    condition:
      "We hebben uw verzoek om te annuleren als de datum onmogelijk blijkt genoteerd. De annulering is nog niet bevestigd.",
    transit:
      "Uw pakket is al bij de vervoerder en we kunnen de bezorging niet meer stoppen. Neem bij een te late levering na ontvangst contact op voor een retour.",
    thanks: "Bedankt voor uw interesse in onze producten!",
  },
} satisfies Record<SavLanguage, Text>;
