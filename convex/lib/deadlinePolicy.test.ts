import { expect, test } from "vitest";
import { deadlineBand, decideDeadline, resolveDeadline } from "./deadlinePolicy";
import { deliveryDeadline } from "./deliveryPolicy";

const now = Date.UTC(2026, 11, 17, 11);
const timezone = "Europe/Paris";
const calendar = { timezone, holidays: ["2026-12-25", "2027-01-01"] };
test.each([
  ["avant vendredi", true, "fr", "2026-12-17"],
  ["pour vendredi", false, "fr", "2026-12-18"],
  ["avant le 15 janvier", true, "fr", "2027-01-14"],
  ["dans deux semaines", false, "fr", "2026-12-31"],
  ["antes del 24/12", true, "es", "2026-12-23"],
  ["antes del 24 de diciembre", true, "es", "2026-12-23"],
  ["vor Weihnachten", true, "de", "2026-12-24"],
  ["bis zum 18.12.", false, "de", "2026-12-18"],
  ["by Friday", false, "en", "2026-12-18"],
  ["entro il 24 dicembre", false, "it", "2026-12-24"],
  ["até 24 de dezembro", false, "pt", "2026-12-24"],
  ["voor vrijdag", true, "nl", "2026-12-17"],
  ["avant le 31 février", true, "fr", undefined],
  ["avant le 15 décembre", true, "fr", undefined],
  ["avant Noël", false, "fr", undefined],
  ["pour vendredi", true, "fr", undefined],
] as const)("05: %s (%s, %s)", (phrase, exclusive, lang, date) => {
  expect(resolveDeadline(phrase, phrase, exclusive, now, timezone, lang)?.by).toBe(date);
});
test.each([
  [7, 0],
  [8, 8],
  [11, 8],
  [12, 12],
  [15, 12],
  [16, 16],
])("05: %i business days", (n, band) => {
  const cutoff = deliveryDeadline(now, { ...calendar, calendar: "business", maxDays: n });
  expect(deadlineBand(now, cutoff, calendar)).toBe(band);
});
test("05: holidays and weekends excluded, no inferred or truncated dates", () => {
  const end = Date.parse("2026-12-29T22:59:59.999Z");
  expect(deadlineBand(now, end, calendar)).toBe(0);
  expect(deadlineBand(now, end, { ...calendar, holidays: [] })).toBe(8);
  expect(resolveDeadline("avant le 21", "avant le 2", true, now, timezone, "fr")).toBeNull();
  expect(resolveDeadline("avant Noël", "avant vendredi", true, now, timezone, "fr")).toBeNull();
});
test("05: conditional cancellation needs an identified order", () => {
  expect(
    decideDeadline({
      calendar,
      received: now,
      now,
      body: "Si la livraison avant vendredi est impossible, annulez.",
      subject: "",
      phrase: "avant vendredi",
      exclusive: true,
      language: "fr",
      domain: "",
      intent: "conditional_cancel",
      trusted: true,
    }),
  ).toBeNull();
});

test("05: conflicting or truncated weekday cannot move the customer's deadline", () => {
  const date = "avant vendredi 25 décembre";
  expect(resolveDeadline(date, date, true, now, timezone, "fr")?.by).toBe("2026-12-24");
  expect(resolveDeadline(date, "avant vendredi", true, now, timezone, "fr")).toBeNull();
  const mismatch = "avant jeudi 25 décembre";
  expect(resolveDeadline(mismatch, mismatch, true, now, timezone, "fr")).toBeNull();
});
