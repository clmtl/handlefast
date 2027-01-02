import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { riskHistory } from "./closurePolicy";

const hour = 3600000;
export function waitingReason(category: string, body: string, reply: string) {
  if (
    riskHistory(body) ||
    /litig|reclamaci[oó]n|contestation|chargeback|widerrufsfrist|urgent|plazo|frist|délai|mise en demeure|signalconso|dgccrf|justificatif de d[eé]p[oô]t|einlieferungsbeleg|justificante de env[ií]o|tracking number|[0-9]\s*%/iu.test(
      body,
    )
  )
    return null;
  if (category !== "return_exchange") return null;
  if (
    /\b(?:variante|variant|mod[eè]le|taille|talla|gr[oö][ßs]e|size)\b/iu.test(reply) &&
    /(?:quelle|quel|welche|qu[eé]|which) [^?\n]{1,130}\?/iu.test(reply) &&
    /échange|umtausch|cambio|exchange|umtauschen/i.test(body)
  )
    return "variant";
  if (
    /(?:20|40|60)\s*%/.test(reply) &&
    /garder|conserver|behalten|quedarte|keep/iu.test(reply) &&
    /conviendrait|conviene|passende l[oö]sung|suit you|work for you/iu.test(reply)
  )
    return "offer";
  return null;
}
export function watchReason(w: Doc<"flowWatches">, now: number) {
  const end = w.started + 72 * hour;
  if (w.uncertain || w.reserved || w.failures >= 3)
    return "Contrôler le dernier échange avant toute nouvelle relance.";
  if (w.decision) return w.decision;
  if (w.escalated || end <= now)
    return "Échéance de 72 h atteinte. Vérifier la dernière réponse avant décision.";
  if (w.nextCheck)
    return w.paused
      ? "Vérification fournisseur maintenue. Relances suspendues."
      : "Enquête en cours.";
  return w.note;
}

// Use live, same-order records when displaying a decision. A memo is not a payment authorization.
export async function reviewFacts(
  ctx: QueryCtx,
  r: Doc<"emailReceipts">,
  order: Doc<"shopifyOrders">,
  conversationId: Doc<"supportConversations">["_id"],
) {
  const parts: string[] = [];
  if (order.cancelled || Number(order.refunded) > 0 || order.financialStatus !== "PAID")
    parts.push("Paiement déjà modifié ou à contrôler. Ne pas rembourser deux fois.");
  const p = await ctx.db
    .query("returnParcels")
    .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
    .order("desc")
    .first();
  if (
    p &&
    p.shopId === r.shopId &&
    p.organizationId === r.organizationId &&
    p.generation === order.generation
  ) {
    if (p.approvedBy || p.stage === "done")
      parts.push("Retour déjà validé ou terminé. Vérifier la transaction.");
    else if (p.proof && p.stage === "refund")
      parts.push("Preuve de dépôt reçue. Montant à valider dans les retours.");
    else if (p.stage === "waiting") parts.push("Instructions communiquées. En attente du dépôt.");
  }
  const evidence = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
      q.eq("conversationId", conversationId).eq("direction", "inbound"),
    )
    .order("desc")
    .take(12);
  const count = evidence.filter(
    (x) =>
      x.shopId === r.shopId &&
      x.organizationId === r.organizationId &&
      x.attachmentCount &&
      (!x.expiresAt || x.expiresAt > Date.now()),
  ).length;
  if (count)
    parts.push(
      count === 1
        ? "Un message du fil contient des pièces jointes."
        : `${count} messages contiennent des pièces jointes. Vérifier les envois précédents avant de redemander les preuves.`,
    );
  return parts.join(" ");
}
