import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { shopifyGraphql } from "./lib/commerceProviders";
import { readTracking } from "./lib/parcelTracking";
import { evidence, refundQuery } from "./lib/refundShopify";
import { accessToken } from "./shopifySync";
export const refresh = internalAction({
  args: {
    id: v.id("returnParcels"),
    lease: v.string(),
    domain: v.string(),
    shopId: v.id("shops"),
    generation: v.string(),
    gid: v.string(),
    email: v.string(),
    number: v.optional(v.string()),
    registered: v.optional(v.boolean()),
    carrier: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { id, lease, domain, shopId, generation, gid, email, number, registered, carrier },
  ): Promise<null> => {
    let full: number | undefined,
      problem = true;
    try {
      const conn = await ctx.runQuery(internal.shopifyConnection.byDomain, { domain });
      if (
        !conn ||
        conn.generation !== generation ||
        conn.shopId !== shopId ||
        conn.status !== "active"
      )
        throw Error("Changed");
      const e = evidence(
        await shopifyGraphql(domain, await accessToken(ctx, conn), refundQuery, { id: gid }),
        gid,
        email,
      );
      if (e.state === "full" && e.tx && e.cents === e.total) full = e.cents;
      problem = e.state !== "paid" || e.cancelled;
    } catch {
      problem = true;
    }
    const scan = number && !full ? await readTracking(number, registered, carrier) : undefined;
    await ctx.runMutation(internal.returnParcels.apply, { id, lease, scan, full, problem });
    return null;
  },
});
