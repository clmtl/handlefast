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
    parcelsEnabled: v.boolean(),
    closuresEnabled: v.boolean(),
    identificationEnabled: v.boolean(),
    claimsEnabled: v.boolean(),
    refundsEnabled: v.boolean(),
    productsEnabled: v.boolean(),
    deadlinesEnabled: v.boolean(),
    changesEnabled: v.boolean(),
    incidentsEnabled: v.boolean(),
    returnsEnabled: v.boolean(),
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
      parcelsEnabled: Boolean(settings?.parcelsActivatedAt && settings.closuresActivatedAt),
      closuresEnabled: Boolean(settings?.closuresActivatedAt && settings.identificationActivatedAt),
      identificationEnabled: Boolean(
        settings?.identificationActivatedAt && settings.claimsActivatedAt,
      ),
      claimsEnabled: Boolean(settings?.claimsActivatedAt && settings.refundsActivatedAt),
      refundsEnabled: Boolean(settings?.refundsActivatedAt && settings.productsActivatedAt),
      productsEnabled: Boolean(
        settings?.productsActivatedAt &&
          settings.deadlinesActivatedAt &&
          settings.changesActivatedAt &&
          settings.incidentsActivatedAt &&
          env.FLOWPALLET_SAV,
      ),
      deadlinesEnabled: Boolean(
        settings?.deadlinesActivatedAt &&
          settings.changesActivatedAt &&
          settings.incidentsActivatedAt &&
          env.FLOWPALLET_SAV,
      ),
      changesEnabled: Boolean(settings?.changesActivatedAt && env.FLOWPALLET_SAV),
      incidentsEnabled: Boolean(settings?.incidentsActivatedAt && env.FLOWPALLET_SAV),
      returnsEnabled: Boolean(settings?.returnsActivatedAt && env.SAV_RETURN_CHINA),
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

// Separate opt-in keeps tracking and its queued messages intact. No historical replay.
export const activateReturns = internalMutation({
  args: {
    shops: v.array(v.object({ shopId: v.id("shops"), domain: v.string(), revision: v.number() })),
    parcels: v.optional(v.boolean()),
    closures: v.optional(v.boolean()),
    identification: v.optional(v.boolean()),
    claims: v.optional(v.boolean()),
    refunds: v.optional(v.boolean()),
    products: v.optional(v.boolean()),
    deadlines: v.optional(v.boolean()),
    changes: v.optional(v.boolean()),
    incidents: v.optional(v.boolean()),
    dryRun: v.boolean(),
  },
  returns: v.array(v.object({ domain: v.string(), active: v.boolean(), ready: v.boolean() })),
  handler: async (
    ctx,
    {
      shops,
      dryRun,
      incidents,
      changes,
      deadlines,
      products,
      refunds,
      claims,
      identification,
      parcels,
      closures,
    },
  ) => {
    if (
      shops.length !== 9 ||
      new Set(shops.map((s) => s.domain)).size !== 9 ||
      new Set(shops.map((s) => s.shopId)).size !== 9
    )
      throw new ConvexError("ExpectedNineShops");
    const result = [];
    const now = Date.now();
    for (const entry of shops) {
      const { shopId, domain } = entry;
      const shop = await ctx.db.get(shopId);
      const settings = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const conn = await ctx.db
        .query("shopifyConnections")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const gmail = await gmailConnection(ctx, shopId);
      const route = await ctx.db
        .query("inboundEmailRoutes")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .first();
      const enabledAt = parcels
        ? settings?.parcelsActivatedAt
        : closures
          ? settings?.closuresActivatedAt
          : identification
            ? settings?.identificationActivatedAt
            : claims
              ? settings?.claimsActivatedAt
              : refunds
                ? settings?.refundsActivatedAt
                : products
                  ? settings?.productsActivatedAt
                  : deadlines
                    ? settings?.deadlinesActivatedAt
                    : changes
                      ? settings?.changesActivatedAt
                      : incidents
                        ? settings?.incidentsActivatedAt
                        : settings?.returnsActivatedAt;
      const ready = Boolean(
        (!parcels ||
          (settings?.closuresActivatedAt &&
            settings.returnsActivatedAt &&
            settings.refundsActivatedAt &&
            conn?.scopes.includes("read_orders") &&
            env.SAV_RETURN_FR?.trim() &&
            env.SAV_RETURN_ES?.trim() &&
            env.TRACK17_API_KEY)) &&
          (!closures ||
            (settings?.identificationActivatedAt &&
              settings.claimsActivatedAt &&
              settings.refundsActivatedAt &&
              conn?.scopes.includes("read_orders"))) &&
          (!identification ||
            (settings?.claimsActivatedAt &&
              settings.refundsActivatedAt &&
              conn?.scopes.includes("read_orders"))) &&
          (!claims ||
            (!!settings?.refundsActivatedAt &&
              !!settings.productsActivatedAt &&
              conn?.scopes.includes("read_orders"))) &&
          (!refunds || !!settings?.productsActivatedAt) &&
          (!(products || refunds) || !!settings?.deadlinesActivatedAt) &&
          (!(deadlines || products || refunds) ||
            (!!settings?.changesActivatedAt && !!settings.incidentsActivatedAt)) &&
          (!refunds || conn?.scopes.includes("read_orders")) &&
          (!changes || !!settings?.incidentsActivatedAt) &&
          (!(closures || claims || incidents || changes || deadlines || products || refunds) ||
            (settings?.returnsActivatedAt &&
              env.FLOWPALLET_SAV &&
              JSON.parse(env.FLOWPALLET_SAV).shops?.[shopId]?.domain === domain)) &&
          env.SAV_RETURN_CHINA?.trim() &&
          env.OPENAI_API_KEY &&
          !requiresSavApproval() &&
          effectiveReplyPolicy(settings).enabled &&
          settings?.autoReplyRevision === entry.revision &&
          shop &&
          shop.status !== "disabled" &&
          trackingUpdateShop(domain) &&
          conn?.domain === domain &&
          conn.status === "active" &&
          !conn.error &&
          conn.syncedAt &&
          now - conn.syncedAt < 86400000 &&
          route?.status === "active" &&
          gmail &&
          !gmail.sendProblem &&
          !gmail.scanSince &&
          gmail.mailbox.endsWith("@gmail.com") &&
          (await shopSender(ctx, shop)) === gmail.mailbox,
      );
      if (!dryRun) {
        if (!ready || !settings) throw new ConvexError(`ShopNotReady:${domain}`);
        if (!enabledAt)
          await ctx.db.patch(
            settings._id,
            parcels
              ? { parcelsActivatedAt: now, updatedAt: now }
              : closures
                ? { closuresActivatedAt: now, updatedAt: now }
                : identification
                  ? { identificationActivatedAt: now, updatedAt: now }
                  : claims
                    ? { claimsActivatedAt: now, updatedAt: now }
                    : refunds
                      ? { refundsActivatedAt: now, updatedAt: now }
                      : products
                        ? { productsActivatedAt: now, updatedAt: now }
                        : deadlines
                          ? { deadlinesActivatedAt: now, updatedAt: now }
                          : changes
                            ? { changesActivatedAt: now, updatedAt: now }
                            : incidents
                              ? { incidentsActivatedAt: now, updatedAt: now }
                              : { returnsActivatedAt: now, updatedAt: now },
          );
      }
      result.push({ domain, ready, active: !!enabledAt || !dryRun });
    }
    return result;
  },
});
