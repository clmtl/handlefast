import { z } from "zod";
export const refundQuery = `query RefundEvidence($id: ID!) {
  order(id: $id) {
    id email createdAt displayFinancialStatus cancelledAt
    totalPriceSet { presentmentMoney { amount currencyCode } }
    subtotalPriceSet { presentmentMoney { amount currencyCode } }
    totalRefundedSet { presentmentMoney { amount currencyCode } }
    discountApplications(first: 1) { nodes { __typename } }
    transactions(first: 20) {
      id kind status processedAt gateway test
      amountSet { presentmentMoney { amount currencyCode } }
      parentTransaction { id }
      paymentDetails { __typename }
    }
  }
}`;
export const discountQuery = `query DiscountEvidence($code: String!) {
 codeDiscountNodeByCode(code: $code) {
  codeDiscount {
   __typename
   ... on DiscountCodeBasic {
    startsAt endsAt status usageLimit appliesOncePerCustomer
    customerGets { items { __typename } value { __typename ... on DiscountPercentage { percentage } } }
    minimumRequirement { __typename ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } } }
    context { __typename }
   }
  }
 }
}`;

const cents = z
  .object({
    presentmentMoney: z.object({
      currencyCode: z.literal("EUR"),
      amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
    }),
  })
  .transform((x) => Math.round(Number(x.presentmentMoney.amount) * 100))
  .pipe(z.number().int().safe());
const transaction = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  processedAt: z.string().nullable(),
  test: z.boolean(),
  gateway: z.string().nullable(),
  amountSet: cents,
  parentTransaction: z.object({ id: z.string() }).nullable(),
  paymentDetails: z.object({ __typename: z.string() }).nullable(),
});
const shape = z.object({
  order: z.object({
    id: z.string(),
    createdAt: z.string(),
    email: z.string().nullable(),
    displayFinancialStatus: z.string(),
    cancelledAt: z.string().nullable(),
    totalPriceSet: cents,
    subtotalPriceSet: cents,
    totalRefundedSet: cents,
    discountApplications: z.object({ nodes: z.array(z.unknown()) }),
    transactions: z.array(transaction),
  }),
});
export type Evidence = {
  state: "paid" | "partial" | "full" | "pending" | "review";
  total: number;
  subtotal: number;
  discounted: boolean;
  cancelled: boolean;
  at: number;
  cents: number;
  tx: string;
  card: boolean;
  placed: number;
};
export function evidence(raw: unknown, gid: string, email: string): Evidence {
  const { order: o } = shape.parse(raw);
  if (o.id !== gid || !email || o.email?.trim().toLowerCase() !== email.toLowerCase())
    throw Error("OrderMismatch");
  const tx = o.transactions;
  const empty: Evidence = {
    state: "review",
    total: o.totalPriceSet,
    subtotal: o.subtotalPriceSet,
    discounted: o.discountApplications.nodes.length > 0,
    cancelled: !!o.cancelledAt,
    placed: Date.parse(o.createdAt),
    at: 0,
    cents: 0,
    tx: "",
    card: false,
  };
  const sale = tx.filter((t) => ["SALE", "CAPTURE"].includes(t.kind) && t.status === "SUCCESS");
  const refunds = tx.filter((t) => t.kind === "REFUND");
  if (
    !Number.isFinite(empty.placed) ||
    tx.length >= 20 ||
    tx.some((t) => t.test || !["AUTHORIZATION", "SALE", "CAPTURE", "REFUND"].includes(t.kind)) ||
    sale.length !== 1 ||
    !sale[0].gateway ||
    /manual|store.credit|gift.card|bogus|cash.on.delivery/i.test(sale[0].gateway) ||
    sale[0].amountSet !== empty.total ||
    !empty.total
  )
    return empty;
  if (!refunds.length && o.totalRefundedSet === 0 && o.displayFinancialStatus === "PAID")
    return { ...empty, state: "paid" };
  const r = refunds[0],
    p = sale[0];
  if (
    refunds.length !== 1 ||
    !r ||
    r.gateway !== p.gateway ||
    r.parentTransaction?.id !== p.id ||
    !r.amountSet ||
    r.amountSet > empty.total
  )
    return empty;
  if (r.status === "PENDING") return { ...empty, state: "pending" };
  const at = Date.parse(r.processedAt ?? "");
  const full = r.amountSet === empty.total;
  if (
    r.status !== "SUCCESS" ||
    !Number.isFinite(at) ||
    at < empty.placed ||
    at > Date.now() + 60000 ||
    o.totalRefundedSet !== r.amountSet ||
    o.displayFinancialStatus !== (full ? "REFUNDED" : "PARTIALLY_REFUNDED")
  )
    return empty;
  return {
    ...empty,
    state: full ? "full" : "partial",
    at,
    cents: r.amountSet,
    tx: r.id,
    card: p.gateway === "shopify_payments" && p.paymentDetails?.__typename === "CardPaymentDetails",
  };
}

const basic = z.object({
  __typename: z.literal("DiscountCodeBasic"),
  startsAt: z.string(),
  endsAt: z.string().nullable(),
  status: z.string(),
  usageLimit: z.null(),
  appliesOncePerCustomer: z.literal(false),
  context: z.object({ __typename: z.literal("DiscountBuyerSelectionAll") }),
  customerGets: z.object({
    items: z.object({ __typename: z.literal("AllDiscountItems") }),
    value: z.object({
      __typename: z.literal("DiscountPercentage"),
      percentage: z.number().positive().max(1),
    }),
  }),
  minimumRequirement: z
    .object({
      __typename: z.literal("DiscountMinimumSubtotal"),
      greaterThanOrEqualToSubtotal: z.object({
        amount: z.string(),
        currencyCode: z.literal("EUR"),
      }),
    })
    .nullable(),
});
export function promotion(raw: unknown, order?: Evidence) {
  const result = z
    .object({ codeDiscountNodeByCode: z.object({ codeDiscount: basic }) })
    .safeParse(raw);
  if (!result.success) return { reason: "review", amount: 0 };
  const rule = result.data.codeDiscountNodeByCode.codeDiscount;
  const at = order?.placed ?? Date.now();
  if (at < Date.parse(rule.startsAt)) return { reason: "early", amount: 0 };
  if (rule.endsAt && at >= Date.parse(rule.endsAt)) return { reason: "expired", amount: 0 };
  const min = Math.round(
    Number(rule.minimumRequirement?.greaterThanOrEqualToSubtotal.amount ?? 0) * 100,
  );
  if (
    order?.state !== "paid" ||
    order.discounted ||
    order.cancelled ||
    !(order.subtotal >= min) ||
    rule.status !== "ACTIVE" ||
    !Number.isFinite(Date.parse(rule.startsAt)) ||
    (rule.endsAt && !Number.isFinite(Date.parse(rule.endsAt)))
  )
    return { reason: "review", amount: 0 };
  return {
    reason: "estimate",
    amount: Math.round(order.subtotal * rule.customerGets.value.percentage),
  };
}
