import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { type ActionCtx, env, type MutationCtx, type QueryCtx } from "../_generated/server";
import { normalizeTracking, track17 } from "./commerceProviders";
import { isCompletedStorefrontShipment } from "./storefrontTrackingShops";

export const standaloneParcelRetentionMs = 365 * 86_400_000;

type Parcel = Doc<"storefrontStandaloneParcels">;

export async function activeStorefrontConnection(ctx: Pick<QueryCtx, "db">, domain: string) {
  const connection = await ctx.db
    .query("shopifyConnections")
    .withIndex("by_domain", (q) => q.eq("domain", domain))
    .unique();
  if (connection?.status !== "active") return null;
  const shop = await ctx.db.get("shops", connection.shopId);
  if (!shop || shop.status === "disabled" || shop.organizationId !== connection.organizationId)
    return null;
  return { connection, shop };
}

export function standaloneParcel(
  ctx: Pick<QueryCtx, "db">,
  shopId: Id<"shops">,
  domain: string,
  number: string,
) {
  return ctx.db
    .query("storefrontStandaloneParcels")
    .withIndex("by_shopId_and_domain_and_number", (q) =>
      q.eq("shopId", shopId).eq("domain", domain).eq("number", number),
    )
    .unique();
}

export async function claimStandaloneParcel(
  ctx: MutationCtx,
  shopId: Id<"shops">,
  domain: string,
  number: string,
  now: number,
) {
  const parcel = await standaloneParcel(ctx, shopId, domain, number.toUpperCase());
  if (!parcel || parcel._creationTime < now - standaloneParcelRetentionMs)
    return { kind: "missing" } as const;

  let claim: number | undefined;
  if (
    env.TRACK17_API_KEY &&
    parcel.nextRefreshAt <= now &&
    !isCompletedStorefrontShipment(parcel.snapshot?.status ?? "")
  ) {
    claim = now + 60_000;
    await ctx.db.patch(parcel._id, { nextRefreshAt: claim });
  }
  return { kind: "standalone", parcel, claim } as const;
}

export async function refreshStandaloneParcel(ctx: ActionCtx, parcel: Parcel, claim?: number) {
  const key = env.TRACK17_API_KEY;
  let snapshot = parcel.snapshot;
  if (key && claim !== undefined) {
    try {
      const { code, data } = await track17(key, "gettrackinfo", [
        { number: parcel.number, carrier: parcel.carrier },
      ]);
      if (code !== 0 || !data) throw new Error("TrackingInformationUnavailable");
      for (const item of data.accepted) {
        const update = normalizeTracking(item);
        if (update.number !== parcel.number || update.carrier !== parcel.carrier) continue;
        const lastEventAt = Math.max(
          0,
          ...update.events.map(({ time }) => time ?? 0),
          ...Object.values(update.milestones ?? {}),
        );
        if (!snapshot || (update.status !== "NotFound" && lastEventAt >= snapshot.lastEventAt)) {
          snapshot = {
            status: update.status,
            lastEventAt,
            milestones: { ...snapshot?.milestones, ...update.milestones },
          };
        }
        break;
      }
    } catch {
      // Continue showing the previous carrier snapshot while the provider recovers.
    }
    if (snapshot && snapshot !== parcel.snapshot) {
      await ctx.runMutation(internal.standaloneTracking.saveSnapshot, {
        parcelId: parcel._id,
        claim,
        snapshot,
      });
    }
  }
  return {
    number: parcel.number,
    standalone: true,
    awaitingCarrier: !snapshot || (snapshot.status === "NotFound" && !snapshot.lastEventAt),
    status: snapshot?.status ?? "Unavailable",
    lastEventAt: snapshot?.lastEventAt ?? 0,
    milestones: snapshot?.milestones,
  };
}
