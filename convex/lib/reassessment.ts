import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { AUTO_REPLY_COOLDOWN, effectiveReplyPolicy, validMessageId } from "./automaticReplyPolicy";
import { trustedBuyer } from "./changePolicy";
import { emailOrderReferences, orderName } from "./commerceModel";
import { sha256 } from "./commerceSecrets";
import { deliveryDeadline } from "./deliveryPolicy";
import { emailBodyText } from "./emailTranslationPolicy";
import { humanReviewContext } from "./humanReviewContext";
import { readableText, signatureOnly } from "./mailSignals";
import { manualReplyTarget } from "./manualReply";
import { missingContact } from "./missingEmail";
import { ambiguousCancellation, openQuestion } from "./savClarifications";
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./savDelivery";
import { requiresSavApproval } from "./savGate";
import { incidentRisk, lastMovement } from "./savIncidents";
import { AUTO_REPLY_DELAY } from "./savProcess";
import { returnRisk } from "./savReturns";
import { shopifyContactAddress } from "./shopifyContact";
import { gmailConnection } from "./shopSender";
import { trackingUpdateShop } from "./storefrontTrackingShops";
import { transitCandidate } from "./transitUpdate";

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
  if (["product_issue", "order_change"].includes(c.category)) return "sensitive_request";
  if (
    ![
      "refund",
      "cancellation",
      "delivery_issue",
      "tracking_issue",
      "delivery_deadline",
      "order_status",
      "order_confirmation",
      "presales",
      "other",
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
  if (now < r.receivedAt + AUTO_REPLY_DELAY || now - r.receivedAt > 14 * 24 * hour)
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
    prior?.incident?.reason &&
    [3, 7, 8].includes(prior.incident.reason) &&
    prior.providerId &&
    prior.sendProvider === "gmail"
      ? await ctx.db
          .query("supplierCases")
          .withIndex("by_replyId", (q) => q.eq("replyId", prior._id))
          .first()
      : null;
  if (
    now - r.receivedAt > retryWindow &&
    (!supplier?.openedAt || now - supplier.openedAt > 14 * 24 * hour)
  )
    return stop("outside_window");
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
    (!supplier?.ticketId ||
      !["answered", "closed", "open", "reminded"].includes(supplier.state) ||
      supplier.reason !== prior.incident?.reason ||
      supplier.input.gid !== prior.incident?.input.gid ||
      supplier.input.shopId !== r.shopId ||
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
  const body = readableText(missing ? emailBodyText(m.text, m.html) : (m.text ?? m.snippet ?? ""))
    .split(
      /(?:\n>|-----|On .+ wrote:|Le .+ écrit\s?:|El .+ escribió:|Am .+ schrieb|ursprüngliche Nachricht:)/i,
    )[0]
    .trim();

  const risk = `${body} ${m.subject ?? ""}`;
  // Mixed-script purchase spam can fool the intent classifier into asking for order data.
  if (
    cat === "presales" &&
    /\p{Script=Latin}/u.test(body) &&
    /\p{Script=Cyrillic}/u.test(body) &&
    /\p{Script=Greek}/u.test(body)
  )
    return stop("classification_review");
  const canClarify =
    !prior &&
    !previous.length &&
    !missing &&
    context.firstContact &&
    !thread.some((x) => x.status === "sent") &&
    !m.attachmentCount &&
    m.gmailThreadId &&
    !context.warnings.includes("truncated_input") &&
    r.automationBlock !== "human_takeover" &&
    (r.classification?.confidence ?? 0) >= 0.95 &&
    !emailOrderReferences(m).length;
  const question =
    cat === "other" &&
    canClarify &&
    form === to &&
    m.text &&
    openQuestion(readableText(m.text), to);
  // A short, previously misclassified follow-up can be checked again.
  // Never infer an order from free text or send a status on an unverified match.
  const trackingFollowup =
    cat === "other" &&
    !question &&
    !form &&
    !prior &&
    !!m.gmailThreadId &&
    !!m.inReplyTo &&
    !m.attachmentCount &&
    r.humanReview?.proposal?.recommendation?.action === "reply" &&
    !r.humanReview.requiresTeamAction &&
    (r.classification?.confidence ?? 0) >= 0.75 &&
    !context.deadlineExceeded &&
    !context.reportedNumber &&
    body.length < 600 &&
    !/[#@]|https?:|\d{8}|[?？]/i.test(body) &&
    /en transit|in transit|en tránsito|unterwegs/i.test(body) &&
    cache?.selected?.email === to &&
    cache.identityMatches &&
    cache.shipments.filter((x) => x.active).length === 1 &&
    cache.shipments.some((x) => x.active && x.status === "InTransit");
  if (cat === "other" && !question && !trackingFollowup) return stop("classification_review");
  const cancelNumber =
    cat === "cancellation" &&
    canClarify &&
    !form &&
    !cache?.selected &&
    !cache?.unmatchedReference &&
    (cache?.candidates.length ?? 0) > 1 &&
    ambiguousCancellation(m.subject ?? "", readableText(emailBodyText(m.text, m.html)));
  const clarification = question
    ? ("question" as const)
    : cancelNumber
      ? ("cancel_number" as const)
      : null;
  const financial = cat === "refund" || cat === "cancellation";
  if (
    financial &&
    thread.some(
      (x) =>
        x.status === "sent" &&
        (x.plan?.intent === "followup_transit_request" ||
          x.plan?.intent === "followup_pickup_inquiry" ||
          x.change?.kind === "shippedCancel"),
    )
  )
    return stop("specialist");
  const transit = !!(
    !prior &&
    !missing &&
    !retryAsk &&
    !clarification &&
    !form &&
    m.text &&
    r.automationBlock !== "human_takeover" &&
    (r.classification?.confidence ?? 0) >= 0.8 &&
    !(
      cat === "delivery_issue" && cache?.shipments.some((x) => x.active && x.status === "Delivered")
    ) &&
    transitCandidate(cat, body, m.subject ?? "", !!context.deadlineExceeded)
  );
  if (financial && !transit && !cancelNumber) return stop("sensitive_request");
  let reviewKey: unknown;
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
      transit &&
      work &&
      table === "refundCases" &&
      "kind" in work &&
      "state" in work &&
      "eligible" in work &&
      "revision" in work &&
      work.state === "review" &&
      work.kind === "manual" &&
      work.receiptId === id &&
      work.shopId === r.shopId &&
      work.orderId &&
      work.orderId === cache?.selected?._id &&
      work.generation === cache.selected.generation &&
      !work.approvedBy &&
      !work.parent &&
      !work.replyId &&
      !work.parcelJob &&
      !work.token &&
      !work.nextCheck &&
      !work.cents &&
      !work.offer &&
      !work.supplierConfirmed
    ) {
      reviewKey = [work._id, work.updatedAt];
      continue;
    }
    if (
      work &&
      !["done", "dismissed", "closed"].includes("state" in work ? work.state : work.stage)
    )
      return stop("specialist");
  }
  if (
    !body ||
    body.length > 3500 ||
    (!missing &&
      !clarification &&
      !transit &&
      (/\b(?:prompt|ignore previous|chargeback|paypal|phishing|system message|cancel|refund|rembourse|reembolso|stornierung|widerruf|erstattung|umtausch|dgccrf|consumo|supplier|china|chine)\b/i.test(
        risk,
      ) ||
        (cat === "return_exchange" ? returnRisk(risk) : incidentRisk(risk))))
  )
    return stop("sensitive_request");

  if (
    settings.caseActionsAt &&
    settings.stockNotices?.some((x) => x.order === cache?.selected?._id)
  )
    return stop("specialist");
  if (!cache || cache.mode === "manual" || !trackingUpdateShop(cache.domain) || cache.limited)
    return stop("incomplete_context");
  // A checkout confirmation code is not an order number. Use the sole
  // same-email candidate only for a live Shopify check before any disclosure.
  const confirmation =
    transit &&
    !cache.selected &&
    cache.candidates.length === 1 &&
    cache.unmatchedReference &&
    /^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{9}$/.test(cache.unmatchedReference)
      ? cache.unmatchedReference
      : undefined;
  const order = confirmation ? cache.candidates[0] : cache.selected;
  if (
    transit &&
    (!order ||
      order.shopId !== r.shopId ||
      order.organizationId !== r.organizationId ||
      order.placedAt > r.receivedAt ||
      order.email !== to ||
      order.fulfillmentStatus !== "FULFILLED" ||
      (
        await ctx.db
          .query("supportMessages")
          .withIndex("by_conversationId_and_receivedAt", (q) =>
            q.eq("conversationId", conversationId),
          )
          .order("desc")
          .first()
      )?._id !== m._id)
  )
    return stop("identity_mismatch");
  if (retryAsk && order) return stop("protected");
  if (
    (!missing && m.attachmentCount && !(await signatureOnly(ctx, m))) ||
    context.warnings.includes("truncated_input")
  )
    return stop("incomplete_context");
  if (
    order &&
    !missing &&
    !confirmation &&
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
  if (
    refs.length > 1 ||
    (order &&
      refs.length &&
      refs[0] !== confirmation &&
      orderName(refs[0]) !== orderName(order.name))
  )
    return stop("identity_mismatch");
  const shipments =
    confirmation && order
      ? await ctx.db
          .query("orderShipments")
          .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
          .take(100)
      : cache.shipments;
  const active = shipments.filter((s) => s.active);
  if (
    transit &&
    (shipments.length === 100 ||
      active.length !== 1 ||
      active[0].orderId !== order?._id ||
      active[0].shopId !== r.shopId ||
      active[0].generation !== order?.generation ||
      active[0].connectionId !== order?.connectionId)
  )
    return stop("tracking_unavailable");
  const calendar = confirmation
    ? await ctx.db
        .query("deliveryPolicies")
        .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
        .unique()
    : null;
  const late =
    confirmation && order
      ? now >
        deliveryDeadline(order.placedAt, {
          calendar: "business",
          maxDays: 15,
          holidays: calendar?.holidays ?? [],
          timezone: context.timezone,
        })
      : context.deadlineExceeded;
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
  if (
    transit &&
    (m.subject?.match(/\b[A-Z]{2}\d{11,20}\b/gi) ?? []).some(
      (ref) => ref.toUpperCase() !== s?.number.toUpperCase(),
    )
  )
    return stop("identity_mismatch");
  if (context.reportedNumber && context.reportedNumber !== s?.number.toUpperCase())
    return stop("identity_mismatch");
  if (supplier && (supplier.gid !== order?.gid || !s || !prior?.sentAt || !context.scan))
    return stop("supplier_wait");
  if (
    !order &&
    !clarification &&
    (cache.candidates.length || !context.firstContact || cat === "return_exchange")
  )
    return stop("identity_mismatch");
  if (cat === "delivery_issue" && s?.status === "Delivered") {
    const siblings = await ctx.db
      .query("supportConversations")
      .withIndex("by_shopId_and_customerEmail", (q) =>
        q.eq("shopId", r.shopId).eq("customerEmail", to),
      )
      .take(20);
    if (
      siblings.length === 20 ||
      siblings.some((c) => c._id !== conversationId && c.lastMessageAt >= r.receivedAt)
    )
      return stop("newer_message");
  }
  const last = thread.find((x) => x.status === "sent" && x.payload?.to[0] === to);
  if (
    last?.sentAt &&
    !supplier &&
    cat !== "return_exchange" &&
    (context.scan ?? 0) <= last.sentAt &&
    !refs.length
  )
    return stop("waiting_update");
  const follow =
    supplier ??
    (last?.incident &&
    order &&
    !prior &&
    !missing &&
    ["order_status", "delivery_issue", "tracking_issue", "delivery_deadline"].includes(cat)
      ? await ctx.db
          .query("supplierCases")
          .withIndex("by_replyId", (q) => q.eq("replyId", last._id))
          .first()
      : null);
  if (
    follow &&
    (follow.gid !== order?.gid ||
      follow.shopId !== r.shopId ||
      follow.input.domain !== cache.domain ||
      follow.change ||
      follow.urgent?.conditional ||
      !follow.ticketId ||
      ![3, 7, 8].includes(follow.reason) ||
      !["answered", "closed", "open", "reminded"].includes(follow.state) ||
      !last?.sentAt ||
      last.approvedBy ||
      last.sendProvider !== "gmail" ||
      !last.providerId ||
      last.conversationId !== conversationId ||
      last.revision !== policy.revision ||
      last.payload?.from !== target.from ||
      last.payload.to.length !== 1 ||
      last.payload.to[0] !== to)
  )
    return stop("supplier_wait");
  const key = await sha256(
    JSON.stringify([
      id,
      m._id,
      m.messageId,
      body,
      to,
      target.from,
      clarification,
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
      transit || trackingFollowup || s?.status === "Delivered"
        ? [
            confirmation,
            reviewKey,
            order?._id,
            order?.sourceUpdatedAt,
            s?._id,
            s?.number,
            s?.status,
            s?.events[0]?.time,
            s?.syncedAt,
            s?.error,
            s?.milestones?.delivered,
            late,
          ]
        : null,
      policy.revision,
      settings.reassessmentSince,
      follow?._id,
      follow?.state,
      follow?.ticketId,
      follow?.replyId,
      prior?.providerId,
    ]),
  );
  return {
    reason: null,
    clarification,
    key,
    missing,
    transit,
    confirmation,
    reviewingRefund: !!reviewKey,
    revision: policy.revision,
    shopId: r.shopId,
    conversationId,
    from: target.from,
    to,
    subject: m.subject ?? "",
    messageId: m.messageId,
    references: m.references,
    prior: prior?.providerId,
    inquiry: follow?.ticketId
      ? {
          ticket: follow.ticketId,
          sent: last?.sentAt,
          language: last?.plan?.customerLocale,
          originalNumber: last?.incident?.number,
          reason: follow.reason,
          open: follow.state === "open" || follow.state === "reminded",
        }
      : undefined,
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
    scan: (transit ? lastMovement(s) : context.scan) ?? null,
    newScan:
      context.newScanAfterReply ||
      !!(last?.sentAt && context.scan && context.scan > last.sentAt && context.scan <= now),
    late,
    first: context.firstContact,
    hasReference: refs.length > 0,
    labelInquiryEnabled: !!(
      settings.incidentsActivatedAt &&
      r.receivedAt >= settings.incidentsActivatedAt &&
      m.gmailThreadId &&
      !form &&
      !confirmation &&
      !last &&
      refs.length === 1 &&
      context.firstContact &&
      transit &&
      cat === "cancellation" &&
      !reviewKey &&
      !r.automationBlock &&
      (r.classification?.confidence ?? 0) >= 0.95
    ),
    receivedAt: r.receivedAt,
    previous: last?.payload?.text.slice(0, 1200),
  } as const;
}
export type Checked = Extract<Awaited<ReturnType<typeof inspectAgain>>, { reason: null }>;
