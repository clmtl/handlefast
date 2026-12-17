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
