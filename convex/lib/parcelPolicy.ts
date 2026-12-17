import { type Infer, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { env } from "../_generated/server";
export const hour = 3600000,
  day = 24 * hour;
export const destinations = ["CN", "FR", "ES"] as const;
export type Parcel = Doc<"returnParcels">;
export type Destination = (typeof destinations)[number];
export const intents = [
  "form",
  "incomplete",
  "label",
  "proof",
  "posted",
  "unclear",
  "arrival",
  "delay",
  "refund",
  "manual",
] as const;
export const assessment = v.object({
  kind: v.union(...intents.map((k) => v.literal(k))),
  locale: v.string(),
  confidence: v.number(),
  unsafe: v.boolean(),
  priorProof: v.boolean(),
  ordinary: v.boolean(),
  number: v.string(),
  destination: v.string(),
  posted: v.string(),
  clear: v.boolean(),
  missing: v.string(),
  order: v.string(),
});
export type Analysis = Infer<typeof assessment>;
export const scanResult = v.object({
  carrier: v.optional(v.number()),
  registered: v.boolean(),
  movement: v.optional(v.number()),
  status: v.string(),
});
export type Scan = Infer<typeof scanResult>;
export function address(d?: Destination) {
  return (
    d === "CN"
      ? env.SAV_RETURN_CHINA
      : d === "FR"
        ? env.SAV_RETURN_FR
        : d === "ES"
          ? env.SAV_RETURN_ES
          : undefined
  )?.trim();
}
export function sentDestination(text: string) {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const matches = destinations.filter((d) => {
    const a = address(d);
    return a && norm(text).includes(norm(a));
  });
  return matches.length === 1 ? matches[0] : undefined;
}
export function validNumber(s: string) {
  return /^[A-Z0-9]{8,32}$/.test(s) && /\d{4}/.test(s) && !(/^\d{13,19}$/.test(s) && luhn(s));
}
function luhn(s: string) {
  return (
    [...s].reverse().reduce((sum, d, i) => {
      const n = Number(d) * (i % 2 ? 2 : 1);
      return sum + (n > 9 ? n - 9 : n);
    }, 0) %
      10 ===
    0
  );
}
export function alerts(
  p: Pick<Parcel, "stage" | "movement" | "posted" | "delivered" | "checkedBy">,
  now: number,
) {
  if (p.stage === "delivered" && p.delivered && !p.checkedBy && now >= p.delivered + day)
    return "Livré depuis au moins 24 h. Vérifier le colis.";
  if (
    p.stage === "transit" &&
    (p.movement || p.posted) &&
    now >= (p.movement || p.posted || 0) + 7 * day
  )
    return "Aucun mouvement depuis 7 jours. Vérifier le retour.";
}
export function usableScan(scan: Scan | undefined, from: number, now: number) {
  return !!(
    scan?.registered &&
    scan.movement &&
    scan.movement >= from &&
    scan.movement <= now &&
    [
      "InTransit",
      "OutForDelivery",
      "AvailableForPickup",
      "Delivered",
      "Exception",
      "DeliveryFailure",
      "Expired",
    ].includes(scan.status)
  );
}
export function movementFor(snapshot: {
  events: { time: number | null }[];
  milestones?: Record<string, number>;
}) {
  // The provider sync timestamp is not a physical event.
  return (
    Math.max(
      0,
      ...snapshot.events.map((x) => x.time ?? 0),
      ...Object.values(snapshot.milestones ?? {}),
    ) || undefined
  );
}
export function nextPoll(
  p: Pick<Parcel, "stage" | "movement" | "posted" | "delivered">,
  now: number,
) {
  if (p.stage === "done" || p.stage === "waiting" || p.stage === "review") return undefined;
  const threshold =
    p.stage === "delivered" && p.delivered
      ? p.delivered + day
      : p.stage === "transit"
        ? (p.movement || p.posted || now) + 7 * day
        : 0;
  return Math.min(
    now + (p.stage === "refund" ? 0.25 : 2) * hour,
    threshold > now ? threshold : Infinity,
  );
}
