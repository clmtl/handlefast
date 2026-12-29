import { expect, test } from "vitest";
import { message } from "./lib/claimCopy";
import { cleanJpeg } from "./lib/claimEvidence";
import {
  type Analysis,
  agreement,
  choices,
  escalation,
  extraAllowed,
  hour,
  nextStep,
} from "./lib/claimPolicy";
import { copy, type SavLanguage } from "./lib/savCopy";

test("08: value is the total retail price in euro cents for identical extra units", () => {
  const a: Analysis = {
    extra: 1,
    same: true,
    kind: "extra",
    locale: "fr",
    confidence: 0.99,
    line: 0,
    clear: true,
    safeImage: true,
    mixed: false,
    unsafe: false,
    asksRefund: false,
    wantsReplacement: false,
  };
  expect(extraAllowed(a, 5000)).toBe(true);
  expect(extraAllowed(a, 5001)).toBe(false);
  expect(extraAllowed({ ...a, extra: 2 }, 2501)).toBe(false);
  expect(extraAllowed({ ...a, same: false }, 100)).toBe(false);
  expect(extraAllowed({ ...a, extra: 0 }, 100)).toBe(false);
  expect(extraAllowed(a, 0)).toBe(false);
});
test("08: no conditional replacements", () => {
  for (const t of [
    "D’accord si c’est gratuit, j’accepte le remplacement",
    "oui mais je refuse le renvoi",
    "I agree if the replacement arrives tomorrow",
    "Non merci",
    "No acepto el reemplazo",
    "oui",
    "Oui pour le remplacement mais à une autre adresse",
  ])
    expect(agreement(t), t).toBe(false);
  for (const t of [
    "J’accepte le remplacement",
    "Sí, acepto el reemplazo",
    "Yes, I accept the replacement",
  ])
    expect(agreement(t), t).toBe(true);
});
test("08: safety and disputes", () => {
  for (const t of [
    "accident",
    "DGCCRF",
    "Consumo",
    "d’étouffement",
    "Verletzung",
    "brûlure",
    "Allergy",
    "surriscaldamento pericoloso",
  ])
    expect(escalation(t), t).toBe(true);
});
test("08: two reminders at distinct times", () => {
  expect(nextStep(6 * hour - 1, 0)).toBe("wait");
  expect(nextStep(6 * hour, 0)).toBe("six");
  expect(nextStep(6 * hour, 1)).toBe("wait");
  expect(nextStep(24 * hour, 1)).toBe("day");
  expect(nextStep(24 * hour, 2)).toBe("manual");
});
test("08: all approved templates localized and free of private logistics", () => {
  for (const lang of Object.keys(copy) as SavLanguage[])
    for (const choice of choices)
      if (choice !== "manual") {
        const text = message(lang, choice);
        expect(text.length).toBeGreaterThan(45);
        expect(text).not.toMatch(/flowpallet|17track|chine|china|fournisseur|supplier|undefined/i);
      }
});
test("08: remove metadata and reject polyglots or truncated images", () => {
  const segment = [255, 225, 0, 6, 69, 88, 73, 70];
  const src = [
    255,
    216,
    ...segment,
    255,
    192,
    0,
    8,
    8,
    0,
    10,
    0,
    20,
    1,
    255,
    218,
    0,
    2,
    1,
    2,
    3,
    ...segment,
    255,
    217,
  ];
  expect(cleanJpeg(new Uint8Array(src).buffer).toString()).not.toContain("EXIF");
  expect(() => cleanJpeg(new Uint8Array([...src, 0]).buffer)).toThrow();
  expect(cleanJpeg(new Uint8Array([...src, 1, 2, 3]).buffer, true)).toEqual(
    cleanJpeg(new Uint8Array(src).buffer),
  );
  expect(() => cleanJpeg(new Uint8Array(src.slice(0, -2)).buffer)).toThrow();
});

import { cleanPng } from "./lib/proof";
test("never forward fake or truncated PNG attachments", () => {
  expect(() => cleanPng(new ArrayBuffer(16))).toThrow();
  expect(() => cleanPng(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]).buffer)).toThrow();
});

import { canForwardProof } from "./lib/proof";
test("supplier evidence requires independent category and privacy certainty", () => {
  const p = { productPhoto: true, relevant: true, confidence: 0.96 };
  const safe = { human: "anonymous_hand", sensitive: false, unsafe: false, confidence: 0.95 };
  expect(canForwardProof(p, safe)).toBe(true);
  for (const confidence of [0.87, 0.9499, 1.1, NaN]) {
    expect(canForwardProof({ ...p, confidence }, safe)).toBe(false);
    expect(canForwardProof(p, { ...safe, confidence })).toBe(false);
  }
  expect(canForwardProof(p, { ...safe, human: "none" })).toBe(true);
  for (const risk of [
    { human: "unclear" },
    { human: "identifiable_or_other" },
    { unsafe: true },
    { sensitive: true },
  ])
    expect(canForwardProof(p, { ...safe, ...risk })).toBe(false);
  for (const k of ["productPhoto", "relevant"])
    expect(canForwardProof({ ...p, [k]: false }, safe)).toBe(false);
});

import { inspectionPhotos } from "./lib/proof";
test("inspection accepts bounded phone photos without relaxing supplier limits", async () => {
  const frame = (w: number, h: number) =>
    new Uint8Array([
      255,
      216,
      255,
      192,
      0,
      8,
      8,
      h >> 8,
      h & 255,
      w >> 8,
      w & 255,
      1,
      255,
      218,
      0,
      2,
      1,
      2,
      3,
      255,
      217,
    ]).buffer;
  const phone = frame(5712, 4284);
  expect(() => cleanJpeg(phone, true)).toThrow();
  expect(() => cleanJpeg(phone, true, true)).not.toThrow();
  expect(() => cleanJpeg(frame(6000, 5000), true, true)).toThrow();
  const blob = new Blob([
    "Content-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename=x.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=\r\n--a--\r\n",
  ]);
  await expect(inspectionPhotos(blob, 2)).rejects.toThrow("Mismatch");
  await expect(inspectionPhotos(blob, 1)).rejects.toThrow();
});
