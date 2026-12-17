import { z } from "zod";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { accessToken } from "../shopifySync";
import { shopifyGraphql } from "./commerceProviders";
import { trackingUpdateShop } from "./storefrontTrackingShops";

// Only for a verified one-item order. Subtotal excludes delivery and includes discounts.
const query = `query ReturnValue($id:ID!) {
 order(id:$id) { id updatedAt currentTotalWeight displayFinancialStatus cancelledAt
 currentSubtotalPriceSet { presentmentMoney { amount currencyCode } }
 lineItems(first:2) { nodes { id currentQuantity } }
 }
}`;
export function parseReturnValue(data: unknown, gid: string, itemId: string) {
  const { order } = z
    .object({
      order: z.object({
        id: z.literal(gid),
        updatedAt: z.string(),
        currentTotalWeight: z.union([z.number(), z.string().regex(/^\d+$/)]),
        displayFinancialStatus: z.literal("PAID"),
        cancelledAt: z.null(),
        currentSubtotalPriceSet: z.object({
          presentmentMoney: z.object({
            currencyCode: z.literal("EUR"),
            amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
          }),
        }),
        lineItems: z.object({
          nodes: z
            .array(z.object({ id: z.literal(itemId), currentQuantity: z.literal(1) }))
            .length(1),
        }),
      }),
    })
    .parse(data);
  return {
    cents: Math.round(Number(order.currentSubtotalPriceSet.presentmentMoney.amount) * 100),
    grams: Number(order.currentTotalWeight),
    updatedAt: Date.parse(order.updatedAt),
  };
}
export async function fetchReturnQuote(
  ctx: ActionCtx,
  request: {
    connectionId: Id<"shopifyConnections">;
    gid: string;
    generation: string;
    itemId: string;
    shopId: Id<"shops">;
  },
) {
  const row = await ctx.runQuery(internal.shopifyConnection.credentials, {
    connectionId: request.connectionId,
  });
  if (
    !row ||
    row.shopId !== request.shopId ||
    row.generation !== request.generation ||
    !trackingUpdateShop(row.domain)
  )
    throw new Error("ReturnShopChanged");
  const data = await shopifyGraphql(row.domain, await accessToken(ctx, row), query, {
    id: request.gid,
  });
  return parseReturnValue(data, request.gid, request.itemId);
}
