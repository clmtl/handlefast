import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import { emailPayload, emailSendProvider } from "./lib/automaticReplyPolicy";
import { ensureDeliveryPromise, inspectDelivery } from "./lib/deliveryContext";
import {
  DAY,
  delayEmail,
  deliveryConfig,
  deliveryMode,
  deliveryReason,
  NOTICE_LEASE,
  NOTICE_WINDOW,
  nextDeliveryRun,
  noticeStatus,
  storedDeliveryConfig,
  validDeliveryConfig,
} from "./lib/deliveryPolicy";
import { replyAlias } from "./lib/inboundEmailRoutes";
import { shopLocale, supportedEmailLanguage } from "./lib/shopLanguage";
import { shopEmailProvider, verifiedShopSender } from "./lib/shopSender";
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
      approvalRequired: env.REQUIRE_EMAIL_APPROVAL === "true",
      configured: Boolean(verifiedShopSender(shop)),
    };
  },
});
export const save = mutation({
  args: { shopId: v.id("shops"), mode: deliveryMode, ...storedDeliveryConfig },
  returns: v.null(),
  handler: async (ctx, { shopId, mode, locale: _legacyLocale, ...config }) => {
    const { membership, profile, shop } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    config.holidays = [...config.holidays].sort();
    if (!validDeliveryConfig(config)) throw new ConvexError("InvalidDeliveryPolicy");
    const existing = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    const same =
      existing &&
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
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const route = await ctx.db
        .query("inboundEmailRoutes")
        .withIndex("by_shopId_and_status", (q) => q.eq("shopId", shopId).eq("status", "active"))
        .first();
      if (
        !verifiedShopSender(shop) ||
        shop.status === "disabled" ||
        connection?.status !== "active" ||
        !route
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
          shopId,
          ...config,
          effectiveAt: Date.now(),
        });
    const values = {
      shopId,
      ...config,
      mode,
      versionId,
      revision: (existing?.revision ?? 0) + 1,
      updatedAt: Date.now(),
      updatedBy: profile._id,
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
    const canSend = Boolean(verifiedShopSender(shop));
    for (const row of result.page) {
      if (row.expiresAt <= Date.now() || !row.promise) continue;
      const order = await ctx.db.get(row.orderId);
      const rowLanguage = order?.customerLocale
        ? supportedEmailLanguage(order.customerLocale)
        : language;
      page.push({
        id: row._id,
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
          (rowLanguage
            ? delayEmail(rowLanguage, row.orderName, shop?.supportSignatureName ?? shop?.name ?? "")
                .text
            : ""),
        canApprove:
          canSend &&
          env.REQUIRE_EMAIL_APPROVAL === "true" &&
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
    const result = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_placedAt", (q) =>
        q.eq("shopId", args.shopId).gt("placedAt", Date.now() - 365 * DAY),
      )
      .paginate({ numItems: 10, cursor: args.cursor });
    const simulation = args.simulation || policy.mode !== "live";
    // Jobs queued before the rollout still advance the schedule as they did before.
    const scheduled = args.scheduled ?? true;
    for (const order of result.page) {
      const id = await ensureDeliveryPromise(ctx, order),
        row = id ? await ctx.db.get(id) : null;
      if (!row || (simulation && row.status !== "none")) continue;
      const info = await inspectDelivery(ctx, row);
      const from = verifiedShopSender(info.shop ?? null);
      const reason =
        !simulation && (row.estimated || row.placedAt < (policy.liveFrom ?? Infinity))
          ? "historical"
          : info.reason;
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
        env.REQUIRE_EMAIL_APPROVAL !== "true" &&
        reason === "eligible" &&
        !row.cancelledBy &&
        row.attempts === 0 &&
        ["none", "cancelled"].includes(row.status) &&
        info.route &&
        info.shop &&
        info.language &&
        order.email &&
        from
      ) {
        await queueNotice(
          ctx,
          row,
          policy,
          order,
          info.route,
          info.shop,
          info.language,
          info.contextKey,
          from,
        );
      }
    }
    if (!result.isDone) {
      await ctx.db.patch(policy._id, {
        scanStartedAt: Date.now(),
        ...(scheduled ? { nextRunAt: Date.now() + 5 * 60_000 } : {}),
      });
      await ctx.scheduler.runAfter(0, internal.deliveryMonitoring.scanPage, {
        ...args,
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
  language: NonNullable<ReturnType<typeof supportedEmailLanguage>>,
  contextKey: string,
  from: string,
  approvedBy?: Id<"profiles">,
) {
  const email = order.email;
  if (!email) throw new ConvexError("NotificationUnavailable");
  const replyToken = row.replyToken ?? crypto.randomUUID(),
    mail = delayEmail(language, order.name, shop.supportSignatureName ?? shop.name);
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
      row.estimated ||
      row.placedAt < (policy.liveFrom ?? Infinity) ||
      row.attempts > 0 ||
      (row.status !== "none" && row.status !== "cancelled") ||
      row.cancelledBy
    )
      throw new ConvexError("NotificationUnavailable");
    const info = await inspectDelivery(ctx, row);
    const from = verifiedShopSender(info.shop ?? null);
    if (
      info.reason !== "eligible" ||
      !info.order ||
      !info.route ||
      !info.shop ||
      !from ||
      !info.language ||
      info.order.email !== to ||
      delayEmail(info.language, info.order.name, info.shop.supportSignatureName ?? info.shop.name)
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
      info.language,
      info.contextKey,
      from,
      profile._id,
    );
    return null;
  },
});

export const claimSend = internalMutation({
  args: { id: v.id("delayNotices") },
  returns: v.union(
    v.null(),
    v.object({ token: v.string(), payload: emailPayload, provider: emailSendProvider }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (
      !row ||
      !["queued", "retrying"].includes(row.status) ||
      (row.nextAttemptAt ?? Infinity) > Date.now() ||
      !row.payload
    )
      return null;
    if (env.REQUIRE_EMAIL_APPROVAL === "true" && !row.approvedBy) {
      await stop(ctx, row, "approval_required");
      return null;
    }
    if ((row.sendDeadline ?? 0) <= Date.now() || row.expiresAt <= Date.now() || row.attempts >= 3) {
      await stop(ctx, row, "expired");
      return null;
    }
    if (row.trackingScenario) {
      const current = await inspectTrackingNotice(ctx, row);
      if (!current || current.contextKey !== row.contextKey || current.from !== row.payload.from) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else {
      const policy = await ctx.db
        .query("deliveryPolicies")
        .withIndex("by_shopId", (q) => q.eq("shopId", row.shopId))
        .unique();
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
      const info = await inspectDelivery(ctx, row);
      if (
        info.reason !== "eligible" ||
        info.contextKey !== row.contextKey ||
        verifiedShopSender(info.shop ?? null) !== row.payload.from
      ) {
        await stop(ctx, row, info.reason !== "eligible" ? info.reason : "context_changed");
        return null;
      }
    }
    const token = crypto.randomUUID();
    // Pending sends created before SES was available already used the Resend idempotency key.
    const provider =
      row.sendProvider ?? (row.attempts > 0 ? "resend" : shopEmailProvider(row.payload.from));
    await ctx.db.patch(id, {
      status: "sending",
      sendProvider: provider,
      token,
      attempts: row.attempts + 1,
      nextAttemptAt: Date.now() + NOTICE_LEASE,
      updatedAt: Date.now(),
    });
    return { token, payload: row.payload, provider };
  },
});
export const sent = internalMutation({
  args: { id: v.id("delayNotices"), token: v.string(), providerId: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, token, providerId }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "sending" || row.token !== token) return null;
    await ctx.db.patch(id, {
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
    retryable: v.boolean(),
    definite: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, retryable, definite }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "sending" || row.token !== token) return null;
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
        if (status === "sending" && row.sendProvider === "ses") {
          await ctx.db.patch(row._id, { acceptanceUncertain: true });
          await stop(ctx, row, "delivery_unknown");
          continue;
        }
        if (status === "sending")
          await ctx.db.patch(row._id, {
            status: "retrying",
            acceptanceUncertain: true,
            token: undefined,
            nextAttemptAt: Date.now(),
          });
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
