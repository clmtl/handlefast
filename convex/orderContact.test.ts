import { afterEach, expect, test, vi } from "vitest";
import type { Doc } from "./_generated/dataModel";
import { foundReply, missingLanguage, missingPurchase } from "./lib/missingEmail";
import { storefrontTrackingShops } from "./lib/storefrontTrackingShops";
import { fillEmpty } from "./orderContact";

afterEach(() => vi.unstubAllGlobals());
const examples = {
  fr: "Commande introuvable. Achat le 13/12/2026 de 35,49 €. Merci de me rembourser puisque la commande est introuvable.",
  es: "No encuentro mi pedido del 13/12/2026 de 35,49 €. Quiero un reembolso porque mi pedido no aparece.",
  de: "Ich kann meine Bestellung vom 13.12.2026 über 35,49 € nicht finden. Ich bitte um Rückerstattung, weil meine Bestellung nicht auffindbar ist.",
  en: "I cannot find my order from 13/12/2026. Paid 35.49 EUR.",
};
const order = {
  recipientName: "alice martin",
  name: "#1111",
  gid: "gid://shopify/Order/111",
  placedAt: Date.parse("2026-12-13T10:00:00Z"),
  sourceUpdatedAt: Date.parse("2026-12-17T10:00:00Z"),
  total: "35.49",
  currency: "EUR",
} as Doc<"shopifyOrders">;
test.each(storefrontTrackingShops)("matches the correct service and store for $domain", (shop) => {
  const l = shop.locale,
    text = examples[l];
  expect(missingLanguage(text)).toBe(l);
  expect(missingPurchase(text, order)).toBe(true);
  expect(missingPurchase(text + " Refund now.", order)).toBe(false);
  const reply = foundReply(shop.domain, "ABC123", { name: "Demo" }, l);
  expect(reply).toContain(shop.origins[0] + shop.trackingUpdatePage + "?nums=ABC123");
  expect(reply).toContain(
    { fr: "Service client", es: "Atención al cliente", de: "Kundenservice" }[l],
  );
});
const live = {
  id: order.gid,
  name: order.name,
  createdAt: new Date(order.placedAt).toISOString(),
  updatedAt: new Date(order.sourceUpdatedAt).toISOString(),
  shippingAddress: { name: "Alice Martin" },
  currentTotalPriceSet: { shopMoney: { amount: order.total, currencyCode: "EUR" } },
  email: null,
  test: false,
  cancelledAt: null,
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "FULFILLED",
};
const to = "verified@example.com";
const read = (email?: string) =>
  Response.json({ data: { order: { ...live, email: email ?? null } } });
const run = (preview = false) => fillEmpty("test.myshopify.com", "mock", order, to, preview);
test.each([
  { email: "other@example.com" },
  { email: to },
  { email: undefined },
  { email: " " },
  { test: true },
  { updatedAt: "2026-12-18T00:00:00Z" },
  { cancelledAt: "now" },
  { id: "another" },
  { shippingAddress: null },
  { displayFinancialStatus: "REFUNDED" },
])("never write if live order changed: %o", async (change) => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: { order: { ...live, ...change } } }));
  vi.stubGlobal("fetch", send);
  expect(await run()).toBe("email" in change && change.email === to ? "unchanged" : "review");
  expect(send).toHaveBeenCalledTimes(1);
});
test("verify the contact before and after the single allowlisted write", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(read())
    .mockResolvedValueOnce(read())
    .mockResolvedValueOnce(
      Response.json({
        data: { orderUpdate: { order: { id: order.gid, email: to }, userErrors: [] } },
      }),
    )
    .mockResolvedValueOnce(read(to));
  vi.stubGlobal("fetch", send);
  expect(await run(true)).toBe("eligible");
  expect(send).toHaveBeenCalledTimes(1);
  expect(await run()).toBe("confirmed");
  expect(send).toHaveBeenCalledTimes(4);
  expect(JSON.parse(send.mock.calls[2][1].body).variables).toEqual({ id: order.gid, email: to });
});
test("do not replay a write on a lost response", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(read())
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValueOnce(read("other@example.org"));
  vi.stubGlobal("fetch", send);
  expect(await run()).toBe("review");
  expect(send).toHaveBeenCalledTimes(3);
});
