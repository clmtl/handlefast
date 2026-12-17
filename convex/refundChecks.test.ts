import { expect, test } from "vitest";
import { evidence, promotion } from "./lib/refundShopify";

const money = (amount: string) => ({ presentmentMoney: { amount, currencyCode: "EUR" } });
const sale = {
  id: "sale",
  kind: "SALE",
  status: "SUCCESS",
  gateway: "shopify_payments",
  test: false,
  processedAt: "2026-01-01T10:00:00Z",
  amountSet: money("12.50"),
  parentTransaction: null,
  paymentDetails: { __typename: "CardPaymentDetails" },
};
const refund = {
  ...sale,
  id: "refund",
  kind: "REFUND",
  processedAt: "2026-01-06T11:00:00Z",
  parentTransaction: { id: "sale" },
};
const order = {
  id: "order",
  email: "test@example.com",
  createdAt: sale.processedAt,
  displayFinancialStatus: "REFUNDED",
  cancelledAt: null,
  totalPriceSet: sale.amountSet,
  subtotalPriceSet: sale.amountSet,
  totalRefundedSet: sale.amountSet,
  discountApplications: { nodes: [] },
  transactions: [sale, refund],
};
test("07: Shopify requires matching customer and original debit, not only a refunded status", () => {
  const read = (transactions: unknown[]) =>
    evidence({ order: { ...order, transactions } }, order.id, order.email);
  expect(read([sale, refund])).toMatchObject({ state: "full", cents: 1250, card: true });
  for (const tx of [
    [sale],
    [sale, refund, refund],
    [sale, { ...refund, status: "FAILURE" }],
    [sale, { ...refund, parentTransaction: null }],
    [sale, { ...refund, amountSet: money("10") }],
    [sale, { ...refund, test: true }],
    [sale, { ...refund, gateway: "manual" }],
  ]) {
    expect(read(tx).state).toBe("review");
  }
  expect(read([sale, { ...refund, status: "PENDING" }]).state).toBe("pending");
  expect(() => evidence({ order }, "other", order.email)).toThrow();
  expect(() => evidence({ order }, order.id, "other@example.com")).toThrow();
});
test("07: estimate simple code at purchase only, no stacking or restricted audiences", () => {
  const paid = {
    ...evidence({ order }, order.id, order.email),
    state: "paid" as const,
    cents: 0,
    tx: "",
  };
  const raw = {
    codeDiscountNodeByCode: {
      codeDiscount: {
        __typename: "DiscountCodeBasic",
        startsAt: "2025-01-01T00:00:00Z",
        endsAt: null as string | null,
        status: "ACTIVE",
        usageLimit: null,
        appliesOncePerCustomer: false,
        context: { __typename: "DiscountBuyerSelectionAll" },
        customerGets: {
          items: { __typename: "AllDiscountItems" },
          value: { __typename: "DiscountPercentage", percentage: 0.2 },
        },
        minimumRequirement: null,
      },
    },
  };
  expect(promotion(raw, paid)).toEqual({ reason: "estimate", amount: 250 });
  expect(promotion(raw, { ...paid, discounted: true }).amount).toBe(0);
  raw.codeDiscountNodeByCode.codeDiscount.endsAt = "2025-10-01T00:00:00Z";
  expect(promotion(raw, paid).reason).toBe("expired");
  raw.codeDiscountNodeByCode.codeDiscount.context.__typename = "DiscountCustomerSegments";
  expect(promotion(raw, paid).reason).toBe("review");
});

import { risky } from "./lib/refundPolicy";

test.each([
  "Ma banque m’a confirmé qu’elle n’a rien reçu.",
  "Mi banco ya me ha confirmado que no hay ningún abono.",
  "I spoke to my bank.",
  "Ich habe mit meiner Bank gesprochen.",
  "Ho contattato la banca.",
  "Falei com o meu banco.",
  "Mijn bank heeft dit bevestigd.",
  "Me han cobrado dos veces.",
])("07: hold banking escalation independently of AI classification (%s)", (text) => {
  expect(risky(text)).toBe(true);
});
test("07: a first question about bank processing time may still be answered", () => {
  expect(risky("Quand le remboursement apparaîtra-t-il sur mon compte bancaire ?")).toBe(false);
});
