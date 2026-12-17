import { expect, test } from "vitest";
import { identifyResults, searchTerms } from "./lib/identificationShopify";

const s = { sender: "buyer@example.com" };
const o = {
  id: "gid://shopify/Order/1",
  email: s.sender,
  phone: null,
  shippingAddress: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  test: false,
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "UNFULFILLED",
  fulfillments: [],
  name: "#1234",
  confirmationNumber: "ABC123",
};
function result(order: typeof o | { [k: string]: unknown } = o) {
  return {
    currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
    orders: { pageInfo: { hasNextPage: false }, nodes: [order] },
  };
}
test("09: no Shopify search syntax from customers", () => {
  expect(() => searchTerms({ ...s, reference: 'ABC" OR id:1' })).toThrow();
  expect(() => searchTerms({ ...s, other: "a*test@example.com" })).toThrow();
  expect(searchTerms({ ...s, phone: "+33 6 10 20 30 40" })).toContain('"33610203040"');
});
test("09: provider only returns candidates, never contact data", () => {
  const m = identifyResults(result(), s);
  expect(m.rows[0].same).toBe(true);
  expect(m.history).toBe(false);
  expect(JSON.stringify(m)).not.toContain("@");
  expect(identifyResults(result({ ...o, email: "other@example.com" }), s).rows).toHaveLength(0);
  expect(
    identifyResults(result({ ...o, email: null }), { ...s, reference: "ABC123" }).rows[0],
  ).toMatchObject({ absent: true, same: false, ref: true });
  expect(identifyResults(result({ ...o, test: true }), s).rows[0].paid).toBe(false);
  expect(
    identifyResults(result({ ...o, email: null, phone: "+493012345678" }), {
      ...s,
      phone: "493012345678",
    }).rows[0].same,
  ).toBe(false);
});
