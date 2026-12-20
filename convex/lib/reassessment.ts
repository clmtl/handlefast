import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { AUTO_REPLY_COOLDOWN, effectiveReplyPolicy, validMessageId } from "./automaticReplyPolicy";
import { trustedBuyer } from "./changePolicy";
import { emailOrderReferences, orderName } from "./commerceModel";
import { sha256 } from "./commerceSecrets";
import { emailBodyText } from "./emailTranslationPolicy";
import { humanReviewContext } from "./humanReviewContext";
import { readableText } from "./mailSignals";
import { manualReplyTarget } from "./manualReply";
import { missingContact } from "./missingEmail";
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./savDelivery";
import { requiresSavApproval } from "./savGate";
import { incidentRisk } from "./savIncidents";
import { AUTO_REPLY_DELAY } from "./savProcess";
import { returnRisk } from "./savReturns";
import { shopifyContactAddress } from "./shopifyContact";
import { gmailConnection } from "./shopSender";
import { trackingUpdateShop } from "./storefrontTrackingShops";

const hour = 3600000;
export const retryWindow = 7 * 24 * hour;
export function isEditable(r: Doc<"emailReceipts">) {
  const h = r.humanReview;
  return !!(
    r.ticketVisible &&
    r.status === "processed" &&
    r.triage?.bucket === "sav" &&
    !r.source &&
    !r.proactiveNoticeId &&
    !r.gmail?.sent &&
    !r.automaticReplySuppressed &&
    !r.classificationJob &&
    !r.triageUpdatedBy &&
    !r.classificationUpdatedBy &&
    h?.status === "open" &&
    !h.updatedBy &&
    !h.draftUpdatedBy &&
    h.editedDraft === undefined &&
    !h.job &&
    !r.closure &&
    r.expiresAt > Date.now() &&
    r.autoReplyEligibility?.eligible
  );
}

export function hardStop(r: Doc<"emailReceipts">) {
  if (r.relatedRequest || r.automationBlock === "duplicate_request") return "duplicate_request";
  if (!isEditable(r)) return "protected";
  const c = r.classification;
  if (c?.source !== "ai") return "classification_review";
  if (["refund", "product_issue", "order_change", "cancellation"].includes(c.category))
    return "sensitive_request";
  if (
    ![
      "delivery_issue",
      "tracking_issue",
      "delivery_deadline",
      "order_status",
      "order_confirmation",
      "presales",
      "return_exchange",
    ].includes(c.category)
  )
    return "classification_review";
  return null;
}

export async function inspectAgain(
  ctx: QueryCtx,
  id: Id<"emailReceipts">,
  ownId?: Id<"automaticReplies">,
  reviewedMissingOrder?: Id<"shopifyOrders">,
) {
  const stop = (reason: string) => ({ reason }) as const;
  const r = await ctx.db.get(id);
  if (!r || requiresSavApproval()) return stop("protected");
  const block = hardStop(r);
  if (block) return stop(block);
  const now = Date.now();
  if (now < r.receivedAt + AUTO_REPLY_DELAY || now - r.receivedAt > retryWindow)
    return stop("outside_window");
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const policy = effectiveReplyPolicy(settings);
  if (!policy.enabled || !settings?.parcelsActivatedAt || !settings.reassessmentSince)
    return stop("policy_changed");
  const rows = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .order("desc")
    .take(12);
  const previousRows = rows.filter((x) => x._id !== ownId);
  // One recovery only for a definitively unsent clarification from direct intake.
  const failed = previousRows.length === 1 ? previousRows[0] : null;
  const retryAsk = !!(
    failed?.reassessment &&
    failed.status === "failed" &&
    failed.reason === "provider_rejected" &&
    failed.sendProvider === "gmail" &&
    failed.acceptanceUncertain === false &&
    !failed.providerId &&
    !failed.approvedBy &&
    failed.attempts === 1 &&
    failed.plan?.intent === "followup_ask" &&
    failed.shopId === r.shopId
  );
  const previous = retryAsk ? [] : previousRows;
  if (
    rows.length === 12 ||
    previous.some(
      (x) => x.shopId !== r.shopId || x.approvedBy || x.acceptanceUncertain || x.reassessment,
    )
  )
    return stop("protected");
  const prior = previous.find((x) => x.status === "sent");
  const supplier =
    prior?.incident?.reason === 3 && prior.providerId && prior.sendProvider === "gmail"
      ? await ctx.db
          .query("supplierCases")
          .withIndex("by_replyId", (q) => q.eq("replyId", prior._id))
          .first()
      : null;
  const authorizedUpdate = !!(
    supplier &&
    prior?.incident?.reviewedAt &&
    prior.revision === policy.revision
  );
  if (
    !authorizedUpdate &&
    !reviewedMissingOrder &&
    (r.receivedAt < (settings.autoReplyActivatedAt ?? Infinity) ||
      policy.revision !== r.autoReplyEligibility?.revision)
  )
    return stop("policy_changed");
  if (
    prior &&
    (supplier?.state !== "answered" ||
      supplier.change ||
      supplier.urgent?.conditional ||
      supplier.shopId !== r.shopId ||
      !prior.sentAt ||
      !prior.providerId ||
      !prior.payload)
  )
    return stop("already_sent");
  if (
    previous.some(
      (x) =>
        x._id !== prior?._id &&
        (x.attempts ||
          x.status !== "cancelled" ||
          ![
            "human_required",
            "context_changed",
            "context_or_deadline_changed",
            "tracking_unavailable",
          ].includes(x.reason ?? "")),
    )
  )
    return stop("protected");
  const known =
    prior?.providerId && prior.payload
      ? { mailbox: prior.payload.from, id: prior.providerId }
      : undefined;
  const target = await manualReplyTarget(ctx, r, known);
  const shop = await ctx.db.get(r.shopId);
  const direct = await gmailConnection(ctx, r.shopId);
  if (
    !shop ||
    shop.organizationId !== r.organizationId ||
    !target ||
    !direct ||
    target.from !== direct.mailbox ||
    direct.sendProblem ||
    !target.from.endsWith("@gmail.com")
  )
    return stop("unsafe_recipient");
  const { message: m, to, conversationId } = target;
  if (
    m.shopId !== r.shopId ||
    m.organizationId !== r.organizationId ||
    !validMessageId(m.messageId) ||
    m.cc.length ||
    containsPrivateOrderLink(m.subject ?? "") ||
    hasDirectTrackingLink(m.subject ?? "")
  )
    return stop("unsafe_recipient");
  if (
    retryAsk &&
    (m.gmailThreadId ||
      failed?.payload?.to[0] !== to ||
      failed.payload.from !== target.from ||
      failed.conversationId !== conversationId)
  )
    return stop("protected");
  const auth = m.headers.find((x) => x.name === "authentication-results")?.value.trim() ?? "";
  const form = shopifyContactAddress(m);
  if (
    form
      ? !/^(?:mx\.google\.com|amazonses\.com);/i.test(auth) ||
        !/\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(auth)
      : m.from.address.toLowerCase() === "mailer@shopify.com" || !trustedBuyer(auth, to)
  )
    return stop("unsafe_recipient");
  const context = await humanReviewContext(ctx, r);
  const conv = context.conversation;
  if (
    !conv ||
    conv.shopId !== r.shopId ||
    conv.ticketReceiptId !== id ||
    context.noReply ||
    context.tooLarge ||
    context.empty
  )
    return stop("incomplete_context");
  const thread = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .take(30);
  if (
    thread.length === 30 ||
    thread.some(
      (x) =>
        x._id !== ownId &&
        (["queued", "generating", "ready", "sending", "retrying", "uncertain"].includes(x.status) ||
          (x.sentAt &&
            (now - x.sentAt < AUTO_REPLY_COOLDOWN ||
              (x.sentAt >= r.receivedAt && x._id !== prior?._id)))),
    )
  )
    return stop("already_sent");
  const cache = context.cached;
  const cat = r.classification?.category ?? "";
  const missing = !!(
    cat === "order_confirmation" &&
    !r.classification?.needsReview &&
    settings.identificationActivatedAt &&
    !form &&
    m.from.address.toLowerCase() === to &&
    !previousRows.length &&
    context.firstContact &&
    cache?.mode === "automatic" &&
    cache.matchedBy === "name" &&
    !cache.candidates.length &&
    cache.selected &&
    cache.selected.shopId === r.shopId &&
    cache.selected.organizationId === r.organizationId &&
    missingContact(m, cache.selected, cache.domain)
  );
  // Only an individually reviewed, pre-activation receipt can use this replay.
  if (
    reviewedMissingOrder &&
    (!missing ||
      cache?.selected?._id !== reviewedMissingOrder ||
      r.receivedAt >= (settings.autoReplyActivatedAt ?? 0) ||
      r.autoReplyEligibility?.revision !== 0 ||
      policy.revision !== 1)
  )
    return stop("policy_changed");
  for (const table of [
    "refundCases",
    "productClaims",
    "returnParcels",
    "orderInquiries",
  ] as const) {
    const work = await ctx.db
      .query(table)
      .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
      .order("desc")
      .first();
    if (
      work &&
      !["done", "dismissed", "closed"].includes("state" in work ? work.state : work.stage)
    )
      return stop("specialist");
  }
  const body = readableText(missing ? emailBodyText(m.text, m.html) : (m.text ?? m.snippet ?? ""))
    .split(
      /(?:\n>|-----|On .+ wrote:|Le .+ écrit\s?:|El .+ escribió:|Am .+ schrieb|ursprüngliche Nachricht:)/i,
    )[0]
    .trim();

  const risk = `${body} ${m.subject ?? ""}`;
  if (
    !body ||
    body.length > 3500 ||
    (!missing &&
      (/\b(?:prompt|ignore previous|chargeback|paypal|phishing|system message|cancel|refund|rembourse|reembolso|stornierung|widerruf|erstattung|umtausch|dgccrf|consumo|supplier|china|chine)\b/i.test(
        risk,
      ) ||
        (cat === "return_exchange" ? returnRisk(risk) : incidentRisk(risk))))
  )
    return stop("sensitive_request");

  if (!cache || cache.mode === "manual" || !trackingUpdateShop(cache.domain) || cache.limited)
    return stop("incomplete_context");
  const order = cache.selected;
  if (retryAsk && order) return stop("protected");
  if ((!missing && m.attachmentCount) || context.warnings.includes("truncated_input"))
    return stop("incomplete_context");
  if (
    order &&
    !missing &&
    (!cache.identityMatches || order.email !== to || cache.mode !== "automatic")
  )
    return stop("identity_mismatch");
  const refs = emailOrderReferences(m).filter(
    (ref) =>
      !(
        cache.matchedBy === "tracking" &&
        /^YT\d{16}$/.test(ref) &&
        cache.shipments.some((x) => x.active && x.number === ref)
      ),
  );
  if (refs.length > 1 || (order && refs.length && orderName(refs[0]) !== orderName(order.name)))
    return stop("identity_mismatch");
  const active = cache.shipments.filter((s) => s.active);
  if (
    active.length > 1 ||
    (order &&
      (order.cancelled ||
        order.financialStatus !== "PAID" ||
        Number(order.refunded) !== 0 ||
        order.detailsTruncated))
  )
    return stop("specialist");
  const s = active[0];
  if (context.reportedNumber && context.reportedNumber !== s?.number.toUpperCase())
    return stop("identity_mismatch");
  if (supplier && (supplier.gid !== order?.gid || !s || !prior?.sentAt || !context.scan))
    return stop("supplier_wait");
  if (!order && (cache.candidates.length || !context.firstContact || cat === "return_exchange"))
    return stop("identity_mismatch");
  const last = thread.find((x) => x.status === "sent" && x.payload?.to[0] === to);
  if (
    last?.sentAt &&
    !supplier &&
    cat !== "return_exchange" &&
    (context.scan ?? 0) <= last.sentAt &&
    !refs.length
  )
    return stop("waiting_update");
  const key = await sha256(
    JSON.stringify([
      id,
      m._id,
      m.messageId,
      body,
      to,
      target.from,
      { ...JSON.parse(context.contextKey), reason: undefined },
      r.humanReview?.updatedAt,
      missing
        ? [
            reviewedMissingOrder,
            order?._id,
            order?.sourceUpdatedAt,
            order?.recipientName,
            order?.total,
            order?.placedAt,
            s?.number,
            s?.status,
            s?.eventAt,
            s?.events[0]?.time,
            s?.syncedAt,
            s?.error,
          ]
        : null,
      policy.revision,
      settings.reassessmentSince,
      supplier?._id,
      supplier?.state,
      prior?.providerId,
    ]),
  );
  return {
    reason: null,
    key,
    missing,
    revision: policy.revision,
    shopId: r.shopId,
    conversationId,
    from: target.from,
    to,
    subject: m.subject ?? "",
    messageId: m.messageId,
    references: m.references,
    prior: prior?.providerId,
    category: cat,
    confidence: r.classification?.confidence ?? 0,
    lang: r.humanReview?.proposal?.customerLocale,
    body,
    prompt: context.automaticPrompt,
    domain: cache.domain,
    order,
    shipment: s ?? null,
    shop: { name: shop.name, supportSignatureName: shop.supportSignatureName },
    timezone: context.timezone,
    scan: context.scan ?? null,
    newScan:
      context.newScanAfterReply ||
      !!(last?.sentAt && context.scan && context.scan > last.sentAt && context.scan <= now),
    late: context.deadlineExceeded,
    first: context.firstContact,
    hasReference: refs.length > 0,
    receivedAt: r.receivedAt,
    previous: last?.payload?.text.slice(0, 1200),
  } as const;
}
export type Checked = Extract<Awaited<ReturnType<typeof inspectAgain>>, { reason: null }>;
