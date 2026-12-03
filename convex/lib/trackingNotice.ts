import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { env, type MutationCtx, type QueryCtx } from "../_generated/server";
import { signSupportReply, supportSignature, validMailbox } from "./automaticReplyPolicy";
import { DAY, NOTICE_WINDOW } from "./deliveryPolicy";
import { replyAlias } from "./inboundEmailRoutes";
import { carrierTrackingUrl, containsPrivateOrderLink } from "./savDelivery";
import { defaultSavProfile, effectiveSavProcedures, trackingScenarioFor } from "./savPlaybook";
import { verifiedShopSender } from "./shopSender";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";

export async function observeTrackingNotice(
  ctx: MutationCtx,
  shipment: Doc<"orderShipments">,
  scenario: NonNullable<ReturnType<typeof trackingScenarioFor>>,
  eventAt: number,
) {
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", shipment.shopId))
    .unique();
  const config = settings?.savProcedures?.find((item) => item.id === scenario);
  if (
    !config?.enabled ||
    !config.notificationActivatedAt ||
    config.notificationMode === "off" ||
    eventAt < config.notificationActivatedAt ||
    eventAt > Date.now() + 3600_000 ||
    eventAt <= Date.now() - DAY
  )
    return;
  const existing = await ctx.db
    .query("delayNotices")
    .withIndex("by_shipmentId_and_trackingScenario", (q) =>
      q.eq("shipmentId", shipment._id).eq("trackingScenario", scenario),
    )
    .first();
  if (existing) return;
  const order = await ctx.db.get(shipment.orderId);
  if (
    !order ||
    order.shopId !== shipment.shopId ||
    order.cancelled ||
    !order.email ||
    order.placedAt <= Date.now() - 365 * DAY
  )
    return;
  const now = Date.now();
  const id = await ctx.db.insert("delayNotices", {
    shopId: order.shopId,
    orderGid: order.gid,
    orderId: order._id,
    orderName: order.name,
    email: order.email,
    placedAt: order.placedAt,
    trackingScenario: scenario,
    shipmentId: shipment._id,
    trackingEventAt: eventAt,
    deadlineAt: eventAt,
    estimated: false,
    expiresAt: order.placedAt + 365 * DAY,
    status: "none",
    reason: order.customerLocale ? "preparing_draft" : "customer_language_unavailable",
    attention: false,
    wasOverdue: false,
    evaluatedMode: config.notificationMode === "live" ? "live" : "simulation",
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  });
  if (order.customerLocale) {
    await ctx.scheduler.runAfter(0, internal.deliveryNotificationProcessing.prepareTracking, {
      id,
    });
    await ctx.scheduler.runAfter(120_000, internal.trackingNotices.expireDraft, { id });
  }
}

export async function inspectTrackingNotice(
  ctx: MutationCtx | QueryCtx,
  notice: Doc<"delayNotices">,
) {
  if (
    !notice.shipmentId ||
    !notice.trackingScenario ||
    !notice.trackingEventAt ||
    notice.trackingEventAt <= Date.now() - DAY ||
    notice.expiresAt <= Date.now() ||
    notice.cancelledBy
  )
    return null;
  const [shipment, order, shop, settings, route] = await Promise.all([
    ctx.db.get(notice.shipmentId),
    ctx.db.get(notice.orderId),
    ctx.db.get(notice.shopId),
    ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", notice.shopId))
      .unique(),
    ctx.db
      .query("inboundEmailRoutes")
      .withIndex("by_shopId_and_status", (q) =>
        q.eq("shopId", notice.shopId).eq("status", "active"),
      )
      .first(),
  ]);
  if (
    !shipment?.active ||
    shipment.error ||
    shipment.orderId !== order?._id ||
    trackingScenarioFor(shipment.status) !== notice.trackingScenario ||
    !order ||
    order.shopId !== notice.shopId ||
    order.cancelled ||
    order.financialStatus === "REFUNDED" ||
    !order.customerLocale ||
    !order.email ||
    !validMailbox(order.email) ||
    !shop ||
    shop.status === "disabled" ||
    !route ||
    order.email === route.address ||
    order.email === shop.supportEmail?.toLowerCase() ||
    /(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)(?:[+._-][^@]*)?@/i.test(order.email)
  )
    return null;
  const connection = await ctx.db.get(order.connectionId);
  const from = verifiedShopSender(shop);
  const config = settings?.savProcedures?.find((item) => item.id === notice.trackingScenario);
  if (
    connection?.status !== "active" ||
    connection.generation !== order.generation ||
    order.generation !== shipment.generation ||
    !from ||
    !config?.enabled ||
    !config.notificationMode ||
    config.notificationMode === "off" ||
    (config.notificationActivatedAt ?? Infinity) > notice.trackingEventAt
  )
    return null;
  const procedure = effectiveSavProcedures([config]).find(
    (item) => item.id === notice.trackingScenario,
  );
  const template = procedure?.steps[0]?.template;
  if (!template) return null;
  const voice = settings?.savProfile?.voice ?? defaultSavProfile.voice;
  const signature = supportSignature(shop);
  const statusUrl =
    shipmentTrackingUrl(connection.domain, shipment.number) ?? carrierTrackingUrl(shipment.number);
  const contextKey = JSON.stringify([
    order.name,
    order.email,
    order.customerLocale,
    order.generation,
    route._id,
    from,
    signature,
    config.notificationMode,
    voice,
    template,
    statusUrl ?? null,
    shipment.number,
  ]);
  return {
    contextKey,
    order,
    route,
    from,
    signature,
    trackingNumber: shipment.number,
    statusUrl,
    mode: config.notificationMode,
    prompt: JSON.stringify({
      locale: order.customerLocale,
      shopName: shop.name,
      orderName: order.name,
      scenario: notice.trackingScenario,
      trackingNumber: "{{TRACKING_NUMBER}}",
      statusUrl: statusUrl ? "{{ORDER_STATUS_URL}}" : null,
      template,
      voice,
    }),
  };
}

export async function saveTrackingNoticeDraft(
  ctx: MutationCtx,
  row: Doc<"delayNotices">,
  info: NonNullable<Awaited<ReturnType<typeof inspectTrackingNotice>>>,
  mail: { subject: string; text: string },
) {
  const subject = mail.subject.replace(/[\r\n]/g, " ").trim();
  const draft = mail.text
    .replaceAll("{{TRACKING_NUMBER}}", info.trackingNumber)
    .replaceAll("{{ORDER_STATUS_URL}}", info.statusUrl ?? "");
  const text = signSupportReply(
    info.statusUrl && draft.trim() && !draft.includes(info.statusUrl)
      ? `${draft.trimEnd()}\n\n${info.statusUrl}`
      : draft,
    info.signature,
  );
  if (
    !subject ||
    !text ||
    !info.order.email ||
    subject.length > 160 ||
    text.length > 4500 ||
    containsPrivateOrderLink(subject) ||
    containsPrivateOrderLink(text)
  )
    return false;
  const replyToken = crypto.randomUUID();
  const conversationId = await ctx.db.insert("supportConversations", {
    organizationId: info.route.organizationId,
    shopId: row.shopId,
    routeId: info.route._id,
    customerEmail: info.order.email,
    orderGid: row.orderGid,
    subject,
    status: "pending",
    lastMessageAt: Date.now(),
    autoReplyReservedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await ctx.db.patch(row._id, {
    replyToken,
    routeId: info.route._id,
    conversationId,
    contextKey: info.contextKey,
    reason: "approval_required",
    updatedAt: Date.now(),
    payload: {
      from: info.from,
      to: [info.order.email],
      reply_to: replyAlias(info.route, "delay", replyToken),
      subject,
      text,
      headers: {
        "Auto-Submitted": "auto-generated",
        "X-Auto-Response-Suppress": "All",
        "X-HandleFast-Auto-Reply": "1",
      },
    },
  });
  if (info.mode === "live" && env.REQUIRE_EMAIL_APPROVAL !== "true") await queue(ctx, row);
  return true;
}

async function queue(ctx: MutationCtx, row: Doc<"delayNotices">, approvedBy?: Id<"profiles">) {
  await ctx.db.patch(row._id, {
    status: "queued",
    reason: "eligible",
    approvedBy,
    sendDeadline: Math.min(
      row.expiresAt,
      (row.trackingEventAt ?? 0) + DAY,
      Date.now() + NOTICE_WINDOW,
    ),
    nextAttemptAt: Date.now(),
    updatedAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.deliveryNotificationProcessing.send, { id: row._id });
}

export async function approveTrackingNotice(
  ctx: MutationCtx,
  row: Doc<"delayNotices">,
  profileId: Id<"profiles">,
  to: string,
  text: string,
) {
  const info = await inspectTrackingNotice(ctx, row);
  if (
    !info ||
    info.contextKey !== row.contextKey ||
    row.status !== "none" ||
    row.reason !== "approval_required" ||
    !row.payload ||
    row.payload.to[0] !== to ||
    row.payload.text !== text
  )
    throw new ConvexError("NotificationChanged");
  await queue(ctx, row, profileId);
}
