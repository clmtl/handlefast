"use node";
import { v } from "convex/values";
import { api } from "./_generated/api";
import { action, env, internalAction } from "./_generated/server";
import { type FlowInput, type FlowResult, flowInput, flowResult } from "./lib/flowLogistics";
import { readFlow } from "./lib/flowReader";

async function lookup(input: FlowInput): Promise<FlowResult | null> {
  if (!env.FLOWPALLET_SAV) return null;
  try {
    return await readFlow(env.FLOWPALLET_SAV, input);
  } catch {
    return null;
  }
}

export const forOrder = internalAction({
  args: { input: flowInput },
  returns: v.union(flowResult, v.null()),
  handler: async (_ctx, { input }): Promise<FlowResult | null> => lookup(input),
});

export const forEmail = action({
  args: { receiptId: v.id("emailReceipts"), orderId: v.id("shopifyOrders") },
  returns: v.union(flowResult, v.null()),
  handler: async (ctx, { receiptId, orderId }): Promise<FlowResult | null> => {
    // Reuse the authenticated shop and receipt scope, never take provider identifiers from the browser.
    const source = await ctx.runQuery(api.orderContext.forEmail, { receiptId });
    const order = source?.selected;
    if (!source?.canEdit || !order || order._id !== orderId || !source.identityMatches) return null;
    return lookup({
      domain: source.domain,
      shopId: order.shopId,
      gid: order.gid,
      name: order.name,
    });
  },
});
