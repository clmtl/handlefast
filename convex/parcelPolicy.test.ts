import { afterEach, expect, test, vi } from "vitest";
import { parcelCopy } from "./lib/parcelCopy";
import {
  alerts,
  day,
  movementFor,
  nextPoll,
  sentDestination,
  validNumber,
} from "./lib/parcelPolicy";
import { readTracking } from "./lib/parcelTracking";
import { copy, type SavLanguage } from "./lib/savCopy";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
test("11: seven days with no movement and 24 hours since delivery, at the exact boundary", () => {
  const now = Date.UTC(2026, 11, 17);
  const p = { stage: "transit" as const, movement: now - 7 * day, posted: now - 10 * day };
  expect(alerts(p, now - 1)).toBeUndefined();
  expect(alerts(p, now)).toContain("7 jours");
  expect(nextPoll(p, now - 1)).toBe(now);
  const d = { stage: "delivered" as const, delivered: now - day };
  expect(alerts(d, now - 1)).toBeUndefined();
  expect(alerts(d, now)).toContain("24 h");
  expect(nextPoll(d, now - 10000)).toBe(now);
  expect(nextPoll({ stage: "done" }, now)).toBeUndefined();
  expect(
    movementFor({
      events: [{ time: null }, { time: now - 7 * day }],
      milestones: { pickedUp: now - 9 * day },
    }),
  ).toBe(p.movement);
});
test("11: only a complete previously authorized address can be reused", () => {
  vi.stubEnv("SAV_RETURN_FR", "FR dépôt\nTest");
  vi.stubEnv("SAV_RETURN_ES", "ES depósito\nPrueba");
  expect(sentDestination("FR dépôt")).toBeUndefined();
  expect(sentDestination("Adresse FR dépôt Test")).toBe("FR");
  expect(sentDestination("ES depósito Prueba")).toBe("ES");
  expect(sentDestination("FR dépôt Test ou ES depósito Prueba")).toBeUndefined();
});
test("11: localized return messages have no external link, placeholders, or invented address", () => {
  for (const lang of Object.keys(copy) as SavLanguage[]) {
    for (let i = -1; i <= 10; i++) {
      const body = parcelCopy(
        lang,
        i,
        "Europe/Paris",
        Date.UTC(2026, 10, 12),
        i === 0 ? "TestDepot" : undefined,
      );
      expect(body).toContain(copy[lang].hello);
      expect(body).not.toMatch(/\{date\}|17track|http|undefined/i);
      expect(body.includes("TestDepot")).toBe(i === 0);
    }
  }
});
test("11: only the specific registered parcel is polled and provider refreshes are not movements", async () => {
  vi.stubEnv("TRACK17_API_KEY", "test");
  const number = "RR123456789FR";
  const mock = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ code: 0, data: { accepted: [{ number }], rejected: [] } }),
    )
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          accepted: [
            {
              number,
              carrier: 1,
              track_info: {
                latest_status: { status: "InTransit" },
                tracking: { providers: [{ latest_sync_time: "2026-12-17T00:00:00Z", events: [] }] },
              },
            },
          ],
          rejected: [],
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ code: 0, data: { accepted: [{ number, carrier: 2 }], rejected: [] } }),
    );
  vi.stubGlobal("fetch", mock);
  expect(validNumber("4111111111111111")).toBe(false);
  expect((await readTracking("invalid!")).registered).toBe(false);
  expect(mock).not.toHaveBeenCalled();
  const s = await readTracking(number);
  expect(s.registered).toBe(true);
  expect(s.movement).toBeUndefined();
  expect((await readTracking(number, true, s.carrier)).status).toBe("Unavailable");
  expect(mock.mock.calls.map((x) => x[0].split("/").pop())).toEqual([
    "register",
    "gettrackinfo",
    "gettrackinfo",
  ]);
});
