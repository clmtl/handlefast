import { v } from "convex/values";

export const trackingNoticeMode = v.union(v.literal("off"), v.literal("review"), v.literal("live"));
export const trackingScenario = v.union(
  v.literal("notify_pickup"),
  v.literal("notify_exception"),
  v.literal("notify_attempt"),
);
export function trackingScenarioFor(status: string): typeof trackingScenario.type | null {
  switch (status) {
    case "AvailableForPickup":
      return "notify_pickup";
    case "Exception":
      return "notify_exception";
    case "DeliveryFailure":
      return "notify_attempt";
    default:
      return null;
  }
}
