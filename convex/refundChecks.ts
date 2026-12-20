import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { shopifyGraphql } from "./lib/commerceProviders";
import { discountQuery, evidence, refundQuery } from "./lib/refundShopify";
import { accessToken } from "./shopifySync";

export const sample = internalQuery({
  args: { shopId: v.id("shops") },
  returns: v.union(
    v.null(),
    v.object({ connectionId: v.id("shopifyConnections"), gid: v.string(), email: v.string() }),
  ),
  handler: async (ctx, { shopId }) => {
    const conn = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    if (conn?.status !== "active") return null;
    const rows = (
      await ctx.db
        .query("shopifyOrders")
        .withIndex("by_shopId_and_placedAt", (q) => q.eq("shopId", shopId))
        .order("desc")
        .take(150)
    ).filter(
      (o) => o.generation === conn.generation && o.email && o.placedAt > Date.now() - 59 * 86400000,
    );
    const o = rows.find((o) => Number(o.refunded) > 0) ?? rows[0];
    return {
      connectionId: conn._id,
      gid: o?.gid ?? "gid://shopify/Order/1",
      email: o?.email ?? "",
    };
  },
});
type Result = { orders: boolean; discounts: boolean; state: string };
export const probe = internalAction({
  args: { shopIds: v.array(v.id("shops")) },
  returns: v.array(v.object({ orders: v.boolean(), discounts: v.boolean(), state: v.string() })),
  handler: async (ctx, { shopIds }): Promise<Result[]> =>
    Promise.all(
      shopIds.slice(0, 9).map(async (shopId) => {
        const out = { orders: false, discounts: false, state: "unavailable" };
        try {
          const sample = await ctx.runQuery(internal.refundChecks.sample, { shopId });
          if (!sample) return out;
          const c = await ctx.runQuery(internal.shopifyConnection.credentials, {
            connectionId: sample.connectionId,
          });
          if (!c || c.shopId !== shopId) return out;
          const token = await accessToken(ctx, c);
          const data = await shopifyGraphql(c.domain, token, refundQuery, { id: sample.gid });
          out.orders = true;
          out.state = !sample.email ? "empty" : "manual";
          if (sample.email)
            try {
              out.state = evidence(data, sample.gid, sample.email).state;
            } catch {}
          await shopifyGraphql(c.domain, token, discountQuery, {
            code: `HF-CHECK-${crypto.randomUUID()}`,
          });
          out.discounts = true;
        } catch {
          return out;
        }
        return out;
      }),
    ),
});

import { z } from "zod";

const checkIds = { id: v.id("shopifyOrders"), receiptId: v.id("emailReceipts") };
export const snapshot = internalQuery({
  args: checkIds,
  handler: async (ctx, { id, receiptId }) => {
    const order = await ctx.db.get(id),
      r = await ctx.db.get(receiptId);
    if (
      !order ||
      !r ||
      r.shopId !== order.shopId ||
      r.organizationId !== order.organizationId ||
      !r.ticketVisible ||
      !r.humanReview ||
      !["open", "waiting_customer"].includes(r.humanReview.status) ||
      r.humanReview.job ||
      r.humanReview.updatedBy ||
      r.humanReview.editedDraft !== undefined ||
      r.triage?.bucket !== "sav" ||
      r.expiresAt <= Date.now()
    )
      return null;
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
      .unique();
    if (!m?.conversationId || (await ctx.db.get(m.conversationId))?.ticketReceiptId !== receiptId)
      return null;
    const old = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .take(2);
    return { order, customer: m.from.address.toLowerCase(), fresh: old.length === 0 };
  },
});
const money = z
  .object({
    presentmentMoney: z.object({
      currencyCode: z.literal("EUR"),
      amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
    }),
  })
  .transform((x) => Math.round(Number(x.presentmentMoney.amount) * 100));
const details = z.object({
  order: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    displayFinancialStatus: z.string(),
    displayFulfillmentStatus: z.string(),
    totalPriceSet: money,
    subtotalPriceSet: money,
    totalRefundedSet: money,
    currentTotalWeight: z.union([z.number(), z.string()]),
    shippingAddress: z
      .object({
        address1: z.string().nullable(),
        address2: z.string().nullable(),
        zip: z.string().nullable(),
        city: z.string().nullable(),
        countryCodeV2: z.string().nullable(),
      })
      .nullable(),
    refunds: z.array(z.object({ id: z.string() })),
    transactions: z.array(
      z.object({
        id: z.string(),
        kind: z.string(),
        status: z.string(),
        gateway: z.string().nullable(),
        test: z.boolean(),
        amountSet: money,
        parentTransaction: z.object({ id: z.string() }).nullable(),
      }),
    ),
    lineItems: z.object({
      nodes: z.array(z.object({ id: z.string(), currentQuantity: z.number() })),
    }),
  }),
});
const checkOrder = `query CheckedOrder($id: ID!) {order(id:$id){id name email cancelledAt displayFinancialStatus displayFulfillmentStatus totalPriceSet{presentmentMoney{amount currencyCode}} subtotalPriceSet{presentmentMoney{amount currencyCode}} totalRefundedSet{presentmentMoney{amount currencyCode}} shippingAddress{address1 address2 zip city countryCodeV2} currentTotalWeight refunds(first:2){id} transactions(first:20){id kind status gateway test amountSet{presentmentMoney{amount currencyCode}} parentTransaction{id}} lineItems(first:2){nodes{id currentQuantity}}}}`;
export const checkedOrder = internalAction({
  args: { ...checkIds, recordVerifiedCents: v.optional(v.number()) },
  handler: async (
    ctx,
    { id, receiptId, recordVerifiedCents },
  ): Promise<Record<string, unknown>> => {
    const source = await ctx.runQuery(internal.refundChecks.snapshot, { id, receiptId });
    if (!source) return { state: "stale" };
    const o = source.order;
    const c = await ctx.runQuery(internal.shopifyConnection.credentials, {
      connectionId: o.connectionId,
    });
    if (
      c?.status !== "active" ||
      c.shopId !== o.shopId ||
      c.generation !== o.generation ||
      o.currency !== "EUR"
    )
      return { state: "wrong_store" };
    const token = await accessToken(ctx, c);
    const read = async () =>
      details.parse(await shopifyGraphql(c.domain, token, checkOrder, { id: o.gid })).order;
    const x = await read();
    const total = x.totalPriceSet;
    if (
      x.name !== o.name ||
      x.id !== o.gid ||
      x.lineItems.nodes.length !== 1 ||
      x.lineItems.nodes[0].id !== o.items[0]?.id
    )
      return { state: "changed" };
    const paid = x.transactions.filter(
      (t) => ["SALE", "CAPTURE"].includes(t.kind) && t.status === "SUCCESS",
    );
    const sale = paid[0];
    const preview = {
      name: x.name,
      state: x.displayFinancialStatus,
      total,
      subtotal: x.subtotalPriceSet,
      grams: x.currentTotalWeight,
      refunded: x.totalRefundedSet,
      fulfillment: x.displayFulfillmentStatus,
      matches: x.email?.toLowerCase() === source.customer,
      emailEmpty: !x.email,
      transactions: x.transactions.map((t) => [t.kind, t.status, t.gateway, t.amountSet]),
      refundCount: x.refunds.length,
      streetMatches:
        !!x.shippingAddress &&
        !x.shippingAddress.address2 &&
        x.shippingAddress.zip === o.destination?.zip &&
        x.shippingAddress.city === o.destination?.city &&
        /\s\d+[a-z]?$/i.test(x.shippingAddress.address1 ?? ""),
    };
    const result = {
      ...preview,
      originalMethod:
        paid.length === 1 &&
        !!sale &&
        !sale.test &&
        sale.amountSet === total &&
        x.transactions
          .filter((t) => t.kind === "REFUND")
          .every(
            (t) => !t.test && t.gateway === sale.gateway && t.parentTransaction?.id === sale.id,
          ),
    };
    const refunds = x.transactions.filter((t) => t.kind === "REFUND");
    if (
      recordVerifiedCents &&
      refunds[0]?.amountSet === recordVerifiedCents &&
      refunds[0]?.gateway === "shopify_payments" &&
      result.originalMethod &&
      refunds.length === 1 &&
      result.refundCount === 1 &&
      ["PENDING", "SUCCESS"].includes(refunds[0].status) &&
      (preview.matches || preview.emailEmpty)
    ) {
      await ctx.runMutation(internal.refundChecks.annotate, {
        id,
        receiptId,
        cents: refunds[0].amountSet,
        pending: refunds[0].status === "PENDING",
      });
    }
    return result;
  },
});

export const annotate = internalMutation({
  args: { ...checkIds, cents: v.number(), pending: v.boolean() },
  handler: async (ctx, { receiptId, id, cents, pending }) => {
    const r = await ctx.db.get(receiptId),
      o = await ctx.db.get(id);
    const c = await ctx.db
      .query("refundCases")
      .withIndex("by_receipt", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (
      !c ||
      !o ||
      !r ||
      c.shopId !== r.shopId ||
      o.shopId !== r.shopId ||
      c.state !== "review" ||
      c.token ||
      (c.orderId && c.orderId !== id)
    )
      return;
    const note = `Shopify Payments · ${o.name} · ${(cents / 100).toFixed(2)} € · ${pending ? "remboursement en cours" : "remboursement confirmé"}. Ne pas rembourser une seconde fois. Vérifier tout écart avant clôture.`;
    await ctx.db.patch(c._id, { note, checkedAt: Date.now(), updatedAt: Date.now() });
  },
});

// Preserve outstanding commitments when a reviewed conversation leaves the
// operator's screen. No outgoing email or payment is issued by these checks.
import { flagInquiry } from "./automaticReplies";
import { recordTicketActivity, systemActor } from "./lib/ticketActivity";

const commitment = { ...checkIds, reply: v.id("automaticReplies"), cents: v.optional(v.number()) };
export const followReviewed = internalMutation({
  args: commitment,
  returns: v.boolean(),
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.reply),
      r = await ctx.db.get(a.receiptId),
      o = await ctx.db.get(a.id);
    if (
      !row?.reassessment?.reviewed ||
      row.receiptId !== a.receiptId ||
      row.status !== "sent" ||
      !row.sentAt ||
      !row.providerId ||
      row.sendProvider !== "gmail" ||
      !o ||
      !r ||
      o.shopId !== row.shopId ||
      o.shopId !== r.shopId ||
      o.organizationId !== r.organizationId ||
      !r.ticketVisible ||
      r.humanReview?.status !== "waiting_customer" ||
      r.humanReview.updatedBy ||
      r.humanReview.job ||
      r.humanReview.editedDraft !== undefined ||
      r.expiresAt <= Date.now() ||
      (await ctx.db.get(row.conversationId))?.ticketReceiptId !== r._id
    )
      return false;
    if (row.commitmentScheduled && (a.cents !== undefined || Date.now() < row.sentAt + 86400000))
      return false;
    if (a.cents !== undefined) {
      if (
        !Number.isSafeInteger(a.cents) ||
        a.cents <= 0 ||
        (o.email && row.payload?.to[0] !== o.email.toLowerCase()) ||
        row.payload?.text.match(/\d+,\d{2} €/u)?.[0] !==
          `${(a.cents / 100).toFixed(2).replace(".", ",")} €`
      )
        return false;
      await ctx.scheduler.runAfter(0, internal.refundChecks.observeReviewed, {
        ...a,
        cents: a.cents,
      });
    } else {
      if (
        r.classification?.category !== "return_exchange" ||
        !row.payload?.text.includes("20 %") ||
        !o.email ||
        row.payload.to[0] !== o.email.toLowerCase()
      )
        return false;
      if (Date.now() < row.sentAt + 86400000)
        await ctx.scheduler.runAt(row.sentAt + 86400000, internal.refundChecks.followReviewed, a);
      else
        await flagInquiry(
          ctx,
          r,
          "Retour enregistré. Les instructions promises restent à confirmer après 24 h.",
          "Vérifier les conditions au jour de la commande et transmettre les instructions au client si elles sont toujours dues.",
        );
    }
    await ctx.db.patch(row._id, { commitmentScheduled: true });
    return true;
  },
});
export const observeReviewed = internalAction({
  args: { ...commitment, cents: v.number() },
  returns: v.null(),
  handler: async (ctx, a): Promise<null> => {
    const result: Record<string, unknown> | null = await ctx
      .runAction(internal.refundChecks.checkedOrder, {
        id: a.id,
        receiptId: a.receiptId,
        recordVerifiedCents: a.cents,
      })
      .catch(() => null);
    if (result?.state === "stale") return null;
    const tx = z
      .array(z.tuple([z.string(), z.string(), z.string().nullable(), z.number()]))
      .safeParse(result?.transactions);
    const refunds = tx.success ? tx.data.filter((t) => t[0] === "REFUND") : [];
    const known =
      result?.originalMethod === true &&
      (result.matches === true || result.emailEmpty === true) &&
      result.refundCount === 1 &&
      refunds.length === 1 &&
      refunds[0][3] === a.cents &&
      refunds[0][2] === "shopify_payments";
    const status = known ? refunds[0][1] : "UNKNOWN";
    await ctx.runMutation(internal.refundChecks.recordObservation, { ...a, status });
    return null;
  },
});
export const recordObservation = internalMutation({
  args: { ...commitment, cents: v.number(), status: v.string() },
  returns: v.null(),
  handler: async (ctx, { status, ...a }) => {
    const r = await ctx.db.get(a.receiptId),
      reply = await ctx.db.get(a.reply);
    if (
      !r?.ticketVisible ||
      r.humanReview?.status !== "waiting_customer" ||
      r.humanReview.updatedBy ||
      r.expiresAt <= Date.now() ||
      reply?.receiptId !== r._id ||
      reply.status !== "sent" ||
      !reply.sentAt
    )
      return null;
    if (status === "PENDING" || (status === "UNKNOWN" && Date.now() - reply.sentAt < 86400000)) {
      await ctx.scheduler.runAfter(6 * 3600000, internal.refundChecks.observeReviewed, a);
    } else if (status === "SUCCESS")
      await recordTicketActivity(
        ctx,
        r,
        "status_changed",
        systemActor,
        "Remboursement confirmé par Shopify Payments. Ne pas renouveler.",
      );
    else
      await flagInquiry(
        ctx,
        r,
        "Vérifier le remboursement déjà lancé dans Shopify.",
        "Le prestataire ne confirme plus la transaction attendue. Ne pas rembourser une seconde fois.",
      );
    return null;
  },
});
