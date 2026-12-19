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
