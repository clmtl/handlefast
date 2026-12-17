"use node";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCtx, env, internalAction } from "./_generated/server";
import { liveClaim } from "./lib/claimOrder";
import { verifiedFlow } from "./lib/flowReader";
import { accessToken } from "./shopifySync";

export async function inspect(ctx: ActionCtx, id: Id<"shopifyOrders">, shopId: Id<"shops">) {
  const o = await ctx.runQuery(internal.claimChecks.order, { id });
  if (!o || o.shopId !== shopId || !env.FLOWPALLET_SAV) throw Error("Unavailable");
  const conn = await ctx.runQuery(internal.shopifyConnection.credentials, {
    connectionId: o.connectionId,
  });
  if (
    !conn ||
    conn.shopId !== shopId ||
    conn.generation !== o.generation ||
    conn.domain !== o.domain
  )
    throw Error("WrongStore");
  const items = await liveClaim(o.domain, await accessToken(ctx, conn), o);
  const flow = await verifiedFlow(env.FLOWPALLET_SAV, {
    shopId,
    domain: o.domain,
    name: o.name,
    gid: o.gid,
  }).catch(() => null);
  return { items, flow, domain: o.domain };
}
export const probe = internalAction({
  args: { shopId: v.id("shops") },
  returns: v.object({
    shopify: v.boolean(),
    flow: v.boolean(),
    shipped: v.boolean(),
    line: v.boolean(),
    tracking: v.boolean(),
  }),
  handler: async (
    ctx,
    { shopId },
  ): Promise<Record<"shopify" | "flow" | "shipped" | "line" | "tracking", boolean>> => {
    const out = { shopify: false, flow: false, shipped: false, line: false, tracking: false };
    try {
      const id = await ctx.runQuery(internal.claimChecks.sample, { shopId });
      if (!id) return out;
      const { items, flow } = await inspect(ctx, id, shopId);
      out.shopify = true;
      out.flow = !!flow;
      out.shipped = flow?.data.stage === "Shipped";
      out.tracking =
        !!items[0].tracking && !!flow?.data.parcels.some((p) => p.number === items[0].tracking);
      if (flow && !flow.bound.activeId && out.shipped)
        out.line = !!(
          await flow.bound.productClaim({
            item: items[0].id,
            quantity: 1,
            kind: "wrong",
            key: "0000000000000000",
          })
        ).fingerprint;
    } catch {
      return out;
    }
    return out;
  },
});
