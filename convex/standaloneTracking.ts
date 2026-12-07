import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { env, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { standaloneParcelSnapshot } from "./lib/commerceModel";
import { track17 } from "./lib/commerceProviders";
import {
  activeStorefrontConnection,
  standaloneParcel,
  standaloneParcelRetentionMs,
} from "./lib/standaloneParcel";
import { enabledTrackingDomains, trackingNumberPattern } from "./lib/storefrontTrackingShops";

export const registrationTarget = internalQuery({
  args: { domain: v.string(), number: v.string() },
  handler: async (ctx, { domain, number }) => {
    const storefront = await activeStorefrontConnection(ctx, domain);
    if (!storefront) return null;
    const shopId = storefront.shop._id;
    const existing = await standaloneParcel(ctx, shopId, domain, number);
    return {
      shopId,
      existing:
        existing && existing._creationTime >= Date.now() - standaloneParcelRetentionMs
          ? existing
          : null,
    };
  },
});

export const register = internalAction({
  args: { domain: v.string(), number: v.string(), carrier: v.number() },
  returns: v.id("storefrontStandaloneParcels"),
  handler: async (ctx, { domain, number, carrier }): Promise<Id<"storefrontStandaloneParcels">> => {
    number = number.trim().toUpperCase();
    if (!trackingNumberPattern.test(number) || !Number.isSafeInteger(carrier) || carrier <= 0)
      throw new ConvexError("InvalidTrackingNumberOrCarrier");
    if (
      !enabledTrackingDomains(env.STOREFRONT_TRACKING_PILOT).some((enabled) => enabled === domain)
    )
      throw new ConvexError("StorefrontTrackingDisabled");
    const key = env.TRACK17_API_KEY;
    if (!key) throw new ConvexError("TrackingUnavailable");
    const target = await ctx.runQuery(internal.standaloneTracking.registrationTarget, {
      domain,
      number,
    });
    if (!target) throw new ConvexError("StorefrontTrackingDisabled");
    if (target.existing) {
      if (target.existing.carrier !== carrier) throw new ConvexError("TrackingCarrierMismatch");
      return target.existing._id;
    }

    const { code, data } = await track17(key, "register", [{ number, carrier }]);
    const acceptedParcel = z.object({ number: z.literal(number), carrier: z.literal(carrier) });
    if (
      code !== 0 ||
      !data ||
      (!data.accepted.some((item) => acceptedParcel.safeParse(item).success) &&
        !data.rejected.some((item) => item.number === number && item.error.code === -18019901))
    )
      throw new ConvexError("TrackingRegistrationFailed");

    return ctx.runMutation(internal.standaloneTracking.saveRegistration, {
      domain,
      shopId: target.shopId,
      number,
      carrier,
    });
  },
});

export const saveRegistration = internalMutation({
  args: { domain: v.string(), shopId: v.id("shops"), number: v.string(), carrier: v.number() },
  returns: v.id("storefrontStandaloneParcels"),
  handler: async (ctx, { domain, shopId, number, carrier }) => {
    const storefront = await activeStorefrontConnection(ctx, domain);
    if (storefront?.shop._id !== shopId) throw new ConvexError("StorefrontTrackingDisabled");
    const existing = await standaloneParcel(ctx, shopId, domain, number);
    if (existing && existing._creationTime >= Date.now() - standaloneParcelRetentionMs) {
      if (existing.carrier !== carrier) throw new ConvexError("TrackingCarrierMismatch");
      return existing._id;
    }
    if (existing) await ctx.db.delete(existing._id);
    return ctx.db.insert("storefrontStandaloneParcels", {
      shopId,
      domain,
      number,
      carrier,
      nextRefreshAt: 0,
    });
  },
});

export const saveSnapshot = internalMutation({
  args: {
    parcelId: v.id("storefrontStandaloneParcels"),
    claim: v.number(),
    snapshot: standaloneParcelSnapshot,
  },
  handler: async (ctx, { parcelId, claim, snapshot }) => {
    const parcel = await ctx.db.get(parcelId);
    if (!parcel || parcel.nextRefreshAt !== claim) return;
    await ctx.db.patch(parcelId, {
      snapshot,
      nextRefreshAt: Date.now() + (snapshot.status === "NotFound" ? 60_000 : 5 * 60_000),
    });
  },
});
