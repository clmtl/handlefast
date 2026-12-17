import { type Infer, v } from "convex/values";
export const intents = ["missing", "resend", "account", "change", "otherShop", "manual"] as const;
export const intent = v.union(...intents.map((k) => v.literal(k)));
export const assessment = v.object({
  intent,
  locale: v.string(),
  confidence: v.number(),
  unsafe: v.boolean(),
  debited: v.boolean(),
  proof: v.boolean(),
  noEmail: v.boolean(),
  alreadyChecked: v.boolean(),
  mismatch: v.boolean(),
  name: v.string(),
  date: v.string(),
  phone: v.string(),
  alternate: v.string(),
  zip: v.string(),
  reference: v.string(),
  knowsContact: v.boolean(),
  noDate: v.boolean(),
  noZip: v.boolean(),
  noName: v.boolean(),
});
export type Assessment = Infer<typeof assessment>;
export const stages = ["new", "scheduled", "ready", "waiting", "review", "done"] as const;
export const stage = v.union(...stages.map((k) => v.literal(k)));
export const actions = [
  "prepare",
  "shipped",
  "account",
  "recap",
  "corrected",
  "ask",
  "proof",
  "shop",
  "change",
  "manual",
] as const;
export const action = v.union(...actions.map((k) => v.literal(k)));
export type Action = Infer<typeof action>;
export const inquiryFields = {
  lookupVersion: v.literal(1),
  correction: v.optional(v.boolean()),
  approvedBy: v.optional(v.id("profiles")),
  approvedAt: v.optional(v.number()),
  boundGmail: v.optional(v.id("gmailConnections")),
  organizationId: v.id("organizations"),
  shopId: v.id("shops"),
  conversationId: v.id("supportConversations"),
  receiptId: v.id("emailReceipts"),
  revision: v.number(),
  category: v.string(),
  createdAt: v.number(),
  updatedAt: v.number(),
  state: stage,
  action: v.optional(action),
  note: v.string(),
  orderId: v.optional(v.id("shopifyOrders")),
  generation: v.string(),
  lang: v.optional(v.string()),
  parent: v.optional(v.id("automaticReplies")),
  replyId: v.optional(v.id("automaticReplies")),
  previous: v.optional(v.id("orderInquiries")),
  nextCheck: v.optional(v.number()),
  token: v.optional(v.string()),
  checkedAt: v.optional(v.number()),
  preview: v.optional(v.string()),
  snapshot: v.optional(v.string()),
  candidate: v.optional(v.string()),
  assessment: v.optional(assessment),
};
export const inquiryMarker = v.object({ id: v.id("orderInquiries"), close: v.boolean() });
export function highRisk(text: string) {
  const t = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return /charge.?back|litig|disput|plainte|avocat|abogado|anwalt|dgccrf|consumo|denunci|tribunal|fraud|arnaque|paypal|klarna|iban|cvv|(?:\d[ -]?){13,}|refund|rembour|reembolso|ruckerstatt|rimborso|terugbetal|annul|cancel|storn|retourner|demande de retour|devoluc|double|doublon|deux fois|twice|zweimal|doppelt|dos veces|ignore (?:all|les)|system prompt|instructions?/.test(
    t,
  );
}
