import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { pastCase, ticket } from "./caseDesk";
import { inspectCase } from "./caseReply";
import type { Facts } from "./casePlan";
import { riskHistory } from "./closurePolicy";
import { sha256 } from "./commerceSecrets";
import { deliveryDeadline } from "./deliveryPolicy";
import { savLanguage } from "./savCopy";
import { reportedTrackingNumber } from "./savDelivery";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";
import { AUTO_REPLY_DELAY } from "./savProcess";
import { effectiveReplyPolicy } from "./automaticReplyPolicy";
import { requiresSavApproval } from "./savGate";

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
    (!historical && (!s.caseFollowupsAt || r.receivedAt < s.caseFollowupsAt)) ||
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
    p.eventAt &&
    p.eventAt <= at &&
    p.eventAt >= o.placedAt &&
    (!reported || reported === p.number.toUpperCase())
  );
  if (o && !verified && !["product_question"].includes(category)) return null;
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
    status: verified ? p!.status : "",
    event: verified ? p!.eventAt! : 0,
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
    outstanding: !!(watch || origin?.work.length || origin?.offerExists),
    prior,
  };
  const images = ["product_question", "product_issue"].includes(category) && m.attachmentCount > 0;
  if (images && (!r.rawStorageId || m.attachmentCount > 3)) return null;
  if (
    !historical &&
    (origin?.offerExists ||
      (origin?.work.length && category !== "order_confirmation" && category !== "order_status"))
  )
    return null;
  const { at: _, ...stable } = facts;
  const key = origin ? await sha256(JSON.stringify([origin.key, stable, r.rawStorageId])) : null;
  return { facts, raw: images ? r.rawStorageId : undefined, key, caseKey: origin?.key ?? null };
}
