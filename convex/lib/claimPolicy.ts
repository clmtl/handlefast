import { type Infer, v } from "convex/values";
export const kinds = [
  "defect",
  "wrong",
  "missing",
  "wear",
  "description",
  "extra",
  "accept",
  "refund",
  "danger",
  "manual",
] as const;
export const kind = v.union(...kinds.map((k) => v.literal(k)));
export const labels = {
  defect: "Défaut à réception",
  wrong: "Mauvaise référence",
  missing: "Article manquant",
  wear: "Défaut après usage",
  description: "Fiche produit à vérifier",
  extra: "Article en trop",
  accept: "Remplacement accepté",
  refund: "Remboursement demandé",
  danger: "Sécurité ou litige",
  manual: "Vérification nécessaire",
};
export const states = [
  "new",
  "scheduled",
  "ready",
  "photos",
  "open",
  "offered",
  "authorized",
  "tracking",
  "review",
  "done",
] as const;
export const claimState = v.union(...states.map((s) => v.literal(s)));
export type State = Infer<typeof claimState>;
export const choices = [
  "ask",
  "label",
  "missing",
  "wear",
  "description",
  "opened",
  "extra",
  "second",
  "offer",
  "booked",
  "tracking",
  "refund",
  "manual",
] as const;
export const choice = v.union(...choices.map((k) => v.literal(k)));
export type Choice = Infer<typeof choice>;
export const analysis = v.object({
  kind,
  locale: v.string(),
  confidence: v.number(),
  line: v.number(),
  extra: v.number(),
  same: v.boolean(),
  wantsReplacement: v.boolean(),
  safeImage: v.boolean(),
  clear: v.boolean(),
  unsafe: v.boolean(),
  mixed: v.boolean(),
  asksRefund: v.boolean(),
});
export type Analysis = Infer<typeof analysis>;
export const spec = v.object({
  item: v.string(),
  quantity: v.literal(1),
  kind: v.union(
    v.literal("wrong"),
    v.literal("defect"),
    v.literal("missing"),
    v.literal("description"),
  ),
  key: v.string(),
});
export const claimFields = {
  organizationId: v.id("organizations"),
  shopId: v.id("shops"),
  conversationId: v.id("supportConversations"),
  receiptId: v.id("emailReceipts"),
  orderId: v.optional(v.id("shopifyOrders")),
  generation: v.optional(v.string()),
  category: v.optional(v.string()),
  revision: v.number(),
  updatedAt: v.number(),
  createdAt: v.number(),
  state: claimState,
  note: v.string(),
  analysis: v.optional(analysis),
  choice: v.optional(choice),
  preview: v.optional(v.string()),
  lang: v.optional(v.string()),
  kind,
  replyId: v.optional(v.id("automaticReplies")),
  parent: v.optional(v.id("automaticReplies")),
  nextCheck: v.optional(v.number()),
  token: v.optional(v.string()),
  checkedAt: v.optional(v.number()),
  effect: v.optional(v.string()),
  spec: v.optional(spec),
  ticketId: v.optional(v.string()),
  fingerprint: v.optional(v.string()),
  openedAt: v.optional(v.number()),
  reminders: v.number(),
  authorizedAt: v.optional(v.number()),
  photoCount: v.number(),
  original: v.optional(v.string()),
  evidenceHash: v.optional(v.string()),
  updatedOrder: v.optional(v.number()),
  cents: v.optional(v.number()),
  item: v.optional(v.string()),
  previous: v.optional(v.id("productClaims")),
  alert: v.optional(v.boolean()),
  handledBy: v.optional(v.id("profiles")),
  link: v.optional(v.string()),
};
export const marker = v.object({
  id: v.id("productClaims"),
  wait: v.boolean(),
  ignoreId: v.optional(v.string()),
  earlier: v.optional(v.array(v.string())),
});
export const hour = 3600000;
export function escalation(text: string) {
  const t = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return /danger|dangere|securit|safety|unsafe|hazard|blessur|blesse|injur|hurt|allerg|intoxic|fumee|smoke|brulure|brule|feu\b|electroc|court.circuit|etouff|suffoc|chok|strang|flott|coule avec|sink|drown|noyade|avocat|plainte|dgccrf|consumo|signalconso|justice|charge.?back|litig|disput|denunci|tribunal|abogad|pelig|seguridad|lesion|ahog|asfix|quema|incend|gefahr|sicherhei|erstick|verletz|brandgefahr|verbrenn|anwalt|pericol|sicurezz|soffoc|ustion|gevaar|veilig|stikk|perig|seguranc|engasg|ferid|schok|explos|surriscald|surchauff|overheat|etincel|scintill|accident|hospital|hopital|police|fraud|lawyer|legal action|injured|sparks|swallow|avalo|ingest|toxic|toxiqu/.test(
    t,
  );
}
export function riskHold(t: string, a: Analysis) {
  return (
    escalation(t) ||
    a.unsafe ||
    a.kind === "danger" ||
    a.kind === "manual" ||
    a.mixed ||
    !(a.confidence >= 0.95 && a.confidence <= 1)
  );
}
export function extraAllowed(a: Analysis, unit: number) {
  return (
    a.kind === "extra" &&
    a.same &&
    Number.isSafeInteger(a.extra) &&
    a.extra > 0 &&
    Number.isSafeInteger(unit) &&
    unit > 0 &&
    a.extra * unit <= 5000
  );
}
export function agreement(text: string) {
  const t = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return (
    !/\b(si|sauf|sous condition|a condition|pourvu|attend|annul|cancel|instead|unless|solamente|solo si|falls|sofern|mits|nur wenn)\b/i.test(
      t.replace(/^si,? (acepto|quiero)/, "acepto"),
    ) &&
    /\b(remplacement|renvoi|remplacer|reenvio|reemplazo|sustitucion|replacement|resend|ersatzversand|ersatz|ersatzlieferung|sostituzione|substituicao|vervanging)\b/.test(
      t,
    ) &&
    /\b(accepte|souhaite|accord|oui|acepto|quiero|si|agree|accept|yes|please|ja|einverstanden|gerne|akzeptiere|accetto|aceito|akkoord)\b/.test(
      t,
    ) &&
    !/\b(non|ne|pas|mais|refus\w*|no|sin|pero|never|not|don|if|unless|but|nein|nicht|wenn|aber|nao|niet|geen|non|se|als|condition\w*|refund|rembours\w*|reembolso|adresse|address|direccion)\b|[?€$£]/.test(
      t,
    )
  );
}
export function nextStep(elapsed: number, count: number) {
  if (elapsed >= 24 * hour) return count < 2 ? "day" : "manual";
  if (elapsed >= 6 * hour && count === 0) return "six";
  return "wait";
}
