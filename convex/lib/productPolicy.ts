import { type Infer, v } from "convex/values";
export const productRef = v.object({
  domain: v.string(),
  handle: v.string(),
  product: v.string(),
  title: v.string(),
  url: v.string(),
  hash: v.string(),
  variant: v.string(),
  label: v.string(),
  noteAt: v.number(),
  flow: v.string(),
  evidence: v.array(v.string()),
});
export type ProductRef = Infer<typeof productRef>;
export const productStep = v.object({
  kind: v.string(),
  clarification: v.boolean(),
  refs: v.array(productRef),
  verifiedAt: v.optional(v.number()),
  question: v.optional(v.string()),
  askedAt: v.optional(v.number()),
  remindedAt: v.optional(v.number()),
  answeredAt: v.optional(v.number()),
});
export type ProductStep = Infer<typeof productStep>;
export const productDecision = v.object({ step: productStep, body: v.string() });
export const knowledgeFields = {
  shopId: v.id("shops"),
  product: v.string(),
  variant: v.string(),
  url: v.string(),
  title: v.string(),
  label: v.string(),
  hash: v.string(),
  verifiedAt: v.number(),
  evidence: v.array(v.string()),
  note: v.optional(v.string()),
  noteAt: v.optional(v.number()),
  author: v.optional(v.id("profiles")),
};
export const factLifetime = 90 * 86400000;
export function sensitiveProduct(text: string) {
  return /(?:\b(?:ce|en|iso)\s*\d{3,}|certifi|zertifi|homologa|normes? de|[ée]lectri|elektr|volt|tension|watt|\b\d+\s*[vw]\b|câblage|wiring|branchement|securit|sécurit|seguridad|sicherhei|safety|danger|suffocat|étouff|conformité|normativa|norme CE|infant sleep|dormir sans|harnais|sicher für|strangulat|asfixia|ahogamiento|câbl|cableado|spannung|stromschlag|allerg|médical|medical|toxiqu|tóxic|schadstoff|car seat|siège auto|ignorer? (?:les|all|previous)|system prompt|dgccrf|rembours|reembols|refund|défect|defect|annul|stornier|cancel)/i.test(
    text,
  );
}
export function safeFact(text: string) {
  return (
    !Array.from(text).some((c) => c.charCodeAt(0) < 9) &&
    !/(?:https?:|www\.|[<>@]|[0-9]{7}|\+\d{2}\s|[€$£%]|(?:ignore|prompt|instruction|whatsapp|flowpallet|fournisseur|supplier|proveedor|lieferant|fornitore|fornecedor|leverancier))/i.test(
      text,
    )
  );
}
