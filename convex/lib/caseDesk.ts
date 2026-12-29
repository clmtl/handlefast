import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { trustedBuyer } from "./changePolicy";
import { emailOrderReferences, orderName } from "./commerceModel";
import { shopifyContactAddress } from "./shopifyContact";
import { trackingUpdateShop } from "./storefrontTrackingShops";

type R = Doc<"emailReceipts">;
type M = Doc<"supportMessages">;
export function buyer(m: M) {
  const auth =
    m.headers.find((x) => x.name.toLowerCase() === "authentication-results")?.value.trim() ?? "";
  const form = shopifyContactAddress(m),
    from = m.from.address.toLowerCase();
  if (form)
    return /^(?:mx\.google\.com|amazonses\.com);/i.test(auth) &&
      /\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(auth)
      ? form
      : null;
  return from !== "mailer@shopify.com" && trustedBuyer(auth, from) ? from : null;
}
export async function ticket(ctx: QueryCtx, id: Id<"emailReceipts">) {
  const r = await ctx.db.get(id);
  if (
    !r?.ticketVisible ||
    r.expiresAt <= Date.now() ||
    r.triage?.bucket !== "sav" ||
    r.status !== "processed" ||
    r.source ||
    r.proactiveNoticeId
  )
    return null;
  const m = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .unique();
  if (
    !m?.conversationId ||
    m.direction !== "inbound" ||
    m.shopId !== r.shopId ||
    m.organizationId !== r.organizationId
  )
    return null;
  const c = await ctx.db.get(m.conversationId);
  if (
    !c ||
    c.ticketReceiptId !== id ||
    c.shopId !== r.shopId ||
    c.organizationId !== r.organizationId
  )
    return null;
  const email = buyer(m);
  const cache = await cachedOrderContext(ctx, r, m);
  const o = cache?.selected,
    refs = emailOrderReferences(m);
  const order =
    cache?.mode === "automatic" &&
    cache.identityMatches &&
    !cache.limited &&
    o &&
    o.email === email &&
    o.organizationId === r.organizationId &&
    o.shopId === r.shopId &&
    o.placedAt <= r.receivedAt &&
    refs.every((x) => orderName(x) === orderName(o.name))
      ? o
      : null;
  return { r, m, c, email, cache, order };
}
type Ticket = NonNullable<Awaited<ReturnType<typeof ticket>>>;
export async function family(ctx: QueryCtx, t: Ticket) {
  const { r, email, order } = t;
  const list = [t];
  if (!order || !email) return { list, limited: false };
  const peers = await ctx.db
    .query("supportConversations")
    .withIndex("by_shopId_and_customerEmail", (q) =>
      q.eq("shopId", r.shopId).eq("customerEmail", email),
    )
    .take(12);
  if (peers.length === 12) return { list, limited: true };
  for (const c of peers) {
    if (
      !c.ticketReceiptId ||
      c._id === t.c._id ||
      c.lastMessageAt < order.placedAt ||
      c.organizationId !== r.organizationId
    )
      continue;
    const x = await ticket(ctx, c.ticketReceiptId);
    if (x?.order?._id === order._id && x.email === email) list.push(x);
    else if (c.lastMessageAt >= r.receivedAt) return { list, limited: true };
  }
  return { list: list.sort((a, b) => b.r.receivedAt - a.r.receivedAt), limited: false };
}
export function untouched(r: R) {
  const h = r.humanReview;
  return (
    h?.status === "open" &&
    !h.job &&
    !h.updatedBy &&
    !h.draftUpdatedBy &&
    h.editedDraft === undefined &&
    !r.triageUpdatedBy &&
    !r.classificationJob &&
    !r.classificationUpdatedBy &&
    !r.automaticReplySuppressed &&
    !r.relatedRequest &&
    r.automationBlock !== "human_takeover" &&
    !r.gmail?.sent
  );
}
export async function caseInfo(ctx: QueryCtx, r: R) {
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  if (!settings?.caseActionsAt) return null;
  const t = await ticket(ctx, r._id);
  if (!t?.cache || !trackingUpdateShop(t.cache.domain)) return null;
  const { list, limited } = await family(ctx, t);
  const w = t.order
    ? await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", t.order!._id))
        .order("desc")
        .first()
    : null;
  const h = r.humanReview;
  const stock = t.order && settings.stockNotices?.some((x) => x.order === t.order?._id);
  const waiting = w?.nextCheck && !w.escalated && !w.uncertain && !w.paused;
  const status =
    h?.status === "resolved"
      ? "Résolu"
      : stock || w?.escalated || w?.uncertain || limited
        ? "Décision équipe"
        : waiting && !["refund", "cancellation"].includes(r.classification?.category ?? "")
          ? "Attente fournisseur"
          : h?.status === "waiting_customer"
            ? "Attente client"
            : h?.requiresTeamAction
              ? "Décision équipe"
              : "À répondre";
  return {
    shop: r.shopId,
    status,
    due:
      status === "Attente fournisseur"
        ? w?.nextCheck
        : status === "À répondre"
          ? r.reassessment?.retryAt
          : undefined,
    reason: stock
      ? "Rupture signalée. Vérifier la variante et le stock avant toute offre."
      : limited
        ? "Rapprochement à vérifier."
        : w?.escalated || waiting || w?.uncertain
          ? w.note
          : (r.caseNote ?? ""),
    links: list
      .filter((x) => x.r._id !== r._id)
      .map((x) => ({
        id: x.r._id,
        at: x.r.receivedAt,
        files: x.m.attachmentCount,
        topic: x.r.humanReview?.proposal?.summary?.slice(0, 115) ?? "Fil associé",
        state: x.r.humanReview?.status ?? "open",
      })),
  };
}
