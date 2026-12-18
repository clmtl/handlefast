import { type Infer, v } from "convex/values";

export const flowInput = v.object({
  shopId: v.id("shops"),
  domain: v.string(),
  gid: v.string(),
  name: v.string(),
});
export type FlowInput = Infer<typeof flowInput>;
const parcel = v.object({
  expected: v.optional(v.string()),
  number: v.string(),
  localNumber: v.string(),
  carrier: v.string(),
  localCarrier: v.string(),
  status: v.string(),
  lastScan: v.union(v.number(), v.null()),
  degraded: v.boolean(),
  confirmLocally: v.optional(v.boolean()),
});
export const flowResult = v.object({
  checkedAt: v.number(),
  stage: v.string(),
  parcels: v.array(parcel),
  trackingUnavailable: v.boolean(),
  ticketUnavailable: v.boolean(),
  ticket: v.union(
    v.null(),
    v.object({
      status: v.string(),
      unread: v.boolean(),
      messages: v.array(v.object({ date: v.string(), text: v.string() })),
    }),
  ),
});
export type FlowResult = Infer<typeof flowResult>;

export function flowReview(
  result: FlowResult,
  carrier?: { number: string; status: string; time: number },
) {
  // Only structured operational facts leave the review panel. No private chat or tracking numbers.
  return {
    stage: result.stage,
    ticket: result.ticketUnavailable ? "unknown" : (result.ticket?.status ?? "none"),
    trackingUnavailable: result.trackingUnavailable,
    parcels: result.parcels.map(({ number, status, lastScan, degraded, confirmLocally }) => ({
      status,
      lastScan: lastScan ? new Date(lastScan).toISOString() : null,
      degraded:
        degraded ||
        (!!confirmLocally &&
          !(
            carrier &&
            result.parcels.length === 1 &&
            carrier.number === number &&
            carrier.status === status &&
            carrier.time === lastScan
          )),
    })),
    checkedAt: new Date(result.checkedAt).toISOString(),
  };
}
