import { expect, test } from "vitest";
import type { Doc } from "./_generated/dataModel";
import { buyer, untouched } from "./lib/caseDesk";

test("a case link requires an authenticated sender matching the header domain", () => {
  const message = (domain: string) =>
    ({
      from: { address: "buyer@example.org" },
      headers: [
        {
          name: "authentication-results",
          value: "mx.google.com; dmarc=pass header.from=" + domain,
        },
      ],
    }) as Doc<"supportMessages">;
  expect(buyer(message("example.org"))).toBe("buyer@example.org");
  expect(buyer(message("other.org"))).toBeNull();
});
test("manual drafts and active reviews cannot be consolidated", () => {
  const r = { humanReview: { status: "open" } } as Doc<"emailReceipts">;
  expect(untouched(r)).toBe(true);
  expect(untouched({ ...r, humanReview: { ...r.humanReview!, editedDraft: "" } })).toBe(false);
  expect(untouched({ ...r, automationBlock: "human_takeover" })).toBe(false);
});

import { mixedCopy, topic } from "./lib/caseReply";

test("separates mixed requests from disputes, reported defects, completed returns and mismatches", () => {
  expect(
    topic("delivery_issue", "Je demande le remboursement, mon colis est encore en transit", false),
  ).toBe("mixed");
  expect(
    topic("return_exchange", "Acabo de recibir el pedido 1068 y lo quiero devolver", true),
  ).toBe("return");
  expect(topic("order_change", "¿Puedo cambiar la dirección de entrega?", false)).toBe("address");
  expect(topic("return_exchange", "Je veux retourner mon article cassé", true)).toBeNull();
  expect(topic("refund", "Colis en transit, remboursement PayPal", false)).toBeNull();
  expect(topic("refund", "Colis en transit et remboursement", true)).toBeNull();
  expect(topic("return_exchange", "Je veux retourner un article", false)).toBeNull();
  expect(topic("return_exchange", "I already sent it, I want to return", true)).toBeNull();
});
test("transit replies use the store link and published delivery window", () => {
  for (const lang of ["fr", "es", "en", "de"] as const) {
    const text = mixedCopy(lang, "https://shop.example/track", Date.UTC(2026, 11, 28));
    expect(text).toContain("https://shop.example/track");
    expect(text).toContain("15");
    expect(text).not.toContain("Flowpallet");
  }
});

import { pitch, shortThanks } from "./lib/caseDesk";

test("never archive a request hidden in an acknowledgement or a partnership pitch", () => {
  expect(shortThanks("Recibido.\nMuchas gracias por su atención!\nFelices Fiestas!\nSaludos")).toBe(
    true,
  );
  expect(shortThanks("Merci beaucoup, mais où est mon colis ?")).toBe(false);
  expect(shortThanks("Thanks. Please refund me")).toBe(false);
  expect(pitch("compensate me for our collaboration based on revenue")).toBe(true);
  expect(pitch("compensate me for our collaboration revenue, also my order is late")).toBe(false);
});

import { pendingDeliveryCheck } from "./lib/caseDesk";

test("reviewed transfer can only retain a pending delivery check, never reset an escalation or send", () => {
  const w = {
    stage: "Shipped",
    paused: true,
    nextCheck: 123,
    observed: "snapshot",
    started: 1,
    failures: 0,
    reminders: 0,
  } as Doc<"flowWatches">;
  expect(pendingDeliveryCheck(w, 2, 3)).toBe(true);
  for (const changed of [
    { claim: true },
    { uncertain: true },
    { lease: "lock" },
    { reminders: 1 },
    { escalated: 1 },
    { supplierHuman: true },
    { evidence: "private" as const },
    { paused: false },
    { stage: "Cancel" },
  ])
    expect(pendingDeliveryCheck({ ...w, ...changed }, 2, 3)).toBe(false);
  expect(pendingDeliveryCheck(w, 1, 3)).toBe(false);
  expect(pendingDeliveryCheck(w, 2, 1 + 72 * 3600000)).toBe(false);
});

import { waitingReason } from "./lib/answeredCase";

test.each([
  [
    "return_exchange",
    "Ich möchte die Ware umtauschen.",
    "Welche Variante möchten Sie im Austausch erhalten?",
    "variant",
  ],
  [
    "return_exchange",
    "Je souhaite faire un retour.",
    "Vous pouvez garder le produit avec un remboursement de 20 %. Cette solution vous conviendrait-elle ?",
    "offer",
  ],
  [
    "return_exchange",
    "Litige PayPal ouvert.",
    "Vous pouvez garder le produit avec 20 %. Cette solution vous conviendrait-elle ?",
    null,
  ],
  [
    "refund",
    "Je veux être remboursé.",
    "Vous pouvez garder le produit avec 20 %. Cette solution vous conviendrait-elle ?",
    null,
  ],
  [
    "return_exchange",
    "J’accepte les 20 %.",
    "Vous pouvez garder le produit avec 20 %. Cette solution vous conviendrait-elle ?",
    null,
  ],
])("a confirmed question is distinct from an approval (%s, %s)", (category, body, reply, expected) => {
  expect(waitingReason(category!, body!, reply!)).toBe(expected);
});
