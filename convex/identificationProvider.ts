import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction } from "./_generated/server";
import { type Matches, type Search, searchOrders } from "./lib/identificationShopify";
import { accessToken } from "./shopifySync";
export async function lookup(
  ctx: ActionCtx,
  shopId: Id<"shops">,
  domain: string,
  generation: string,
  search: Search,
): Promise<Matches> {
  const conn = await ctx.runQuery(internal.shopifyConnection.byDomain, { domain });
  if (
    !conn ||
    conn.shopId !== shopId ||
    conn.generation !== generation ||
    conn.error ||
    !conn.scopes.includes("read_orders")
  )
    throw Error("Connection");
  return searchOrders(domain, await accessToken(ctx, conn), search);
}
// Uses a sample in the intended account. Never returns order or customer information.
export const probe = internalAction({
  args: { shopId: v.id("shops") },
  returns: v.object({ found: v.boolean(), verified: v.boolean(), history: v.boolean() }),
  handler: async (
    ctx,
    { shopId },
  ): Promise<{ found: boolean; verified: boolean; history: boolean }> => {
    const id = await ctx.runQuery(internal.claimChecks.sample, { shopId });
    const o = id ? await ctx.runQuery(internal.claimChecks.order, { id }) : null;
    if (!o || o.shopId !== shopId) throw Error("NoSample");
    const m = await lookup(ctx, shopId, o.domain, o.generation, { sender: o.email });
    const same = m.rows.find((r) => r.same && o.gid === r.gid);
    return {
      found: !!same,
      verified: !!same?.paid && same.updated === o.updated,
      history: m.history,
    };
  },
});
