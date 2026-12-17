import { z } from "zod";
import { shopifyGraphql } from "./commerceProviders";

const query = `query ClaimOrder($id:ID!){
 order(id:$id){ id email updatedAt cancelledAt displayFinancialStatus
 totalRefundedSet{presentmentMoney{amount currencyCode}}
 lineItems(first:51){ nodes{id currentQuantity title variantTitle originalUnitPriceSet{presentmentMoney{amount currencyCode}} discountedTotalSet{presentmentMoney{amount currencyCode}}} }
 fulfillments(first:20){status trackingInfo(first:10){number} fulfillmentLineItems(first:51){nodes{quantity lineItem{id}}}}
 }
}`;

const money = z
  .object({
    presentmentMoney: z.object({
      currencyCode: z.literal("EUR"),
      amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
    }),
  })
  .transform((x) => Math.round(Number(x.presentmentMoney.amount) * 100))
  .pipe(z.number().int().safe());
const line = z.object({
  id: z.string(),
  currentQuantity: z.number().int().positive(),
  title: z.string(),
  variantTitle: z.string().nullable(),
  originalUnitPriceSet: money,
  discountedTotalSet: money,
});
const shape = z.object({
  order: z.object({
    id: z.string(),
    email: z.string(),
    updatedAt: z.string(),
    cancelledAt: z.null(),
    displayFinancialStatus: z.literal("PAID"),
    totalRefundedSet: money,
    lineItems: z.object({ nodes: z.array(line).min(1).max(50) }),
    fulfillments: z
      .array(
        z.object({
          status: z.string(),
          trackingInfo: z.array(z.object({ number: z.string().nullable() })),
          fulfillmentLineItems: z.object({
            nodes: z
              .array(
                z.object({ quantity: z.number().int(), lineItem: z.object({ id: z.string() }) }),
              )
              .max(50),
          }),
        }),
      )
      .max(19),
  }),
});
export type ClaimOrder = {
  gid: string;
  email: string;
  updated: number;
  items: { id: string; quantity: number }[];
};
export function inspectOrder(raw: unknown, x: ClaimOrder) {
  const { order: o } = shape.parse(raw),
    items = o.lineItems.nodes;
  if (
    o.id !== x.gid ||
    !x.email ||
    o.email.trim().toLowerCase() !== x.email ||
    Date.parse(o.updatedAt) !== x.updated ||
    o.totalRefundedSet !== 0 ||
    items.length !== x.items.length ||
    items.some((l, i) => l.id !== x.items[i].id || l.currentQuantity !== x.items[i].quantity)
  )
    throw Error("Changed");
  return items.map((l) => {
    const shipments = o.fulfillments.filter(
      (f) =>
        f.status === "SUCCESS" &&
        f.fulfillmentLineItems.nodes.some(
          (n) => n.lineItem.id === l.id && n.quantity === l.currentQuantity,
        ),
    );
    const tracking =
      shipments.length === 1 && shipments[0].trackingInfo.length === 1
        ? shipments[0].trackingInfo[0].number
        : null;
    return {
      id: l.id,
      quantity: l.currentQuantity,
      tracking,
      price: l.originalUnitPriceSet,
      paid: l.discountedTotalSet,
    };
  });
}
export async function liveClaim(domain: string, token: string, x: ClaimOrder) {
  return inspectOrder(await shopifyGraphql(domain, token, query, { id: x.gid }), x);
}
