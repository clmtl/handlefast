import { expect, test } from "vitest";
import { decide, type Facts, hour, parseDate, proposalCents, risk } from "./lib/decisionPolicy";

const x: Facts = {
  category: "delivery_issue",
  answered: true,
  verified: true,
  manual: false,
  ambiguous: false,
  danger: false,
  active: true,
  escalated: true,
  issue: false,
  lastSent: hour,
  orderPaid: true,
  priorCredit: false,
  note: "Surveiller le transport.",
  latest: "Bonjour",
  now: 100 * hour,
  late: false,
};
test("an escalation can keep polling without losing an actionable alert", () => {
  expect(decide(x, "supplier", 0.99)).toBe("follow");
  for (const v of [
    { issue: true },
    { active: false },
    { late: true },
    { manual: true },
    { danger: true },
    { priorCredit: true },
    { verified: false },
    { ambiguous: true },
  ])
    expect(decide({ ...x, ...v }, "supplier", 0.99)).toBe("review");
  expect(decide(x, "supplier", 0.99, 101 * hour)).toBe("review");
  expect(decide({ ...x, answered: false }, "tracking", 1)).toBe("reply");
  expect(decide(x, "refund", 1)).toBe("proposal");
  expect(decide(x, "tracking", 0.65)).toBe("review");
  expect(decide(x, "buyer", 1)).toBe("review");
  expect(decide({ ...x, lastSent: 99 * hour, escalated: false }, "buyer", 1)).toBe("follow");
});
test("amounts are indicative, net of discounts and backed by prior outbound evidence", () => {
  const p = { state: "paid", cancelled: false, subtotal: 2999, total: 3500 };
  expect(proposalCents(p, 50, "Descuento 50 %", true, "refund")).toBe(1500);
  expect(proposalCents(p, 50, "150 %", true, "refund")).toBeUndefined();
  expect(proposalCents(p, 50, "50%", false, "refund")).toBeUndefined();
  expect(proposalCents({ ...p, state: "partial" }, 100, "", true, "refund")).toBeUndefined();
  expect(proposalCents(p, 100, "", true, "refund")).toBe(3500);
  expect(proposalCents(p, 100, "", true, "code")).toBeUndefined();
});
test("sensitive interactions stay visible", () => {
  for (const b of [
    "Klarna",
    "Destinataire et adresse",
    "hoja de reclamaciones",
    "Opposition bancaire",
    "litige Paypal",
  ])
    expect(risk(b)).toBe(true);
  expect(parseDate("2027-02-31", Date.UTC(2027, 0, 1))).toBeUndefined();
});
test("a confirmed offer can wait despite incomplete matching, without lifting payment controls", () => {
  const pending = {
    ...x,
    category: "return_exchange",
    verified: false,
    received: 98 * hour,
    lastSent: 99 * hour,
    escalated: false,
    lastBody: "Garder les articles avec 20 %. Cette solution vous conviendrait-elle ?",
  };
  expect(decide(pending, "buyer", 0.99)).toBe("follow");
  for (const v of [
    { danger: true },
    { manual: true },
    { received: 27 * hour },
    { lastBody: "20 % acceptés" },
    { issue: true },
    { ambiguous: true },
    { answered: false },
  ]) {
    expect(decide({ ...pending, ...v }, "buyer", 0.99)).toBe("review");
  }
  expect(decide(pending, "refund", 0.99)).toBe("review");
});
