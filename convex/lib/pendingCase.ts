import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { effectiveReplyPolicy } from "./automaticReplyPolicy";
import { pastCase } from "./caseDesk";
import { requiresSavApproval } from "./savGate";
import { lastMovement } from "./savIncidents";
import { riskHistory } from "./closurePolicy";
import { trackingUpdateShop } from "./storefrontTrackingShops";

const hour = 3600000;
export const pendingTopics = [
  "tracking",
  "deadline",
  "withdrawal",
  "defect",
  "address",
  "confirmation",
];
export function nextStep(x: {
  topic: string;
  age: number;
  status?: string;
  verified: boolean;
  watch?: Pick<
    Doc<"flowWatches">,
    | "started"
    | "escalated"
    | "nextCheck"
    | "paused"
    | "decision"
    | "uncertain"
    | "evidence"
    | "failures"
    | "supplierHuman"
    | "urgentOnce"
    | "stage"
  > | null;
  now: number;
  sent: number;
  scan: number;
  inquiry?: string;
  milestone?: string;
  legacy?: boolean;
}): Next {
  const w = x.watch;
  if (!pendingTopics.includes(x.topic)) return "review";
  if (!x.verified)
    return x.topic === "withdrawal" ? "identityReview" : x.age >= 72 * hour ? "review" : "identify";
  if (x.topic === "confirmation") return x.age >= 72 * hour ? "identityReview" : "identify";
  if (w?.uncertain || w?.decision || w?.stage === "Cancel" || (w?.failures && w.failures >= 3))
    return "review";
  if (x.topic === "withdrawal" && x.status === "Delivered" && x.scan > x.sent)
    return "instructions";
  if (w?.escalated || (w?.nextCheck && x.now - w.started >= 72 * hour)) return "overdue";
  if (x.topic === "defect") {
    if (w?.evidence === "private" || w?.evidence === "uncertain") return "privateProof";
    return w?.nextCheck && !w.supplierHuman && x.age < 72 * hour ? "proof" : "stockReview";
  }
  if (x.status === "Delivered") {
    if (x.topic === "withdrawal") return "instructions";
    return x.topic === "address" ? "addressReview" : "delivered";
  }
  if (x.age >= 72 * hour && !w?.nextCheck) return "overdue";
  if (x.topic === "withdrawal") return "arrival";
  if (w?.supplierHuman && w.paused) return "review";
  if (x.topic === "address") {
    if (
      x.inquiry === "failed" ||
      x.inquiry === "reserved" ||
      (x.inquiry === "sent" && !w?.nextCheck)
    )
      return "addressReview";
    if (!w?.nextCheck)
      return ["InfoReceived", "InTransit"].includes(x.status ?? "")
        ? "feasibility"
        : "addressReview";
  }
  if (w?.nextCheck) return w.urgentOnce ? "urgent" : "supplier";
  if (x.status === "Exception") return "review";
  if (
    x.scan > x.sent &&
    ["OutForDelivery", "AvailableForPickup"].includes(x.status ?? "") &&
    x.milestone !== "sent"
  )
    return "progress";
  return "carrier";
}
export const pendingLabels = {
  review: "Vérification nécessaire avant de poursuivre.",
  identityReview: "Identité ou canal de réponse à vérifier avant toute divulgation.",
  identify: "Attendre les éléments demandés et vérifier la commande à la prochaine réponse.",
  overdue: "Délai de 72 h atteint. Décision de l’équipe nécessaire.",
  privateProof:
    "Preuves privées ou incertaines. Vérifier la variante et le stock. Aucun partage automatique.",
  proof: "Suivre les preuves et la disponibilité auprès du fournisseur.",
  stockReview: "Vérifier la disponibilité de la variante exacte et la solution proposée.",
  legacy: "Anciennes conditions de retour. Valider la destination.",
  instructions:
    "Livraison détectée. Vérifier le montant et proposer la première alternative sans adresse.",
  delivered: "Livraison signalée. Attendre la confirmation du client.",
  arrival: "Surveiller la livraison pour traiter la rétractation à sa date initiale.",
  addressReview: "Vérifier la réponse logistique avant toute modification d’adresse.",
  feasibility:
    "Vérifier auprès de la logistique si une correction reste possible, sans modifier la livraison.",
  urgent: "Suivre l’enquête urgente. Une seule relance à 6 h.",
  supplier: "Suivre l’enquête existante. Relances à 24 et 48 h si éligibles.",
  progress: "Informer le client du nouveau statut du transporteur.",
  carrier: "Surveiller les étapes du transporteur et les délais.",
};
export type Next = keyof typeof pendingLabels;
export function requiresDecision(step: Next) {
  return [
    "review",
    "identityReview",
    "overdue",
    "privateProof",
    "legacy",
    "addressReview",
    "stockReview",
  ].includes(step);
}
export async function inspectPending(
  ctx: QueryCtx,
  id: Id<"automaticReplies">,
  topic: string,
  replay = false,
) {
  const a = await ctx.db.get(id);
  if (!a?.sentAt || a.acceptanceUncertain || requiresSavApproval()) return null;
  const t = await pastCase(ctx, a);
  if (!t?.cache || !t.email || !trackingUpdateShop(t.cache.domain)) return null;
  const { r, c, order: o, m, cache } = t,
    h = r.humanReview,
    pending = r.casePending;
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const policy = effectiveReplyPolicy(s);
  const resumed =
    topic === "withdrawal" &&
    r.recovery?.withdrawal === id &&
    a.plan?.intent === "case_followup" &&
    r.classification?.category === "return_exchange" &&
    !!a.payload?.text &&
    !/\d\s*%/.test(a.payload.text) &&
    !!o &&
    !a.returnStep &&
    !a.claim &&
    !a.refund &&
    !a.change &&
    !m.cc.length &&
    !m.attachmentCount;
  if (
    !s?.caseFollowupsAt ||
    !s.caseActionsAt ||
    !policy.enabled ||
    !h ||
    r.automaticReplySuppressed ||
    (!replay &&
      ((!resumed && r.receivedAt < s.caseFollowupsAt) ||
        !r.ticketVisible ||
        c.ticketReceiptId !== r._id ||
        (!resumed && a.plan?.intent !== "auto_case_" + topic) ||
        c.status === "closed" ||
        h.updatedBy ||
        h.draftUpdatedBy ||
        h.editedDraft !== undefined ||
        h.job ||
        h.status === "resolved" ||
        r.automationBlock === "human_takeover" ||
        r.relatedRequest ||
        r.classificationUpdatedBy ||
        r.triageUpdatedBy ||
        r.classificationJob ||
        policy.revision !== a.revision ||
        (pending && (pending.reply !== id || pending.order !== o?._id)))) ||
    riskHistory(
      (m.text ?? "").split(
        /\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----)/i,
      )[0],
    )
  )
    return null;
  const now = Date.now();
  const w = o
    ? await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", o._id))
        .order("desc")
        .first()
    : null;
  const parcels = cache.shipments.filter((x) => x.active);
  const p = parcels.length === 1 ? parcels[0] : null;
  const scan = lastMovement(p ?? undefined) ?? 0;
  if (
    o &&
    (s.stockNotices?.some((x) => x.order === o._id) ||
      o.cancelled ||
      o.financialStatus !== "PAID" ||
      Number(o.refunded) !== 0 ||
      o.detailsTruncated ||
      !p ||
      p.shopId !== r.shopId ||
      p.orderId !== o._id ||
      p.generation !== o.generation ||
      p.connectionId !== o.connectionId ||
      !p.syncedAt ||
      p.error ||
      !cache.lastSuccessfulSync ||
      now - cache.lastSuccessfulSync > 86400000 ||
      scan < o.placedAt ||
      scan > now ||
      (p.status !== "Delivered" && now - p.syncedAt > 12 * hour) ||
      (p.milestones?.delivered && p.status !== "Delivered"))
  )
    return null;
  const step = nextStep({
    topic,
    age: now - a.sentAt,
    status: p?.status,
    verified: !!o,
    watch: w,
    now,
    sent: a.sentAt,
    scan,
    inquiry: pending?.inquiry,
    milestone: pending?.milestone,
    legacy: (o && o.placedAt < Date.UTC(2026, 11, 17, 15, 30)) || false,
  });
  return {
    step,
    t,
    a,
    p,
    w,
    scan,
    until: (topic !== "confirmation" && w?.nextCheck ? w.started : a.sentAt) + 72 * hour,
  };
}
