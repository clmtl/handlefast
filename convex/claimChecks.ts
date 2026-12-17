import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
export const sample = internalQuery({
  args: { shopId: v.id("shops") },
  returns: v.union(v.null(), v.id("shopifyOrders")),
  handler: async (ctx, { shopId }) => {
    const conn = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    if (conn?.status !== "active") return null;
    const rows = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_placedAt", (q) => q.eq("shopId", shopId))
      .order("desc")
      .take(200);
    const candidates = rows.filter(
      (o) =>
        o.generation === conn.generation &&
        o.email &&
        o.placedAt > Date.now() - 59 * 86400000 &&
        o.financialStatus === "PAID" &&
        !o.cancelled &&
        o.items.length === 1 &&
        o.items[0].quantity === 1 &&
        o.currency === "EUR",
    );
    return (
      (candidates.find((o) => o.fulfillmentStatus === "FULFILLED") ?? candidates[0])?._id ?? null
    );
  },
});
export const order = internalQuery({
  args: { id: v.id("shopifyOrders") },
  returns: v.union(
    v.null(),
    v.object({
      shopId: v.id("shops"),
      domain: v.string(),
      connectionId: v.id("shopifyConnections"),
      generation: v.string(),
      gid: v.string(),
      name: v.string(),
      email: v.string(),
      updated: v.number(),
      items: v.array(v.object({ id: v.string(), quantity: v.number() })),
    }),
  ),
  handler: async (ctx, { id }) => {
    const o = await ctx.db.get(id);
    if (
      !o?.email ||
      o.detailsTruncated ||
      o.cancelled ||
      o.financialStatus !== "PAID" ||
      Number(o.refunded) !== 0 ||
      o.currency !== "EUR"
    )
      return null;
    const conn = await ctx.db.get(o.connectionId);
    if (
      conn?.status !== "active" ||
      conn.shopId !== o.shopId ||
      conn.generation !== o.generation ||
      conn.error
    )
      return null;
    return {
      shopId: o.shopId,
      domain: conn.domain,
      connectionId: conn._id,
      generation: o.generation,
      gid: o.gid,
      name: o.name,
      email: o.email,
      updated: o.sourceUpdatedAt,
      items: o.items.map(({ id, quantity }) => ({ id, quantity })),
    };
  },
});
