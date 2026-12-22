import { afterEach, expect, test, vi } from "vitest";
import { changePhone, phoneEvidence } from "./lib/phoneChange";
import { storefrontTrackingShops } from "./lib/storefrontTrackingShops";

const before = "+33600000001",
  after = "+33600000002";
const body = "Prénom: Zoé Nom: Martin Téléphone: 0600000002 anciennement 06 00 00 00 01";
test("requires independent evidence of both numbers and the full name", () => {
  expect(phoneEvidence(body, "zoe martin", before, after)).toBe(true);
  expect(phoneEvidence(body, "zoe martin", before, before)).toBe(false);
  expect(phoneEvidence(body, "zoe martin", before, "+33600000003")).toBe(false);
  expect(phoneEvidence(body, "zoe dupond", before, after)).toBe(false);
});
afterEach(() => vi.unstubAllGlobals());
const order = { gid: "gid://shopify/Order/1", name: "#1234", recipientName: "zoe martin" };
const live = {
  id: order.gid,
  name: order.name,
  test: false,
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  shippingAddress: { name: "Zoé Martin" },
  phone: before,
};
const response = (data: unknown) => Response.json({ data });
test.each(
  storefrontTrackingShops,
)("changes only the verified order phone and reads it back on $domain", async ({ domain }) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response({ order: live }))
    .mockResolvedValueOnce(response({ orderUpdate: { userErrors: [] } }))
    .mockResolvedValueOnce(response({ order: { ...live, phone: after } }));
  vi.stubGlobal("fetch", fetch);
  expect(await changePhone(domain, "test", order, before, after)).toBe(true);
  expect(JSON.parse(fetch.mock.calls[1][1].body).variables).toEqual({
    input: { id: order.gid, phone: after },
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});
test.each([
  { phone: after },
  { shippingAddress: null },
  { test: true },
  { cancelledAt: "now" },
])("no write on conflict %o", async (patch) => {
  const fetch = vi.fn().mockResolvedValueOnce(response({ order: { ...live, ...patch } }));
  vi.stubGlobal("fetch", fetch);
  expect(await changePhone(storefrontTrackingShops[0].domain, "test", order, before, after)).toBe(
    false,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
