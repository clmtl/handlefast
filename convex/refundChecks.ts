import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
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
import { sha256 } from "./lib/commerceSecrets";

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
      r.humanReview?.status !== "open" ||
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
// One-time owner instructions. No public API or scheduler. A receipt, order,
// store, original total and authorized cents must all match the same approval.
const approved = [
  "54481290c874f72931e07c09299ceae95d79fc8a18dc17e91bbf4f2ba8834391",
  "4d45d3e544facfde70878ac1016fd7eb8fa4c819d8c5aeeba0be24ef0cc182d8",
  "41bb241f04edfbb2491f2e98479b725c35c7c3152ae1fa4e76ed3348288b522d",
];
export const checkedOrder = internalAction({
  args: { ...checkIds, cents: v.number(), commit: v.optional(v.string()) },
  handler: async (ctx, { id, receiptId, cents, commit }): Promise<Record<string, unknown>> => {
    const source = await ctx.runQuery(internal.refundChecks.snapshot, { id, receiptId });
    if (!source) return { state: "stale" };
    const o = source.order;
    const c = await ctx.runQuery(internal.shopifyConnection.credentials, {
      connectionId: o.connectionId,
    });
    if (
      !c ||
      c.status !== "active" ||
      c.shopId !== o.shopId ||
      c.generation !== o.generation ||
      o.currency !== "EUR"
    )
      return { state: "wrong_store" };
    const token = await accessToken(ctx, c);
    const read = async () =>
      details.parse(await shopifyGraphql(c.domain, token, checkOrder, { id: o.gid })).order;
    const x = await read();
    const total = Math.round(Number(o.total) * 100);
    if (
      x.name !== o.name ||
      x.id !== o.gid ||
      x.totalPriceSet !== total ||
      x.lineItems.nodes.length !== 1 ||
      x.lineItems.nodes[0].id !== o.items[0]?.id
    )
      return { state: "changed" };
    const key = await sha256(
      JSON.stringify([o.shopId, id, o.gid, o.name, receiptId, total, cents]),
    );
    const slot = approved.indexOf(key);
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
    if (
      !cents ||
      slot === -1 ||
      !source.fresh ||
      x.transactions.length >= 20 ||
      paid.length !== 1 ||
      !sale?.gateway ||
      !["shopify_payments", "paypal", "paypal_express"].includes(sale.gateway) ||
      sale.amountSet !== total ||
      x.cancelledAt ||
      x.totalRefundedSet !== 0 ||
      x.refunds.length ||
      x.displayFinancialStatus !== "PAID" ||
      x.transactions.some(
        (t) => t.test || !["SALE", "CAPTURE", "AUTHORIZATION"].includes(t.kind),
      ) ||
      x.lineItems.nodes[0].currentQuantity !== 1 ||
      !c.scopes.includes("write_orders") ||
      (slot === 2 ? !preview.emailEmpty : !preview.matches) ||
      (slot === 1 ? Math.round(x.subtotalPriceSet / 5) !== cents : total !== cents) ||
      Date.now() > Date.UTC(2026, 11, 20, 20)
    )
      return preview;
    if (slot !== 1) {
      const f = await ctx.runAction(internal.flowpallet.forOrder, {
        input: { domain: c.domain, shopId: o.shopId, gid: o.gid, name: o.name },
      });
      if (
        f?.stage !== "Cancel" ||
        f.ticketUnavailable ||
        f.parcels.length ||
        !f.ticket?.messages.some((m) => m.text.trim() === "Cancel done") ||
        Date.now() - f.checkedAt > 60000
      )
        return { ...preview, blocked: "supplier" };
    }
    const digest = await sha256(key + JSON.stringify(x));
    if (!commit) return { ...preview, digest, cents };
    if (
      commit !== digest ||
      JSON.stringify(await read()) !== JSON.stringify(x) ||
      !(await ctx.runQuery(internal.refundChecks.snapshot, { id, receiptId }))?.fresh
    )
      return { state: "changed" };
    const input = {
      orderId: o.gid,
      currency: "EUR",
      notify: false,
      note:
        slot === 1
          ? "SAV · 20 % du montant net de l’article, conservation du produit"
          : "SAV · Annulation confirmée avant expédition",
      ...(slot !== 1
        ? {
            refundLineItems: [
              { lineItemId: o.items[0].id, quantity: 1, restockType: "NO_RESTOCK" },
            ],
            ...(x.subtotalPriceSet < total ? { shipping: { fullRefund: true } } : {}),
          }
        : {}),
      transactions: [
        {
          orderId: o.gid,
          parentId: sale.id,
          gateway: sale.gateway,
          kind: "REFUND",
          amount: (cents / 100).toFixed(2),
        },
      ],
    };
    const result = (await shopifyGraphql(
      c.domain,
      token,
      `mutation AuthorizedRefund($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { userErrors { field message } refund { id totalRefundedSet { presentmentMoney { amount currencyCode } } } } }`,
      { input, key: key.slice(0, 32) },
    )) as {
      refundCreate: {
        userErrors: { field: string[]; message: string }[];
        refund: { id: string } | null;
      };
    };
    const after = await read();
    const tx = after.transactions.filter(
      (t) => t.kind === "REFUND" && t.amountSet === cents && t.parentTransaction?.id === sale.id,
    );
    return {
      state: after.displayFinancialStatus,
      refunded: after.totalRefundedSet,
      matched: tx.length === 1 && tx[0].status === "SUCCESS" && after.totalRefundedSet === cents,
      accepted: !!result.refundCreate.refund,
      errors: result.refundCreate.userErrors,
    };
  },
});
