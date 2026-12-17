import { expect, test } from "vitest";
import { evidence, promotion } from "./refundShopify";

const money = (amount: string) => ({ presentmentMoney: { amount, currencyCode: "EUR" } });
const sale = {
  id: "sale",
  kind: "SALE",
  status: "SUCCESS",
  test: false,
  gateway: "shopify_payments",
  amountSet: money("40.00"),
  processedAt: "2026-03-01T10:00:00Z",
  parentTransaction: null,
  paymentDetails: { __typename: "CardPaymentDetails" },
};
const tx = {
  ...sale,
  id: "refund",
  kind: "REFUND",
  processedAt: "2026-03-07T12:00:00Z",
  amountSet: money("8.00"),
  parentTransaction: { id: "sale" },
};
const order = {
  id: "order",
  email: "a@test.example",
  createdAt: "2026-03-01T10:00:00Z",
  cancelledAt: null,
  displayFinancialStatus: "PARTIALLY_REFUNDED",
  totalPriceSet: money("40.00"),
  subtotalPriceSet: money("35.00"),
  totalRefundedSet: money("8.00"),
  transactions: [sale, tx],
  discountApplications: { nodes: [] },
};
function state(patch: Record<string, unknown>) {
  return evidence({ order: { ...order, ...patch } }, order.id, order.email);
}
test("07 reads the actual refund transaction, including parent and presentment amount", () => {
  expect(state({})).toMatchObject({ cents: 800, state: "partial", card: true });
  expect(
    state({
      displayFinancialStatus: "REFUNDED",
      totalRefundedSet: money("40"),
      transactions: [sale, { ...tx, amountSet: money("40") }],
    }).state,
  ).toBe("full");
  expect(state({ transactions: [sale, { ...tx, status: "PENDING" }] }).state).toBe("pending");
  expect(() => state({ email: "x@test.example" })).toThrow();
  expect(() => state({ id: "elsewhere" })).toThrow();
});
test.each([
  { status: "FAILURE" },
  { test: true },
  { parentTransaction: { id: "wrong" } },
  { gateway: "manual" },
  { processedAt: null },
  { amountSet: money("5") },
])("07 never confirms a mismatched refund %o", (patch) =>
  expect(state({ transactions: [sale, { ...tx, ...patch }] }).state).toBe("review"));
test("07 rejects duplicate payments, duplicate refunds and aggregate-only evidence", () => {
  for (const txs of [[sale, sale, tx], [sale, tx, tx], [sale]])
    expect(state({ transactions: txs }).state).toBe("review");
});
test("07 estimates simple valid percentages on the item subtotal, never stacks codes", () => {
  const paid = state({
    transactions: [sale],
    displayFinancialStatus: "PAID",
    totalRefundedSet: money("0"),
  });
  const rule = {
    __typename: "DiscountCodeBasic",
    startsAt: "2025-01-01",
    endsAt: null,
    status: "ACTIVE",
    context: { __typename: "DiscountBuyerSelectionAll" },
    customerGets: {
      items: { __typename: "AllDiscountItems" },
      value: { __typename: "DiscountPercentage", percentage: 0.1 },
    },
    appliesOncePerCustomer: false,
    usageLimit: null,
    minimumRequirement: null,
  };
  const code = { codeDiscountNodeByCode: { codeDiscount: rule } };
  expect(promotion(code, paid).amount).toBe(350);
  expect(promotion(code, { ...paid, discounted: true }).amount).toBe(0);
  expect(
    promotion(
      { codeDiscountNodeByCode: { codeDiscount: { ...rule, appliesOncePerCustomer: true } } },
      paid,
    ).amount,
  ).toBe(0);
});
