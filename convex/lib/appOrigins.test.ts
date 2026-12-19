import { expect, test } from "vitest";
import { gmailRedirectOrigin, productionOrigins } from "./appOrigins";

const live = "https://app.handlefast.io";
const legacy = "https://handlefast.bk201li.workers.dev";
const staging = "https://handlefast-staging.bk201li.workers.dev";

test("Google popup works during and after the domain cutover", () => {
  expect(gmailRedirectOrigin(live)).toBe(live);
  expect(gmailRedirectOrigin(legacy, live)).toBe(live);
  expect(gmailRedirectOrigin(live, legacy)).toBe(legacy);
});
test("no cross-environment origins or suffix matches", () => {
  expect(productionOrigins(staging)).toEqual([]);
  expect(gmailRedirectOrigin(staging, legacy)).toBe(staging);
  expect(gmailRedirectOrigin(live, staging)).toBe(live);
  expect(gmailRedirectOrigin(live, `${live}.invalid`)).toBe(live);
});

test("only the exact backup hostname can sign in, without expanding Google origins", () => {
  const backup = "https://handlefast.shopifast.io";
  expect(productionOrigins(live)).toContain(backup);
  expect(productionOrigins(live)).not.toContain("https://app.shopifast.io");
  expect(productionOrigins(live)).not.toContain("https://shopifast.io");
  expect(productionOrigins(staging)).not.toContain(backup);
  expect(gmailRedirectOrigin(live, backup)).toBe(live);
});
