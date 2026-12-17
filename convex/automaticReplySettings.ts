import { ConvexError, v } from "convex/values";
import { env, mutation, query } from "./_generated/server";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { approvedRules, PROCESS_VERSION } from "./lib/savProcess";
import { shopSender } from "./lib/shopSender";

export const get = query({
  args: { shopId: v.id("shops") },
  returns: v.object({
    enabled: v.boolean(),
    hasRules: v.boolean(),
    canManage: v.boolean(),
    configured: v.boolean(),
    approvalRequired: v.boolean(),
    signatureName: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { shopId }) => {
    const { membership, shop } = await requireShopMembership(ctx, shopId);
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    return {
      enabled: policy.enabled,
      signatureName: shop.supportSignatureName ?? null,
      hasRules: approvedRules.length > 0,
      canManage: ["owner", "admin"].includes(membership.role),
      approvalRequired: env.REQUIRE_EMAIL_APPROVAL === "true",
      configured: Boolean(env.OPENAI_API_KEY && (await shopSender(ctx, shop))),
    };
  },
});
export const save = mutation({
  args: { shopId: v.id("shops"), enabled: v.boolean(), version: v.number() },
  returns: v.null(),
  handler: async (ctx, { shopId, enabled, version }) => {
    const { membership, profile, shop } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    if (
      enabled &&
      (version !== PROCESS_VERSION ||
        !approvedRules.length ||
        env.REQUIRE_EMAIL_APPROVAL === "true" ||
        !env.OPENAI_API_KEY ||
        !(await shopSender(ctx, shop)) ||
        shop.status === "disabled")
    )
      throw new ConvexError("AutomaticRepliesUnavailable");
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    if (!settings) throw new ConvexError("ShopSettingsNotFound");
    if (settings.autoReplyEnabled === enabled && settings.autoReplyProcessVersion === version)
      return null;
    await ctx.db.patch(settings._id, {
      autoReplyEnabled: enabled,
      autoReplyProcessVersion: enabled ? version : undefined,
      autoReplyRules: undefined,
      autoReplyRevision: (settings.autoReplyRevision ?? 0) + 1,
      autoReplyActivatedAt: enabled ? Date.now() : undefined,
      autoReplyUpdatedBy: profile._id,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const saveSignature = mutation({
  args: { shopId: v.id("shops"), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { shopId, name }) => {
    const { shop, membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    if (shop.status === "disabled" || name.length > 100 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name))
      throw new ConvexError("InvalidSignatureName");
    await ctx.db.patch(shopId, {
      supportSignatureName: name.trim() || undefined,
      updatedAt: Date.now(),
    });
    return null;
  },
});
