import { type Infer, v } from "convex/values";
import { riskHistory } from "./closurePolicy";

export const group = v.union(
  v.literal("follow"),
  v.literal("proposal"),
  v.literal("review"),
  v.literal("reply"),
);
export const assessment = v.object({
  group,
  topic: v.string(),
  summary: v.string(),
  next: v.string(),
  proof: v.string(),
  stock: v.string(),
  payment: v.string(),
  cents: v.optional(v.number()),
  deadline: v.optional(v.number()),
  draft: v.optional(v.string()),
});
export type Assessment = Infer<typeof assessment>;
export const hour = 3600000;
export type Facts = {
  category: string;
  answered: boolean;
  verified: boolean;
  manual: boolean;
  ambiguous: boolean;
  danger: boolean;
  active: boolean;
  escalated: boolean;
  issue: boolean;
  lastSent: number;
  lastBody?: string;
  received?: number;
  orderPaid: boolean;
  priorCredit: boolean;
  note: string;
  latest: string;
  now: number;
  late: boolean;
};
export function decide(
  f: Facts,
  intent: string,
  confidence: number,
  deadline?: number,
): Assessment["group"] {
  // Waiting for an answer to a confirmed offer does not require opening an order,
  // authorizing an amount, validating identity, or removing the original note.
  if (
    intent === "buyer" &&
    f.category === "return_exchange" &&
    f.answered &&
    !f.manual &&
    !f.ambiguous &&
    !f.issue &&
    !f.escalated &&
    !f.danger &&
    !f.priorCredit &&
    confidence >= 0.95 &&
    confidence <= 1 &&
    f.received &&
    f.now < f.received + 72 * hour &&
    f.lastSent >= f.received &&
    f.lastSent <= f.now &&
    (!deadline || deadline > f.now + 24 * hour) &&
    /(?:20|40|60)\s*%/.test(f.lastBody ?? "") &&
    /conviendrait|conviene|passende l[oö]sung|suit you|work for you/iu.test(f.lastBody ?? "") &&
    !risk(f.latest + " " + f.note)
  )
    return "follow";
  if (
    f.danger ||
    f.ambiguous ||
    !f.verified ||
    intent === "risk" ||
    !Number.isFinite(confidence) ||
    confidence > 1 ||
    confidence < 0.92
  )
    return "review";
  if (!f.answered) return "reply";
  if (f.manual || f.issue || f.late || (deadline !== undefined && deadline <= f.now + 24 * hour))
    return "review";
  if (["refund", "code", "share", "label", "replace", "substitute"].includes(intent))
    return "proposal";
  if (f.priorCredit || !f.orderPaid || riskHistory(f.latest + " " + f.note)) return "review";
  if (intent === "buyer" && f.lastSent > 0 && f.lastSent + 72 * hour > f.now && !f.escalated)
    return "follow";
  if (["tracking", "supplier", "stock"].includes(intent) && f.active) return "follow";
  return "review";
}
export function risk(text: string) {
  return (
    riskHistory(text) ||
    /opposition bancaire|nouveau destinataire|destinataire et|titulaire|reclamaciones|formulaire de réclamation|recours|oposici[oó]n bancaria|usurpation|contest[ée].{0,15}bancaire|rückbuchung|débit contesté/iu.test(
      text,
    )
  );
}
export function proposalCents(
  p: { total: number; subtotal: number; state: string; cancelled: boolean } | undefined,
  percent: number,
  approvedText: string,
  single: boolean,
  kind: string,
) {
  if (
    !p ||
    p.state !== "paid" ||
    p.cancelled ||
    !single ||
    kind !== "refund" ||
    !Number.isSafeInteger(p.total) ||
    !Number.isSafeInteger(p.subtotal) ||
    p.subtotal <= 0 ||
    p.total < p.subtotal
  )
    return;
  if (percent === 100) return p.total;
  if (
    ![20, 40, 50, 60].includes(percent) ||
    !new RegExp("(^|[^0-9.,])" + percent + "\\s*%").test(approvedText)
  )
    return;
  return Math.round((p.subtotal * percent) / 100);
}
export function parseDate(date: string, now: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const d = Date.parse(date + "T00:00:00Z");
  if (
    !Number.isFinite(d) ||
    new Date(d).toISOString().slice(0, 10) !== date ||
    d > now + 90 * 24 * hour ||
    d < now - 60 * 24 * hour
  )
    return;
  return d;
}
