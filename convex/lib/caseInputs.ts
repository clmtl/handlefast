import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { pastCase, ticket } from "./caseDesk";
import { inspectCase } from "./caseReply";
import { type Facts, quotedSurvey } from "./casePlan";
import { emailOrderReferences, orderName } from "./commerceModel";
import { riskHistory } from "./closurePolicy";
import { sha256 } from "./commerceSecrets";
import { deliveryDeadline } from "./deliveryPolicy";
import { savLanguage } from "./savCopy";
import { lastMovement } from "./savIncidents";
import { reportedTrackingNumber } from "./savDelivery";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";
import { AUTO_REPLY_DELAY } from "./savProcess";
import { effectiveReplyPolicy } from "./automaticReplyPolicy";
import { requiresSavApproval } from "./savGate";

function carrierDetail(description: string) {
  if (/^Your package has been back to the sort/i.test(description)) return "backToSort";
  if (/^The shipment is being returned/i.test(description)) return "returning";
  if (/^Change tracking number and relabel/i.test(description)) return "relabel";
  if (/^Delivery failed, type: Incorrect contact/i.test(description)) return "contact";
  if (/^Delivered to local carrier/i.test(description)) return "local";
  if (/^Arrived at sort facility/i.test(description)) return "sorting";
  if (/^International flight has arrived/i.test(description)) return "flight";
  return "";
}
export async function caseInputs(ctx: QueryCtx, id: Id<"emailReceipts">, historical: boolean) {
  const sent = historical
    ? (
        await ctx.db
          .query("automaticReplies")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
          .take(10)
      ).find((x) => x.status === "sent" && x.reassessment?.caseKey)
    : undefined;
  const t = historical ? (sent ? await pastCase(ctx, sent) : null) : await ticket(ctx, id);
  if (!t?.cache || !t.email || !t.r.classification || requiresSavApproval()) return null;
  const { r, c, m, cache, order: o } = t;
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const shop = trackingUpdateShop(cache.domain);
  const at = sent?.createdAt ?? Date.now();
  if (
    !shop ||
    !s?.caseActionsAt ||
    !effectiveReplyPolicy(s).enabled ||
    at < r.receivedAt + AUTO_REPLY_DELAY ||
    (!historical &&
      (!s.caseFollowupsAt ||
        (r.receivedAt < s.caseFollowupsAt &&
          !(s.backlogAt && r.recovery && !r.recovery.reviewed && r.recovery.at >= s.backlogAt)))) ||
    m.cc.length ||
    m.replyTo.some((a) => a.address.toLowerCase() !== t.email) ||
    r.classification?.source !== "ai" ||
    cache.mode === "manual" ||
    cache.limited ||
    s.stockNotices?.some((x) => x.order === cache.selected?._id)
  )
    return null;
  const origin = historical ? null : await inspectCase(ctx, id);
  if (!historical && !origin) return null;
  const category = r.classification.category;
  if (
    ![
      "delivery_issue",
      "tracking_issue",
      "delivery_deadline",
      "order_status",
      "order_change",
      "order_confirmation",
      "other",
      "return_exchange",
      "refund",
      "cancellation",
      "product_question",
      "product_issue",
    ].includes(category)
  )
    return null;
  const body = (m.text ?? "")
    .split(
      /\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----|-- Original|Gesendet mit)/i,
    )[0]
    .trim();
  if (!body || body.length > 4000 || riskHistory(body + " " + (m.subject ?? ""))) return null;
  const previous = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
    .order("desc")
    .take(25);
  if (previous.length === 25) return null;
  const before = previous.filter(
    (x) =>
      x.createdAt < at && x._id !== sent?._id && x.status === "sent" && x.sentAt && x.sentAt < at,
  );
  if (
    before.some(
      (x) =>
        x.sentAt! >= r.receivedAt ||
        !x.providerId ||
        !x.payload?.text ||
        x.payload.to[0] !== t.email ||
        x.returnStep ||
        x.refund ||
        x.claim ||
        (x.change && x.change.kind !== "addressDetails") ||
        x.acceptanceUncertain,
    )
  )
    return null;
  const prior = before.map((x) => x.payload?.text ?? "").filter(Boolean);
  if (
    prior.some(
      (p) =>
        riskHistory(p) ||
        /\d\s*%|refunded|remboursé|reembolsado|erstattet|réexpédié|replacement approved/i.test(p),
    )
  )
    return null;
  const shipments = cache.shipments.filter((x) => x.active);
  const p = shipments.length === 1 ? shipments[0] : null;
  const watch = o
    ? await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", o._id).lte("started", at))
        .order("desc")
        .first()
    : null;
  if (
    watch?.uncertain ||
    watch?.reserved ||
    watch?.decision ||
    watch?.supplierHuman ||
    watch?.evidence === "uncertain"
  )
    return null;
  const reported = reportedTrackingNumber(m);
  // eventAt can be the time the tracking feed was refreshed. Only use
  // a dated carrier scan that existed by the cutoff for the reply.
  const scan = lastMovement(p ?? undefined);
  const verified = !!(
    o &&
    o.financialStatus === "PAID" &&
    !Number(o.refunded) &&
    !o.cancelled &&
    !o.detailsTruncated &&
    o.sourceUpdatedAt <= at &&
    cache.lastSuccessfulSync &&
    at - cache.lastSuccessfulSync < 86400000 &&
    p &&
    p.orderId === o._id &&
    p.connectionId === o.connectionId &&
    p.shopId === r.shopId &&
    p.generation === o.generation &&
    p.syncedAt &&
    (p.status === "Delivered" || at - p.syncedAt < 12 * 3600000) &&
    !p.error &&
    scan &&
    scan <= at &&
    scan >= o.placedAt &&
    (!p.milestones?.delivered || p.status === "Delivered") &&
    (!reported || reported === p.number.toUpperCase())
  );
  if (o && !verified && !["product_question"].includes(category)) return null;
  // Pending financial, return and active specialist jobs own the next
  // communication. A paused identification or photo review can receive
  // a factual clarification without settling the underlying claim.
  let pendingReview = false;
  for (const name of ["refundCases", "productClaims", "returnParcels", "orderInquiries"] as const) {
    const jobs = await ctx.db
      .query(name)
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(5);
    if (jobs.length >= 5) return null;
    for (const job of jobs) {
      if (job._creationTime > at) continue;
      const stage = "state" in job ? job.state : job.stage;
      if (["closed", "done", "dismissed"].includes(stage)) continue;
      if (stage !== "review" || ("nextCheck" in job && job.nextCheck)) return null;
      if (
        !(name === "orderInquiries" && ["order_confirmation", "order_status"].includes(category)) &&
        !(name === "productClaims" && category === "product_issue")
      )
        return null;
      pendingReview = true;
    }
  }
  if (o) {
    const offers = await ctx.db
      .query("automaticReplies")
      .withIndex("by_returnStep_orderId", (q) => q.eq("returnStep.orderId", o._id))
      .take(8);
    if (
      offers.length >= 8 ||
      offers.some((x) => x.createdAt <= at && (x.status !== "cancelled" || x.attempts))
    )
      return null;
  }
  const calendar = await ctx.db
    .query("deliveryPolicies")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const language =
    origin?.lang ??
    savLanguage(r.humanReview?.proposal?.customerLocale ?? cache.selected?.customerLocale) ??
    shop.locale;
  const facts: Facts = {
    language,
    category,
    body,
    files: m.attachmentCount,
    verified,
    identified: !!(
      verified &&
      o &&
      before[0]?.plan?.intent === "auto_case_confirmation" &&
      before[0]?.reassessment?.caseKey &&
      before[0].sendProvider === "gmail" &&
      before[0].revision === effectiveReplyPolicy(s).revision &&
      before[0].sentAt &&
      r.receivedAt - before[0].sentAt < 72 * 3600000 &&
      emailOrderReferences({ text: body }).length === 1 &&
      emailOrderReferences({ text: body })[0] === orderName(o.name) &&
      !watch &&
      !m.attachmentCount &&
      !cache.unmatchedReference
    ),
    survey: verified && !!o && quotedSurvey(m.text ?? "", o.name),
    status: verified ? p!.status : "",
    event: verified ? scan! : 0,
    progress:
      verified &&
      !!scan &&
      before.length > 0 &&
      scan > r.receivedAt &&
      before.every((x) => !!x.sentAt && scan > x.sentAt),
    detail: verified && p?.events[0]?.time === scan ? carrierDetail(p.events[0].description) : "",
    at,
    url: verified ? (shipmentTrackingUrl(cache.domain, p!.number) ?? "") : "",
    late:
      !!o &&
      at >
        deliveryDeadline(o.placedAt, {
          calendar: "business",
          maxDays: 15,
          holidays: calendar?.holidays ?? [],
          timezone: calendar?.timezone ?? "Europe/Paris",
        }),
    investigation: !!watch?.nextCheck && !watch.escalated && at - watch.started < 72 * 3600000,
    outstanding: !!watch || pendingReview,
    prior,
  };
  const images = ["product_question", "product_issue"].includes(category) && m.attachmentCount > 0;
  if (images && (!r.rawStorageId || m.attachmentCount > 3)) return null;
  if (origin?.offerExists) return null;
  const { at: _, ...stable } = facts;
  const key = origin ? await sha256(JSON.stringify([origin.key, stable, r.rawStorageId])) : null;
  return { facts, raw: images ? r.rawStorageId : undefined, key, caseKey: origin?.key ?? null };
}
