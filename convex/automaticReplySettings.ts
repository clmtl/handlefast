import { ConvexError, v } from "convex/values";
import { env, internalMutation, mutation, query } from "./_generated/server";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { requiresSavApproval } from "./lib/savGate";
import { approvedRules, PROCESS_VERSION } from "./lib/savProcess";
import { gmailConnection, shopSender } from "./lib/shopSender";
import { trackingUpdateShop } from "./lib/storefrontTrackingShops";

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
      approvalRequired: requiresSavApproval(),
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
        requiresSavApproval() ||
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

// Operator rollout is atomic, scoped to the supplied Gmail shops and guarded by the expected revision.
// Never scans receipts or changes settings for proactive notices.
export const activateGmailProcess = internalMutation({
  args: {
    version: v.number(),
    dryRun: v.boolean(),
    shops: v.array(
      v.object({
        shopId: v.id("shops"),
        domain: v.string(),
        revision: v.number(),
        name: v.optional(v.string()),
      }),
    ),
  },
  returns: v.number(),
  handler: async (ctx, { shops, version, dryRun }) => {
    if (
      version !== PROCESS_VERSION ||
      env.SAV_GMAIL_PROCESS_VERSION !== String(version) ||
      !env.OPENAI_API_KEY ||
      !approvedRules.length ||
      !shops.length ||
      shops.length > 9 ||
      new Set(shops.map((s) => s.shopId)).size !== shops.length
    )
      throw new ConvexError("ProcessUnavailable");
    const now = Date.now();
    for (const entry of shops) {
      const { shopId, domain, name } = entry;
      const shop = await ctx.db.get(shopId);
      const settings = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const commerce = await ctx.db
        .query("shopifyConnections")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const gmail = await gmailConnection(ctx, shopId);
      const route = await ctx.db
        .query("inboundEmailRoutes")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .first();
      if (
        !shop ||
        shop.status === "disabled" ||
        !settings ||
        settings.autoReplyEnabled ||
        (settings.autoReplyRevision ?? 0) !== entry.revision ||
        !trackingUpdateShop(domain) ||
        commerce?.domain !== domain ||
        commerce.status !== "active" ||
        commerce.error ||
        !commerce.syncedAt ||
        now - commerce.syncedAt > 86400000 ||
        !gmail ||
        gmail.sendProblem ||
        gmail.scanSince ||
        !gmail.mailbox.endsWith("@gmail.com") ||
        (await shopSender(ctx, shop)) !== gmail.mailbox ||
        route?.status !== "active" ||
        (name && !/^[A-Za-zÀ-ÿ-]{1,35}$/.test(name))
      )
        throw new ConvexError(`ShopNotReady:${domain}`);
      if (dryRun) continue;
      if (name && !shop.supportSignatureName)
        await ctx.db.patch(shopId, { supportSignatureName: name, updatedAt: now });
      await ctx.db.patch(settings._id, {
        autoReplyEnabled: true,
        autoReplyProcessVersion: version,
        autoReplyRevision: entry.revision + 1,
        autoReplyActivatedAt: now,
        autoReplyRules: undefined,
        updatedAt: now,
      });
    }
    return shops.length;
  },
});
