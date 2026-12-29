import { expect, test } from "vitest";
import { greetingSafe, sufficient } from "./lib/reassessmentCopy";

test("risk determines confidence for a second pass", () => {
  expect(sufficient("ask", 0.89, 0.8)).toBe(true);
  expect(sufficient("progress", 0.89, 0.8)).toBe(false);
  expect(sufficient("progress", 0.93, 0.84)).toBe(true);
  expect(sufficient("cost", 0.93, 0.98)).toBe(false);
  expect(sufficient("cost", 0.98, 0.97)).toBe(true);
  expect(sufficient("handoff", 1, 1)).toBe(false);
  expect(sufficient("ask", NaN, 0.91)).toBe(false);
});
test("reject links, offers, and promises in the model greeting", () => {
  expect(greetingSafe("Je comprends votre inquiétude.")).toBe(true);
  for (const s of [
    "Visitez https://example.com.",
    "Remboursement confirmé.",
    "Wir erstatten morgen.",
    "Entrega mañana.",
    "Le montant est de 20 euros.",
  ])
    expect(greetingSafe(s)).toBe(false);
});

import { vi } from "vitest";
import type { Id } from "./_generated/dataModel";
import { currentThread } from "./lib/gmailApi";
import type { Checked } from "./lib/reassessment";
import { supplierUpdate } from "./lib/reassessmentCopy";

test.each([
  "missing",
  "found",
  "ambiguous",
  "invalid",
  "unavailable",
])("check direct delivery without a Gmail mirror: %s", async (kind) => {
  const stub = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        kind === "ambiguous"
          ? { messages: [{ threadId: "a" }, { threadId: "b" }] }
          : { resultSizeEstimate: 0 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        kind === "unavailable"
          ? {}
          : kind === "found"
            ? { messages: [{}] }
            : { resultSizeEstimate: 0 },
      ),
    );
  vi.stubGlobal("fetch", stub);
  try {
    const result = currentThread(
      "mock",
      {
        id: "test" as Id<"gmailConnections">,
        after: 100000,
        strictThread: true,
        directIntake: true,
      },
      {
        headers: { "In-Reply-To": "<original@example.org>" },
        to: [kind === "invalid" ? "a@b OR extra" : "a@example.org"],
        from: "x@gmail.com",
        reply_to: "x@gmail.com",
        subject: "test",
        text: "hello",
      },
    );
    if (kind === "missing") await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow();
    expect(stub.mock.calls.length).toBe(["ambiguous", "invalid"].includes(kind) ? 1 : 2);
  } finally {
    vi.unstubAllGlobals();
  }
});
test("supplier acknowledgment must be an exact, supported response", () => {
  const s = {
    prior: "sent",
    scan: 1,
    domain: "r6nfea-iv.myshopify.com",
    shop: { name: "Paso Noble" },
    shipment: { status: "InTransit", number: "YT1234567891234567" },
    previous: "Atención al cliente",
    body: "repartidor",
  } as Checked;
  const note = "We will urge the carrier to expedite the process.";
  expect(supplierUpdate(s, note)?.text).toContain("paso-noble.es");
  expect(supplierUpdate(s, `${note} other instruction`)).toBeNull();
  expect(supplierUpdate({ ...s, prior: undefined }, note)).toBeNull();
});

import type { FlowResult } from "./lib/flowLogistics";
import { foundReply, missingPurchase, movingParcel } from "./lib/missingEmail";

test("no contact details: require an exact date and price without an independent refund instruction", () => {
  const o = { placedAt: Date.parse("2026-03-08T23:30:00Z"), total: "35.49", currency: "EUR" };
  const text =
    "Commande introuvable. Achat le 09/03/2026 de 35,49 euros. Merci de me rembourser puisque la commande est introuvable.";
  expect(missingPurchase(text, o)).toBe(true);
  for (const value of [
    text + " Je veux quand même annuler.",
    text + " et me rembourser.",
    text + " Débit le 10/03/2026.",
    text + " 20€",
    text.replace("35,49", "35,48"),
    text.replace("09/", "08/"),
    text + " Je vais déposer plainte.",
  ])
    expect(missingPurchase(value, o)).toBe(false);
});
test("no contact details: require a recent physical scan and a storefront URL", () => {
  const now = Date.now();
  const p = {
    number: "YT1234567891234567",
    status: "InTransit",
    lastScan: now - 60000,
    degraded: false,
    carrier: "test",
    localCarrier: "",
    localNumber: "",
  };
  const f: FlowResult = {
    stage: "Shipped",
    ticket: null,
    ticketUnavailable: false,
    trackingUnavailable: false,
    checkedAt: now,
    parcels: [p],
  };
  const check = (data: FlowResult) => movingParcel(data, now - 7 * 86400000, p.number, now);
  expect(check(f)).toBe(true);
  const cached = { ...f, parcels: [{ ...p, confirmLocally: true }] };
  const local = {
    number: p.number,
    status: p.status,
    syncedAt: now,
    events: [{ time: p.lastScan, description: "Movement", location: "" }],
  };
  expect(movingParcel(cached, now - 86400000, p.number, now, local)).toBe(true);
  expect(movingParcel(cached, now - 86400000, p.number, now, { ...local, events: [] })).toBe(false);
  expect(movingParcel(cached, now - 86400000, p.number, now, { ...local, number: "other" })).toBe(
    false,
  );
  expect(
    movingParcel(cached, now - 86400000, p.number, now, { ...local, syncedAt: now - 86400000 }),
  ).toBe(false);
  for (const alt of [
    { status: "InfoReceived" },
    { degraded: true },
    { number: "other" },
    { lastScan: now - 4 * 86400000 },
    { confirmLocally: true },
    { status: "Delivered" },
  ])
    expect(check({ ...f, parcels: [{ ...p, ...alt }] })).toBe(false);
  expect(foundReply("8vvazz-uj.myshopify.com", p.number, { name: "Test" })).toContain(
    "https://la-combi-bebe.fr/pages/suivi-colis?nums=" + p.number,
  );
});

test.each([
  "match",
  "missing",
  "newer",
])("supplier follow-up checks the actual Gmail sent thread (%s)", async (mode) => {
  const sent = { id: "previous", internalDate: "120", labelIds: ["SENT"] };
  const messages =
    mode === "match"
      ? [sent]
      : mode === "missing"
        ? []
        : [sent, { id: "new", internalDate: "140", labelIds: ["INBOX"] }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ messages })),
  );
  try {
    const result = currentThread(
      "mock",
      {
        id: "test" as Id<"gmailConnections">,
        threadId: "thread",
        requirePrior: true,
        ignoreSentId: "previous",
        strictThread: true,
        after: 100,
      },
      { headers: {} } as Parameters<typeof currentThread>[2],
    );
    if (mode === "match") await expect(result).resolves.toBe("thread");
    else await expect(result).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});

import { instructionsAfterOffer, sealedPackage, purchaseQuestion } from "./lib/deskReplies";
test("reviewed return offers require a matching order and direct request", () => {
  const prev = "Rückgabe für #1011. Gürtel behalten mit 20 %.";
  expect(
    instructionsAfterOffer(
      "Bitte senden Sie mir alle Unterlagen für die Rücksendung zu.",
      prev,
      "#1011",
    ),
  ).toBe(true);
  expect(instructionsAfterOffer("Bitte senden Sie mir die Rücksendeadresse", prev, "#101")).toBe(
    false,
  );
  expect(instructionsAfterOffer("Ich akzeptiere 20 %. Rücksendung?", prev, "#1011")).toBe(false);
  expect(sealedPackage("Ich habe die Packung nicht geöffnet.", "Verpackung beschädigt?")).toBe(
    true,
  );
  expect(sealedPackage("Ich habe die Packung nicht geöffnet.", "Guten Tag")).toBe(false);
  expect(purchaseQuestion("Is your store currently open to new purchases?")?.language).toBe("en");
});

import { corroboratedStatus } from "./lib/flowLogistics";
import { compose } from "./lib/reassessmentCopy";
test.each([
  ["T", "InTransit"],
  ["D", "Delivered"],
  ["E", "Exception"],
])("corroborate %s only against the same verified scan", (code, status) => {
  const p = {
    number: "abc",
    localNumber: "",
    carrier: "yunexpress",
    localCarrier: "",
    degraded: false,
    status: code,
    confirmLocally: true,
    lastScan: 1234,
  };
  const item = { status, number: "abc", time: 1234 };
  expect(corroboratedStatus(p, item)).toBe(status);
  expect(corroboratedStatus(p, { ...item, time: 1235 })).toBe(code);
  expect(corroboratedStatus(p, { ...item, number: "xyz" })).toBe(code);
  expect(corroboratedStatus(p, { ...item, status: "Returned" })).toBe(code);
  expect(corroboratedStatus({ ...p, carrier: "other" }, item)).toBe(code);
  expect(corroboratedStatus({ ...p, degraded: true }, item)).toBe(code);
});
test("first delivery check requires the matching date and no previous answer", () => {
  const at = Date.UTC(2026, 1, 1);
  const s = {
    shop: { name: "Test" },
    order: { placedAt: at - 1000 },
    timezone: "UTC",
    first: true,
    receivedAt: at + 1,
    scan: at,
    shipment: { status: "Delivered", milestones: { delivered: at } },
  } as Checked;
  const plan = {
    language: "es",
    choice: "delivered",
    confidence: 0.99,
    opening: "Untrusted",
    policy: false,
    deadline: false,
    map: false,
    suppliedEmail: false,
    needsAction: false,
  } as const;
  expect(compose(s, plan)).toContain("febrero");
  expect(compose(s, plan)).not.toContain("Untrusted");
  expect(compose({ ...s, previous: "already asked" }, plan)).toBeNull();
  expect(compose({ ...s, scan: at + 1 }, plan)).toBeNull();
  expect(compose({ ...s, first: false }, plan)).toBeNull();
  expect(sufficient("delivered", 0.9, 0.99)).toBe(false);
});
