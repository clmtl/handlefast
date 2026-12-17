import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import { supportSignature } from "./lib/automaticReplyPolicy";
import { ensureDeliveryPromise, inspectDelivery } from "./lib/deliveryContext";
import {
  DAY,
  type DeliveryConfig,
  delayEmail,
  deliveryConfig,
  deliveryDeadline,
  deliveryMode,
  deliveryReason,
  NOTICE_LEASE,
  NOTICE_WINDOW,
  nextDeliveryRun,
  noticeStatus,
  storedDeliveryConfig,
  validDeliveryConfig,
} from "./lib/deliveryPolicy";
import { deliveryUpdateEmail } from "./lib/deliveryUpdateEmail";
import { sendClaim } from "./lib/gmailApi";
import { replyAlias } from "./lib/inboundEmailRoutes";
import { shopLocale, supportedEmailLanguage } from "./lib/shopLanguage";
import { gmailConnection, shopSender } from "./lib/shopSender";
import { trackingUpdateShop } from "./lib/storefrontTrackingShops";
import { approveTrackingNotice, inspectTrackingNotice } from "./lib/trackingNotice";

async function startScan(
  ctx: MutationCtx,
  policy: Doc<"deliveryPolicies">,
  simulation: boolean,
  scheduled = false,
) {
  if (policy.scanToken && (policy.scanStartedAt ?? 0) > Date.now() - 5 * 60_000) return;
  const token = crypto.randomUUID();
  await ctx.db.patch(policy._id, {
    scanToken: token,
    scanStartedAt: Date.now(),
    ...(scheduled ? { nextRunAt: Date.now() + 5 * 60_000 } : {}),
  });
  await ctx.scheduler.runAfter(0, internal.deliveryMonitoring.scanPage, {
    shopId: policy.shopId,
    token,
    revision: policy.revision,
    simulation,
    scheduled,
    cutoff: Date.now() - 365 * DAY,
    cursor: null,
  });
}
export const get = query({
  args: { shopId: v.id("shops") },
  returns: v.object({
    config: v.union(
      v.null(),
      v.object({
        ...deliveryConfig,
        mode: deliveryMode,
        trackingUpdates: v.boolean(),
        liveFrom: v.union(v.number(), v.null()),
        lastSimulationAt: v.union(v.number(), v.null()),
        lastScanAt: v.union(v.number(), v.null()),
        nextRunAt: v.number(),
        scanning: v.boolean(),
        previewReady: v.boolean(),
      }),
    ),
    canManage: v.boolean(),
    configured: v.boolean(),
    approvalRequired: v.boolean(),
  }),
  handler: async (ctx, { shopId }) => {
    const { membership, shop } = await requireShopMembership(ctx, shopId);
    const p = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    return {
      config: p
        ? {
            maxDays: p.maxDays,
            calendar: p.calendar,
            timezone: p.timezone,
            holidays: p.holidays,
            hour: p.hour,
            mode: p.mode,
            trackingUpdates: p.trackingUpdates === true,
            liveFrom: p.liveFrom ?? null,
            lastSimulationAt: p.lastSimulationAt ?? null,
            lastScanAt: p.lastScanAt ?? null,
            nextRunAt: p.nextRunAt,
            scanning: Boolean(p.scanToken),
            previewReady: Boolean(
              p.lastSimulationAt &&
                p.lastSimulationAt > Date.now() - DAY &&
                p.simulatedVersionId === p.versionId,
            ),
          }
        : null,
      canManage: ["owner", "admin"].includes(membership.role),
      approvalRequired: env.REQUIRE_EMAIL_APPROVAL === "true" && !p?.trackingUpdates,
      configured: Boolean(await shopSender(ctx, shop)),
    };
  },
});
export const save = mutation({
  args: { shopId: v.id("shops"), mode: deliveryMode, ...storedDeliveryConfig },
  returns: v.null(),
  handler: async (ctx, { shopId, mode, locale: _legacyLocale, ...config }) => {
    const { membership, profile, shop } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const existing = await policyForShop(ctx, shopId);
    return savePolicy(
      ctx,
      shop,
      profile._id,
      mode,
      config,
      existing,
      Boolean(existing?.trackingUpdates),
    );
  },
});

function policyForShop(ctx: MutationCtx, shopId: Id<"shops">) {
  return ctx.db
    .query("deliveryPolicies")
    .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
    .unique();
}

async function savePolicy(
  ctx: MutationCtx,
  shop: Doc<"shops">,
  updatedBy: Id<"profiles">,
  mode: Doc<"deliveryPolicies">["mode"],
  config: DeliveryConfig,
  existing: Doc<"deliveryPolicies"> | null,
  trackingUpdates: boolean,
) {
  config.holidays = [...config.holidays].sort();
  if (!validDeliveryConfig(config)) throw new ConvexError("InvalidDeliveryPolicy");
  const same =
    existing &&
    Boolean(existing.trackingUpdates) === trackingUpdates &&
    Object.entries(config).every(
      ([key, value]) =>
        JSON.stringify(existing[key as keyof typeof config]) === JSON.stringify(value),
    );
  if (same && existing.mode === mode) {
    if (mode === "simulation") await startScan(ctx, existing, true);
    return null;
  }
  if (mode === "live") {
    const connection = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", shop._id))
      .unique();
    const route = await ctx.db
      .query("inboundEmailRoutes")
      .withIndex("by_shopId_and_status", (q) => q.eq("shopId", shop._id).eq("status", "active"))
      .first();
    if (
      !(await shopSender(ctx, shop)) ||
      shop.status === "disabled" ||
      connection?.status !== "active" ||
      !route ||
      (trackingUpdates &&
        (!trackingUpdateShop(connection.domain) ||
          route.verifiedSupportEmail !== shop.supportEmail))
    )
      throw new ConvexError("DeliveryServiceUnavailable");
    if (!supportedEmailLanguage(connection.primaryLocale))
      throw new ConvexError("ShopLanguageUnavailable");
    if (
      !same ||
      !existing?.lastSimulationAt ||
      existing.lastSimulationAt < Date.now() - DAY ||
      existing.simulatedVersionId !== existing.versionId
    )
      throw new ConvexError("SimulateBeforeLive");
  }
  const versionId = same
    ? existing.versionId
    : await ctx.db.insert("deliveryPolicyVersions", {
        shopId: shop._id,
        ...config,
        effectiveAt: Date.now(),
      });
  const values = {
    shopId: shop._id,
    ...config,
    mode,
    trackingUpdates: trackingUpdates || undefined,
    versionId,
    revision: (existing?.revision ?? 0) + 1,
    updatedAt: Date.now(),
    updatedBy,
    nextRunAt: nextDeliveryRun(Date.now(), config.timezone, config.hour),
    scanToken: undefined,
    scanStartedAt: undefined,
    liveFrom:
      mode === "live" ? (existing?.mode === "live" ? existing.liveFrom : Date.now()) : undefined,
  };
  const id = existing ? existing._id : await ctx.db.insert("deliveryPolicies", values);
  if (existing) await ctx.db.patch(id, values);
  const saved = await ctx.db.get(id);
  // Saving never sends a backlog: show a simulation first, including after a mode change.
  if (saved && mode !== "off") await startScan(ctx, saved, true);
  return null;
}

export const configureTrackingUpdates = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    mode: deliveryMode,
    ...deliveryConfig,
  },
  returns: v.null(),
  handler: async (ctx, { organizationId, shopId, mode, ...config }) => {
    const [shop, owner, connection, existing] = await Promise.all([
      ctx.db.get(shopId),
      ctx.db
        .query("memberships")
        .withIndex("by_organizationId_and_role", (q) =>
          q.eq("organizationId", organizationId).eq("role", "owner"),
        )
        .first(),
      ctx.db
        .query("shopifyConnections")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique(),
      policyForShop(ctx, shopId),
    ]);
    if (
      !shop ||
      shop.organizationId !== organizationId ||
      !owner ||
      connection?.status !== "active" ||
      !trackingUpdateShop(connection.domain)
    ) {
      throw new ConvexError("TrackingUpdatesUnavailable");
    }
    return savePolicy(ctx, shop, owner.profileId, mode, config, existing, true);
  },
});

export const simulate = mutation({
  args: { shopId: v.id("shops") },
  returns: v.null(),
  handler: async (ctx, { shopId }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const policy = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    if (!policy) throw new ConvexError("ConfigureDeliveryPolicyFirst");
    await startScan(ctx, policy, true);
    return null;
  },
});
export const list = query({
  args: { shopId: v.id("shops"), history: v.boolean(), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.id("delayNotices"),
        orderName: v.string(),
        email: v.union(v.string(), v.null()),
        deadlineAt: v.number(),
        timezone: v.string(),
        estimated: v.boolean(),
        status: noticeStatus,
        midpoint: v.boolean(),
        reason: deliveryReason,
        simulation: v.boolean(),
        updatedAt: v.number(),
        sentAt: v.union(v.number(), v.null()),
        text: v.string(),
        canCancel: v.boolean(),
        canApprove: v.boolean(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, { shopId, history, paginationOpts }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    const language = supportedEmailLanguage(await shopLocale(ctx, shopId));
    const policy = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    const result = await (history
      ? ctx.db
          .query("delayNotices")
          .withIndex("by_shopId_and_wasOverdue_and_trackingScenario_and_updatedAt", (q) =>
            q.eq("shopId", shopId).eq("wasOverdue", true).eq("trackingScenario", undefined),
          )
      : ctx.db
          .query("delayNotices")
          .withIndex("by_shopId_and_attention_and_trackingScenario_and_updatedAt", (q) =>
            q.eq("shopId", shopId).eq("attention", true).eq("trackingScenario", undefined),
          )
    )
      .order("desc")
      .paginate({ ...paginationOpts, numItems: Math.min(25, paginationOpts.numItems) });
    const page = [];
    const shop = await ctx.db.get(shopId);
    const canSend = Boolean(await shopSender(ctx, shop));
    for (const row of result.page) {
      if (row.expiresAt <= Date.now() || !row.promise) continue;
      const order = await ctx.db.get(row.orderId);
      const rowLanguage = order?.customerLocale
        ? supportedEmailLanguage(order.customerLocale)
        : language;
      const update =
        policy?.trackingUpdates && rowLanguage && shop
          ? await inspectDelivery(ctx, row, true)
          : null;
      page.push({
        id: row._id,
        midpoint: row.deliveryStage === "midpoint",
        orderName: row.orderName,
        email: (row.attempts > 0 ? row.payload?.to[0] : row.email) ?? null,
        deadlineAt: row.deadlineAt,
        timezone: row.promise.timezone,
        estimated: row.estimated,
        status: row.status,
        reason: row.reason,
        simulation: row.evaluatedMode === "simulation",
        updatedAt: row.updatedAt,
        sentAt: row.sentAt ?? null,
        text:
          (row.status !== "cancelled" || row.attempts > 0 ? row.payload?.text : undefined) ??
          (update && rowLanguage && shop && update.trackingLinks.length
            ? deliveryUpdateEmail(
                rowLanguage,
                row.orderName,
                supportSignature(shop, rowLanguage),
                row.deliveryStage === "midpoint",
                update.trackingLinks,
                update.outForDelivery,
              ).text
            : policy?.trackingUpdates
              ? ""
              : rowLanguage
                ? delayEmail(
                    rowLanguage,
                    row.orderName,
                    shop ? supportSignature(shop, rowLanguage) : "",
                  ).text
                : ""),
        canApprove:
          canSend &&
          env.REQUIRE_EMAIL_APPROVAL === "true" &&
          !policy?.trackingUpdates &&
          membership.role === "owner" &&
          policy?.mode === "live" &&
          !row.estimated &&
          row.placedAt >= (policy.liveFrom ?? Infinity) &&
          ["none", "cancelled"].includes(row.status) &&
          row.attempts === 0 &&
          !row.cancelledBy &&
          ["eligible", "approval_required"].includes(row.reason) &&
          Boolean(rowLanguage),
        canCancel: membership.role !== "viewer" && ["queued", "retrying"].includes(row.status),
      });
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

export const scanPage = internalMutation({
  args: {
    shopId: v.id("shops"),
    token: v.string(),
    revision: v.number(),
    simulation: v.boolean(),
    scheduled: v.optional(v.boolean()),
    cutoff: v.optional(v.number()),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const policy = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", args.shopId))
      .unique();
    if (!policy || policy.scanToken !== args.token || policy.revision !== args.revision)
      return null;
    // Convex cursors bind to the exact index range for the whole scan.
    const cutoff = args.cutoff ?? Date.now() - 365 * DAY;
    const result = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_placedAt", (q) =>
        q.eq("shopId", args.shopId).gt("placedAt", cutoff),
      )
      .paginate({ numItems: 10, cursor: args.cutoff === undefined ? null : args.cursor });
    const simulation = args.simulation || policy.mode !== "live";
    // Jobs queued before the rollout still advance the schedule as they did before.
    const scheduled = args.scheduled ?? true;
    for (const order of result.page) {
      const id = await ensureDeliveryPromise(ctx, order);
      const final = id ? await ctx.db.get(id) : null;
      if (!final) continue;
      const rows = [final];
      if (policy.trackingUpdates && final.promise && final.promise.maxDays > 1) {
        const midpointAt = deliveryDeadline(final.placedAt, {
          ...final.promise,
          maxDays: Math.ceil(final.promise.maxDays / 2),
        });
        if (Date.now() > midpointAt - 2 * DAY && Date.now() <= final.deadlineAt) {
          const midpointId = await ensureDeliveryPromise(ctx, order, "midpoint");
          const midpoint = midpointId ? await ctx.db.get(midpointId) : null;
          if (midpoint) rows.push(midpoint);
        }
      }
      for (const row of rows) await evaluateNotice(ctx, row, policy, simulation);
    }
    if (!result.isDone) {
      await ctx.db.patch(policy._id, {
        scanStartedAt: Date.now(),
        ...(scheduled ? { nextRunAt: Date.now() + 5 * 60_000 } : {}),
      });
      await ctx.scheduler.runAfter(0, internal.deliveryMonitoring.scanPage, {
        ...args,
        cutoff,
        cursor: result.continueCursor,
      });
    } else
      await ctx.db.patch(policy._id, {
        scanToken: undefined,
        scanStartedAt: undefined,
        lastScanAt: Date.now(),
        ...(scheduled
          ? { nextRunAt: nextDeliveryRun(Date.now(), policy.timezone, policy.hour) }
          : {}),
        ...(simulation
          ? { lastSimulationAt: Date.now(), simulatedVersionId: policy.versionId }
          : {}),
      });
    return null;
  },
});

async function evaluateNotice(
  ctx: MutationCtx,
  row: Doc<"delayNotices">,
  policy: Doc<"deliveryPolicies">,
  simulation: boolean,
) {
  if (simulation && row.status !== "none") return;
  const historical = row.estimated || row.placedAt < (policy.liveFrom ?? Infinity);
  const expiry = row.promise
    ? deliveryDeadline(row.placedAt, row.promise) + 7 * DAY
    : row.deadlineAt;
  const prepareTracking = Boolean(
    policy.trackingUpdates && !simulation && !historical && !row.cancelledBy && Date.now() < expiry,
  );
  const info = await inspectDelivery(ctx, row, policy.trackingUpdates, prepareTracking);
  const { order, route, shop, language } = info;
  if (!order) return;
  const from = await shopSender(ctx, shop);
  const reason = !simulation && historical ? "historical" : info.reason;
  for (const shipment of info.refresh) {
    await ctx.db.patch(shipment._id, { deliveryTrackingUntil: expiry, autoTrackAt: Date.now() });
  }
  const overdue = row.deadlineAt < Date.now();
  const attention =
    overdue &&
    row.status !== "sent" &&
    (["uncertain", "failed"].includes(row.status) ||
      !["delivered", "cancelled", "refunded", "historical", "expired"].includes(reason));
  await ctx.db.patch(row._id, {
    orderName: order.name,
    email: order.email,
    updatedAt: Date.now(),
    reason: row.attempts > 0 && reason === "eligible" ? row.reason : reason,
    attention,
    wasOverdue: row.wasOverdue || overdue,
    evaluatedMode: simulation ? "simulation" : "live",
  });
  if (
    !simulation &&
    (policy.trackingUpdates || env.REQUIRE_EMAIL_APPROVAL !== "true") &&
    reason === "eligible" &&
    !row.cancelledBy &&
    row.attempts === 0 &&
    ["none", "cancelled"].includes(row.status) &&
    route &&
    shop &&
    language &&
    order.email &&
    from
  ) {
    const mail = policy.trackingUpdates
      ? deliveryUpdateEmail(
          language,
          order.name,
          supportSignature(shop, language),
          row.deliveryStage === "midpoint",
          info.trackingLinks,
          info.outForDelivery,
        )
      : delayEmail(language, order.name, supportSignature(shop, language));
    await queueNotice(ctx, row, policy, order, route, shop, info.contextKey, from, mail);
  }
}

async function stop(
  ctx: MutationCtx,
  row: Doc<"delayNotices">,
  reason: Doc<"delayNotices">["reason"],
) {
  await ctx.db.patch(row._id, {
    status: row.attempts > 0 ? "uncertain" : "cancelled",
    reason,
    attention: true,
    token: undefined,
    nextAttemptAt: undefined,
    updatedAt: Date.now(),
  });
}
export const cancel = mutation({
  args: { id: v.id("delayNotices") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row || row.expiresAt <= Date.now()) throw new ConvexError("NotificationUnavailable");
    const { membership, profile } = await requireShopMembership(ctx, row.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    if (row.status === "sending" || row.status === "sent")
      throw new ConvexError("SendAlreadyStarted");
    if (
      ["queued", "retrying"].includes(row.status) ||
      (row.trackingScenario && row.status === "none" && row.reason === "approval_required")
    ) {
      await stop(ctx, row, "human_takeover");
      await ctx.db.patch(id, { cancelledBy: profile._id });
    }
    return null;
  },
});
async function queueNotice(
  ctx: MutationCtx,
  row: Doc<"delayNotices">,
  policy: Doc<"deliveryPolicies">,
  order: Doc<"shopifyOrders">,
  route: Doc<"inboundEmailRoutes">,
  shop: Doc<"shops">,
  contextKey: string,
  from: string,
  mail: { subject: string; text: string },
  approvedBy?: Id<"profiles">,
) {
  const email = order.email;
  if (!email) throw new ConvexError("NotificationUnavailable");
  const replyToken = row.replyToken ?? crypto.randomUUID();
  const conversationId =
    row.conversationId && (await ctx.db.get(row.conversationId))
      ? row.conversationId
      : await ctx.db.insert("supportConversations", {
          organizationId: shop.organizationId,
          shopId: row.shopId,
          routeId: route._id,
          customerEmail: email,
          orderGid: order.gid,
          subject: mail.subject,
          status: "pending",
          lastMessageAt: Date.now(),
          autoReplyReservedAt: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
  const payload = {
    from,
    to: [email],
    reply_to: replyAlias(route, "delay", replyToken),
    subject: mail.subject,
    text: mail.text,
    headers: {
      "Auto-Submitted": "auto-generated",
      "X-Auto-Response-Suppress": "All",
      "X-HandleFast-Auto-Reply": "1",
    },
  };
  await ctx.db.patch(row._id, {
    status: "queued",
    approvedBy,
    revision: policy.revision,
    replyToken,
    routeId: route._id,
    conversationId,
    payload,
    contextKey,
    sendDeadline: Math.min(row.expiresAt, Date.now() + NOTICE_WINDOW),
    nextAttemptAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.deliveryNotificationProcessing.send, {
    id: row._id,
  });
}

export const approve = mutation({
  args: { id: v.id("delayNotices"), to: v.string(), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, to, text }) => {
    const row = await ctx.db.get(id);
    if (!row) throw new ConvexError("NotificationUnavailable");
    const { membership, profile } = await requireShopMembership(ctx, row.shopId);
    if (membership.role !== "owner") throw new ConvexError("Forbidden");
    if (row.trackingScenario) {
      await approveTrackingNotice(ctx, row, profile._id, to, text);
      return null;
    }
    const policy = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", row.shopId))
      .unique();
    if (
      policy?.mode !== "live" ||
      policy.trackingUpdates ||
      row.estimated ||
      row.placedAt < (policy.liveFrom ?? Infinity) ||
      row.attempts > 0 ||
      (row.status !== "none" && row.status !== "cancelled") ||
      row.cancelledBy
    )
      throw new ConvexError("NotificationUnavailable");
    const info = await inspectDelivery(ctx, row);
    const from = await shopSender(ctx, info.shop ?? null);
    if (
      info.reason !== "eligible" ||
      !info.order ||
      !info.route ||
      !info.shop ||
      !from ||
      !info.language ||
      info.order.email !== to ||
      delayEmail(info.language, info.order.name, supportSignature(info.shop, info.language))
        .text !== text
    )
      throw new ConvexError("NotificationChanged");
    await queueNotice(
      ctx,
      row,
      policy,
      info.order,
      info.route,
      info.shop,
      info.contextKey,
      from,
      delayEmail(info.language, info.order.name, supportSignature(info.shop, info.language)),
      profile._id,
    );
    return null;
  },
});

export const claimSend = internalMutation({
  args: { id: v.id("delayNotices") },
  returns: v.union(v.null(), sendClaim),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (
      !row ||
      !["queued", "retrying"].includes(row.status) ||
      (row.nextAttemptAt ?? Infinity) > Date.now() ||
      !row.payload
    )
      return null;
    const policy = row.trackingScenario ? null : await policyForShop(ctx, row.shopId);
    if (env.REQUIRE_EMAIL_APPROVAL === "true" && !row.approvedBy && !policy?.trackingUpdates) {
      await stop(ctx, row, "approval_required");
      return null;
    }
    if ((row.sendDeadline ?? 0) <= Date.now() || row.expiresAt <= Date.now() || row.attempts >= 3) {
      await stop(ctx, row, "expired");
      return null;
    }
    const connection = await gmailConnection(ctx, row.shopId);
    const provider = connection ? ("gmail" as const) : ("ses" as const);
    if (
      row.attempts > 0 &&
      (row.sendProvider !== provider || row.gmailConnectionId !== connection?._id)
    ) {
      // A retry across providers cannot establish whether the old send was accepted.
      await ctx.db.patch(id, { acceptanceUncertain: true });
      await stop(ctx, row, "delivery_unknown");
      return null;
    }
    if (row.trackingScenario) {
      const current = await inspectTrackingNotice(ctx, row);
      if (!current || current.contextKey !== row.contextKey || current.from !== row.payload.from) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else {
      if (
        policy?.mode !== "live" ||
        policy.revision !== row.revision ||
        row.estimated ||
        row.placedAt < (policy.liveFrom ?? Infinity) ||
        row.cancelledBy
      ) {
        await stop(ctx, row, "policy_changed");
        return null;
      }
      const info = await inspectDelivery(ctx, row, policy.trackingUpdates);
      if (
        info.reason !== "eligible" ||
        info.contextKey !== row.contextKey ||
        (await shopSender(ctx, info.shop ?? null)) !== row.payload.from
      ) {
        await stop(ctx, row, info.reason !== "eligible" ? info.reason : "context_changed");
        return null;
      }
    }
    const token = crypto.randomUUID();
    const gmail = connection ? { id: connection._id } : undefined;
    const payload = gmail ? { ...row.payload, reply_to: row.payload.from } : row.payload;
    await ctx.db.patch(id, {
      status: "sending",
      payload,
      sendProvider: provider,
      gmailConnectionId: connection?._id,
      token,
      attempts: row.attempts + 1,
      nextAttemptAt: Date.now() + NOTICE_LEASE,
      updatedAt: Date.now(),
    });
    return { token, payload, gmail };
  },
});
export const sent = internalMutation({
  args: {
    id: v.id("delayNotices"),
    token: v.string(),
    providerId: v.string(),
    gmailThreadId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, providerId, gmailThreadId }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "sending" || row.token !== token) return null;
    if (row.gmailConnectionId && (await ctx.db.get(row.gmailConnectionId)))
      await ctx.db.patch(row.gmailConnectionId, { sendProblem: undefined });
    await ctx.db.patch(id, {
      gmailThreadId,
      status: "sent",
      providerId,
      sentAt: Date.now(),
      attention: false,
      token: undefined,
      nextAttemptAt: undefined,
      updatedAt: Date.now(),
    });
    return null;
  },
});
export const sendFailed = internalMutation({
  args: {
    id: v.id("delayNotices"),
    token: v.string(),
    problem: v.optional(v.string()),
    retryable: v.boolean(),
    definite: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, retryable, definite, problem }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "sending" || row.token !== token) return null;
    if (
      problem &&
      problem !== "thread_changed" &&
      row.gmailConnectionId &&
      (await ctx.db.get(row.gmailConnectionId))
    )
      await ctx.db.patch(row.gmailConnectionId, { sendProblem: problem });
    const retry = retryable && row.attempts < 3 && Date.now() + 60_000 < (row.sendDeadline ?? 0),
      uncertain = Boolean(row.acceptanceUncertain || !definite);
    await ctx.db.patch(id, {
      status: retry ? "retrying" : uncertain ? "uncertain" : "failed",
      reason: retry ? "provider_retry" : uncertain ? "delivery_unknown" : "provider_rejected",
      attention: true,
      acceptanceUncertain: uncertain,
      token: undefined,
      nextAttemptAt: retry ? Date.now() + 60_000 : undefined,
      updatedAt: Date.now(),
    });
    if (retry)
      await ctx.scheduler.runAfter(60_000, internal.deliveryNotificationProcessing.send, { id });
    return null;
  },
});
export const recover = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const mode of ["simulation", "live"] as const) {
      const policies = await ctx.db
        .query("deliveryPolicies")
        .withIndex("by_mode_and_nextRunAt", (q) => q.eq("mode", mode).lte("nextRunAt", Date.now()))
        .take(10);
      for (const policy of policies) await startScan(ctx, policy, mode === "simulation", true);
    }
    for (const status of ["queued", "sending", "retrying"] as const) {
      const rows = await ctx.db
        .query("delayNotices")
        .withIndex("by_status_and_nextAttemptAt", (q) =>
          q.eq("status", status).lte("nextAttemptAt", Date.now()),
        )
        .take(10);
      for (const row of rows) {
        if ((row.sendDeadline ?? 0) <= Date.now()) {
          await stop(ctx, row, "expired");
          continue;
        }
        if (status === "sending") {
          await ctx.db.patch(row._id, { acceptanceUncertain: true });
          await stop(ctx, row, "delivery_unknown");
          continue;
        }
        await ctx.scheduler.runAfter(0, internal.deliveryNotificationProcessing.send, {
          id: row._id,
        });
      }
    }
    const expired = await ctx.db
      .query("delayNotices")
      .withIndex("by_expiresAt", (q) => q.lte("expiresAt", Date.now()))
      .take(25);
    for (const row of expired) {
      if (row.conversationId) {
        const message = await ctx.db
          .query("supportMessages")
          .withIndex("by_conversationId_and_receivedAt", (q) =>
            q.eq("conversationId", row.conversationId),
          )
          .first();
        if (!message && (await ctx.db.get(row.conversationId)))
          await ctx.db.delete(row.conversationId);
      }
      await ctx.db.delete(row._id);
    }
    return null;
  },
});
