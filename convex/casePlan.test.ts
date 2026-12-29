import { expect, test } from "vitest";
import { planCase, type Facts, type Reading } from "./lib/casePlan";
const base: Facts = {
  language: "fr",
  category: "delivery_issue",
  body: "Mon colis est en retard",
  files: 0,
  verified: true,
  status: "InTransit",
  event: 1,
  at: 2,
  url: "https://shop.example/track/ONLY-THIS-ORDER",
  late: false,
  investigation: false,
  outstanding: false,
  prior: [],
};
const initial: Reading = {
  language: "fr",
  topic: "tracking",
  confidence: 0.98,
  risk: false,
  seeksRefund: false,
  redundant: false,
  brokenLink: false,
  image: "none",
};
const plan = (f: Partial<Facts> = {}, a: Partial<Reading> = {}) =>
  planCase({ ...base, ...f }, { ...initial, ...a });
test("follow up on an active enquiry without reusing a broken link or promising a refund", () => {
  const x = plan(
    { investigation: true, prior: ["Votre colis a été expédié."], status: "Exception" },
    { brokenLink: true, seeksRefund: true },
  );
  expect(x.state).toBe("ready");
  if (x.state === "ready") {
    expect(x.text).toContain("incident");
    expect(x.text).not.toContain("https:");
    expect(x.note).toContain("opération financière");
    expect(
      plan(
        { prior: [x.text], status: "Exception", investigation: true },
        { brokenLink: true, seeksRefund: true },
      ).state,
    ).toBe("review");
  }
});
test("address corrections never imply that the address was changed", () => {
  for (const status of ["InTransit", "InfoReceived"]) {
    const x = plan({ category: "order_change", status }, { topic: "address" });
    expect(x.state === "ready" && x.text).toContain(
      status === "InfoReceived" ? "Aucun changement" : "Aucune redirection",
    );
  }
});
test("unverified withdrawal acknowledges only the request and asks for verification", () => {
  const x = plan(
    { body: "Ma rétractation", category: "return_exchange", verified: false },
    { topic: "withdrawal", seeksRefund: true },
  );
  expect(x.state === "ready" && x.text).toContain("rétractation");
  expect(x.state === "ready" && x.text).not.toContain("ONLY-THIS-ORDER");
  expect(x.state === "ready" && x.note).toContain("date initiale");
});
test("never disclose order information to a mismatched contact, including with attachments", () => {
  const x = plan(
    { category: "order_confirmation", verified: false, files: 1 },
    { topic: "confirmation" },
  );
  expect(x.state === "ready" && x.text).not.toContain("ONLY-THIS-ORDER");
  expect(plan({ category: "order_change", verified: false }, { topic: "address" }).state).toBe(
    "review",
  );
});
test("classification cannot override financial, identity, language or risk controls", () => {
  for (const a of [
    { risk: true },
    { confidence: 0.91 },
    { redundant: true },
    { language: "de" as const },
    { image: "unsafe" as const },
  ])
    expect(plan({}, a).state).toBe("review");
  for (const f of [
    { body: "Un litige PayPal" },
    { status: "Delivered" },
    { body: "demande de rétractation" },
    { event: 3 },
    { category: "refund" },
  ])
    expect(plan(f).state).toBe("review");
});
test("photos can clarify usage and document a defect but cannot authorize a replacement", () => {
  const f = { category: "product_question", files: 2, verified: false };
  expect(plan(f, { topic: "usage", image: "buckle" }).state).toBe("ready");
  expect(plan(f, { topic: "usage", image: "none" }).state).toBe("review");
  expect(plan(f, { topic: "defect", image: "product" }).state).toBe("review");
  const x = plan(
    { ...f, category: "product_issue", status: "Delivered", verified: true },
    { topic: "defect", image: "product" },
  );
  expect(x.state === "ready" && x.note).toContain("stock");
});
test("an order confirmation question cannot reveal a delivered candidate", () => {
  const x = plan(
    { category: "order_confirmation", status: "Delivered" },
    { topic: "confirmation" },
  );
  expect(x.state === "ready" && x.text).toContain("vérifier l’achat");
  expect(x.state === "ready" && x.text).not.toContain("ONLY-THIS-ORDER");
});
test("only verified factual scans can use the narrower uncertainty margin", () => {
  const x = plan({ detail: "sorting" }, { topic: "deadline", confidence: 0.89 });
  expect(x.state === "ready" && x.text).toContain("centre de tri");
  expect(x.state === "ready" && x.text).not.toContain("contrainte de date");
  expect(plan({}, { confidence: 0.89, seeksRefund: true }).state).toBe("review");
  expect(plan({ verified: false }, { confidence: 0.89 }).state).toBe("review");
  expect(plan({}, { confidence: 0.87 }).state).toBe("review");
});
test("relabelled shipments cannot repeat stale tracking links", () => {
  const x = plan({ status: "Exception", detail: "relabel", investigation: true });
  expect(x.state === "ready" && x.text).toContain("étiquette");
  expect(x.state === "ready" && x.text).not.toContain("ONLY-THIS-ORDER");
});
test("delivery-time remarks require new, verified progress beyond the previous reply", () => {
  const f = {
    ...base,
    body: "Je pensais que ce serait plus rapide",
    category: "other",
    progress: true,
    detail: "flight",
    prior: ["Délais déjà communiqués"],
  };
  const a = { topic: "timing" as const };
  const x = plan(f, a);
  expect(x.state === "ready" && x.text).toContain("vol international");
  expect(x.state === "ready" && x.text).not.toContain("15 jours");
  for (const changes of [
    { progress: false },
    { prior: [] },
    { body: "Merci !" },
    { verified: false },
    { outstanding: true },
    { detail: "" },
    { status: "Exception" },
  ])
    expect(plan({ ...f, ...changes }, a).state).toBe("review");
});
import { quotedSurvey } from "./lib/casePlan";
test("review invitations are context only for their own order, never a delivery instruction", () => {
  const mail =
    "Toujours en attente\n\n> Votre avis sur votre commande récente #1234\n> Commander à nouveau";
  expect(quotedSurvey(mail, "#1234")).toBe(true);
  expect(quotedSurvey(mail, "#123")).toBe(false);
  expect(quotedSurvey("Votre avis sur votre commande #1234", "#1234")).toBe(false);
  expect(quotedSurvey("Merci\n> Votre avis sur votre commande #1234 #5678", "#1234")).toBe(false);
  expect(plan({ survey: true, body: "Merci" }, { topic: "review" }).state).toBe("review");
  const x = plan({ survey: true, status: "Exception", detail: "backToSort" });
  expect(x.state === "ready" && x.text).toContain("retour du colis en centre de tri");
});
test("a confirmed reference can resume an identity check without revealing delivery details", () => {
  const a = { ...initial, topic: "confirmation" as const };
  const f = {
    body: "Ma commande #1015",
    category: "order_confirmation",
    status: "Delivered",
    identified: true,
  };
  const x = plan(f, a);
  expect(x.state).toBe("ready");
  if (x.state === "ready") {
    expect(x.text).toContain("réception du paiement");
    expect(x.text).not.toContain("https:");
    expect(x.note).toBeUndefined();
  }
  const y = plan({ ...f, verified: false }, a);
  expect(y.state === "ready" && y.text.includes("réception du paiement")).toBe(false);
});
