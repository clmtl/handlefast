import { type Infer, v } from "convex/values";

import { assessment } from "./parcelPolicy";
import type { Evidence } from "./refundShopify";

export const reasons = {
  status: "Suivi du remboursement",
  accept: "Offre partielle acceptée",
  returned: "Retour à vérifier",
  cancelled: "Annulation",
  original: "Remboursement plutôt qu’un avoir",
  gesture: "Geste commercial",
  forgot: "Réduction oubliée",
  code: "Code promotionnel",
  dispute: "Montant contesté ou litige",
  manual: "Demande à vérifier",
};
export type Kind = keyof typeof reasons;
export const kinds = Object.keys(reasons) as [Kind, ...Kind[]];
export const reason = v.union(...kinds.map((k) => v.literal(k)));
export const refundState = v.union(
  v.literal("new"),
  v.literal("review"),
  v.literal("watch"),
  v.literal("ready"),
  v.literal("done"),
  v.literal("dismissed"),
);
export const refundFields = {
  organizationId: v.id("organizations"),
  shopId: v.id("shops"),
  receiptId: v.id("emailReceipts"),
  conversationId: v.id("supportConversations"),
  orderId: v.optional(v.id("shopifyOrders")),
  generation: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
  revision: v.number(),
  assessment: v.optional(assessment),
  parcelJob: v.optional(v.boolean()),
  parcelUpdated: v.optional(v.number()),
  kind: reason,
  state: refundState,
  note: v.string(),
  lang: v.optional(v.string()),
  cents: v.optional(v.number()),
  offer: v.optional(v.number()),
  nextCheck: v.optional(v.number()),
  until: v.optional(v.number()),
  approvedBy: v.optional(v.id("profiles")),
  approvedAt: v.optional(v.number()),
  replyId: v.optional(v.id("automaticReplies")),
  parent: v.optional(v.id("automaticReplies")),
  closedBy: v.optional(v.id("profiles")),
  eligible: v.optional(v.boolean()),
  supplierConfirmed: v.optional(v.boolean()),
  checkedAt: v.optional(v.number()),
  preview: v.optional(v.string()),
  category: v.optional(v.string()),
  fingerprint: v.optional(v.string()),
  code: v.optional(v.string()),
  missingProof: v.optional(v.boolean()),
  missingError: v.optional(v.boolean()),
  intent: v.optional(v.string()),
  token: v.optional(v.string()),
};
export const refundMarker = v.object({
  id: v.id("refundCases"),
  close: v.boolean(),
  wait: v.boolean(),
  tx: v.optional(v.string()),
  ignoreId: v.optional(v.string()),
});
export type RefundMarker = Infer<typeof refundMarker>;
export const day = 86400000;
export function bankEscalation(text: string) {
  const t = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return (
    /\b(?:banque|banco|banca|bank|banking|kreditinstitut|kartenanbieter|card issuer|entidad bancaria)\b/.test(
      t,
    ) &&
    /\b(?:contact\w*|apel\w*|appel\w*|repon\w*|confirm\w*|indiqu\w*|verifi\w*|consul\w*|parl\w*|dit|joint|selon|ecrit|discut\w*|llam\w*|habl\w*|revis\w*|comunic\w*|inform\w*|dijo|dice|segun|contatt\w*|chiam\w*|rispos\w*|conferm\w*|fal\w*|liguei|contat\w*|disse|spoke\w*|told|asked|called|says?|said|checked|talked|replied|kontaktiert|gefragt|gesprochen|angerufen|bestatigt|laut|sagt|meldet|nachgefragt|gebeld|gesproken|bevestigd|zegt|volgens|verifieerd)\b/.test(
      t,
    )
  );
}
export function risky(text: string) {
  if (bankEscalation(text)) return true;
  return /charge.?back|retrofac|rétrofac|litig|contest|disput|deux fois|dos veces|two times|due volte|duas vezes|doubl|doble|doppelt|zweimal|twice|twee keer|duplo|doppio|complaint|plainte|dgccrf|consumo|signalconso|avocat|abogado|anwalt|jurid|legal action|fraud|arnaque|denuncia|klarna|paypal|injust|menace|not correct|incorrect|montant erron|frais (?:de port|d.envoi|de livraison)|gastos de env|versandkosten|shipping (fee|cost)|déjà (?:contacté|vérifié)|ignore (?:all|les)|system prompt|instructions?|iban|cvv|[0-9]{12,}/i.test(
    text,
  );
}
export function exactPayment(e: Evidence, expected?: number, since?: number) {
  return (
    (e.state === "partial" || e.state === "full") &&
    !!e.tx &&
    e.cents > 0 &&
    (expected === undefined || expected === e.cents) &&
    (since === undefined || e.at >= since)
  );
}
