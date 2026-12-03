import { v } from "convex/values";
import type { Category } from "./emailClassificationPolicy";

type Step = {
  id: string;
  label: string;
  instructions: string;
  template: string;
  confirmation?: string;
};

type Procedure = {
  id: string;
  group: string;
  label: string;
  categories: Category[];
  steps: Step[];
};

const prePurchase = "Avant l’achat";
const order = "Commande et suivi";
const changes = "Annulations et modifications";
const delivery = "Incidents de livraison";
const product = "Réclamations produit";
const returns = "Retours";
const notices = "Notifications de suivi";
const reply = (
  id: string,
  label: string,
  instructions: string,
  template: string,
  confirmation?: string,
): Step => ({ id, label, instructions, template, confirmation });

export const savProcedures: Procedure[] = [
  {
    id: "price_objection",
    group: prePurchase,
    label: "Objection sur le prix",
    categories: ["other"],
    steps: [
      reply(
        "reply",
        "Expliquer le prix",
        "Répondre avec les arguments de marque vérifiables.",
        "Bonjour [prénom], merci pour votre intérêt. Je comprends que le prix compte dans votre décision. [Expliquer la valeur du produit et les engagements réels de la boutique.] Si vous hésitez entre deux options, je peux vous aider à choisir celle qui vous convient.",
      ),
    ],
  },
  {
    id: "discount_request",
    group: prePurchase,
    label: "Demande de code promo",
    categories: ["other"],
    steps: [
      reply(
        "reply",
        "Répondre sur l’offre",
        "Vérifier le code, sa réduction et sa date de fin dans la politique de la boutique.",
        "Bonjour [prénom], merci de vous intéresser à nos produits. [Si une offre est active : le code [code] vous donne [avantage] jusqu’au [date], selon [conditions].] Si vous avez besoin d’aide pour passer commande, je reste à votre disposition.",
      ),
    ],
  },
  {
    id: "marketplace_comparison",
    group: prePurchase,
    label: "Produit similaire vu ailleurs",
    categories: ["other"],
    steps: [
      reply(
        "reply",
        "Expliquer la différence",
        "S’appuyer sur les caractéristiques et engagements confirmés par la boutique.",
        "Bonjour [prénom], c’est une question tout à fait légitime. Voici ce que nous pouvons vous confirmer sur cet article et le service qui l’accompagne : [caractéristiques et engagements vérifiés]. Je peux aussi vous renseigner sur un point précis si vous le souhaitez.",
      ),
    ],
  },
  {
    id: "shipping_country",
    group: prePurchase,
    label: "Livraison dans un pays",
    categories: ["other"],
    steps: [
      reply(
        "available",
        "Pays desservi",
        "Vérifier que la destination est desservie et que le délai est connu.",
        "Bonjour [prénom], nous livrons bien en [destination]. Le délai estimé est de [délai confirmé]. Vous pouvez retrouver nos produits ici [boutique]. Je reste disponible si vous avez une question avant de commander.",
      ),
      reply(
        "unavailable",
        "Pays non desservi",
        "Vérifier que la destination est exclue de la politique de livraison.",
        "Bonjour [prénom], merci pour votre message. Nous ne livrons pas actuellement en [destination]. Vous pouvez retrouver nos destinations desservies ici [lien si disponible]. Je reste à votre disposition pour toute question.",
      ),
    ],
  },
  {
    id: "shipping_estimate",
    group: prePurchase,
    label: "Délais de livraison",
    categories: ["other", "order_status"],
    steps: [
      reply(
        "reply",
        "Donner le délai estimatif",
        "Consulter les délais par destination et distinguer préparation et transit.",
        "Bonjour [prénom], nos délais varient selon la destination et l’article. Pour [destination], il faut compter environ [délai confirmé], à partir de [point de départ applicable]. [Indiquer comment suivre la commande après expédition, si prévu.]",
      ),
    ],
  },
  {
    id: "cancel_order",
    group: changes,
    label: "Annulation de commande",
    categories: ["cancellation_change", "refund"],
    steps: [
      reply(
        "review",
        "Vérifier l’annulation",
        "Vérifier la commande, l’expédition et la politique. L’équipe effectue l’annulation et le remboursement applicable dans Shopify.",
        "Accuser réception et expliquer la prochaine vérification. Demander les précisions nécessaires, sans confirmer une annulation ou un remboursement.",
      ),
      reply(
        "confirmed",
        "Confirmer l’annulation",
        "Vérifier ce qui a effectivement été annulé et remboursé.",
        "Bonjour [prénom], je vous confirme l’annulation de [commande ou article]. [Si un remboursement a été effectué : il a été lancé sur le moyen de paiement utilisé lors de l’achat, pour [montant vérifié].] Je reste disponible si vous avez une question.",
        "J’ai vérifié l’annulation et le résultat du remboursement applicable.",
      ),
    ],
  },
  {
    id: "change_order",
    group: changes,
    label: "Modification de commande",
    categories: ["cancellation_change"],
    steps: [
      reply(
        "review",
        "Vérifier la modification",
        "Confirmer le changement souhaité, identifier la commande et vérifier si elle est déjà expédiée.",
        "Accuser réception et demander la précision manquante. Indiquer que l’équipe vérifie si la modification est encore possible.",
      ),
      reply(
        "confirmed",
        "Confirmer la modification",
        "Effectuer la modification dans Shopify et vérifier le résultat.",
        "Bonjour [prénom], votre commande [référence] a bien été mise à jour avec [changement vérifié]. [Préciser la suite de l’expédition si elle est connue.] Merci pour votre message et bonne journée.",
        "J’ai effectué et vérifié la modification.",
      ),
      reply(
        "shipped_item",
        "Article à modifier, colis expédié",
        "Vérifier que la commande est déjà expédiée et consulter la politique de retour.",
        "Bonjour [prénom], votre colis est déjà en route et nous ne pouvons plus modifier l’article à ce stade. Vous pouvez suivre l’envoi ici [suivi vérifié]. À réception, [indiquer les options de retour applicables].",
      ),
      reply(
        "shipped_address",
        "Adresse à modifier, colis expédié",
        "Vérifier l’expédition, les options du transporteur et la règle de réexpédition.",
        "Bonjour [prénom], le transporteur a déjà pris en charge le colis. Vous pouvez le contacter avec [suivi] pour vérifier les options de réacheminement. Si le colis revient chez nous, [indiquer le parcours de réexpédition applicable].",
      ),
    ],
  },
  {
    id: "order_lookup",
    group: order,
    label: "Commande introuvable",
    categories: ["order_status", "delivery_issue"],
    steps: [
      reply(
        "reply",
        "Demander les informations de recherche",
        "Demander seulement les éléments manquants. Vérifier l’identité avant de communiquer des détails de commande.",
        "Bonjour [prénom], merci pour votre message. Pour retrouver votre commande, pourriez-vous me communiquer [numéro de commande et identifiant d’achat manquant] ? Je pourrai ainsi reprendre la vérification.",
      ),
    ],
  },
  {
    id: "order_confirmation",
    group: order,
    label: "Confirmation de commande non reçue",
    categories: ["order_status"],
    steps: [
      reply(
        "reply",
        "Retrouver la confirmation",
        "Vérifier la commande et l’identité. Si elle est en préparation, donner le délai et annoncer l’e-mail de suivi à l’expédition.",
        "Bonjour [prénom], votre commande [référence] est bien enregistrée. [Indiquer son état vérifié et rappeler le délai applicable si nécessaire.]",
      ),
    ],
  },
  {
    id: "order_tracking",
    group: order,
    label: "Où est mon colis ?",
    categories: ["order_status", "delivery_issue"],
    steps: [
      reply(
        "update",
        "Renseigner le client sur le délai et le suivi",
        "Rappeler le délai annoncé et transmettre le lien disponible. Donner une estimation vérifiée si elle est disponible et indiquer quand demander une vérification.",
        "Bonjour [prénom], je comprends que cette attente vous inquiète. [Délai annoncé et lien de suivi disponible.] [Information connue sur la date et prochaine étape.]",
      ),
      reply(
        "preparing",
        "Commande en préparation",
        "Confirmer la réception de la commande, rappeler les délais et annoncer l’e-mail de suivi dès l’expédition.",
        "Bonjour [prénom], votre commande [référence] a bien été reçue et est en préparation. [Rappeler les délais applicables.] Dès son expédition, vous recevrez un e-mail avec votre numéro de suivi.",
      ),
      reply(
        "shipped",
        "Commande expédiée",
        "Vérifier l’état de l’envoi, son lien de suivi et le délai estimatif de la boutique.",
        "Bonjour [prénom], votre commande [référence] a bien été expédiée. Vous pouvez suivre son trajet ici [suivi]. [Rappeler le délai estimatif applicable s’il est connu.] Je reste disponible si vous avez besoin d’aide.",
      ),
      reply(
        "delayed",
        "Livraison retardée",
        "Vérifier le retard, le dernier événement et la date de relance applicable.",
        "Bonjour [prénom], je comprends que cette attente soit frustrante. Voici la dernière mise à jour de votre commande [suivi et cause vérifiée, si connue]. Si le suivi n’évolue pas d’ici [délai configuré], répondez à ce message et nous reprendrons la vérification.",
      ),
      reply(
        "pickup",
        "Disponible en point de retrait",
        "Vérifier que le colis est disponible au retrait et consulter l’adresse et l’échéance.",
        "Bonjour [prénom], votre colis est disponible en point de retrait. Le suivi [lien vérifié] vous permet de consulter les modalités communiquées par le transporteur. Votre numéro de suivi est [numéro].",
      ),
    ],
  },
  {
    id: "stalled_parcel",
    group: delivery,
    label: "Suivi bloqué ou colis perdu",
    categories: ["delivery_issue", "order_status", "refund"],
    steps: [
      reply(
        "investigate",
        "Ouvrir une recherche",
        "Vérifier la date du dernier mouvement et le seuil de suivi immobile. Ouvrir une recherche auprès du transporteur, de la logistique ou du fournisseur.",
        "Bonjour [prénom], le suivi de votre colis n’a pas évolué depuis [dernier événement]. Je comprends votre attente. [Si la recherche est confirmée : nous avons demandé des précisions au transporteur et reviendrons vers vous dès que nous aurons une réponse.]",
        "J’ai fait remonter le dossier au transporteur, à la logistique ou au fournisseur.",
      ),
      reply(
        "reshipped",
        "Confirmer le renvoi",
        "Vérifier que le colis a été déclaré perdu et que le nouvel envoi a été lancé.",
        "Bonjour [prénom], le transporteur a confirmé que votre colis [référence] a été égaré. Nous avons lancé un nouvel envoi pour vous. [Communiquer le nouveau suivi s’il est disponible.] Merci pour votre patience.",
        "Le colis a été déclaré perdu et j’ai vérifié que le renvoi a été lancé.",
      ),
      reply(
        "refunded",
        "Confirmer le remboursement faute de stock",
        "Vérifier la rupture et le remboursement réellement effectué ainsi que le sort des autres articles.",
        "Bonjour [prénom], l’article [article] n’est plus en stock pour un renvoi. Le remboursement de [montant vérifié] a été effectué sur le moyen de paiement utilisé. [Préciser le sort des autres articles s’il est connu.] Merci pour votre patience.",
        "J’ai vérifié la rupture de stock et le remboursement.",
      ),
    ],
  },
  {
    id: "returned_to_sender",
    group: delivery,
    label: "Colis retourné à l’expéditeur",
    categories: ["delivery_issue"],
    steps: [
      reply(
        "address",
        "Vérifier l’adresse",
        "Vérifier le retour transporteur et demander au client de confirmer son adresse complète.",
        "Bonjour [prénom], le suivi indique que votre colis est retourné à l’expéditeur. Pour préparer la suite, pouvez-vous nous confirmer votre adresse de livraison complète ? Nous pourrons alors vérifier les options de réexpédition.",
      ),
      reply(
        "address_error",
        "Traiter une erreur d’adresse",
        "Appliquer la règle de réexpédition configurée. Si des frais sont prévus, vérifier leur montant et obtenir l’accord du client avant le renvoi.",
        "Expliquer le résultat de la vérification d’adresse et demander sa correction. Mentionner les frais de port et manutention uniquement selon la règle confirmée.",
      ),
      reply(
        "reshipped",
        "Confirmer la réexpédition",
        "Faire confirmer le renvoi par le fournisseur ou l’équipe logistique à l’adresse validée.",
        "Bonjour [prénom], merci pour la confirmation de votre adresse. Nous avons lancé la réexpédition. [Confirmer les frais convenus et communiquer le nouveau suivi s’il est disponible.] Merci encore pour votre patience.",
        "L’adresse a été validée et le renvoi a été lancé avec les conditions convenues.",
      ),
    ],
  },
  {
    id: "delivered_not_received",
    group: delivery,
    label: "Colis marqué livré mais non reçu",
    categories: ["delivery_issue"],
    steps: [
      reply(
        "verify",
        "Vérifier la livraison",
        "Contrôler le scan de livraison et l’identité. Demander confirmation de l’adresse et inviter le client à vérifier auprès des voisins et du transporteur.",
        "Expliquer le résultat du suivi tout en reconnaissant que le client ne trouve pas le colis. Demander les vérifications utiles.",
      ),
      reply(
        "declaration",
        "Demander l’attestation",
        "Si le client confirme ne rien avoir reçu, lui demander une attestation de non-livraison signée. Partager le modèle de la boutique si configuré.",
        "Expliquer pourquoi l’attestation est nécessaire et comment la transmettre. Inclure son lien si disponible.",
      ),
      reply(
        "reshipped",
        "Confirmer le renvoi",
        "Contrôler l’attestation signée avant de faire lancer un nouvel envoi.",
        "Remercier le client pour l’attestation et confirmer le renvoi effectué. Préciser le suivi vérifié si disponible.",
        "J’ai vérifié l’attestation et le lancement du renvoi.",
      ),
    ],
  },
  {
    id: "defective_item",
    group: product,
    label: "Produit défectueux",
    categories: ["damaged_item", "warranty", "refund"],
    steps: [
      reply(
        "evidence",
        "Demander une photo ou vidéo",
        "Demander une preuve du défaut et vérifier les options prévues. Présenter le renvoi si c’est une solution adaptée et autorisée. Respecter le choix du client et le remboursement prévu par la procédure.",
        "Bonjour [prénom], je suis désolé que votre article soit arrivé dans cet état. Pourriez-vous nous envoyer une photo ou une courte vidéo montrant le défaut ? [Présenter uniquement la solution applicable selon la procédure et le choix du client.]",
      ),
      reply(
        "reshipped",
        "Confirmer le renvoi",
        "Vérifier la preuve, la transmettre à la logistique ou au fournisseur et vérifier le renvoi gratuit.",
        "Bonjour [prénom], merci pour les éléments transmis. Un remplacement a bien été lancé pour votre article. [Ajouter le suivi, le délai et le geste uniquement s’ils sont confirmés.] Je reste à votre disposition si besoin.",
        "J’ai vérifié la preuve et le lancement du renvoi.",
      ),
      reply(
        "refunded",
        "Confirmer le remboursement",
        "Vérifier la preuve, transmettre la réclamation et contrôler le remboursement de l’article.",
        "Bonjour [prénom], merci pour votre retour. Je vous confirme que le remboursement de [article] a été effectué sur le moyen de paiement utilisé lors de votre achat. [Donner le délai s’il est vérifié.]",
        "J’ai vérifié la preuve et le remboursement.",
      ),
    ],
  },
  {
    id: "wrong_item",
    group: product,
    label: "Mauvais article reçu",
    categories: ["wrong_or_missing_item", "refund"],
    steps: [
      reply(
        "evidence",
        "Demander une photo et la préférence",
        "Demander une preuve de l’article reçu et le choix du client. Vérifier si la boutique autorise de conserver l’article contre un geste.",
        "Demander une photo du produit et les informations d’identification nécessaires. Présenter seulement les options disponibles.",
      ),
      reply(
        "offer",
        "Proposer un geste commercial",
        "Vérifier que le geste est autorisé et préciser le pourcentage configuré. Attendre l’accord avant l’application.",
        "Présenter la possibilité de conserver l’article contre le geste confirmé, avec ses conditions.",
      ),
      reply(
        "compensated",
        "Confirmer le geste commercial",
        "Appliquer le geste accepté et, si pertinent, faire une demande d’indemnisation au fournisseur.",
        "Confirmer le geste réellement appliqué et ses modalités.",
        "Le client a accepté le geste et j’ai vérifié son application.",
      ),
      reply(
        "reshipped",
        "Confirmer le bon article en renvoi",
        "Vérifier la preuve, transmettre la réclamation et faire lancer le renvoi gratuit.",
        "Confirmer le renvoi du bon article et indiquer le suivi s’il est disponible.",
        "J’ai vérifié la preuve et le lancement du renvoi.",
      ),
      reply(
        "refunded",
        "Confirmer le remboursement",
        "Vérifier la preuve, transmettre la réclamation et contrôler le remboursement de l’article concerné.",
        "Confirmer le remboursement vérifié de l’article et sa modalité.",
        "J’ai vérifié la preuve et le remboursement.",
      ),
    ],
  },
  {
    id: "missing_item",
    group: product,
    label: "Article manquant",
    categories: ["wrong_or_missing_item", "refund"],
    steps: [
      reply(
        "evidence",
        "Vérifier le contenu et le colis",
        "Demander des photos du contenu reçu, du colis et de son étiquette, ainsi que la solution préférée.",
        "Reconnaître l’article manquant signalé et demander seulement les preuves et informations qui manquent.",
      ),
      reply(
        "reshipped",
        "Confirmer le renvoi de l’article manquant",
        "Vérifier la preuve et transmettre le dossier à la logistique pour un renvoi gratuit de l’article manquant.",
        "Confirmer le renvoi de l’article manquant et le nouveau suivi s’il est disponible.",
        "J’ai vérifié les éléments reçus et le lancement du renvoi.",
      ),
      reply(
        "refunded",
        "Confirmer le remboursement de l’article manquant",
        "Vérifier la preuve et contrôler le remboursement limité à l’article manquant.",
        "Confirmer le remboursement de l’article manquant et préciser sa modalité si connue.",
        "J’ai vérifié les éléments reçus et le remboursement.",
      ),
    ],
  },
  {
    id: "damaged_packaging",
    group: product,
    label: "Emballage abîmé, produit intact",
    categories: ["damaged_item", "delivery_issue"],
    steps: [
      reply(
        "reply",
        "Répondre au signalement",
        "Vérifier que le client indique que le contenu est intact et transmettre le signalement à la logistique.",
        "Bonjour [prénom], merci de nous avoir signalé l’état de l’emballage. Je suis soulagé que l’article soit arrivé intact. [Indiquer la remontée à l’équipe logistique si elle est confirmée.] Si vous remarquez un défaut sur le produit, répondez à ce message pour que nous puissions vous aider.",
      ),
    ],
  },
  {
    id: "return_request",
    group: returns,
    label: "Retour, échange ou alternative",
    categories: ["return_exchange", "refund"],
    steps: [
      reply(
        "intake",
        "Accueillir la demande de retour",
        "Vérifier le délai, l’état du produit et les cas d’exonération. Demander le motif s’il manque et proposer les alternatives activées si pertinentes.",
        "Accuser réception, demander le motif utile et, selon la politique, présenter l’échange ou le bon d’achat. Si le client confirme son retour, lui donner la suite sans imposer d’alternative.",
      ),
      reply(
        "alternative",
        "Proposer une alternative",
        "Appliquer le parcours configuré. Présenter uniquement une alternative autorisée et ne pas retarder un retour déjà confirmé.",
        "Proposer l’échange gratuit ou payant, le bon d’achat ou le remboursement partiel prévu. Indiquer clairement les conditions de l’option.",
      ),
      reply(
        "paid_exchange",
        "Proposer un échange payant",
        "Vérifier le prix et les conditions de l’échange payant configuré.",
        "Présenter l’échange payant et les modalités confirmées si le client souhaite examiner une alternative.",
      ),
      reply(
        "free_exchange",
        "Proposer un échange gratuit",
        "Vérifier que l’échange gratuit est autorisé et que la variante est disponible.",
        "Proposer un échange sans frais avec les conditions et la prochaine étape.",
      ),
      reply(
        "partial_first",
        "Proposer un premier remboursement partiel",
        "Vérifier le premier pourcentage et les articles éligibles dans la politique de la boutique.",
        "Présenter le montant confirmé si le client préfère conserver l’article et expliquer comment accepter l’offre.",
      ),
      reply(
        "partial_final",
        "Proposer le dernier geste ou un retour",
        "Vérifier le dernier pourcentage, les frais éventuels et les cas d’exonération. Donner les instructions de retour si le client a déjà choisi le retour.",
        "Présenter le dernier geste configuré et expliquer clairement l’option de retour avec ses frais confirmés.",
      ),
      reply(
        "instructions",
        "Donner les instructions de retour",
        "Appliquer les conditions, l’adresse, les frais et les exceptions configurés. Dans la version courte, passer directement à cette étape après qualification.",
        "Expliquer comment préparer le colis, où le renvoyer et quelles sont les prochaines étapes. Inclure seulement les frais et délais confirmés.",
      ),
      reply(
        "completed",
        "Confirmer le traitement",
        "Contrôler la réception éventuelle du retour et vérifier le remboursement, l’échange ou le bon d’achat réellement appliqué.",
        "Confirmer le résultat du traitement et préciser les modalités vérifiées.",
        "J’ai vérifié que le remboursement, l’échange ou le bon d’achat a bien été traité.",
      ),
    ],
  },
  {
    id: "notify_pickup",
    group: notices,
    label: "Colis disponible au retrait",
    categories: ["order_status"],
    steps: [
      reply(
        "notice",
        "Informer du retrait",
        "Vérifier que le transporteur indique que le colis est disponible.",
        "Bonjour, votre colis est disponible en point de retrait. Vous pouvez consulter le suivi pour retrouver les modalités de collecte. Votre numéro de suivi est [numéro].",
      ),
    ],
  },
  {
    id: "notify_exception",
    group: notices,
    label: "Exception de livraison",
    categories: ["delivery_issue"],
    steps: [
      reply(
        "notice",
        "Informer de l’exception",
        "Vérifier l’exception et les informations du transporteur.",
        "Bonjour, le transporteur a signalé un incident sur la livraison de votre colis. Nous vous invitons à consulter votre suivi pour connaître le dernier état enregistré. Si vous avez besoin d’aide, vous pouvez répondre à ce message ou contacter le transporteur.",
      ),
    ],
  },
  {
    id: "notify_attempt",
    group: notices,
    label: "Tentative de livraison échouée",
    categories: ["delivery_issue"],
    steps: [
      reply(
        "notice",
        "Informer de la tentative",
        "Vérifier la tentative infructueuse et les instructions disponibles.",
        "Bonjour, le transporteur nous indique qu’une tentative de livraison n’a pas abouti. Consultez votre suivi pour connaître les options disponibles. Vous pouvez aussi répondre à ce message si vous avez besoin d’aide.",
      ),
    ],
  },
];

export const savProfileValidator = v.object({
  voice: v.string(),
  brandFacts: v.string(),
  shipping: v.string(),
  discounts: v.string(),
  stalledDays: v.number(),
  returnedAddress: v.string(),
  fulfillmentHandoff: v.optional(v.string()),
  declarationUrl: v.string(),
  wrongItemOffer: v.string(),
  returnPolicy: v.string(),
  returnAddress: v.string(),
  returnOptions: v.string(),
  returnFlow: v.union(v.literal("direct"), v.literal("alternatives"), v.literal("sequential")),
});

export const defaultSavProfile = {
  voice: "Ton humain, empathique et clair. Adapter le registre à la langue du client.",
  brandFacts: "",
  shipping: "",
  discounts: "",
  stalledDays: 7,
  returnedAddress: "",
  fulfillmentHandoff: "",
  declarationUrl: "",
  wrongItemOffer: "",
  returnPolicy: "",
  returnAddress: "",
  returnOptions: "",
  returnFlow: "alternatives" as const,
};

export const savStepOverride = v.object({
  id: v.string(),
  instructions: v.string(),
  template: v.string(),
});
export const trackingNoticeMode = v.union(v.literal("off"), v.literal("review"), v.literal("live"));
export const trackingScenario = v.union(
  v.literal("notify_pickup"),
  v.literal("notify_exception"),
  v.literal("notify_attempt"),
);
export function trackingScenarioFor(status: string): typeof trackingScenario.type | null {
  switch (status) {
    case "AvailableForPickup":
      return "notify_pickup";
    case "Exception":
      return "notify_exception";
    case "DeliveryFailure":
      return "notify_attempt";
    default:
      return null;
  }
}

export const savProcedureOverride = v.object({
  id: v.string(),
  enabled: v.boolean(),
  steps: v.array(savStepOverride),
  notificationMode: v.optional(trackingNoticeMode),
  notificationActivatedAt: v.optional(v.number()),
});
export const savWorkflow = v.object({
  procedureId: v.string(),
  stepId: v.string(),
  receiptId: v.optional(v.id("emailReceipts")),
  confirmed: v.boolean(),
  updatedAt: v.number(),
  updatedBy: v.id("profiles"),
  revision: v.number(),
});

export function effectiveSavProcedures(overrides?: (typeof savProcedureOverride.type)[]) {
  return savProcedures.map((procedure) => {
    const override = overrides?.find((item) => item.id === procedure.id);
    return {
      ...procedure,
      enabled: override?.enabled ?? true,
      notificationMode: override?.notificationMode ?? ("off" as const),
      steps: procedure.steps.map((step) => {
        const custom = override?.steps.find((item) => item.id === step.id);
        return {
          ...step,
          instructions: custom?.instructions ?? step.instructions,
          template: custom?.template ?? step.template,
          confirmation: step.confirmation ?? null,
        };
      }),
    };
  });
}

export function stepAvailable(
  procedureId: string,
  stepId: string,
  profile: typeof savProfileValidator.type,
) {
  if (procedureId === "return_request") {
    if (stepId === "alternative")
      return profile.returnFlow === "alternatives" && Boolean(profile.returnOptions);
    if (["paid_exchange", "free_exchange", "partial_first", "partial_final"].includes(stepId))
      return profile.returnFlow === "sequential" && Boolean(profile.returnOptions);
  }
  if (procedureId === "wrong_item" && ["offer", "compensated"].includes(stepId))
    return Boolean(profile.wrongItemOffer);
  return true;
}
