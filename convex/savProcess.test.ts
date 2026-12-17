import { expect, test } from "vitest";
import { type ReplyPlan, renderAutomaticReply } from "./lib/automaticReplyPolicy";
import { deliveryDeadline } from "./lib/deliveryPolicy";
import { copy, type SavLanguage, serviceSignature } from "./lib/savCopy";
import { hasDirectTrackingLink } from "./lib/savDelivery";
import type { SavFacts } from "./lib/savProcess";
import { shipmentTrackingUrl, storefrontTrackingShops } from "./lib/storefrontTrackingShops";

const domain = storefrontTrackingShops[0].domain;
const number = "TEST-123";
const facts: SavFacts = {
  orderName: "#123",
  statuses: ["InTransit"],
  trackingUrls: [shipmentTrackingUrl(domain, number) ?? ""],
  domain,
  number,
  preparing: false,
  hasReference: true,
  missingOrder: false,
  firstContact: true,
};
const plan: ReplyPlan = {
  intent: "status",
  originQuestion: "none",
  confidence: 0.99,
  requiresAction: false,
  mentionPolicy: false,
};
const render = (input: Partial<SavFacts> = {}, p: Partial<ReplyPlan> = {}) =>
  renderAutomaticReply(
    { ...plan, ...p },
    "fr",
    p.intent === "delivered" ? "delivery_issue" : "order_status",
    { ...facts, ...input },
    "Claire\nService client | La Combi Bébé",
  );
test.each(
  storefrontTrackingShops,
)("uses only the customer tracking tool for $domain in all seven languages", (shop) => {
  for (const language of Object.keys(copy) as SavLanguage[]) {
    const url = shipmentTrackingUrl(shop.domain, number) ?? "";
    const text = renderAutomaticReply(
      plan,
      language,
      "order_status",
      { ...facts, domain: shop.domain, trackingUrls: [url] },
      serviceSignature({ name: "Test" }, language),
    );
    expect(text).toContain(`${shop.origins[0] + shop.trackingUpdatePage}?nums=${number}`);
    expect(text).toContain(`${copy[language].service} | Test`);
    expect(text).not.toMatch(/SAV|17track|Chine|China|Cina|\{[^}]+\}/i);
    expect(text).not.toContain(copy[language].where);
  }
});
test("no foreign tracking link and no unsupported parcel statuses", () => {
  for (const link of [
    "https://t.17track.net/en#nums=123",
    "https://www.17track.net",
    "https://17track.net/",
  ]) {
    expect(hasDirectTrackingLink(link)).toBe(true);
    expect(render({ trackingUrls: [link] })).toBeNull();
  }
  for (const status of [
    "Delivered",
    "DeliveryFailure",
    "Exception",
    "NotFound",
    "Returned",
    "AvailableForPickup",
  ])
    expect(render({ statuses: [status] })).toBeNull();
  expect(render({ statuses: ["InTransit", "InTransit"] })).toBeNull();
});
test("uses factual status, optional policy explanation and no delivery promise", () => {
  expect(render({ preparing: true, statuses: [], trackingUrls: [] })).toContain("commande #123");
  expect(render({ statuses: ["InfoReceived"] })).toContain(copy.fr.label);
  expect(render({ local: true })).toContain(copy.fr.local);
  expect(render({ statuses: ["OutForDelivery"] })).toContain(copy.fr.today);
  expect(render({ statuses: ["OutForDelivery"] })).not.toContain(copy.fr.delay);
  expect(render({ firstName: "Élodie" }, { mentionPolicy: true })).toContain("Bonjour Élodie,");
  expect(render({}, { mentionPolicy: true })).toContain(copy.fr.where);
  expect(render({}, { requiresAction: true })).toBeNull();
});
test("only asks for missing facts and never repeats checks", () => {
  const missing = { missingOrder: true, orderName: undefined, statuses: [], trackingUrls: [] };
  expect(render(missing, { intent: "missing" })).toContain(copy.fr.email);
  expect(
    render({ ...missing, hasReference: false }, { intent: "missing", suppliedEmail: true }),
  ).toContain(copy.fr.number);
  expect(render(missing, { intent: "missing", suppliedEmail: true })).toBeNull();
  const delivered = {
    statuses: ["Delivered"],
    deliveredAt: Date.UTC(2026, 11, 8, 11),
    timezone: "Europe/Paris",
  };
  expect(render(delivered, { intent: "delivered" })).toContain("8 décembre 2026");
  expect(render({ ...delivered, firstContact: false }, { intent: "delivered" })).toBeNull();
  expect(render({}, { intent: "delivered" })).toBeNull();
});
test("origin requires an explicit question and independent confirmation", () => {
  const origin = { intent: "origin", originQuestion: "quality" } as const;
  expect(render({ confirmedOrigin: true }, origin)).toBeNull();
  expect(render({ explicitChina: true }, origin)).toBeNull();
  expect(render({ confirmedOrigin: true, explicitChina: true }, origin)).toContain(copy.fr.quality);
  expect(render({ confirmedOrigin: true })).not.toContain("Chine");
});
test("the 15th working day is included and shop holidays are excluded", () => {
  const deadline = deliveryDeadline(Date.UTC(2026, 10, 30, 11), {
    calendar: "business",
    maxDays: 15,
    holidays: ["2026-12-08"],
    timezone: "Europe/Madrid",
  });
  expect(new Date(deadline + 1).toISOString()).toBe("2026-12-22T23:00:00.000Z");
});
