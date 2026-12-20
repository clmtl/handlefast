import { expect, test } from "vitest";
import type { FlowResult } from "./flowLogistics";
import { storefrontTrackingShops } from "./storefrontTrackingShops";
import { compatibleTransit, transitCandidate, transitReply, transitScan } from "./transitUpdate";

test.each(
  storefrontTrackingShops.map(
    (s) => [s.domain, s.locale, s.origins[0] + s.trackingUpdatePage] as const,
  ),
)("transit replies use only the correct store for %s", (domain, lang, url) => {
  const args = [lang, { name: "Store" }, domain, "ABC123", 1700000000000, "Europe/Paris"] as const;
  const update = transitReply(...args, false, false);
  const firm = transitReply(...args, true, true);
  for (const body of [update, firm]) {
    expect(body).toContain(url);
    expect(body).toContain("ABC123");
    expect(body).not.toMatch(/17track|undefined|\bSAV\b/i);
    expect(body).toContain("15");
    expect(body).toContain("| Store");
  }
  expect(firm).not.toEqual(update);
  if (lang === "es") expect(update).toContain("no podemos garantizar una fecha");
  if (lang === "fr") {
    expect(firm).toContain("dépass");
    expect(firm).not.toContain("écrire pour");
    expect(update).toContain("écrire pour");
  }
});
test("distinguish a future cancellation, a firm request and a dispute", () => {
  for (const b of [
    "Quiero información o cancelaré el pedido",
    "No responde el teléfono, querría información sobre el pedido o cancelaré el\npedido, ya que lo quiero para navidad.",
    "de lo contrario\ncancelare el pedido",
    "Où est le colis ? Sinon j’annulerai",
    "Otherwise I will cancel",
  ]) {
    expect(transitCandidate("tracking_issue", b, "", false)).toBe(true);
    expect(compatibleTransit("conditional", "tracking_issue", b)).toBe(true);
    expect(compatibleTransit("delay", "tracking_issue", b)).toBe(false);
    expect(compatibleTransit("request", "tracking_issue", b)).toBe(false);
  }
  expect(
    transitCandidate("refund", "Je veux un remboursement, j’ai saisi la DGCCRF", "", true),
  ).toBe(false);
  expect(
    compatibleTransit("conditional", "tracking_issue", "Quiero un reembolso o cancelaré el pedido"),
  ).toBe(false);
  expect(
    compatibleTransit("request", "refund", "Toujours rien reçu, je souhaite un remboursement"),
  ).toBe(true);
  expect(compatibleTransit("conditional", "cancellation", "Hiermit widerrufe ich")).toBe(false);
  expect(compatibleTransit("delay", "refund", "Wo ist mein Paket?")).toBe(false);
});
test("a recent physical movement is required even if fulfillment says shipped", () => {
  const now = 1700000000000,
    scan = now - 3600000;
  const parcel = {
    number: "ABC123",
    localNumber: "",
    carrier: "",
    localCarrier: "",
    degraded: false,
    status: "InTransit",
    lastScan: scan,
  };
  const flow: FlowResult = {
    stage: "Shipped",
    checkedAt: now,
    ticket: null,
    ticketUnavailable: false,
    trackingUnavailable: false,
    parcels: [parcel],
  };
  const s = {
    status: "InTransit",
    registered: true,
    syncedAt: now,
    events: [{ time: scan, description: "Moving", location: "" }],
    number: parcel.number,
  };
  const o = { placedAt: now - 86400000 * 20 };
  expect(transitScan(flow, o, s, now)).toBe(scan);
  for (const status of ["Delivered", "InfoReceived", "Exception", "NotFound", "Returned"]) {
    expect(transitScan(flow, o, { ...s, status }, now)).toBeNull();
    expect(transitScan({ ...flow, parcels: [{ ...parcel, status }] }, o, s, now)).toBeNull();
  }
  const subscribing = {
    ...flow,
    parcels: [{ ...parcel, status: "SUBSCRIBING", lastScan: null, degraded: true }],
  };
  expect(transitScan(subscribing, o, s, now)).toBe(scan);
  expect(transitScan(subscribing, o, { ...s, registered: false }, now)).toBeNull();
  expect(transitScan(subscribing, o, { ...s, events: [] }, now)).toBeNull();
  expect(transitScan(subscribing, o, { ...s, number: "other" }, now)).toBeNull();
  expect(transitScan(flow, o, { ...s, syncedAt: now - 86400000 }, now)).toBeNull();
  expect(transitScan({ ...flow, ticketUnavailable: true }, o, s, now)).toBeNull();
  expect(transitScan({ ...flow, parcels: [parcel, parcel] }, o, s, now)).toBeNull();
});
