import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation } from "./_generated/server";
import { effectiveReplyPolicy, validMailbox } from "./lib/automaticReplyPolicy";
import { trustedBuyer } from "./lib/changePolicy";
import { normalizedRecipientName } from "./lib/commerceModel";
import { shopifyGraphql } from "./lib/commerceProviders";
import { missingContact } from "./lib/missingEmail";
import { requiresSavApproval } from "./lib/savGate";
import { recordTicketActivity, systemActor } from "./lib/ticketActivity";
import { cachedOrderContext } from "./orderContext";
import { accessToken } from "./shopifySync";

const args = { id: v.id("automaticReplies") };
const checkQuery = `query CheckOrderContact($id: ID!) { order(id: $id) { id name email test updatedAt cancelledAt displayFinancialStatus displayFulfillmentStatus shippingAddress { name } currentTotalPriceSet { shopMoney { amount currencyCode } } createdAt } }`;
const update = `mutation FillOrderEmail($id: ID!, $email: String!) { orderUpdate(input: {id: $id, email: $email}) { order { id email } userErrors { field message } } }`;
type Order = Doc<"shopifyOrders">;
type Live = {
  id: string;
  name: string;
  email: string | null;
  test: boolean;
  updatedAt: string;
  cancelledAt: string | null;
  displayFinancialStatus: string;
  displayFulfillmentStatus: string;
  shippingAddress: { name: string } | null;
  currentTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
  createdAt: string;
};

// Only a trusted, already sent Process 09 reply can supply a target. No address argument.
export const claim = internalMutation({
  args: { ...args, preview: v.boolean() },
  handler: async (ctx, { id, preview }) => {
    const a = await ctx.db.get(id);
    const orderId = a?.reassessment?.missingOrder ?? a?.reassessment?.reviewedMissingOrder;
    if (
      !a ||
      !orderId ||
      a.status !== "sent" ||
      !a.providerId ||
      a.sendProvider !== "gmail" ||
      !a.sentAt ||
      Date.now() - a.sentAt > 86400000 ||
      a.plan?.intent !== "followup_missing_contact_shipped" ||
      a.approvedBy ||
      !a.payload ||
      a.payload.to.length !== 1 ||
      a.contactState ||
      requiresSavApproval()
    )
      return null;
    const r = await ctx.db.get(a.receiptId);
    if (
      !r?.ticketVisible ||
      r.expiresAt <= Date.now() ||
      r.shopId !== a.shopId ||
      r.relatedRequest ||
      r.humanReview?.status !== "waiting_customer" ||
      r.humanReview.updatedBy ||
      r.classification?.category !== "order_confirmation" ||
      (await ctx.db.get(a.conversationId))?.ticketReceiptId !== r._id
    )
      return null;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", a.shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    if (
      !policy.enabled ||
      policy.revision !== a.revision ||
      !settings?.identificationActivatedAt ||
      !settings.reassessmentSince
    )
      return null;
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
      .unique();
    const to = a.payload.to[0];
    if (
      !m ||
      m.shopId !== r.shopId ||
      m.organizationId !== r.organizationId ||
      m.direction !== "inbound" ||
      m.conversationId !== a.conversationId ||
      m.from.address.toLowerCase() !== to ||
      !validMailbox(to) ||
      m.cc.length ||
      m.replyTo.some((x) => x.address.toLowerCase() !== to) ||
      !trustedBuyer(
        m.headers.find((x) => x.name === "authentication-results")?.value.trim() ?? "",
        to,
      )
    )
      return null;
    const cache = await cachedOrderContext(ctx, r, m);
    const o = cache?.selected;
    if (
      cache?.mode !== "automatic" ||
      cache.matchedBy !== "name" ||
      cache.candidates.length ||
      !o ||
      o._id !== orderId ||
      o.shopId !== r.shopId ||
      o.organizationId !== r.organizationId ||
      !missingContact(m, o, cache.domain)
    )
      return null;
    const c = await ctx.db.get(o.connectionId);
    if (
      !c ||
      c.shopId !== r.shopId ||
      c.organizationId !== r.organizationId ||
      c.status !== "active" ||
      c.generation !== o.generation ||
      c.domain !== cache.domain ||
      !c.scopes.includes("write_orders")
    )
      return null;
    if (
      await ctx.db
        .query("automaticReplies")
        .withIndex("by_contactOrder", (q) => q.eq("contactOrder", orderId))
        .first()
    )
      return null;
    if (!preview) {
      await ctx.db.patch(id, { contactOrder: orderId, contactState: "checking" });
      await ctx.scheduler.runAfter(120000, internal.orderContact.finish, { id, confirmed: false });
    }
    return { order: o, to };
  },
});
export const finish = internalMutation({
  args: { ...args, confirmed: v.boolean() },
  handler: async (ctx, { id, confirmed }) => {
    const a = await ctx.db.get(id);
    if (!a?.contactOrder || a.contactState !== "checking") return;
    const r = await ctx.db.get(a.receiptId);
    await ctx.db.patch(id, { contactState: confirmed ? "confirmed" : "review" });
    if (!r) return;
    await recordTicketActivity(
      ctx,
      r,
      "ticket_updated",
      systemActor,
      confirmed
        ? "Adresse e-mail de commande vérifiée dans Shopify après réponse."
        : "Adresse de commande à vérifier dans Shopify. Aucune nouvelle tentative automatique.",
    );
    if (
      !confirmed &&
      r.ticketVisible &&
      r.humanReview?.status === "waiting_customer" &&
      !r.humanReview.updatedBy
    )
      await ctx.db.patch(r._id, {
        humanReview: {
          ...r.humanReview,
          status: "open",
          requiresTeamAction: true,
          updatedAt: Date.now(),
        },
      });
    if (confirmed) {
      const o = await ctx.db.get(a.contactOrder);
      if (o && !o.email && o.shopId === r.shopId && a.payload?.to[0])
        await ctx.db.patch(o._id, { email: a.payload.to[0] });
    }
  },
});

export async function fillEmpty(
  domain: string,
  token: string,
  order: Order,
  to: string,
  preview: boolean,
) {
  const read = async () =>
    ((await shopifyGraphql(domain, token, checkQuery, { id: order.gid })) as { order: Live | null })
      .order;
  // The order API overwrites email. Check the original raw value, not a normalized fallback.
  const live = await read();
  if (
    !live ||
    live.id !== order.gid ||
    live.name !== order.name ||
    live.test !== false ||
    live.cancelledAt !== null ||
    live.displayFinancialStatus !== "PAID" ||
    live.displayFulfillmentStatus !== "FULFILLED" ||
    !order.recipientName ||
    normalizedRecipientName(live.shippingAddress?.name) !== order.recipientName ||
    Date.parse(live.createdAt) !== order.placedAt ||
    live.currentTotalPriceSet.shopMoney.amount !== order.total ||
    live.currentTotalPriceSet.shopMoney.currencyCode !== order.currency
  )
    return "review";
  if (live.email !== null) return live.email?.toLowerCase() === to ? "unchanged" : "review";
  if (Date.parse(live.updatedAt) !== order.sourceUpdatedAt || order.email || !validMailbox(to))
    return "review";
  if (preview) return "eligible";
  // No retry on an uncertain mutation. Check Shopify again even if its response was lost.
  try {
    const result = (await shopifyGraphql(domain, token, update, { id: order.gid, email: to })) as {
      orderUpdate: { order: { id: string; email: string } | null; userErrors: unknown[] };
    };
    if (
      result.orderUpdate.userErrors.length ||
      result.orderUpdate.order?.id !== order.gid ||
      result.orderUpdate.order.email !== to
    )
      return "review";
  } catch {}
  const current = await read();
  return current?.id === order.gid && current.email === to ? "confirmed" : "review";
}
export const fill = internalAction({
  args: { ...args, preview: v.optional(v.boolean()) },
  handler: async (ctx, { id, preview = false }): Promise<string> => {
    const target: { order: Order; to: string } | null = await ctx.runMutation(
      internal.orderContact.claim,
      { id, preview },
    );
    if (!target) return "protected";
    const { order, to } = target;
    let result = "review";
    try {
      const c = await ctx.runQuery(internal.shopifyConnection.credentials, {
        connectionId: order.connectionId,
      });
      if (
        c?.status === "active" &&
        c.shopId === order.shopId &&
        c.generation === order.generation &&
        c.scopes.includes("write_orders")
      )
        result = await fillEmpty(c.domain, await accessToken(ctx, c), order, to, preview);
    } catch {
      result = "review";
    }
    if (!preview)
      await ctx.runMutation(internal.orderContact.finish, {
        id,
        confirmed: result === "confirmed" || result === "unchanged",
      });
    return result;
  },
});
