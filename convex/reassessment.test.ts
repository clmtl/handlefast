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
