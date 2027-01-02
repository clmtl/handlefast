import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  env,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server";
import { ensureHumanReview } from "./humanReviews";
import { requireShopMembership } from "./lib/authorization";
import {
  AUTO_REPLY_COOLDOWN,
  AUTO_REPLY_LEASE,
  AUTO_REPLY_WINDOW,
  activeAutoReply,
  autoReplyStatus,
  effectiveReplyPolicy,
  emailPayload,
  matchesRule,
  planValidator,
  renderAutomaticReply,
  signSupportReply,
  supportSignature,
  suppressAutoResponse,
  validMailbox,
  validMessageId,
} from "./lib/automaticReplyPolicy";
import {
  type ChangeStep,
  changeChoice,
  changeCopy,
  changeDelay,
  changeMeta,
  changeTarget,
  confirmedCopy,
  isRequest,
  trustedBuyer,
} from "./lib/changePolicy";
import { claimFor, claimSent, claimStop, registerClaim, validClaimSend } from "./lib/claimDesk";
import { running, scheduleClosure, stopClosure, validClosureSend } from "./lib/closureDesk";
import { emailOrderReferences } from "./lib/commerceModel";
import { sha256 } from "./lib/commerceSecrets";
import { deadlineHint, decideDeadline, resolveDeadline, shopDate } from "./lib/deadlinePolicy";
import { deliveryDeadline } from "./lib/deliveryPolicy";
import { currentClassification } from "./lib/emailReceiptValidators";
import { flowInput, flowResult } from "./lib/flowLogistics";
import { gmailTarget, replyTarget, sendClaim } from "./lib/gmailApi";
import { confirmedChinaDispatch, humanReviewContext } from "./lib/humanReviewContext";
import { reviewFallback, storedReviewStatus } from "./lib/humanReviewPolicy";
import {
  inquiryFor,
  inquirySent,
  registerInquiry,
  stopInquiry,
  validInquirySend,
} from "./lib/identificationDesk";
import { replyAlias } from "./lib/inboundEmailRoutes";
import { caseText, incidentStep } from "./lib/incidentModel";
import { readableText } from "./lib/mailSignals";
import { manualReplyTarget } from "./lib/manualReply";
import { address as depotAddress, sentDestination } from "./lib/parcelPolicy";
import {
  instructionsSent,
  currentParcel,
  matches as parcelMatches,
  unpostedChina,
} from "./lib/parcelDesk";
import { productDecision, productStep, sensitiveProduct } from "./lib/productPolicy";
import { inspectAgain } from "./lib/reassessment";
import {
  forReceipt,
  refundSent,
  refundStop,
  registerRefund,
  validRefundSend,
} from "./lib/refundDesk";
import { holdRelated } from "./lib/relatedRequest";
import { savLanguage, serviceSignature } from "./lib/savCopy";
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./lib/savDelivery";
import { requiresSavApproval } from "./lib/savGate";
import {
  decideIncident,
  flowFingerprint,
  incidentPhrases,
  incidentRisk,
  lastMovement,
  reminderDue,
} from "./lib/savIncidents";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";
import { renderReturn } from "./lib/savReturnCopy";
import {
  decideReturn,
  returnQuote,
  returnRisk,
  returnBlocked,
  returnMention,
  reportThreat,
} from "./lib/savReturns";
import { shopifyContactAddress } from "./lib/shopifyContact";
import { normalizeCustomerLocale } from "./lib/shopLanguage";
import { gmailConnection, shopSender } from "./lib/shopSender";
import { trackingUpdateShop } from "./lib/storefrontTrackingShops";
import { repeatedUpdate } from "./lib/supplierMemory";
import {
  aiActor,
  attribute,
  attribution,
  humanActor,
  recordTicketActivity,
  replyActor,
} from "./lib/ticketActivity";
import { knowledge, remember } from "./productKnowledge";
import { markTicketAnswered } from "./savTickets";
import { requestParcel } from "./storefrontTracking";

async function inspect(ctx: MutationCtx, receipt: Doc<"emailReceipts">, revision: number) {
  if (requiresSavApproval()) return { blocked: "approval_required" } as const;
  if (receipt.relatedRequest || receipt.automationBlock === "duplicate_request")
    return { blocked: "duplicate_request" } as const;
  if (
    receipt.source !== undefined ||
    receipt.proactiveNoticeId ||
    receipt.status !== "processed" ||
    receipt.triage?.bucket !== "sav" ||
    receipt.expiresAt <= Date.now()
  )
    return { blocked: "email_unavailable" } as const;
  const shop = await ctx.db.get(receipt.shopId),
    route = await ctx.db.get(receipt.routeId);
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", receipt.shopId))
    .unique();
  const policy = effectiveReplyPolicy(settings);
  if (
    !policy.enabled ||
    receipt.receivedAt < (settings?.autoReplyActivatedAt ?? Infinity) ||
    policy.revision !== revision ||
    !receipt.autoReplyEligibility?.eligible ||
    receipt.autoReplyEligibility.revision !== revision
  )
    return { blocked: "policy_changed" } as const;
  if (
    !shop ||
    shop.status === "disabled" ||
    route?.status !== "active" ||
    route.shopId !== receipt.shopId
  )
    return { blocked: "reception_disabled" } as const;
  const from = await shopSender(ctx, shop);
  if (!env.OPENAI_API_KEY || !from) return { blocked: "provider_unavailable" } as const;
  if (env.REQUIRE_EMAIL_APPROVAL === "true" || env.SAV_GMAIL_PROCESS_VERSION) {
    const gmail = await gmailConnection(ctx, receipt.shopId);
    if (!gmail || gmail.sendProblem || from !== gmail.mailbox || !from.endsWith("@gmail.com"))
      return { blocked: "provider_unavailable" } as const;
  }
  const classification = currentClassification(receipt.classification);
  const incidentsOn = Boolean(
    settings?.incidentsActivatedAt &&
      receipt.receivedAt >= settings.incidentsActivatedAt &&
      env.FLOWPALLET_SAV &&
      from.endsWith("@gmail.com"),
  );
  const deadlinesOn = !!(
    incidentsOn &&
    settings?.changesActivatedAt &&
    settings.deadlinesActivatedAt &&
    receipt.receivedAt >= settings.deadlinesActivatedAt
  );
  const productCandidate = !!(
    deadlinesOn &&
    settings?.productsActivatedAt &&
    receipt.receivedAt >= settings.productsActivatedAt &&
    ["product_question", "presales", "other"].includes(classification?.category ?? "")
  );
  const candidate =
    deadlinesOn &&
    [
      "delivery_deadline",
      "presales",
      "cancellation",
      "order_status",
      "tracking_issue",
      "delivery_issue",
    ].includes(classification?.category ?? "");
  if (receipt.triage.reason === "presales" && !candidate && !productCandidate)
    return { blocked: "email_unavailable" } as const;
  const changeEnabled = !!(
    incidentsOn &&
    settings?.changesActivatedAt &&
    receipt.receivedAt >= settings.changesActivatedAt &&
    (classification?.category === "cancellation" || classification?.category === "order_change")
  );
  const isReturn = classification?.category === "return_exchange";
  if (
    isReturn &&
    (!settings?.returnsActivatedAt ||
      receipt.receivedAt < settings.returnsActivatedAt ||
      !env.SAV_RETURN_CHINA ||
      !from.endsWith("@gmail.com") ||
      !(await gmailConnection(ctx, receipt.shopId)))
  )
    return { blocked: "returns_disabled" } as const;
  if (
    classification?.source !== "ai" ||
    classification.needsReview ||
    !Number.isFinite(classification.confidence) ||
    (classification.confidence ?? 0) <
      (["order_status", "delivery_deadline"].includes(classification.category) ? 0.85 : 0.9) ||
    (classification.confidence ?? 0) > 1 ||
    (!changeEnabled &&
      !productCandidate &&
      !candidate &&
      !isReturn &&
      !(incidentsOn && classification.category === "tracking_issue") &&
      !matchesRule(policy.rules, classification))
  )
    return { blocked: "classification_or_rule" } as const;
  if (receipt.classificationJob) return { blocked: "classification_pending" } as const;
  if (
    receipt.humanReview &&
    (receipt.humanReview.editedDraft !== undefined ||
      receipt.humanReview.updatedBy ||
      receipt.humanReview.requiresTeamAction ||
      receipt.humanReview.status !== "open")
  )
    return { blocked: "human_takeover" } as const;
  const message = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
    .unique();
  if (
    !message?.conversationId ||
    message.direction !== "inbound" ||
    !validMessageId(message.messageId) ||
    !validMailbox(message.from.address) ||
    receipt.automaticReplySuppressed ||
    suppressAutoResponse(message.headers)
  )
    return { blocked: "automatic_or_invalid_message" } as const;
  const contact = shopifyContactAddress(message);
  const authentication =
    message.headers.find((h) => h.name === "authentication-results")?.value.trim() ?? "";
  if (
    contact &&
    (!/^(?:mx\.google\.com|amazonses\.com);/i.test(authentication) ||
      !/\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(authentication))
  )
    return { blocked: "unsafe_recipient" } as const;
  if (!contact && message.from.address.toLowerCase() === "mailer@shopify.com")
    return { blocked: "unsafe_recipient" } as const;
  const sender = contact ?? message.from.address.toLowerCase();
  if (
    sender === route.address ||
    sender === from ||
    sender === shop.supportEmail?.toLowerCase() ||
    /(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)(?:[+._-][^@]*)?@/i.test(sender) ||
    message.replyTo.some((to) => to.address.toLowerCase() !== sender)
  )
    return { blocked: "unsafe_recipient" } as const;
  const latest = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) =>
      q.eq("conversationId", message.conversationId),
    )
    .order("desc")
    .first();
  if (latest?._id !== message._id) return { blocked: "newer_message" } as const;
  const original = readableText(message.text ?? message.snippet ?? "")
    .split(
      /(?:\n>|-----|On .+ wrote:|Le .+ écrit\s?:|El .+ escribió:|Am .+ schrieb|Op .+ schreef|Il .+ ha scritto|Em .+ escreveu)/i,
    )[0]
    .trim();
  const deadline = !!(
    candidate &&
    (classification.category === "delivery_deadline" ||
      (classification.category === "presales" && !productCandidate) ||
      deadlineHint(original))
  );
  const product = productCandidate && !deadline;
  const change = changeEnabled && !deadline;
  if (receipt.triage.reason === "presales" && !deadline && !product)
    return { blocked: "email_unavailable" } as const;
  const context = await humanReviewContext(ctx, receipt);
  const selected = context.cached?.selected;
  const active = context.cached?.shipments.filter((s) => s.active) ?? [];
  const primary = active[0];
  // Populate the shop tracking page while the 15 minute reply delay is running.
  if (
    settings?.reassessmentSince &&
    receipt.receivedAt >= settings.reassessmentSince &&
    Date.now() < receipt.receivedAt + AUTO_REPLY_DELAY &&
    ["order_status", "delivery_deadline", "delivery_issue", "tracking_issue"].includes(
      classification.category,
    ) &&
    context.cached?.mode === "automatic" &&
    context.cached.identityMatches &&
    selected?.email === sender &&
    !selected.cancelled &&
    selected.financialStatus === "PAID" &&
    selected.fulfillmentStatus === "FULFILLED" &&
    !Number(selected.refunded) &&
    active.length === 1 &&
    primary.shopId === receipt.shopId &&
    primary.status === "Unavailable" &&
    !primary.storefrontTrackingRequestedAt &&
    !message.attachmentCount &&
    !incidentRisk(original) &&
    (contact || trustedBuyer(authentication, sender))
  ) {
    await requestParcel(ctx, primary, Date.now());
  }
  // Lower only the routing threshold. A separate model decision and all provider guards still apply.
  const verifiedTracking = !!(
    selected &&
    context.cached?.identityMatches &&
    context.cached.mode === "automatic" &&
    selected.financialStatus === "PAID" &&
    !selected.cancelled &&
    !Number(selected.refunded) &&
    selected.email === sender &&
    active.length === 1 &&
    primary?.status === "InTransit" &&
    !context.deadlineExceeded &&
    !context.warnings.length &&
    !incidentRisk(original) &&
    (contact || trustedBuyer(authentication, sender))
  );
  if (
    (classification.confidence ?? 0) < 0.9 &&
    (!verifiedTracking || deadline || classification.category !== "order_status")
  )
    return { blocked: "classification_or_rule" } as const;
  const overduePrep =
    selected &&
    context.preparingOrder &&
    Date.now() >
      deliveryDeadline(selected.placedAt, {
        calendar: "business",
        maxDays: 3,
        holidays: context.holidays,
        timezone: context.timezone,
      });
  const movement = lastMovement(primary);
  const noMovement = movement && Date.now() - movement >= 5 * 86400000;
  const incident =
    !deadline &&
    incidentsOn &&
    Boolean(
      classification.category === "delivery_issue" ||
        classification.category === "tracking_issue" ||
        (classification.category === "order_status" &&
          (context.deadlineExceeded ||
            overduePrep ||
            noMovement ||
            primary?.status === "Exception" ||
            primary?.status === "DeliveryFailure")),
    );
  if (incident && (classification.confidence ?? 0) < 0.9)
    return { blocked: "classification_or_rule" } as const;
  if (!product && !deadline && !change && !isReturn && !incident && context.deadlineExceeded) {
    if (["order_status", "order_confirmation"].includes(classification.category))
      await ctx.db.patch(receipt._id, {
        classification: {
          ...classification,
          category: "delivery_issue",
          reason: "Délai de 15 jours ouvrés dépassé.",
          needsReview: true,
        },
        classificationUpdatedAt: Date.now(),
      });
    return { blocked: "delivery_overdue" } as const;
  }
  if (
    !product &&
    context.orderSyncedAt !== null &&
    context.orderSyncedAt < Date.now() - 24 * 3600_000
  )
    return { blocked: "stale_order" } as const;
  if (
    context.empty ||
    context.tooLarge ||
    context.warnings.some((w) =>
      [
        "identity_mismatch",
        "truncated_input",
        "attachments_not_read",
        "classification_uncertain",
      ].includes(w),
    )
  )
    return { blocked: "incomplete_context" } as const;
  let continuation =
    verifiedTracking &&
    classification.category === "order_status" &&
    !deadline &&
    !incident &&
    context.newScanAfterReply;
  if (product) {
    const domain = context.cached?.domain;
    if (
      !original ||
      !message.text ||
      !domain ||
      !trackingUpdateShop(domain) ||
      !(await gmailConnection(ctx, receipt.shopId)) ||
      sensitiveProduct(`${original} ${message.subject ?? ""}`)
    )
      return { blocked: "human_required" } as const;
    // Route shop-level questions to the delayed template handler. Sending
    // them to the product planner used to trigger three out-of-scope attempts.
    const storefront = trackingUpdateShop(domain);
    if (
      ["presales", "other"].includes(classification.category) &&
      storefront &&
      storefrontQuestion(message.text, message.subject ?? "", storefront.origins[0])
    )
      return { blocked: "human_required" } as const;
    const conversationId = message.conversationId;
    const last = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId_and_status", (q) =>
        q.eq("conversationId", conversationId).eq("status", "sent"),
      )
      .order("desc")
      .first();
    let history = "";
    if (
      last?.product?.clarification &&
      last.shopId === shop._id &&
      last.payload?.to[0] === sender &&
      last.sentAt &&
      last.sentAt <= receipt.receivedAt &&
      last.sentAt >= receipt.receivedAt - 7 * 86400000 &&
      last.revision === revision &&
      !last.approvedBy
    ) {
      const inbound = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
          q.eq("conversationId", conversationId).eq("direction", "inbound"),
        )
        .order("desc")
        .take(2);
      const older = await ctx.db.get(last.receiptId);
      if (
        inbound[1]?.receiptId === last.receiptId &&
        older?.humanReview?.status === "waiting_customer" &&
        !older.humanReview.updatedBy
      ) {
        continuation = true;
        history =
          "Question précédente et précision demandée\n" +
          (inbound[1].text ?? "").slice(0, 1600) +
          "\n" +
          last.payload.text.slice(0, 1300) +
          "\n";
      }
    }
    if (
      !continuation &&
      (classification.category === "other" || (classification.confidence ?? 0) < 0.95)
    )
      return { blocked: "human_required" } as const;
    context.automaticPrompt = `${history}Dernier message\n${message.subject ?? ""}\n${original}`;
    context.contextKey = JSON.stringify([
      context.contextKey,
      settings?.productsActivatedAt,
      domain,
      continuation,
    ]);
  }
  if (deadline) {
    if (
      !original ||
      !message.text ||
      !context.cached ||
      context.cached.mode === "manual" ||
      active.length > 1 ||
      !trackingUpdateShop(context.cached.domain) ||
      (classification.confidence ?? 0) <
        (verifiedTracking && ["order_status", "delivery_deadline"].includes(classification.category)
          ? 0.9
          : 0.95) ||
      !(await gmailConnection(ctx, receipt.shopId)) ||
      (selected &&
        (!context.cached.identityMatches ||
          context.cached.mode !== "automatic" ||
          !context.orderSyncedAt))
    )
      return { blocked: "human_required" } as const;
    context.contextKey = JSON.stringify([
      context.contextKey,
      settings?.deadlinesActivatedAt,
      context.holidays,
      context.timezone,
      shopDate(Date.now(), context.timezone),
    ]);
    context.automaticPrompt = JSON.stringify({
      ...JSON.parse(context.automaticPrompt),
      email: { subject: message.subject ?? "", body: original },
    });
  }
  const trusted = (change || deadline) && !contact && trustedBuyer(authentication, sender);
  if (change) {
    if (
      !original ||
      !message.text ||
      !context.cached ||
      context.cached.mode === "manual" ||
      active.length > 1 ||
      !trackingUpdateShop(context.cached.domain) ||
      classification.confidence === undefined ||
      classification.confidence < 0.95 ||
      (selected &&
        (!context.cached.identityMatches ||
          context.cached.mode !== "automatic" ||
          !context.orderSyncedAt)) ||
      !(await gmailConnection(ctx, receipt.shopId))
    )
      return { blocked: "human_required" } as const;
    context.contextKey = JSON.stringify([
      context.contextKey,
      settings?.changesActivatedAt,
      trusted,
    ]);
  }
  if (incident) {
    if (
      !selected ||
      !context.cached?.identityMatches ||
      context.cached.mode !== "automatic" ||
      active.length > 1 ||
      !trackingUpdateShop(context.cached.domain) ||
      !context.orderSyncedAt ||
      !original ||
      incidentRisk(`${original} ${message.subject ?? ""}`) ||
      !(await gmailConnection(ctx, receipt.shopId))
    )
      return { blocked: "human_required" } as const;
    context.automaticPrompt = JSON.stringify({
      ...JSON.parse(context.automaticPrompt),
      incidentEnabled: true,
    });
    context.contextKey = JSON.stringify([
      context.contextKey,
      settings?.incidentsActivatedAt,
      context.holidays,
    ]);
  }
  if (isReturn && returnBlocked(original, message.subject))
    return { blocked: "human_required" } as const;
  const order = context.cached?.selected;
  let previous: Doc<"automaticReplies"> | undefined;
  const transitReturn =
    isReturn &&
    active.length === 1 &&
    ["InTransit", "OutForDelivery"].includes(primary.status) &&
    !primary.error &&
    !primary.milestones?.delivered &&
    !!primary.eventAt &&
    primary.eventAt <= Date.now() &&
    order?.email === sender;
  if (isReturn) {
    if (
      !original ||
      !order ||
      !context.cached?.identityMatches ||
      !trackingUpdateShop(context.cached.domain) ||
      (context.cached.mode !== "automatic" &&
        !(transitReturn && context.cached.mode === "manual")) ||
      context.orderSyncedAt === null ||
      order.items.length !== 1 ||
      order.items[0].quantity !== 1 ||
      order.fulfillmentStatus !== "FULFILLED" ||
      order.financialStatus !== "PAID" ||
      order.cancelled ||
      Number(order.refunded) !== 0 ||
      context.cached.shipments.filter((s) => s.active).length !== 1 ||
      (!transitReturn &&
        !context.cached.shipments.some(
          (s) =>
            s.active &&
            s.status === "Delivered" &&
            !s.error &&
            (s.milestones?.delivered || s.eventAt),
        ))
    )
      return { blocked: "return_unverified" } as const;
    const steps = await ctx.db
      .query("automaticReplies")
      .withIndex("by_returnStep_orderId", (q) => q.eq("returnStep.orderId", order._id))
      .order("desc")
      .take(8);
    const prior = steps.filter((s) => s.receiptId !== receipt._id);
    previous = prior[0];
    if (reportThreat(original) && !previous && !returnMention(original))
      return { blocked: "human_required" } as const;
    const conversationId = message.conversationId;
    const last = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId_and_status", (q) =>
        q.eq("conversationId", conversationId).eq("status", "sent"),
      )
      .order("desc")
      .first();
    if (previous) {
      if (
        previous.status !== "sent" ||
        previous.approvedBy ||
        (previous.returnStep?.action !== "offer" &&
          !(
            previous.returnStep?.action === "instructions" &&
            previous.returnStep.destination === "CN" &&
            previous.providerId &&
            previous.sendProvider === "gmail" &&
            !message.attachmentCount &&
            reportThreat(original) &&
            sentDestination(previous.payload?.text ?? "") === "CN"
          )) ||
        last?._id !== previous._id ||
        previous.shopId !== shop._id ||
        previous.payload?.to[0] !== sender ||
        !previous.sentAt ||
        previous.sentAt > receipt.receivedAt ||
        previous.conversationId !== message.conversationId ||
        previous.revision !== revision
      )
        return { blocked: "return_history" } as const;
      const recentInbound = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
          q.eq("conversationId", conversationId).eq("direction", "inbound"),
        )
        .order("desc")
        .take(2);
      if (previous.returnStep?.action === "instructions") {
        const key = {
          shopId: shop._id,
          organizationId: receipt.organizationId,
          orderId: order._id,
          conversationId,
          receiptId: previous.receiptId,
          generation: order.generation,
        };
        const parcel = await currentParcel(ctx, key);
        if (
          !parcel ||
          parcel.orderId !== order._id ||
          parcel.receiptId !== previous.receiptId ||
          !parcelMatches(parcel, key) ||
          !unpostedChina(parcel)
        )
          return { blocked: "return_history" } as const;
      }
      if (recentInbound[1]?.receiptId !== previous.receiptId)
        return { blocked: "return_history" } as const;
      const older = await ctx.db.get(previous.receiptId);
      if (older?.humanReview?.status !== "waiting_customer" || older.humanReview.updatedBy)
        return { blocked: "human_takeover" } as const;
    } else if (last?.returnStep || !context.firstContact) {
      // A manually reviewed retention offer has no automated price step.
      // Permit only a fresh instruction request, never another offer or refund.
      if (
        !last ||
        last.returnStep ||
        last.shopId !== shop._id ||
        last.sendProvider !== "gmail" ||
        !last.providerId ||
        !last.sentAt ||
        last.sentAt >= receipt.receivedAt ||
        last.revision !== revision ||
        last.payload?.to[0] !== sender ||
        last.payload.from !== from ||
        !last.reassessment?.reviewed ||
        last.approvedBy ||
        order.email !== sender ||
        !trustedBuyer(authentication, sender) ||
        !instructionsAfterOffer(original, last.payload.text, order.name)
      )
        return { blocked: "return_history" } as const;
      const before = await ctx.db.get(last.receiptId);
      if (
        before?.shopId !== shop._id ||
        before.classification?.category !== "return_exchange" ||
        before.humanReview?.updatedBy ||
        before.humanReview?.status !== "waiting_customer" ||
        receipt.receivedAt - before.receivedAt > 14 * 86400000
      )
        return { blocked: "return_history" } as const;
      const pair = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
          q.eq("conversationId", conversationId).eq("direction", "inbound"),
        )
        .order("desc")
        .take(2);
      if (
        pair[1]?.receiptId !== before._id ||
        pair[0]?.receiptId !== receipt._id ||
        pair[1].from.address.toLowerCase() !== sender
      )
        return { blocked: "return_history" } as const;
      previous = last;
    }
    context.contextKey = JSON.stringify([
      context.contextKey,
      previous?._id ?? null,
      settings?.returnsActivatedAt,
      context.holidays,
    ]);
    context.automaticPrompt = JSON.stringify({
      ...JSON.parse(context.automaticPrompt),
      deadlineExceeded: false,
      lastReturnOffer: previous?.returnStep?.offer ?? null,
      returnReportDetected: reportThreat(original),
      priorReturnInstructions: previous?.returnStep?.action === "instructions",
    });
  }
  return {
    blocked: null,
    from,
    shop,
    route,
    message,
    sender,
    classification,
    context,
    isReturn,
    transitReturn,
    product,
    continuation,
    deadline,
    change,
    trusted,
    incident,
    previous,
    original,
  };
}

// A carrier refresh can invalidate the draft while the 15 minute timer is running.
// Re-plan once, on the same row, only when the same paid order and parcel progressed.
async function refreshTracking(
  ctx: MutationCtx,
  row: Doc<"automaticReplies">,
  info: Extract<Awaited<ReturnType<typeof inspect>>, { blocked: null }>,
  before?: string,
) {
  if (
    !before ||
    before === info.context.contextKey ||
    row.attempts ||
    row.trackingRefreshed ||
    row.acceptanceUncertain ||
    row.approvedBy ||
    row.incident ||
    row.change ||
    row.returnStep ||
    row.product ||
    info.incident ||
    info.deadline ||
    info.classification.category !== "order_status" ||
    info.context.warnings.length ||
    info.context.cached?.mode !== "automatic" ||
    !info.context.cached.identityMatches
  )
    return false;
  try {
    const a = JSON.parse(before),
      b = JSON.parse(info.context.contextKey);
    if (!a?.selected || a.shipments?.length !== 1 || b.shipments?.length !== 1) return false;
    const [prev] = a.shipments,
      [next] = b.shipments;
    if (
      prev[0] !== next[0] ||
      prev[1] !== next[1] ||
      prev[2] !== next[2] ||
      !["InTransit", "OutForDelivery"].includes(next[3]) ||
      !next[4] ||
      next[4] < (prev[4] ?? 0) ||
      next[4] > Date.now() ||
      JSON.stringify({ ...a, shipments: b.shipments }) !== JSON.stringify(b)
    )
      return false;
  } catch {
    return false;
  }
  await ctx.db.patch(row._id, {
    status: "queued",
    trackingRefreshed: true,
    token: undefined,
    plan: undefined,
    payload: undefined,
    contextKey: undefined,
    nextAttemptAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.prepare, { id: row._id });
  return true;
}

// Linking a previously unmatched order can resolve an identity warning. Never
// reopen an edited case, extend the sending window or retry a previous attempt.
export async function recheckTransitReturn(ctx: MutationCtx, r: Doc<"emailReceipts">) {
  const h = r.humanReview;
  if (
    r.classification?.category !== "return_exchange" ||
    !r.autoReplyEligibility?.eligible ||
    !["incomplete_context", "return_unverified"].includes(r.automationBlock ?? "") ||
    h?.status !== "open" ||
    h.updatedBy ||
    h.editedDraft !== undefined ||
    h.job ||
    r.receivedAt + AUTO_REPLY_WINDOW <= Date.now()
  )
    return;
  const prior = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
  if (prior) return;
  const info = await inspect(
    ctx,
    { ...r, humanReview: undefined },
    r.autoReplyEligibility.revision,
  );
  if (info.blocked !== null || !info.transitReturn || info.context.cached?.mode !== "manual")
    return;
  const refs = emailOrderReferences(info.message);
  if (
    refs.length &&
    (refs.length !== 1 ||
      refs[0] !== info.context.cached.selected?.name.replace(/^#/, "").toUpperCase())
  )
    return;
  await ctx.db.patch(r._id, { humanReview: undefined, automationBlock: undefined });
  await routeSupportReply(ctx, r._id);
}
export async function routeSupportReply(
  ctx: MutationCtx,
  receiptId: Id<"emailReceipts">,
  initial = false,
): Promise<void> {
  let receipt = await ctx.db.get(receiptId);
  if (receipt?.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now()) return;
  if (initial && !receipt.autoReplyEligibility) {
    const shopId = receipt.shopId;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    await ctx.db.patch(receiptId, {
      autoReplyEligibility: {
        revision: settings?.autoReplyRevision ?? 0,
        eligible: Boolean(
          effectiveReplyPolicy(settings).enabled &&
            receipt.receivedAt >= (settings?.autoReplyActivatedAt ?? Infinity),
        ),
      },
    });
    receipt = await ctx.db.get(receiptId);
    if (!receipt) return;
  }
  const existing = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .first();
  if (existing) {
    if (!activeAutoReply.has(existing.status)) await ensureHumanReview(ctx, receiptId);
    return;
  }
  if (receipt.autoReplyEligibility?.eligible && !receipt.classificationJob) {
    if (await holdRelated(ctx, receipt)) {
      await ensureHumanReview(ctx, receiptId);
      return;
    }
    if (receipt.classification?.category === "closure") {
      if (!(await scheduleClosure(ctx, receipt))) await ensureHumanReview(ctx, receiptId);
      return;
    }
    if (await registerClaim(ctx, receipt)) return;
    if (await registerInquiry(ctx, receipt)) return;
    if (await registerRefund(ctx, receipt)) return;
    const info = await inspect(ctx, receipt, receipt.autoReplyEligibility.revision);
    if (info.blocked === null) {
      const conversation = info.message.conversationId
        ? await ctx.db.get(info.message.conversationId)
        : null;
      if (
        conversation &&
        (info.previous ||
          info.continuation ||
          (info.change &&
            info.trusted &&
            info.context.firstContact === false &&
            info.context.cached?.identityMatches &&
            info.message.inReplyTo &&
            !!(
              await ctx.db
                .query("automaticReplies")
                .withIndex("by_conversationId_and_status", (q) =>
                  q.eq("conversationId", conversation._id).eq("status", "sent"),
                )
                .order("desc")
                .first()
            )?.change) ||
          (conversation.autoReplyReservedAt ?? 0) <= Date.now() - AUTO_REPLY_COOLDOWN) &&
        receipt.receivedAt + AUTO_REPLY_WINDOW > Date.now()
      ) {
        const id = await ctx.db.insert("automaticReplies", {
          receiptId,
          shopId: receipt.shopId,
          conversationId: conversation._id,
          status: "queued",
          processVersion: PROCESS_VERSION,
          replyToken: crypto.randomUUID(),
          revision: receipt.autoReplyEligibility.revision,
          createdAt: Date.now(),
          expiresAt: Math.min(receipt.expiresAt, receipt.receivedAt + AUTO_REPLY_WINDOW),
          nextAttemptAt: Date.now(),
          attempts: 0,
        });
        await ctx.db.patch(conversation._id, { autoReplyReservedAt: Date.now() });
        await ctx.db.patch(receiptId, { humanReview: undefined });
        await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.prepare, { id });
        return;
      }
    }
    // Keep the routing decision for reporting even if an agent later answers.
    await ctx.db.patch(receiptId, { automationBlock: info.blocked ?? "cooldown_or_deadline" });
  }
  await ensureHumanReview(ctx, receiptId);
}

async function stop(ctx: MutationCtx, row: Doc<"automaticReplies">, reason: string) {
  if (row.status === "sent") return;
  if (row.closure) {
    const r = await ctx.db.get(row.receiptId);
    if (r) await stopClosure(ctx, r);
  } else if (row.identification) await stopInquiry(ctx, row.identification.id);
  else if (row.claim) await claimStop(ctx, row.claim.id);
  else if (row.refund) await refundStop(ctx, row.refund.id);
  await ctx.db.patch(row._id, {
    status: row.attempts > 0 ? "uncertain" : "cancelled",
    reason,
    token: undefined,
    nextAttemptAt: Date.now(),
  });
  await ensureHumanReview(ctx, row.receiptId);
}
export async function cancelAutomaticReply(ctx: MutationCtx, receiptId: Id<"emailReceipts">) {
  const row = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .first();
  const closing = await ctx.db.get(receiptId);
  if (closing && running(closing)) await stopClosure(ctx, closing);
  const inquiry = await inquiryFor(ctx, receiptId);
  if (inquiry && inquiry.state !== "review" && row?.status !== "sending")
    await stopInquiry(ctx, inquiry._id, "Reprise par l’équipe.");
  const claim = await claimFor(ctx, receiptId);
  if (claim && claim.state !== "review" && row?.status !== "sending")
    await claimStop(ctx, claim._id, "Ticket repris par l’équipe.");
  const c = await forReceipt(ctx, receiptId);
  if (c && ["new", "ready", "watch"].includes(c.state) && row?.status !== "sending")
    await refundStop(ctx, c._id, "Ticket repris par l’équipe.");
  if (row && activeAutoReply.has(row.status) && row.status !== "sent")
    await stop(ctx, row, "human_takeover");
}

export const cancel = mutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) throw new ConvexError("EmailUnavailable");
    const { membership, profile } = await requireShopMembership(ctx, receipt.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    const row = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    if (!row) {
      if (running(receipt)) {
        await stopClosure(ctx, receipt);
        await ensureHumanReview(ctx, receiptId);
        await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
      }
      const inquiry = await inquiryFor(ctx, receiptId);
      if (inquiry && ["new", "scheduled"].includes(inquiry.state)) {
        await stopInquiry(ctx, inquiry._id, "Réponse annulée par l’équipe.");
        await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
      }
      const claim = await claimFor(ctx, receiptId);
      if (claim && ["new", "scheduled"].includes(claim.state)) {
        await claimStop(ctx, claim._id, "Réponse annulée par l’équipe.");
        await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
      }
      const c = await forReceipt(ctx, receiptId);
      if (c && ["new", "ready"].includes(c.state)) {
        await refundStop(ctx, c._id, "Réponse annulée par l’équipe.");
        await ensureHumanReview(ctx, receiptId);
        await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
      }
    }
    if (row?.status === "sending" || row?.status === "sent")
      throw new ConvexError("SendAlreadyStarted");
    if (row && activeAutoReply.has(row.status)) {
      await stop(ctx, row, "human_takeover");
      await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
    }
    return null;
  },
});

export const approveManual = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    text: v.string(),
    to: v.string(),
    from: v.string(),
    // Previously loaded clients still submit a status. Every accepted reply now waits for the customer.
    ticketStatusAfterReply: v.optional(storedReviewStatus),
    expectedReply: v.optional(
      v.object({ generatedAt: v.optional(v.number()), draftUpdatedAt: v.optional(v.number()) }),
    ),
  },

  returns: v.null(),
  handler: async (ctx, { receiptId, text, to, from, expectedReply }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt) throw new ConvexError("EmailUnavailable");
    const { membership, profile, shop } = await requireShopMembership(ctx, receipt.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    const existing = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    const target = await manualReplyTarget(ctx, receipt);
    const signature = supportSignature(shop, receipt.humanReview?.draftLocale);
    const body = signSupportReply(text, signature);
    if (containsPrivateOrderLink(body) || hasDirectTrackingLink(body))
      throw new ConvexError("PrivateOrderLink");
    if (!target || !body || body.length > 6000 || target.to !== to || target.from !== from)
      throw new ConvexError("ManualReplyUnavailable");
    if (shop.supportSignatureName && body !== text.trim())
      throw new ConvexError("SignatureChanged");
    const review = receipt.humanReview;
    if (review?.status === "resolved") throw new ConvexError("ManualReplyUnavailable");
    if (
      expectedReply &&
      (!review ||
        review.job ||
        (review.proposal &&
          review.contextKey !== (await humanReviewContext(ctx, receipt)).contextKey) ||
        review.generatedAt !== expectedReply.generatedAt ||
        review.draftUpdatedAt !== expectedReply.draftUpdatedAt ||
        review.status === "waiting_customer")
    )
      throw new ConvexError("SavProposalChanged");

    const followUp =
      existing?.status === "sent" &&
      ((existing.change && isRequest(existing.change.kind)) ||
        existing.incident?.urgent ||
        existing.claim?.wait ||
        existing.refund?.wait ||
        existing.returnStep?.action === "accepted") &&
      existing.ticketStatusAfterReply === "open" &&
      review?.status === "open" &&
      existing.payload?.text !== body;
    const neverGenerated =
      existing?.status === "failed" &&
      existing.reason === "generation_unavailable" &&
      existing.attempts === 0 &&
      !existing.providerId &&
      !existing.sentAt &&
      !existing.acceptanceUncertain &&
      !existing.payload;
    if (
      existing &&
      !followUp &&
      !neverGenerated &&
      (existing.attempts > 0 || existing.status !== "cancelled")
    )
      throw new ConvexError("ReplyAlreadyQueued");
    const replaceId = followUp ? undefined : existing?._id;
    const replyToken = crypto.randomUUID();
    const messageId = target.message.messageId;
    const headers: Record<string, string> = validMessageId(messageId)
      ? {
          "In-Reply-To": messageId,
          References: [...target.message.references, messageId]
            .filter(validMessageId)
            .slice(-20)
            .join(" "),
        }
      : {};
    const now = Date.now();
    const values = {
      receiptId,
      shopId: receipt.shopId,
      conversationId: target.conversationId,
      approvedBy: profile._id,
      generatedDraft:
        receipt.humanReview?.proposal?.source === "ai" &&
        Boolean(
          receipt.humanReview.proposal.draftReply &&
            signSupportReply(receipt.humanReview.proposal.draftReply, signature) === body,
        ),
      ticketStatusAfterReply: "waiting_customer" as const,
      status: "ready" as const,
      revision: 0,
      createdAt: now,
      expiresAt: Math.min(receipt.expiresAt, now + AUTO_REPLY_WINDOW),
      nextAttemptAt: now,
      attempts: 0,
      replyToken,
      payload: {
        from,
        to: [to],
        reply_to: replyAlias(target.route, "reply", replyToken),
        subject: `Re: ${(target.message.subject ?? "")
          .replace(/[\r\n]/g, " ")
          .replace(/^re:\s*/i, "")
          .slice(0, 450)}`,
        text: body,
        headers,
      },
    };
    const inquiry = await inquiryFor(ctx, receiptId);
    if (inquiry)
      await ctx.db.patch(inquiry._id, {
        state: "done",
        token: undefined,
        nextCheck: undefined,
        assessment: undefined,
        updatedAt: now,
      });
    const claim = await claimFor(ctx, receiptId);
    if (claim)
      await ctx.db.patch(claim._id, {
        state: "done",
        token: undefined,
        nextCheck: undefined,
        handledBy: profile._id,
        updatedAt: now,
      });
    const refund = await forReceipt(ctx, receiptId);
    if (refund && ["new", "ready", "watch", "review"].includes(refund.state))
      await ctx.db.patch(refund._id, {
        state: "dismissed",
        token: undefined,
        nextCheck: undefined,
        closedBy: profile._id,
        updatedAt: now,
      });
    if (replaceId) await ctx.db.replace(replaceId, values);
    const id = replaceId ?? (await ctx.db.insert("automaticReplies", values));
    await recordTicketActivity(
      ctx,
      receipt,
      "reply_approved",
      humanActor(profile._id),
      undefined,
      id,
    );
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
    return null;
  },
});

export const forEmail = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      status: autoReplyStatus,
      manual: v.boolean(),
      actor: attribution,
      text: v.union(v.string(), v.null()),
      to: v.union(v.string(), v.null()),
      sentAt: v.union(v.number(), v.null()),
      scheduledAt: v.union(v.number(), v.null()),
      reason: v.union(v.string(), v.null()),
      canCancel: v.boolean(),
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return null;
    const { membership } = await requireShopMembership(ctx, receipt.shopId);
    const row = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    if (!row) {
      if (receipt.closure && running(receipt))
        return {
          status: "ready" as const,
          manual: false,
          actor: await attribute(ctx, receipt.organizationId, aiActor),
          text: null,
          to: null,
          sentAt: null,
          scheduledAt: receipt.closure.due,
          reason: "closure_check",
          canCancel: membership.role !== "viewer",
        };
      const c =
        (await inquiryFor(ctx, receiptId)) ??
        (await claimFor(ctx, receiptId)) ??
        (await forReceipt(ctx, receiptId));
      if (!c || !(c.state === "ready" || c.state === "scheduled") || !c.preview) return null;
      const target = await manualReplyTarget(ctx, receipt);
      if (!target) return null;
      return {
        status: "ready" as const,
        manual: false,
        actor: await attribute(ctx, receipt.organizationId, aiActor),
        text: c.preview,
        to: target.to,
        sentAt: null,
        scheduledAt: receipt.receivedAt + AUTO_REPLY_DELAY,
        reason: null,
        canCancel: membership.role !== "viewer",
      };
    }
    return {
      status: row.status,
      manual: Boolean(row.approvedBy),
      actor: await attribute(ctx, receipt.organizationId, replyActor(row)),
      text: row.payload?.text ?? null,
      to: row.payload?.to[0] ?? null,
      sentAt: row.sentAt ?? null,
      scheduledAt: !row.approvedBy && row.status === "ready" ? row.nextAttemptAt : null,
      reason: row.reason ?? null,
      canCancel:
        membership.role !== "viewer" &&
        ["queued", "generating", "ready", "retrying"].includes(row.status),
    };
  },
});

export const claimPreparation = internalMutation({
  args: { id: v.id("automaticReplies") },
  returns: v.union(
    v.null(),
    v.object({
      token: v.string(),
      receiptId: v.id("emailReceipts"),
      change: v.optional(v.boolean()),
      product: v.optional(v.object({ domain: v.string(), shopId: v.id("shops") })),
      deadline: v.optional(v.boolean()),
      incidentInput: v.optional(flowInput),
      returnOrder: v.optional(
        v.object({
          connectionId: v.id("shopifyConnections"),
          shopId: v.id("shops"),
          gid: v.string(),
          generation: v.string(),
          itemId: v.string(),
        }),
      ),
      prompt: v.string(),
      contextKey: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "queued" || (row.generationRetries && row.nextAttemptAt > Date.now()))
      return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    const info = await inspect(ctx, receipt, row.revision);
    if (
      info.blocked !== null ||
      row.expiresAt <= Date.now() ||
      row.processVersion !== PROCESS_VERSION
    ) {
      await stop(
        ctx,
        row,
        info.blocked ?? (row.processVersion !== PROCESS_VERSION ? "policy_changed" : "expired"),
      );
      return null;
    }
    const token = crypto.randomUUID();
    await ctx.db.patch(id, {
      status: "generating",
      token,
      nextAttemptAt: Date.now() + AUTO_REPLY_LEASE,
    });
    const selected = info.context.cached?.selected;
    return {
      change: info.change || undefined,
      product:
        info.product && info.context.cached
          ? { domain: info.context.cached.domain, shopId: receipt.shopId }
          : undefined,
      deadline: info.deadline || undefined,
      incidentInput:
        (info.incident || info.change || info.deadline) && selected && info.context.cached
          ? {
              shopId: selected.shopId,
              domain: info.context.cached.domain,
              gid: selected.gid,
              name: selected.name,
            }
          : undefined,
      returnOrder:
        info.isReturn && selected
          ? {
              connectionId: selected.connectionId,
              gid: selected.gid,
              shopId: selected.shopId,
              generation: selected.generation,
              itemId: selected.items[0].id,
            }
          : undefined,
      token,
      receiptId: receipt._id,
      prompt: info.context.automaticPrompt,
      contextKey: info.context.contextKey,
    };
  },
});

export const prepared = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    token: v.string(),
    contextKey: v.string(),
    plan: planValidator,
    product: v.optional(productDecision),
    target: v.optional(changeTarget),
    flow: v.optional(flowResult),
    quote: v.optional(returnQuote),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, contextKey, plan, quote, flow, target, product }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "generating" || row.token !== token) return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    const info = await inspect(ctx, receipt, row.revision);
    if (
      info.blocked !== null ||
      row.expiresAt <= Date.now() ||
      row.processVersion !== PROCESS_VERSION
    ) {
      await stop(
        ctx,
        row,
        info.blocked ?? (row.processVersion !== PROCESS_VERSION ? "policy_changed" : "expired"),
      );
      return null;
    }
    if (info.context.contextKey !== contextKey) {
      if (
        plan.intent === "status" &&
        !plan.requiresAction &&
        (await refreshTracking(ctx, row, info, contextKey))
      )
        return null;
      await stop(ctx, row, "context_changed");
      return null;
    }
    const cached = info.context.cached,
      order = !info.product && cached?.identityMatches ? cached.selected : null;
    if (
      !!product !== info.product ||
      (product &&
        (!cached ||
          product.step.refs.some((r) => r.domain !== cached.domain) ||
          plan.confidence < 0.95 ||
          plan.confidence > 1 ||
          !plan.intent.startsWith("product_")))
    ) {
      await stop(ctx, row, "product_context");
      return null;
    }
    if (product) {
      for (const ref of product.step.refs) {
        const note = await knowledge(ctx, row.shopId, ref.product, ref.variant, ref.hash);
        if (note.noteAt !== ref.noteAt) {
          await stop(ctx, row, "product_changed");
          return null;
        }
        await remember(ctx, row.shopId, ref);
      }
      if (product.step.question) {
        await stop(ctx, row, "product_supplier");
        await ctx.db.patch(id, { product: product.step });
        await flagInquiry(
          ctx,
          receipt,
          "Information produit à confirmer avant de répondre.",
          "Vérifier la question dans la fiche produit ci-dessous et la transmettre manuellement. Aucun message envoyé au fournisseur. Enregistrer uniquement les faits confirmés puis répondre au client.",
        );
        return null;
      }
      if (
        plan.requiresAction !== false ||
        !product.body ||
        (!product.step.refs.length && !product.step.clarification)
      ) {
        await stop(ctx, row, "human_required");
        return null;
      }
    }
    const preparing = Boolean(order && info.context.preparingOrder);
    if (
      order &&
      ((info.context.warnings.includes("stale_tracking") && !preparing) ||
        order.financialStatus !== "PAID" ||
        Number(order.refunded) !== 0 ||
        order.cancelled)
    ) {
      await stop(ctx, row, "tracking_unavailable");
      return null;
    }
    const locale =
      plan.customerLocale === undefined
        ? info.context.replyLocale // queued plans from before customer language detection
        : plan.customerLocale === null
          ? info.context.customerLocale
          : normalizeCustomerLocale(plan.customerLocale);
    const language = savLanguage(locale);
    if (!language) {
      await stop(ctx, row, "human_required");
      return null;
    }
    const shipments = cached?.shipments.filter((shipment) => shipment.active) ?? [];
    const shipment = shipments[0];
    const trackingUrls = info.context.trackingUrls.filter((url): url is string => Boolean(url));
    const reported = info.context.reportedNumber;
    const refs = emailOrderReferences(info.message);
    if (
      !cached ||
      (!product &&
        ((!info.change &&
          shopifyContactAddress(info.message) &&
          order &&
          !["tracking", "reference"].includes(cached.matchedBy ?? "")) ||
          (cached.mode === "manual" && !info.transitReturn) ||
          refs.length > 1 ||
          (!info.change && !order && (cached.limited || cached.candidates.length > 1)) ||
          (!info.incident && reported && reported !== shipment?.number.toUpperCase()) ||
          (order &&
            !preparing &&
            (shipments.length !== 1 ||
              trackingUrls.length !== 1 ||
              order.fulfillmentStatus !== "FULFILLED"))))
    ) {
      await stop(ctx, row, "tracking_unavailable");
      return null;
    }
    const contact = shopifyContactAddress(info.message)
      ? info.message.replyTo[0]
      : info.message.from;
    const firstName = contact.name?.trim().split(/\s+/)[0];
    const original = (info.message.text ?? info.message.snippet ?? "").split(
      /(?:\n>|-----|On .+ wrote:|Le .+ écrit\s?:)/i,
    )[0];
    const explicitChina =
      /\b(chine|china|cina|chinezen|chines[ae]?|chinois[e]?|chinesisch\w*)\b/i.test(
        `${original} ${info.message.subject ?? ""}`,
      );
    const confirmedOrigin = Boolean(shipment && confirmedChinaDispatch(shipment));
    const decision =
      info.isReturn &&
      quote &&
      order &&
      (info.transitReturn || shipment?.status === "Delivered") &&
      plan.requiresAction === false &&
      plan.confidence >= 0.95 &&
      plan.confidence <= 1
        ? decideReturn({
            intent: info.previous && !info.previous.returnStep ? "handoff" : plan.intent,
            at: receipt.receivedAt,
            now: Date.now(),
            transit: info.transitReturn,
            delivered: info.transitReturn
              ? 0
              : (shipment.milestones?.delivered ?? shipment.eventAt ?? 0),
            domain: cached.domain,
            timezone: info.context.timezone,
            holidays: info.context.holidays,
            previous: info.previous?.returnStep,
            order,
            quote,
            body: info.original,
          })
        : null;
    const isDeliveredFirst =
      info.incident &&
      plan.intent === "delivered" &&
      info.context.firstContact &&
      !info.context.deadlineExceeded;
    const priorIncident = info.incident
      ? await ctx.db
          .query("automaticReplies")
          .withIndex("by_conversationId_and_status", (q) =>
            q.eq("conversationId", row.conversationId).eq("status", "sent"),
          )
          .order("desc")
          .first()
      : null;
    const delivery =
      info.incident &&
      !isDeliveredFirst &&
      order &&
      flow &&
      !explicitChina &&
      plan.requiresAction === false &&
      plan.confidence >= 0.95 &&
      plan.confidence <= 1 &&
      (!plan.originQuestion || plan.originQuestion === "none")
        ? decideIncident({
            order,
            shipment,
            flow,
            previousScan:
              priorIncident?.incident?.input.gid === order.gid
                ? priorIncident.incident.lastScan
                : undefined,
            domain: cached.domain,
            calendar: { holidays: info.context.holidays, timezone: info.context.timezone },
            language,
            intent:
              plan.intent === "status" && info.classification.category === "order_status"
                ? "incident"
                : plan.intent,
            firstName:
              firstName &&
              order.recipientName?.toLowerCase().split(" ").includes(firstName.toLowerCase())
                ? firstName
                : undefined,
            reported,
            now: Date.now(),
            policy: !!plan.mentionPolicy,
          })
        : null;
    let change: ChangeStep | undefined;
    let changeText: string | null = null;
    if (info.change) {
      const kind =
        target &&
        !plan.requiresAction &&
        plan.confidence >= 0.97 &&
        plan.confidence <= 1 &&
        plan.customerLocale
          ? changeChoice({
              intent: plan.intent,
              category: info.classification.category,
              target,
              order: order ?? undefined,
              shipment,
              flow,
              domain: cached.domain,
              now: Date.now(),
              body: info.original,
              subject: info.message.subject ?? "",
              trusted: info.trusted,
            })
          : null;
      if (kind) {
        const bound = isRequest(kind) || kind === "shipped" || kind === "shippedCancel";
        change = {
          kind,
          input:
            bound && order
              ? { shopId: order.shopId, domain: cached.domain, gid: order.gid, name: order.name }
              : undefined,
          fingerprint: bound && flow ? flowFingerprint(flow) : undefined,
          number: shipment?.number,
          status: shipment?.status,
          lastScan: lastMovement(shipment),
        };
        const body = changeCopy(
          change,
          language,
          firstName && order?.recipientName?.split(" ").includes(firstName.toLowerCase())
            ? firstName
            : undefined,
        );
        if (body) changeText = signSupportReply(body, serviceSignature(info.shop, language));
      }
    }
    const deadline =
      info.deadline &&
      plan.datePhrase &&
      typeof plan.exclusive === "boolean" &&
      plan.customerLocale &&
      plan.requiresAction === false &&
      plan.confidence >= 0.97 &&
      plan.confidence <= 1 &&
      (plan.intent !== "before_order" ||
        (!refs.length && !reported && info.classification.category !== "cancellation")) &&
      (info.classification.category !== "cancellation" || plan.intent === "conditional_cancel")
        ? decideDeadline({
            language,
            intent: plan.intent,
            body: info.original,
            subject: info.message.subject ?? "",
            phrase: plan.datePhrase,
            exclusive: plan.exclusive,
            calendar: { holidays: info.context.holidays, timezone: info.context.timezone },
            received: receipt.receivedAt,
            now: Date.now(),
            domain: cached.domain,
            trusted: info.trusted,
            order: order ?? undefined,
            shipment,
            flow,
            reported,
            name:
              firstName &&
              order?.recipientName?.toLowerCase().split(" ").includes(firstName.toLowerCase())
                ? firstName
                : undefined,
          })
        : null;
    const text = product
      ? signSupportReply(product.body, serviceSignature(info.shop, language))
      : info.deadline
        ? deadline
          ? signSupportReply(deadline.text, serviceSignature(info.shop, language))
          : null
        : info.change
          ? changeText
          : info.incident && !isDeliveredFirst
            ? delivery
              ? signSupportReply(delivery.text, serviceSignature(info.shop, language))
              : null
            : info.isReturn
              ? decision
                ? signSupportReply(
                    renderReturn(
                      language,
                      decision,
                      firstName &&
                        order?.recipientName
                          ?.toLowerCase()
                          .split(" ")
                          .includes(firstName.toLowerCase())
                        ? firstName
                        : undefined,
                    ) ?? "",
                    serviceSignature(info.shop, language),
                  )
                : null
              : renderAutomaticReply(
                  plan,
                  language,
                  info.classification.category,
                  {
                    orderName: order?.name,
                    trackingUrls,
                    statuses: shipments.map((shipment) => shipment.status),
                    preparing,
                    missingOrder: !order,
                    hasReference: refs.length > 0,
                    hasEmail: /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i.test(original),
                    recentScan:
                      info.context.newScanAfterReply && info.context.scan
                        ? incidentPhrases[language][6] +
                          " · " +
                          new Intl.DateTimeFormat(language, {
                            timeZone: info.context.timezone,
                            dateStyle: "long",
                          }).format(info.context.scan)
                        : undefined,
                    firstContact: info.context.firstContact,
                    firstName:
                      firstName &&
                      order?.recipientName
                        ?.toLowerCase()
                        .split(" ")
                        .includes(firstName.toLowerCase())
                        ? firstName
                        : undefined,
                    explicitChina,
                    confirmedOrigin,
                    domain: cached.domain,
                    number: shipment?.number,
                    local: Boolean(shipment?.milestones?.localCourier),
                    deliveredAt: shipment?.milestones?.delivered ?? shipment?.eventAt,
                    timezone: info.context.timezone,
                  },
                  serviceSignature(info.shop, language),
                );
    if (
      !text ||
      hasDirectTrackingLink(text) ||
      (decision?.step.action === "instructions" && !depotAddress(decision.step.destination))
    ) {
      await stop(ctx, row, "human_required");
      return null;
    }
    const references = [...info.message.references, info.message.messageId]
      .filter(validMessageId)
      .slice(-20)
      .join(" ");
    if (!row.replyToken) {
      await stop(ctx, row, "invalid_reply_address");
      return null;
    }
    const replyAddress = replyAlias(info.route, "reply", row.replyToken);
    const payload = {
      from: info.from,
      to: [info.sender],
      reply_to: replyAddress,
      subject: `Re: ${(info.message.subject ?? "Votre demande")
        .replace(/[\r\n]/g, " ")
        .replace(/^re:\s*/i, "")
        .slice(0, 450)}`,
      text,
      headers: {
        "In-Reply-To": info.message.messageId ?? "",
        References: references,
        "Auto-Submitted": "auto-replied",
        "X-Auto-Response-Suppress": "All",
        "X-HandleFast-Auto-Reply": "1",
      },
    };
    // The timer starts at intake, not classification or model completion.
    const scheduledAt = Math.max(Date.now(), receipt.receivedAt + AUTO_REPLY_DELAY);
    await ctx.db.patch(id, {
      status: "ready",
      product: product?.step,
      change,
      incident: deadline?.step ?? delivery?.step,
      expiresAt: deadline ? Math.min(row.expiresAt, deadline.cutoff) : row.expiresAt,
      returnStep: decision?.step,
      plan,
      payload,
      contextKey,
      token: undefined,
      nextAttemptAt: scheduledAt,
    });
    if (change && isRequest(change.kind) && change.input && target && order) {
      await ctx.scheduler.runAfter(0, internal.flowpallet.openChange, {
        id,
        input: change.input,
        target,
        kind: change.kind,
        items: order.items.map((i) => ({ id: i.id, quantity: i.quantity })),
        country: order.destination?.country ?? "",
      });
    }
    await ctx.scheduler.runAt(scheduledAt, internal.automaticReplyProcessing.send, { id });
    return null;
  },
});

async function retryGeneration(ctx: MutationCtx, row: Doc<"automaticReplies">) {
  const retries = row.generationRetries ?? 0,
    delay = retries === 0 ? 60000 : 300000;
  if (
    retries >= 2 ||
    row.attempts ||
    row.acceptanceUncertain ||
    row.providerId ||
    row.sentAt ||
    row.payload ||
    row.expiresAt <= Date.now() + delay + 30000
  )
    return false;
  await ctx.db.patch(row._id, {
    status: "queued",
    token: undefined,
    generationRetries: retries + 1,
    nextAttemptAt: Date.now() + delay,
  });
  await ctx.scheduler.runAfter(delay, internal.automaticReplyProcessing.prepare, { id: row._id });
  return true;
}
export const preparationFailed = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    token: v.string(),
    productHandoff: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, productHandoff }) => {
    const row = await ctx.db.get(id);
    if (row?.status === "generating" && row.token === token) {
      if (productHandoff) {
        await stop(ctx, row, "human_required");
        return null;
      }
      if (await retryGeneration(ctx, row)) return null;
      await ctx.db.patch(id, {
        status: "failed",
        reason: "generation_unavailable",
        token: undefined,
      });
      await ensureHumanReview(ctx, row.receiptId);
    }
    return null;
  },
});

import { ticket as caseTicket, buyer as caseBuyer } from "./lib/caseDesk";
import { inspectCase } from "./lib/caseReply";
export const claimSend = internalMutation({
  args: { id: v.id("automaticReplies") },
  returns: v.union(v.null(), sendClaim),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (
      !row ||
      !["ready", "retrying"].includes(row.status) ||
      row.nextAttemptAt > Date.now() ||
      !row.payload
    )
      return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    if (
      !row.approvedBy &&
      (row.processVersion !== PROCESS_VERSION || row.plan?.requiresAction !== false)
    ) {
      await stop(ctx, row, "policy_changed");
      return null;
    }
    if (!row.approvedBy && Date.now() < receipt.receivedAt + AUTO_REPLY_DELAY) return null;
    // Reject earlier templates still in the queue, including mismatched depots.
    if (!row.approvedBy && row.returnStep) {
      const actual = sentDestination(row.payload.text);
      if (
        row.returnStep.action === "instructions"
          ? !actual ||
            actual !== row.returnStep.destination ||
            row.returnStep.instructionsPolicy !== (actual === "CN" ? "ordinary" : "exception")
          : !!actual
      ) {
        await stop(ctx, row, "return_history");
        return null;
      }
    }
    if (!row.approvedBy) {
      const settings = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", receipt.shopId))
        .unique();
      if (settings?.caseActionsAt && settings.stockNotices?.length) {
        const t = await caseTicket(ctx, receipt._id);
        if (
          t?.cache?.selected &&
          settings.stockNotices.some((n) => n.order === t.cache?.selected?._id)
        ) {
          await stop(ctx, row, "human_required");
          return null;
        }
      }
    }
    if (!row.approvedBy && row.attempts === 0 && (await holdRelated(ctx, receipt))) {
      await stop(ctx, row, "duplicate_request");
      return null;
    }
    if (row.expiresAt <= Date.now() || row.attempts >= 3) {
      await stop(ctx, row, "context_or_deadline_changed");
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
    if (hasDirectTrackingLink(row.payload.text) || hasDirectTrackingLink(row.payload.subject)) {
      await stop(ctx, row, "unsafe_link");
      return null;
    }
    if (row.reassessment?.pending) {
      const p = row.reassessment.pending;
      const x = await activePending(ctx, receipt._id, p.reply);
      const msg = x && (await pendingMessage(ctx, x, p.quote, id));
      if (
        !connection ||
        row.attempts ||
        Date.now() - row.reassessment.checkedAt > 60000 ||
        !msg ||
        msg.key !== row.reassessment.fingerprint ||
        msg.text !== row.payload.text ||
        msg.prior !== row.reassessment.prior ||
        msg.payload.to[0] !== row.payload.to[0] ||
        msg.payload.from !== row.payload.from
      ) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else if (row.reassessment?.supplier) {
      const x = row.reassessment.supplier;
      const verified = await updateContext(ctx, x.source, x.ticket, x.event, x.kind, x.number, id);
      if (
        !connection ||
        row.attempts ||
        Date.now() - row.reassessment.checkedAt > 60000 ||
        typeof verified === "string" ||
        verified.key !== row.reassessment.fingerprint ||
        verified.prior !== row.reassessment.prior ||
        verified.dest.to !== row.payload.to[0] ||
        verified.dest.from !== row.payload.from
      ) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else if (row.reassessment?.reviewed) {
      const current = await reviewSource(ctx, receipt._id, id, !!row.reassessment.caseKey);
      if (
        row.reassessment.caseKey &&
        (await inspectCase(ctx, receipt._id, id))?.key !== row.reassessment.caseKey
      ) {
        await stop(ctx, row, "context_changed");
        return null;
      }
      if (
        !connection ||
        row.attempts ||
        Date.now() - row.reassessment.checkedAt > 60000 ||
        !current ||
        current.key !== row.reassessment.fingerprint ||
        current.prior !== row.reassessment.prior ||
        current.revision !== row.revision ||
        current.from !== row.payload.from ||
        current.to !== row.payload.to[0] ||
        current.conversationId !== row.conversationId
      ) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else if (row.reassessment) {
      const current = await inspectAgain(
        ctx,
        receipt._id,
        id,
        row.reassessment.reviewedMissingOrder,
      );
      if (
        !connection ||
        row.attempts ||
        Date.now() - row.reassessment.checkedAt > 60000 ||
        current.reason !== null ||
        current.key !== row.reassessment.fingerprint ||
        (row.plan?.intent === "followup_pickup_inquiry" &&
          (!current.labelInquiryEnabled ||
            !row.incident?.verifiedAt ||
            row.incident.reason !== 8 ||
            Date.now() - row.incident.verifiedAt > 60000)) ||
        current.prior !== row.reassessment.prior ||
        current.revision !== row.revision ||
        current.from !== row.payload.from ||
        current.to !== row.payload.to[0] ||
        current.conversationId !== row.conversationId
      ) {
        await stop(ctx, row, "context_changed");
        return null;
      }
    } else if (row.closure) {
      if (!connection || !(await validClosureSend(ctx, row))) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else if (row.identification) {
      if (!connection || !(await validInquirySend(ctx, row))) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else if (row.claim) {
      if (!connection || !(await validClaimSend(ctx, row))) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else if (row.refund) {
      if (!connection || !(await validRefundSend(ctx, row))) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else if (row.incident?.reviewedAt) {
      const info = await reviewedInquiry(ctx, receipt, row.incident.reviewedAt, row.revision);
      if (
        info.blocked !== null ||
        !connection ||
        !row.incident.verifiedAt ||
        Date.now() - row.incident.verifiedAt > 60000 ||
        row.incident.reason !== 3 ||
        row.incident.urgent?.conditional ||
        info.context.contextKey !== row.contextKey ||
        info.sender !== row.payload.to[0] ||
        info.from !== row.payload.from ||
        info.message.conversationId !== row.conversationId
      ) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else if (row.approvedBy) {
      const target = await manualReplyTarget(ctx, receipt);
      if (
        !target ||
        target.from !== row.payload.from ||
        target.to !== row.payload.to[0] ||
        target.conversationId !== row.conversationId
      ) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else {
      const info = await inspect(ctx, receipt, row.revision);
      if (
        info.blocked === null &&
        row.plan?.intent === "status" &&
        row.payload.from === info.from &&
        row.payload.to[0] === info.sender &&
        row.conversationId === info.message.conversationId &&
        (await refreshTracking(ctx, row, info, row.contextKey))
      )
        return null;
      for (const ref of row.product?.refs ?? []) {
        const note = await knowledge(ctx, row.shopId, ref.product, ref.variant, ref.hash);
        if (note.noteAt !== ref.noteAt) {
          await stop(ctx, row, "product_changed");
          return null;
        }
      }
      if (
        info.blocked !== null ||
        info.product !== !!row.product ||
        (row.product &&
          (!connection ||
            !row.product.verifiedAt ||
            Date.now() - row.product.verifiedAt > 60000 ||
            row.product.question)) ||
        info.deadline !== !!row.plan?.datePhrase ||
        info.change !== !!row.change ||
        (row.change &&
          (!connection ||
            (row.change.input &&
              (!row.change.verifiedAt || Date.now() - row.change.verifiedAt > 60000)))) ||
        info.isReturn !== Boolean(row.returnStep) ||
        !!info.transitReturn !== (row.returnStep?.action === "transit") ||
        (row.incident &&
          (!(info.incident || (info.deadline && row.incident.deadline)) ||
            !connection ||
            !row.incident.verifiedAt ||
            Date.now() - row.incident.verifiedAt > 60000)) ||
        (info.incident && !row.incident && row.plan?.intent !== "delivered") ||
        (info.isReturn && !connection) ||
        info.context.contextKey !== row.contextKey ||
        info.from !== row.payload.from ||
        info.sender !== row.payload.to[0] ||
        info.message.conversationId !== row.conversationId
      ) {
        await stop(ctx, row, info.blocked ?? "context_or_deadline_changed");
        return null;
      }
    }
    const token = crypto.randomUUID();
    const gmail = connection ? await replyTarget(ctx, row, connection) : undefined;
    const payload = gmail ? { ...row.payload, reply_to: row.payload.from } : row.payload;
    await ctx.db.patch(id, {
      status: "sending",
      payload,
      sendProvider: provider,
      gmailConnectionId: connection?._id,
      token,
      attempts: row.attempts + 1,
      firstAttemptAt: row.firstAttemptAt ?? Date.now(),
      nextAttemptAt: Date.now() + AUTO_REPLY_LEASE,
    });
    return { token, payload, gmail };
  },
});

export const sent = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    token: v.string(),
    providerId: v.string(),
    gmailThreadId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, providerId, gmailThreadId }) => {
    const row = await ctx.db.get(id);
    if (!row || row.status === "sent") return null;
    if (row.token !== token) return null;
    if (row.gmailConnectionId && (await ctx.db.get(row.gmailConnectionId)))
      await ctx.db.patch(row.gmailConnectionId, { sendProblem: undefined });
    const transitReview =
      row.change?.kind === "shippedCancel" ||
      (row.reassessment &&
        (row.plan?.intent === "followup_transit_request" ||
          row.plan?.intent === "followup_pickup_inquiry"));
    const inquiry = Boolean(
      transitReview ||
        row.reassessment?.teamNote ||
        row.claim?.wait ||
        row.refund?.wait ||
        row.incident?.reason ||
        (row.change && isRequest(row.change.kind)),
    );
    const accepted = row.returnStep?.action === "accepted" ? row.returnStep : null;
    await ctx.db.patch(id, {
      gmailThreadId,
      status: "sent",
      providerId,
      sentAt: Date.now(),
      ticketStatusAfterReply: accepted || inquiry ? "open" : "waiting_customer",
      token: undefined,
      reason: undefined,
    });
    if (providerId && row.sendProvider === "gmail")
      await ctx.scheduler.runAfter(5000, internal.savTickets.reconcileCopies, {
        primary: row.receiptId,
      });
    if (row.reassessment?.missingOrder && row.plan?.intent === "followup_missing_contact_shipped")
      await ctx.scheduler.runAfter(0, internal.orderContact.fill, { id });
    const receipt = await ctx.db.get(row.receiptId);
    if (receipt) {
      await recordTicketActivity(
        ctx,
        receipt,
        "reply_sent",
        replyActor(row),
        row.generatedDraft ? "À partir d’un brouillon de l’IA" : undefined,
        row._id,
      );
      if (row.returnStep?.action === "instructions" || row.approvedBy || row.reassessment?.reviewed)
        await instructionsSent(ctx, receipt, row);
      if (accepted?.offer) {
        const now = Date.now();
        const amount = (Math.round((accepted.cents * accepted.offer) / 100) / 100).toFixed(2);
        await ctx.db.patch(receipt._id, {
          humanReview: {
            status: "open",
            reason: "sensitive_request",
            requiresTeamAction: true,
            contextKey: (await humanReviewContext(ctx, receipt)).contextKey,
            createdAt: now,
            updatedAt: now,
            proposal: {
              ...reviewFallback(),
              summary:
                "Accord reçu pour conserver l’article et obtenir " +
                accepted.offer +
                " % (" +
                amount +
                " €).",
              solution:
                "Vérifier la commande et les remboursements existants dans Shopify. Valider et effectuer le remboursement une seule fois, puis confirmer au client. Aucun retour requis.",
              missingInformation: [],
            },
          },
        });
      } else if (row.reassessment?.teamNote) {
        const h = receipt.humanReview;
        if (h && !h.updatedBy && !h.draftUpdatedBy) {
          await ctx.db.patch(receipt._id, {
            caseNote: row.reassessment.teamNote,
            humanReview: { ...h, status: "open", requiresTeamAction: true, updatedAt: Date.now() },
          });
          await recordTicketActivity(
            ctx,
            receipt,
            "ticket_updated",
            aiActor,
            row.reassessment.teamNote,
          );
        }
      } else if (transitReview) {
        await flagInquiry(
          ctx,
          receipt,
          "Demande reçue avant livraison. Suivi envoyé, décision en attente.",
          "Conserver la date du premier message. Vérifier la rétractation, le délai convenu et les opérations Shopify. Informer le client de la suite sans attendre une seconde demande. Tout remboursement doit être validé et effectué manuellement.",
        );
      } else if (row.claim?.wait) {
        const claim = await ctx.db.get(row.claim.id);
        await flagInquiry(
          ctx,
          receipt,
          claim?.note ?? "Réclamation produit",
          "Consulter Réclamations produits et vérifier les dernières informations avant toute intervention.",
        );
      } else if (row.refund?.wait) {
        await flagInquiry(
          ctx,
          receipt,
          "Annulation vérifiée. Remboursement à valider dans Shopify.",
          "Vérifier et effectuer le remboursement manuellement. HandleFast surveille la transaction.",
        );
      } else if (row.change && inquiry) {
        await flagInquiry(
          ctx,
          receipt,
          "Demande envoyée à Flowpallet. Relance unique après 6 h sans réponse. Vérifier la décision et valider tout remboursement manuellement.",
        );
      } else if (inquiry) {
        await flagInquiry(
          ctx,
          receipt,
          row.incident?.urgent
            ? "Échéance de livraison au " +
                row.incident.urgent.by +
                ". Relance unique après 6 h. " +
                (row.incident.urgent.conditional
                  ? "Annulation uniquement après confirmation explicite de l’impossibilité avant expédition. Remboursement manuel."
                  : "")
            : "Demande de vérification envoyée à l’équipe logistique. Relance automatique prévue en l’absence de réponse ou de mouvement.",
        );
      } else if (!row.refund || !receipt.humanReview?.updatedBy)
        await markTicketAnswered(ctx, receipt, row.approvedBy);
      if (row.closure && receipt.closure) {
        await ctx.db.patch(receipt._id, {
          closure: { ...receipt.closure, state: "done", key: undefined },
        });
        await recordTicketActivity(
          ctx,
          receipt,
          "status_changed",
          aiActor,
          "Réponse de clôture · Process 10",
        );
      } else if (row.identification) await inquirySent(ctx, row);
      else if (row.claim) await claimSent(ctx, row);
      else if (row.refund) await refundSent(ctx, row);
      else if (accepted || row.change?.kind === "cancel") {
        const saved = await ctx.db.get(id);
        if (saved) await registerRefund(ctx, receipt, saved);
      }
    }
    const conversation = await ctx.db.get(row.conversationId);
    if (
      conversation &&
      (!conversation.ticketReceiptId || conversation.ticketReceiptId === row.receiptId)
    ) {
      const close =
        (row.closure || row.identification?.close || row.refund?.close) &&
        receipt &&
        !receipt.humanReview?.updatedBy &&
        receipt.ticketVisible !== false;
      if (close) {
        const updated = await ctx.db.get(receipt._id);
        if (updated?.humanReview)
          await ctx.db.patch(receipt._id, {
            humanReview: { ...updated.humanReview, status: "resolved" },
          });
        await ctx.db.patch(id, { ticketStatusAfterReply: "resolved" });
      }
      await ctx.db.patch(conversation._id, {
        status: close ? "closed" : accepted || inquiry ? "open" : "pending",
        updatedAt: Date.now(),
      });
    }
    if (
      receipt &&
      providerId &&
      row.sendProvider === "gmail" &&
      row.reassessment?.caseKey &&
      row.plan?.intent.startsWith("auto_case_") &&
      row.reassessment.teamNote
    ) {
      await startPending(ctx, id, row.plan.intent.slice("auto_case_".length));
    } else if (
      receipt?.casePending &&
      row.reassessment?.pending?.reply === receipt.casePending.reply
    ) {
      await ctx.db.patch(receipt._id, {
        casePending: row.returnStep ? undefined : { ...receipt.casePending, milestone: "sent" },
      });
    }
    return null;
  },
});

export const sendFailed = internalMutation({
  args: {
    id: v.id("automaticReplies"),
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
    if (row.closure) {
      const r = await ctx.db.get(row.receiptId);
      if (r) await stopClosure(ctx, r);
    } else if (row.identification) await stopInquiry(ctx, row.identification.id);
    else if (row.claim) await claimStop(ctx, row.claim.id);
    else if (row.refund) await refundStop(ctx, row.refund.id);
    const retry =
      !row.closure &&
      !row.identification &&
      !row.claim &&
      !row.refund &&
      retryable &&
      row.attempts < 3 &&
      Date.now() + 60_000 < row.expiresAt;
    const uncertain = Boolean(row.acceptanceUncertain || !definite);
    const status = retry ? "retrying" : uncertain ? "uncertain" : "failed";
    await ctx.db.patch(id, {
      status,
      token: undefined,
      acceptanceUncertain: uncertain,
      reason: retry ? "provider_retry" : uncertain ? "delivery_unknown" : "provider_rejected",
      nextAttemptAt: Date.now() + 60_000,
    });
    if (retry) await ctx.scheduler.runAfter(60_000, internal.automaticReplyProcessing.send, { id });
    else await ensureHumanReview(ctx, row.receiptId);
    return null;
  },
});

export const recover = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const status of ["queued", "generating", "ready", "sending", "retrying"] as const) {
      const rows = await ctx.db
        .query("automaticReplies")
        .withIndex("by_status_and_nextAttemptAt", (q) =>
          q.eq("status", status).lte("nextAttemptAt", Date.now()),
        )
        .take(10);
      for (const row of rows) {
        if (status === "generating" && (await retryGeneration(ctx, row))) continue;
        if (row.expiresAt <= Date.now() || status === "generating") {
          await stop(ctx, row, "processing_interrupted");
          continue;
        }
        if (status === "sending") {
          await ctx.db.patch(row._id, { acceptanceUncertain: true });
          await stop(ctx, row, "delivery_unknown");
          continue;
        }
        await ctx.scheduler.runAfter(
          0,
          status === "queued"
            ? internal.automaticReplyProcessing.prepare
            : internal.automaticReplyProcessing.send,
          { id: row._id },
        );
      }
    }
    return null;
  },
});

// A supplier investigation is deliberately kept in the team's queue after the acknowledgement.
export async function flagInquiry(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  summary: string,
  solution?: string,
) {
  if (
    receipt.expiresAt <= Date.now() ||
    receipt.humanReview?.updatedBy ||
    receipt.humanReview?.editedDraft !== undefined ||
    receipt.humanReview?.status === "resolved"
  )
    return;
  const now = Date.now();
  await ctx.db.patch(receipt._id, {
    humanReview: {
      status: "open",
      reason: "sensitive_request",
      requiresTeamAction: true,
      createdAt: receipt.humanReview?.createdAt ?? now,
      updatedAt: now,
      contextKey: (await humanReviewContext(ctx, receipt)).contextKey,
      proposal: {
        ...reviewFallback(summary),
        solution:
          solution ??
          "Consulter le dossier Flowpallet dans Commande et suivi. Vérifier la dernière réponse logistique avant de recontacter le client. Aucun remboursement ni renvoi automatique.",
        missingInformation: [],
      },
    },
  });
}

export const dueIncident = internalQuery({
  args: { id: v.id("automaticReplies") },
  returns: v.union(v.null(), incidentStep),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    return row?.incident &&
      ["ready", "retrying"].includes(row.status) &&
      row.nextAttemptAt <= Date.now()
      ? row.incident
      : null;
  },
});

// Revalidate after the 15 minute intervention window. Claim a single durable supplier write
// keyed by shop + order, even if the customer used two email threads or a worker was retried.
// An operator can replay an individually reviewed logistics question. No arbitrary
// recipient, copy, order action, compensation or conditional cancellation.
async function reviewedInquiry(
  ctx: MutationCtx,
  r: Doc<"emailReceipts">,
  generatedAt: number,
  revision?: number,
) {
  const blocked = { blocked: "context_or_deadline_changed" } as const;
  const h = r.humanReview,
    now = Date.now();
  if (
    requiresSavApproval() ||
    !env.FLOWPALLET_SAV ||
    r.source ||
    r.proactiveNoticeId ||
    r.relatedRequest ||
    r.automationBlock ||
    r.ticketVisible === false ||
    r.classificationJob ||
    !r.autoReplyEligibility?.eligible ||
    !h ||
    h.status !== "open" ||
    h.updatedBy ||
    h.job ||
    h.editedDraft !== undefined ||
    h.draftUpdatedBy ||
    h.generatedAt !== generatedAt ||
    generatedAt > now ||
    now - generatedAt > AUTO_REPLY_WINDOW ||
    now < r.receivedAt + AUTO_REPLY_DELAY ||
    !["delivery_issue", "tracking_issue", "delivery_deadline"].includes(
      r.classification?.category ?? "",
    )
  )
    return blocked;
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const policy = effectiveReplyPolicy(settings);
  if (
    !policy.enabled ||
    (revision !== undefined && revision !== policy.revision) ||
    !settings?.incidentsActivatedAt ||
    !settings.deadlinesActivatedAt ||
    !settings.changesActivatedAt ||
    generatedAt <
      Math.max(
        settings.incidentsActivatedAt,
        settings.deadlinesActivatedAt,
        settings.changesActivatedAt,
      )
  )
    return blocked;
  const target = await manualReplyTarget(ctx, r),
    gmail = await gmailConnection(ctx, r.shopId),
    shop = await ctx.db.get(r.shopId);
  if (
    !shop ||
    !gmail ||
    gmail.sendProblem ||
    !target ||
    target.from !== gmail.mailbox ||
    !target.from.endsWith("@gmail.com")
  )
    return blocked;
  const { message, from, to: sender } = target;
  if (
    !validMessageId(message.messageId) ||
    message.cc.length ||
    message.attachmentCount ||
    !message.gmailThreadId ||
    (await ctx.db.get(target.conversationId))?.ticketReceiptId !== r._id
  )
    return blocked;
  const auth = message.headers.find((x) => x.name === "authentication-results")?.value.trim() ?? "";
  const trusted = shopifyContactAddress(message)
    ? /^(?:mx\.google\.com|amazonses\.com);/i.test(auth) &&
      /\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(auth)
    : trustedBuyer(auth, sender);
  const context = await humanReviewContext(ctx, r),
    cache = context.cached,
    order = cache?.selected,
    ss = cache?.shipments.filter((s) => s.active) ?? [],
    shipment = ss[0];
  if (
    !trusted ||
    context.noReply ||
    context.warnings.length ||
    !context.orderSyncedAt ||
    now - context.orderSyncedAt > 86400000 ||
    context.contextKey !== h.contextKey ||
    !cache?.identityMatches ||
    cache.mode !== "automatic" ||
    !order ||
    order.email !== sender ||
    order.cancelled ||
    order.financialStatus !== "PAID" ||
    Number(order.refunded) !== 0 ||
    ss.length !== 1 ||
    !shipment ||
    !["InTransit", "Exception"].includes(shipment.status) ||
    !lastMovement(shipment) ||
    shipment.error ||
    !shipment.syncedAt ||
    now - shipment.syncedAt > 43200000
  )
    return blocked;
  return {
    blocked: null,
    incident: true,
    deadline: false,
    context,
    shop,
    from,
    sender,
    message,
    order,
    shipment,
    domain: cache.domain,
    revision: policy.revision,
    trusted,
  } as const;
}

export const releaseInquiry = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    generatedAt: v.number(),
    flow: flowResult,
    kind: v.union(v.literal("stalled"), v.literal("destination"), v.literal("relabel")),
    confirm: v.optional(v.string()),
  },
  returns: v.object({
    text: v.string(),
    supplier: v.string(),
    digest: v.string(),
    queued: v.boolean(),
  }),
  handler: async (ctx, { receiptId, generatedAt, flow, kind, confirm }) => {
    const r = await ctx.db.get(receiptId);
    if (!r) throw new ConvexError("Unavailable");
    const info = await reviewedInquiry(ctx, r, generatedAt);
    if (info.blocked !== null) throw new ConvexError("ReviewChanged");
    const { context, shop, from, sender, message, order, shipment, domain, revision } = info;
    const prev = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .first();
    const existing = await ctx.db
      .query("supplierCases")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", shop._id).eq("gid", order.gid))
      .first();
    if (
      prev ||
      existing ||
      !message.conversationId ||
      !validMessageId(message.messageId) ||
      (await holdRelated(ctx, r))
    )
      throw new ConvexError("AlreadyHandled");
    const language = savLanguage(context.customerLocale),
      now = Date.now(),
      body = readableText(message.text ?? message.snippet ?? "");
    const address = kind === "destination",
      relabel = kind === "relabel",
      urgent = address || relabel;
    if (
      (address ? language !== "de" : language !== "es") ||
      !language ||
      !body ||
      shipment.status !== (relabel ? "Exception" : "InTransit") ||
      (relabel && !/relabel/i.test(shipment.events[0]?.description ?? "")) ||
      (address && !/liefergebiet|zustellgebiet/i.test(body))
    )
      throw new ConvexError("NotApplicable");
    const decision = decideIncident({
      order,
      shipment,
      flow,
      domain,
      calendar: { timezone: context.timezone, holidays: context.holidays },
      language,
      intent: "incident",
      now,
      policy: false,
      reported: context.reportedNumber,
    });
    if (!decision || (!urgent && decision.step.reason !== 3)) throw new ConvexError("NoIncident");
    const step = decision.step;
    step.reviewedAt = generatedAt;
    step.deadline = true;
    step.expected = flow.parcels[0]?.expected;
    if (urgent) {
      const phrase = address
        ? body
            .match(/(?:am|bis zum)\s+\d{1,2}\.\d{1,2}\.\d{4}(?=[.\s]|$)/gi)
            ?.find((p) => /spätestens\s*$/i.test(body.slice(0, body.indexOf(p))))
        : body.match(/antes del s[áa]bado/i)?.[0];
      const when =
        phrase && resolveDeadline(body, phrase, relabel, r.receivedAt, context.timezone, language);
      if (!when || when.cutoff <= now || when.cutoff - now > 48 * 3600000)
        throw new ConvexError("CheckDate");
      step.urgent = { ...when, conditional: false, updated: order.sourceUpdatedAt, check: kind };
      step.reason = 3;
    }
    const url = context.trackingUrls[0];
    if (!url) throw new ConvexError("MissingLink");
    const response = address
      ? "Guten Tag,\n\nes tut mir leid, dass Sie noch auf das Geschenk für Ihre Enkelin warten. Die Kartenansicht allein bestätigt keine Änderung der Lieferadresse. Wir haben eine dringende Prüfung veranlasst, damit der Zustelldienst den Zielort und die Postleitzahl mit Ihrer Bestellung abgleicht.\n\nWir haben auch nachgefragt, ob die Zustellung bis zum gewünschten Termin noch möglich ist. Garantieren können wir das leider nicht. Sobald wir eine Rückmeldung haben, melden wir uns bei Ihnen.\n\nHier können Sie die Sendung verfolgen\n" +
        url +
        "\n\nMit freundlichen Grüßen"
      : relabel
        ? "Hola,\n\nEntiendo que necesitas el pedido antes del sábado. De momento no puedo garantizarte que llegue a tiempo. Hemos pedido una comprobación urgente del número de seguimiento tras el cambio de etiqueta y de la fecha de entrega prevista. Te avisaremos en cuanto recibamos la confirmación.\n\nUn saludo,"
        : "Buenos días,\n\nSentimos que sigas esperando tu pedido. El último movimiento confirmado corresponde a la entrega del paquete al transportista local. Esto no significa que ya esté en reparto. Como no hay nuevos movimientos, hemos abierto una consulta para localizarlo y solicitar una fecha de entrega. Te avisaremos en cuanto recibamos una respuesta.\n\nPuedes consultar el seguimiento aquí\n" +
          url +
          "\n\nUn saludo,";
    if (!urgent && !shipment.milestones?.localCourier) throw new ConvexError("NotLocal");
    const text = signSupportReply(response, serviceSignature(shop, language)),
      supplier = caseText(3, step.urgent);
    const subject =
      "Re: " +
      (message.subject ?? "")
        .replace(/[\r\n]/g, " ")
        .replace(/^re:\s*/i, "")
        .slice(0, 450);
    if (
      containsPrivateOrderLink(subject) ||
      hasDirectTrackingLink(subject) ||
      hasDirectTrackingLink(text) ||
      containsPrivateOrderLink(text)
    )
      throw new ConvexError("Unsafe");
    const digest = await sha256(
      JSON.stringify([
        receiptId,
        generatedAt,
        revision,
        from,
        sender,
        context.contextKey,
        step,
        subject,
        text,
        supplier,
      ]),
    );
    if (!confirm) return { text, supplier, digest, queued: false };
    if (confirm !== digest) throw new ConvexError("ReviewChanged");
    const id = await ctx.db.insert("automaticReplies", {
      receiptId,
      shopId: shop._id,
      conversationId: message.conversationId,
      status: "ready",
      revision,
      createdAt: now,
      expiresAt: Math.min(r.expiresAt, now + 300000),
      nextAttemptAt: now,
      attempts: 0,
      replyToken: crypto.randomUUID(),
      processVersion: PROCESS_VERSION,
      contextKey: context.contextKey,
      incident: step,
      plan: {
        intent: urgent ? "deadline" : "incident",
        customerLocale: language,
        confidence: r.classification?.confidence ?? 0,
        requiresAction: false,
      },
      payload: {
        text,
        from,
        to: [sender],
        reply_to: from,
        subject,
        headers: {
          "In-Reply-To": message.messageId,
          References: [...message.references, message.messageId]
            .filter(validMessageId)
            .slice(-20)
            .join(" "),
          "Auto-Submitted": "auto-replied",
        },
      },
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
    return { text, supplier, digest, queued: true };
  },
});

export const reserveIncident = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    before: v.optional(v.string()),
    flow: v.union(flowResult, v.null()),
    activeId: v.union(v.string(), v.null()),
  },
  returns: v.union(v.null(), v.object({ open: v.optional(v.id("supplierCases")) })),
  handler: async (ctx, { id, flow, activeId, before }) => {
    const row = await ctx.db.get(id);
    const step = row?.incident,
      now = Date.now();
    if (
      !row ||
      !step ||
      row.approvedBy ||
      !["ready", "retrying"].includes(row.status) ||
      row.nextAttemptAt > now
    )
      return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    const refreshed = row.reassessment ? await inspectAgain(ctx, receipt._id, id) : null;
    if (
      row.reassessment &&
      (!refreshed ||
        refreshed.reason !== null ||
        !refreshed.labelInquiryEnabled ||
        refreshed.revision !== row.revision ||
        refreshed.key !== row.reassessment.fingerprint ||
        row.plan?.intent !== "followup_pickup_inquiry" ||
        row.attempts ||
        now - row.reassessment.checkedAt > 60000 ||
        step.reason !== 8 ||
        step.urgent ||
        step.reviewedAt ||
        step.deadline ||
        step.input.name !== refreshed.order?.name ||
        step.number !== refreshed.shipment?.number ||
        step.status !== "InfoReceived" ||
        refreshed.shipment?.status !== step.status ||
        refreshed.scan !== step.lastScan ||
        !flow ||
        flow.stage !== "Shipped" ||
        flow.parcels.length !== 1 ||
        flow.parcels[0].degraded ||
        flow.parcels[0].number !== step.number ||
        flow.parcels[0].lastScan !== step.lastScan ||
        flow.parcels[0].status !== step.status)
    ) {
      await stop(ctx, row, "incident_changed");
      return null;
    }
    const info =
      refreshed?.reason === null
        ? {
            blocked: null,
            incident: true,
            deadline: false,
            trusted: false,
            sender: refreshed.to,
            from: refreshed.from,
            message: { conversationId: refreshed.conversationId },
            context: {
              contextKey: refreshed.key,
              cached: {
                selected: refreshed.order,
                domain: refreshed.domain,
                shipments: refreshed.shipment ? [refreshed.shipment] : [],
              },
            },
          }
        : step.reviewedAt
          ? await reviewedInquiry(ctx, receipt, step.reviewedAt, row.revision)
          : await inspect(ctx, receipt, row.revision);
    if (
      info.blocked !== null ||
      !(info.incident || (info.deadline && step.deadline)) ||
      info.context.contextKey !== row.contextKey ||
      info.context.cached?.selected?.gid !== step.input.gid ||
      info.context.cached?.domain !== step.input.domain ||
      step.input.shopId !== row.shopId ||
      row.processVersion !== PROCESS_VERSION ||
      row.expiresAt <= now ||
      now < receipt.receivedAt + AUTO_REPLY_DELAY ||
      row.attempts >= 3 ||
      row.plan?.requiresAction !== false ||
      !row.payload ||
      hasDirectTrackingLink(row.payload.text) ||
      hasDirectTrackingLink(row.payload.subject) ||
      info.message.conversationId !== row.conversationId ||
      info.sender !== row.payload?.to[0] ||
      info.from !== row.payload?.from
    ) {
      await stop(ctx, row, info.blocked ?? "context_or_deadline_changed");
      return null;
    }
    const current = await ctx.db
      .query("supplierCases")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", row.shopId).eq("gid", step.input.gid))
      .unique();
    if (current?.state === "opening" && current.replyId === row._id) return null;
    if (
      !flow ||
      flow.ticketUnavailable ||
      flow.trackingUnavailable ||
      flow.checkedAt > now ||
      now - flow.checkedAt > 60000 ||
      flowFingerprint(flow) !== step.fingerprint ||
      (step.deadline && step.expected !== flow.parcels[0]?.expected) ||
      (step.urgent?.conditional && (!info.trusted || !before)) ||
      (flow.parcels.some((p) => p.confirmLocally) &&
        !info.context.cached?.shipments.some(
          (s) => s.active && s.number === step.number && lastMovement(s),
        )) ||
      ((!!activeId || !!flow.ticket || current) &&
        !(
          step.reason &&
          current?.state === "open" &&
          current.replyId === id &&
          current.ticketId === activeId &&
          !!flow.ticket
        ))
    ) {
      await stop(ctx, row, "incident_changed");
      return null;
    }
    if (step.reason && !current) {
      const open = await ctx.db.insert("supplierCases", {
        supplierSeen: "pending",
        shopId: row.shopId,
        gid: step.input.gid,
        input: step.input,
        fingerprint: step.fingerprint,
        replyId: id,
        reason: step.reason,
        urgent: step.urgent,
        before,
        state: "opening",
        nextCheck: now + 120000,
        note: "Ouverture en cours",
      });
      return { open };
    }
    await ctx.db.patch(id, { incident: { ...step, verifiedAt: now } });
    return {};
  },
});

export const finishInquiry = internalMutation({
  args: { caseId: v.id("supplierCases"), ticketId: v.union(v.null(), v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { caseId, ticketId }) => {
    const item = await ctx.db.get(caseId);
    if (item?.state !== "opening") return false;
    const row = await ctx.db.get(item.replyId),
      now = Date.now();
    const receipt = row && (await ctx.db.get(row.receiptId));
    const calendar = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", item.shopId))
      .unique();
    const eligible =
      !!ticketId && row?.status === "ready" && !!row.incident && !!receipt && row.expiresAt > now;
    const note = eligible
      ? item.urgent
        ? "Livraison demandée au plus tard le " +
          item.urgent.by +
          ". Vérification urgente en cours."
        : "Demande de vérification ouverte."
      : ticketId
        ? "Dossier ouvert après une reprise manuelle. Vérifier avant toute réponse."
        : "Ouverture Flowpallet non confirmée. Vérifier le dossier avant toute nouvelle demande.";
    await ctx.db.patch(caseId, {
      ticketId: ticketId ?? undefined,
      state: eligible ? "open" : "review",
      note,
      openedAt: ticketId ? now : undefined,
      nextCheck: eligible ? now + (item.urgent?.conditional ? 300000 : 3600000) : undefined,
      remindAt: eligible
        ? item.urgent
          ? now + changeDelay
          : reminderDue(now, {
              timezone: calendar?.timezone ?? "Europe/Paris",
              holidays: calendar?.holidays ?? [],
            })
        : undefined,
    });
    if (!eligible || !row?.incident) {
      if (row?.status === "ready") await stop(ctx, row, "supplier_unconfirmed");
      if (receipt) await flagInquiry(ctx, receipt, note);
      return false;
    }
    await ctx.db.patch(row._id, { incident: { ...row.incident, verifiedAt: now } });
    return true;
  },
});

// Process 04 reserves the supplier request immediately. Only the email waits 15 minutes.
export const changeSource = internalQuery({
  args: { id: v.id("automaticReplies"), refunded: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({
      connectionId: v.id("shopifyConnections"),
      generation: v.string(),
      updatedAt: v.number(),
      gmail: v.optional(gmailTarget),
      payload: v.optional(emailPayload),
      email: v.string(),
    }),
  ),
  handler: async (ctx, { id, refunded }) => {
    const row = await ctx.db.get(id),
      input = row?.change?.input ?? (row?.incident?.deadline ? row.incident.input : undefined);
    if (!row || !input || row.approvedBy || !["ready", "sent", "retrying"].includes(row.status))
      return null;
    const o = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", row.shopId).eq("gid", input.gid))
      .unique();
    if (
      !o?.email ||
      (!refunded && row.incident?.urgent && row.incident.urgent.updated !== o.sourceUpdatedAt) ||
      (refunded
        ? row.status !== "sent" ||
          row.change?.kind !== "cancel" ||
          !o.cancelled ||
          o.financialStatus !== "REFUNDED" ||
          !(Number(o.refunded) > 0)
        : o.cancelled || o.financialStatus !== "PAID" || Number(o.refunded) !== 0) ||
      o.name !== input.name ||
      o.email !== row.payload?.to[0]
    )
      return null;
    return {
      connectionId: o.connectionId,
      generation: o.generation,
      updatedAt: o.sourceUpdatedAt,
      gmail:
        row.incident?.urgent?.conditional &&
        row.gmailThreadId &&
        row.gmailConnectionId &&
        row.sentAt
          ? { threadId: row.gmailThreadId, id: row.gmailConnectionId, after: row.sentAt }
          : undefined,
      payload: row.incident?.urgent?.conditional ? row.payload : undefined,
      email: o.email,
    };
  },
});
export const reserveChange = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    input: flowInput,
    meta: v.union(changeMeta, v.null()),
    flow: v.union(flowResult, v.null()),
  },
  returns: v.union(v.null(), v.id("supplierCases")),
  handler: async (ctx, { id, input, meta, flow }) => {
    const row = await ctx.db.get(id),
      step = row?.change,
      now = Date.now();
    if (!row || !step?.input || row.status !== "ready" || row.approvedBy || !isRequest(step.kind))
      return null;
    const r = await ctx.db.get(row.receiptId);
    if (!r) return null;
    const gid = step.input.gid;
    const current = await ctx.db
      .query("supplierCases")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", row.shopId).eq("gid", gid))
      .unique();
    if (current?.replyId === id) return null;
    const info = await inspect(ctx, r, row.revision);
    if (
      current ||
      !meta ||
      meta.kind !== step.kind ||
      info.blocked !== null ||
      !info.change ||
      !info.trusted ||
      row.attempts !== 0 ||
      row.plan?.requiresAction !== false ||
      row.processVersion !== PROCESS_VERSION ||
      row.expiresAt <= now ||
      now - row.createdAt > 5 * 60000 ||
      info.context.contextKey !== row.contextKey ||
      info.sender !== row.payload?.to[0] ||
      info.from !== row.payload?.from ||
      info.message.conversationId !== row.conversationId ||
      info.context.cached?.selected?.gid !== input.gid ||
      input.gid !== step.input.gid ||
      input.domain !== step.input.domain ||
      input.shopId !== row.shopId ||
      input.name !== step.input.name ||
      !flow ||
      flow.ticket ||
      flow.trackingUnavailable ||
      flow.ticketUnavailable ||
      flow.checkedAt > now ||
      now - flow.checkedAt > 60000 ||
      !step.fingerprint ||
      flowFingerprint(flow) !== step.fingerprint
    ) {
      await stop(ctx, row, "change_unverified");
      return null;
    }
    return ctx.db.insert("supplierCases", {
      supplierSeen: "pending",
      shopId: row.shopId,
      gid: input.gid,
      input,
      replyId: id,
      reason: step.kind === "cancel" ? 11 : step.kind === "address" ? 9 : 10,
      change: meta,
      fingerprint: step.fingerprint,
      state: "opening",
      note: "Demande de modification ou d’annulation en cours.",
      nextCheck: now + 120000,
    });
  },
});
export const finishChange = internalMutation({
  args: { caseId: v.id("supplierCases"), ticketId: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { caseId, ticketId }) => {
    const c = await ctx.db.get(caseId);
    if (!c?.change || c.state !== "opening") return null;
    const row = await ctx.db.get(c.replyId),
      now = Date.now();
    const ok =
      ticketId && row?.status === "ready" && !row.approvedBy && row.change?.kind === c.change.kind;
    const note = ok
      ? (c.change.kind === "cancel" ? "Annulation demandée." : "Modification demandée.") +
        " En attente de confirmation de Flowpallet."
      : ticketId
        ? "Demande transmise. Vérifier la suite manuellement."
        : "Transmission incertaine. Consulter Flowpallet avant de réessayer.";
    await ctx.db.patch(caseId, {
      ticketId: ticketId ?? undefined,
      openedAt: ticketId ? now : undefined,
      state: ok ? "open" : "review",
      note,
      nextCheck: ok ? now + 15 * 60000 : undefined,
      remindAt: ok ? now + changeDelay : undefined,
    });
    if (!ok && row?.status === "ready") {
      await stop(ctx, row, "supplier_unconfirmed");
      const r = await ctx.db.get(row.receiptId);
      if (r) await flagInquiry(ctx, r, note);
    }
    return null;
  },
});
export const dueChange = internalQuery({
  args: { id: v.id("automaticReplies") },
  returns: v.union(
    v.null(),
    v.object({
      input: flowInput,
      ticketId: v.optional(v.string()),
      change: v.optional(changeMeta),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (
      !row?.change?.input ||
      row.approvedBy ||
      !["ready", "retrying"].includes(row.status) ||
      row.nextAttemptAt > Date.now()
    )
      return null;
    const c = await ctx.db
      .query("supplierCases")
      .withIndex("by_replyId", (q) => q.eq("replyId", id))
      .unique();
    return { input: row.change.input, ticketId: c?.ticketId, change: c?.change };
  },
});
export const verifyChange = internalMutation({
  args: {
    id: v.id("automaticReplies"),
    flow: v.union(flowResult, v.null()),
    activeId: v.union(v.string(), v.null()),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, flow, activeId }) => {
    const row = await ctx.db.get(id),
      now = Date.now();
    if (
      !row?.change?.input ||
      !["ready", "retrying"].includes(row.status) ||
      row.approvedBy ||
      row.nextAttemptAt > now
    )
      return false;
    const c = await ctx.db
      .query("supplierCases")
      .withIndex("by_replyId", (q) => q.eq("replyId", id))
      .unique();
    if (
      !flow ||
      flow.trackingUnavailable ||
      flow.ticketUnavailable ||
      flow.checkedAt > now ||
      now - flow.checkedAt > 60000 ||
      flowFingerprint(flow) !== row.change.fingerprint ||
      (isRequest(row.change.kind)
        ? !activeId ||
          !flow.ticket ||
          c?.state !== "open" ||
          c.ticketId !== activeId ||
          c.change?.kind !== row.change.kind
        : !!activeId || !!flow.ticket || !!c)
    ) {
      await stop(ctx, row, "change_unverified");
      return false;
    }
    await ctx.db.patch(id, { change: { ...row.change, verifiedAt: now } });
    return true;
  },
});

// Called only after a live Flowpallet detail match and an independent Shopify read.
// Reserve exactly one final Gmail message. A concurrent agent reply wins the same transaction.
export const claimConfirmation = internalMutation({
  args: {
    caseId: v.id("supplierCases"),
    replyId: v.id("automaticReplies"),
    ticketId: v.string(),
    checkedAt: v.number(),
  },
  returns: v.union(
    v.null(),
    v.object({
      id: v.id("automaticReplies"),
      token: v.string(),
      gmail: gmailTarget,
      payload: emailPayload,
    }),
  ),
  handler: async (ctx, { caseId, replyId, ticketId, checkedAt }) => {
    const now = Date.now();
    const c = await ctx.db.get(caseId);
    if (
      !c?.change ||
      !c.nextCheck ||
      !c.openedAt ||
      now - c.openedAt > 14 * 86400000 ||
      c.replyId !== replyId ||
      c.ticketId !== ticketId ||
      !["open", "reminded", "answered", "closed"].includes(c.state) ||
      c.change.kind === "reduce" ||
      checkedAt > now ||
      now - checkedAt > 60000
    )
      return null;
    const row = await ctx.db.get(replyId);
    if (
      !row?.payload ||
      row.status !== "sent" ||
      !row.sentAt ||
      !row.gmailThreadId ||
      row.shopId !== c.shopId ||
      row.approvedBy ||
      row.change?.kind !== c.change.kind ||
      row.processVersion !== PROCESS_VERSION ||
      row.change.input?.gid !== c.gid ||
      row.ticketStatusAfterReply !== "open"
    )
      return null;
    if (row.change?.kind === "cancel") {
      const refund = await forReceipt(ctx, row.receiptId);
      if (refund) {
        if (refund.parent === replyId && refund.state === "watch") {
          await ctx.db.patch(refund._id, {
            supplierConfirmed: true,
            nextCheck: refund.token ? refund.nextCheck : now,
          });
          await ctx.db.patch(caseId, {
            state: "closed",
            nextCheck: undefined,
            note: "Annulation confirmée. Suivi de la transaction par le process 07.",
          });
        }
        return null;
      }
    }
    const r = await ctx.db.get(row.receiptId);
    const chat = await ctx.db.get(row.conversationId);
    const review = r?.humanReview;
    const latest = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", row.receiptId))
      .order("desc")
      .first();
    if (
      !r ||
      r.ticketVisible === false ||
      r.expiresAt <= now ||
      !chat ||
      chat.status !== "open" ||
      (chat.ticketReceiptId && chat.ticketReceiptId !== r._id) ||
      latest?._id !== replyId ||
      !review?.requiresTeamAction ||
      review.status !== "open" ||
      review.updatedBy ||
      review.editedDraft !== undefined ||
      review.job
    ) {
      await ctx.db.patch(caseId, {
        state: "closed",
        nextCheck: undefined,
        note: "Commande modifiée. Vérifier la suite du dossier repris par l’équipe.",
      });
      return null;
    }
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    const gmail = await gmailConnection(ctx, c.shopId);
    const shop = await ctx.db.get(c.shopId);
    const target = await manualReplyTarget(ctx, r);
    const lang = savLanguage(row.plan?.customerLocale);
    if (
      !lang ||
      !shop ||
      !env.FLOWPALLET_SAV ||
      requiresSavApproval() ||
      !policy.enabled ||
      row.revision !== policy.revision ||
      !settings?.changesActivatedAt ||
      !settings.incidentsActivatedAt ||
      r.receivedAt <
        Math.max(
          settings.changesActivatedAt,
          settings.incidentsActivatedAt,
          settings.autoReplyActivatedAt ?? Infinity,
        ) ||
      !gmail ||
      gmail.sendProblem ||
      gmail.scanSince ||
      gmail._id !== row.gmailConnectionId ||
      !target ||
      target.conversationId !== row.conversationId ||
      target.from !== row.payload.from ||
      target.to !== row.payload.to[0] ||
      target.from !== gmail.mailbox ||
      row.payload.to.length !== 1
    )
      return null;
    const o = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", c.shopId).eq("gid", c.gid))
      .unique();
    const conn = o && (await ctx.db.get(o.connectionId));
    const cancelled = c.change.kind === "cancel";
    if (
      !o ||
      o.email !== target.to ||
      o.name !== c.input.name ||
      conn?.status !== "active" ||
      conn.domain !== c.input.domain ||
      conn.generation !== o.generation ||
      conn.error ||
      (cancelled
        ? !o.cancelled || o.financialStatus !== "REFUNDED" || !(Number(o.refunded) > 0)
        : !c.change.target ||
          o.cancelled ||
          o.financialStatus !== "PAID" ||
          Number(o.refunded) !== 0)
    )
      return null;
    const token = crypto.randomUUID();
    const payload = {
      ...row.payload,
      text: signSupportReply(confirmedCopy(lang, cancelled), serviceSignature(shop, lang)),
    };
    const id = await ctx.db.insert("automaticReplies", {
      status: "sending",
      sendProvider: "gmail",
      gmailConnectionId: gmail._id,
      token,
      payload,
      receiptId: r._id,
      conversationId: row.conversationId,
      shopId: c.shopId,
      revision: policy.revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      attempts: 1,
      firstAttemptAt: now,
      nextAttemptAt: now + AUTO_REPLY_LEASE,
      expiresAt: Math.min(r.expiresAt, now + AUTO_REPLY_WINDOW),
    });
    await ctx.db.patch(caseId, {
      state: "closed",
      nextCheck: undefined,
      note: cancelled
        ? "Annulation et remboursement intégral vérifiés."
        : "Modification vérifiée sur la commande.",
    });
    return {
      id,
      token,
      gmail: { id: gmail._id, threadId: row.gmailThreadId, after: row.sentAt },
      payload,
    };
  },
});

export const dueProduct = internalQuery({
  args: { id: v.id("automaticReplies") },
  returns: v.union(v.null(), v.object({ shopId: v.id("shops"), step: productStep })),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    return row?.product &&
      ["ready", "retrying"].includes(row.status) &&
      row.nextAttemptAt <= Date.now()
      ? { shopId: row.shopId, step: row.product }
      : null;
  },
});
export const checkedProduct = internalMutation({
  args: { id: v.id("automaticReplies"), valid: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, valid }) => {
    const row = await ctx.db.get(id);
    if (
      !row?.product ||
      !["ready", "retrying"].includes(row.status) ||
      row.nextAttemptAt > Date.now()
    )
      return null;
    if (!valid) await stop(ctx, row, "product_changed");
    else await ctx.db.patch(id, { product: { ...row.product, verifiedAt: Date.now() } });
    return null;
  },
});

// A deployment operator can review a specific reply to a specific inbound
// message. A preview is not a reservation. Recheck at commit and at dispatch.
async function reviewSource(
  ctx: MutationCtx,
  receiptId: Id<"emailReceipts">,
  skip?: Id<"automaticReplies">,
  allowVerifiedForm = false,
) {
  const r = await ctx.db.get(receiptId),
    h = r?.humanReview;
  if (
    requiresSavApproval() ||
    !r?.ticketVisible ||
    h?.status !== "open" ||
    h.job ||
    h.editedDraft !== undefined ||
    h.updatedBy ||
    r.source ||
    r.relatedRequest ||
    r.automationBlock === "duplicate_request" ||
    Date.now() < r.receivedAt + AUTO_REPLY_DELAY ||
    Date.now() - r.receivedAt > 14 * 86400000
  )
    return null;
  const shop = await ctx.db.get(r.shopId);
  const policy = effectiveReplyPolicy(
    await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique(),
  );
  const g = await gmailConnection(ctx, r.shopId);
  if (!shop || !policy.enabled || !g || shop.organizationId !== r.organizationId) return null;
  const rows = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .take(10);
  const previous = rows.filter((x) => x._id !== skip);
  if (
    rows.length >= 10 ||
    previous.some(
      (x) =>
        x.acceptanceUncertain ||
        x.providerId ||
        x.sentAt ||
        !["cancelled", "failed"].includes(x.status) ||
        (x.attempts && x.reason !== "provider_rejected"),
    )
  )
    return null;
  const parent = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (
    !parent?.conversationId ||
    parent.shopId !== r.shopId ||
    parent.cc.length ||
    !validMessageId(parent.messageId)
  )
    return null;
  const conversation = await ctx.db.get(parent.conversationId);
  if (conversation?.ticketReceiptId !== receiptId) return null;
  // A verified, later customer reply to a delivery notice can be handled
  // on the same thread. Never contact the notice recipient by inference.
  if (r.proactiveNoticeId) {
    const n = await ctx.db.get(r.proactiveNoticeId);
    const order = n && (await ctx.db.get(n.orderId));
    if (
      !n ||
      !order ||
      n.shopId !== r.shopId ||
      order.shopId !== r.shopId ||
      order.organizationId !== r.organizationId ||
      n.orderGid !== order.gid ||
      n.status !== "sent" ||
      !n.sentAt ||
      n.sentAt >= r.receivedAt ||
      !n.providerId ||
      n.sendProvider !== "gmail" ||
      n.gmailConnectionId !== g._id ||
      !n.gmailThreadId ||
      n.gmailThreadId !== parent.gmailThreadId ||
      !n.email ||
      order.email !== n.email ||
      caseBuyer(parent) !== n.email ||
      parent.from.address.toLowerCase() !== n.email ||
      r.automaticReplySuppressed ||
      r.classification?.category !== "delivery_issue" ||
      r.automationBlock === "human_takeover"
    )
      return null;
  }
  const last = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) =>
      q.eq("conversationId", parent.conversationId),
    )
    .order("desc")
    .first();
  let prior: string | undefined;
  if (
    last?.direction === "outbound" &&
    last.receiptId &&
    previous.some((x) => x.reason === "provider_rejected")
  ) {
    const copy = await ctx.db.get(last.receiptId);
    if (copy?.gmail?.sent && copy.gmail.threadId === parent.gmailThreadId)
      prior = copy.key.split(":").at(-1);
  }
  if (
    previous.some((x) => x.attempts) &&
    !prior &&
    !(
      r.classification?.category === "presales" &&
      parent.text &&
      purchaseQuestion(parent.text) &&
      trustedBuyer(
        parent.headers.find((x) => x.name === "authentication-results")?.value.trim() ?? "",
        parent.from.address.toLowerCase(),
      ) &&
      previous.filter((x) => x.attempts).length === 1 &&
      previous.some(
        (x) =>
          x.status === "failed" &&
          x.reason === "provider_rejected" &&
          x.acceptanceUncertain === false &&
          x.attempts === 1 &&
          x.sendProvider === "gmail" &&
          x.reassessment?.reviewed &&
          x.payload?.to[0] === parent.from.address.toLowerCase() &&
          x.payload.from === g.mailbox,
      )
    ) &&
    !(
      previous.length === 1 &&
      previous[0].reason === "provider_rejected" &&
      previous[0].attempts === 1 &&
      previous[0].acceptanceUncertain === false &&
      previous[0].sendProvider === "gmail" &&
      !parent.gmailThreadId &&
      !r.gmailCopy &&
      parent.from.address.toLowerCase() === previous[0].payload?.to[0] &&
      previous[0].payload?.from === g.mailbox &&
      !previous[0].reassessment?.reviewed
    ) &&
    !(
      r.gmailCopy?.status === "sent" &&
      r.gmailCopy.sentMessageId &&
      parent.gmailThreadId &&
      previous.every(
        (x) =>
          !x.attempts ||
          (x.status === "failed" && x.sendProvider === "gmail" && x.acceptanceUncertain === false),
      )
    )
  )
    return null;
  const dest = await manualReplyTarget(
    ctx,
    r,
    prior ? { mailbox: g.mailbox, id: prior } : undefined,
  );
  if (
    !dest ||
    dest.from !== g.mailbox ||
    dest.to !== (allowVerifiedForm ? caseBuyer(parent) : parent.from.address.toLowerCase())
  )
    return null;
  const { from, to, conversationId } = dest;
  const key = await sha256(
    JSON.stringify([
      receiptId,
      h.updatedAt,
      parent._id,
      parent.messageId,
      last?._id,
      conversationId,
      shop._id,
      from,
      to,
      prior,
      policy.revision,
      previous.map((x) => [x._id, x.status, x.attempts]),
    ]),
  );
  return {
    r,
    shop,
    key,
    from,
    to,
    prior,
    conversationId,
    messageId: parent.messageId,
    references: parent.references,
    revision: policy.revision,
  };
}
const reviewedArgs = {
  receiptId: v.id("emailReceipts"),
  text: v.string(),
  subject: v.string(),
  language: v.union(v.literal("fr"), v.literal("es"), v.literal("de"), v.literal("en")),
  confirm: v.optional(v.string()),
};
export const reviewedFollowup = internalMutation({ args: reviewedArgs, handler: queueReviewed });
async function queueReviewed(
  ctx: MutationCtx,
  {
    receiptId,
    text,
    subject,
    language,
    confirm,
  }: {
    receiptId: Id<"emailReceipts">;
    text: string;
    subject: string;
    language: "fr" | "es" | "de" | "en";
    confirm?: string;
  },
  extra?: {
    caseKey: string;
    teamNote?: string;
    step?: Doc<"automaticReplies">["returnStep"];
    automaticCase?: { topic: string; confidence: number };
  },
) {
  const s = await reviewSource(ctx, receiptId, undefined, !!extra);
  if (
    !s ||
    !text.trim() ||
    text.length > 3500 ||
    !subject.trim() ||
    subject.length > 120 ||
    /[\r\n]/.test(subject) ||
    containsPrivateOrderLink(text + subject) ||
    hasDirectTrackingLink(text + subject)
  )
    return { state: "blocked" };
  const { r, shop, key, from, to, prior, conversationId, messageId, references, revision } = s;
  const depot = sentDestination(text);
  if (
    depot &&
    (!extra?.step || extra.step.action !== "instructions" || extra.step.destination !== depot)
  )
    return { state: "review" };
  const body = signSupportReply(text, serviceSignature(shop, language));
  const fingerprint = await sha256(JSON.stringify([key, body, subject, language, extra]));
  if (!confirm) return { state: "preview", fingerprint, shop: shop.name, to, from };
  if (confirm !== fingerprint || (await holdRelated(ctx, r))) return { state: "changed" };
  const now = Date.now();
  const id = await ctx.db.insert("automaticReplies", {
    shopId: r.shopId,
    receiptId,
    conversationId,
    revision,
    processVersion: PROCESS_VERSION,
    createdAt: now,
    expiresAt: Math.min(r.expiresAt, now + 300000),
    nextAttemptAt: now,
    status: "ready",
    attempts: 0,
    replyToken: crypto.randomUUID(),
    contextKey: key,
    returnStep: extra?.step,
    reassessment: {
      reviewed: true,
      fingerprint: key,
      prior,
      checkedAt: now,
      caseKey: extra?.caseKey,
      teamNote: extra?.teamNote,
    },
    plan: {
      intent: extra?.automaticCase
        ? "auto_case_" + extra.automaticCase.topic
        : extra?.caseKey
          ? "case_followup"
          : "reviewed_followup",
      requiresAction: false,
      confidence: extra?.automaticCase?.confidence ?? 1,
      customerLocale: language,
    },
    payload: {
      from,
      to: [to],
      reply_to: from,
      text: body,
      subject: "Re: " + subject,
      headers: {
        "In-Reply-To": messageId,
        References: [...references, messageId].filter(validMessageId).slice(-20).join(" "),
        "Auto-Submitted": "auto-replied",
        "X-Auto-Response-Suppress": "All",
        "X-HandleFast-Auto-Reply": "1",
      },
    },
  });
  await ctx.db.patch(conversationId, { autoReplyReservedAt: now });
  await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
  return { state: "queued", id };
}

import { updateText } from "./lib/supplierUpdates";

const updateSource = v.union(v.id("flowWatches"), v.id("supplierCases"));
type Source = typeof updateSource.type;
async function originForUpdate(ctx: MutationCtx, source: Source) {
  const record = await ctx.db.get(source);
  if (!record) return null;
  if ("anchor" in record)
    return {
      record,
      input: record.input,
      ticket: record.ticket,
      receiptId: record.receiptId,
      phone: !!record.verifiedPhone,
      revision: record.revision,
    };
  const reply = await ctx.db.get(record.replyId);
  if (
    !reply ||
    !record.ticketId ||
    record.state === "closed" ||
    reply.status !== "sent" ||
    record.shopId !== record.input.shopId ||
    record.gid !== record.input.gid
  )
    return null;
  return {
    record,
    input: record.input,
    ticket: record.ticketId,
    receiptId: reply.receiptId,
    phone: false,
    revision: reply.revision,
  };
}
async function updateContext(
  ctx: MutationCtx,
  source: Source,
  ticket: string,
  event: string,
  kind: string,
  number?: string,
  skip?: Id<"automaticReplies">,
) {
  const origin = await originForUpdate(ctx, source);
  if (!origin || origin.ticket !== ticket || !origin.receiptId || requiresSavApproval())
    return "source";
  const { record, input, receiptId } = origin;
  if (skip && record.supplierSeen !== event) return "changed";
  const r = await ctx.db.get(receiptId),
    h = r?.humanReview;
  if (
    !r?.ticketVisible ||
    r.shopId !== input.shopId ||
    r.relatedRequest ||
    r.automationBlock === "duplicate_request" ||
    !h ||
    !["waiting_customer", "open"].includes(h.status) ||
    h.job ||
    h.editedDraft !== undefined ||
    h.draftUpdatedBy ||
    Date.now() < r.receivedAt + AUTO_REPLY_DELAY
  )
    return "review";
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const policy = effectiveReplyPolicy(settings);
  const shop = await ctx.db.get(r.shopId),
    g = await gmailConnection(ctx, r.shopId);
  if (
    !shop ||
    shop.organizationId !== r.organizationId ||
    !policy.enabled ||
    policy.revision !== origin.revision ||
    !g ||
    g.sendProblem ||
    !g.mailbox.endsWith("@gmail.com")
  )
    return "policy";
  const o = await ctx.db
    .query("shopifyOrders")
    .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", r.shopId).eq("gid", input.gid))
    .unique();
  const conn = o && (await ctx.db.get(o.connectionId));
  if (
    !o ||
    o.name !== input.name ||
    o.organizationId !== r.organizationId ||
    o.cancelled ||
    o.financialStatus !== "PAID" ||
    Number(o.refunded) !== 0 ||
    conn?.status !== "active" ||
    conn.shopId !== r.shopId ||
    conn.generation !== o.generation ||
    conn.domain !== input.domain ||
    conn.error ||
    !conn.syncedAt ||
    Date.now() - conn.syncedAt > 3600000 ||
    !trackingUpdateShop(input.domain)
  )
    return "order";
  const link = await ctx.db
    .query("orderLinks")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (link && link.orderId !== o._id) return "link";
  const all = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .take(12);
  const rows = all.filter(
    (a) =>
      a._id !== skip &&
      !(
        !a.providerId &&
        !a.sentAt &&
        !a.acceptanceUncertain &&
        ((a.status === "cancelled" && !a.attempts) ||
          (kind === "reviewed" &&
            a.status === "failed" &&
            a.reason === "provider_rejected" &&
            a.acceptanceUncertain === false &&
            a.reassessment?.supplier?.event === event))
      ),
  );
  if (
    all.length >= 12 ||
    rows.some(
      (a) =>
        a.acceptanceUncertain ||
        a.status !== "sent" ||
        a.sendProvider !== "gmail" ||
        !a.providerId ||
        a.gmailConnectionId !== g._id ||
        a.shopId !== r.shopId ||
        a.reassessment?.supplier?.event === event,
    )
  )
    return "previous";
  const last = rows[0];
  if (!last?.providerId || !last.payload || !last.sentAt) return "no_prior";
  if (
    h.updatedBy &&
    !(
      origin.phone &&
      h.status === "waiting_customer" &&
      last.approvedBy === h.updatedBy &&
      last.sentAt === h.updatedAt
    )
  )
    return "review";
  const earlier = rows.slice(1).map((a) => a.providerId as string);
  const dest = await manualReplyTarget(ctx, r, {
    id: last.providerId,
    mailbox: g.mailbox,
    earlier,
  });
  if (
    !dest ||
    dest.from !== g.mailbox ||
    rows.some(
      (a) =>
        a.conversationId !== dest.conversationId ||
        a.payload?.from !== dest.from ||
        a.payload.to.length !== 1 ||
        a.payload.to[0] !== dest.to,
    )
  )
    return "recipient";
  if (!dest.message.gmailThreadId && !last.gmailThreadId) return "thread";
  const refs = emailOrderReferences(dest.message);
  if (
    refs.length > 1 ||
    refs.some((ref) => ref !== o.name.replace(/^#/, "").toUpperCase()) ||
    (o.email ? o.email !== dest.to : !origin.phone || refs.length !== 1)
  )
    return "identity";
  const conversation = await ctx.db.get(dest.conversationId);
  if (
    !conversation ||
    conversation.ticketReceiptId !== receiptId ||
    conversation.status === "closed"
  )
    return "conversation";
  const other = await ctx.db
    .query("supportConversations")
    .withIndex("by_shopId_and_customerEmail", (q) =>
      q.eq("shopId", o.shopId).eq("customerEmail", dest.to),
    )
    .take(30);
  if (
    other.length === 30 ||
    other.some(
      (c) => c._id !== conversation._id && c.status !== "closed" && c.lastMessageAt > last.sentAt!,
    )
  )
    return "other_thread";
  if (
    kind !== "reviewed" &&
    (["refund", "cancellation", "product_issue", "return_exchange"].includes(
      r.classification?.category ?? "",
    ) ||
      ("anchor" in record && record.claim) ||
      ("change" in record && record.change) ||
      ("urgent" in record && record.urgent?.conditional))
  )
    return "sensitive";
  if (kind === "phone" && !origin.phone) return "phone";
  if (kind === "stock" && (o.items.length !== 1 || o.items[0].quantity !== 1)) return "multiple";
  const active = (
    await ctx.db
      .query("orderShipments")
      .withIndex("by_orderId", (q) => q.eq("orderId", o._id))
      .take(20)
  ).filter((p) => p.active);
  if (
    kind !== "reviewed" &&
    (active.length > 1 ||
      active.some((p) => p.status === "Delivered" || p.generation !== o.generation) ||
      (number && active[0]?.number !== number) ||
      (kind === "stock" &&
        active.some((p) => !["InfoReceived", "NotFound", "Unavailable"].includes(p.status))))
  )
    return "tracking";
  const language = savLanguage(last.plan?.customerLocale ?? o.customerLocale);
  if (!language) return "language";
  const body = updateText(kind, language, input.domain, number);
  if (kind !== "reviewed" && !body) return "unknown";
  if (body && kind !== "reviewed") {
    const related = new Set([dest.conversationId, ...other.map((c) => c._id)]);
    const recent = await ctx.db
      .query("automaticReplies")
      .withIndex("by_shopId_and_gmailThreadId", (q) =>
        q
          .eq("shopId", r.shopId)
          .eq("gmailThreadId", dest.message.gmailThreadId ?? last.gmailThreadId),
      )
      .order("desc")
      .take(40);
    const duplicate = (a: Doc<"automaticReplies">) =>
      a._id !== skip &&
      (a.status === "sent" || !!a.acceptanceUncertain) &&
      ((a.reassessment?.supplier?.ticket === ticket &&
        a.reassessment.supplier.kind === kind &&
        a.reassessment.supplier.number === number) ||
        repeatedUpdate(body, [a.payload?.text ?? ""]));
    if (recent.some(duplicate)) return "duplicate";
    for (const id of related) {
      const history = await ctx.db
        .query("automaticReplies")
        .withIndex("by_conversationId", (q) => q.eq("conversationId", id))
        .order("desc")
        .take(40);
      if (
        history.some(
          (a) => a.shopId === r.shopId && a.payload?.to.includes(dest.to) && duplicate(a),
        )
      )
        return "duplicate";
    }
  }
  const key = await sha256(
    JSON.stringify([
      source,
      ticket,
      event,
      kind,
      number,
      record.input,
      receiptId,
      last.gmailThreadId,
      h.updatedAt,
      conversation.lastMessageAt,
      o.sourceUpdatedAt,
      active.map((p) => [p.number, p.status]),
      rows.map((a) => a._id),
      g._id,
      dest.from,
      dest.to,
      policy.revision,
    ]),
  );
  return {
    key,
    last,
    earlier,
    dest,
    r,
    shop,
    language,
    body,
    revision: policy.revision,
    prior: last.providerId,
    payload: last.payload,
  };
}
export const supplierUpdate = internalMutation({
  args: {
    source: updateSource,
    ticket: v.string(),
    event: v.string(),
    kind: v.string(),
    number: v.optional(v.string()),
    manual: v.optional(v.string()),
    mode: v.union(v.literal("auto"), v.literal("preview"), v.literal("commit")),
    confirm: v.optional(v.string()),
  },
  handler: async (ctx, { source, ticket, event, kind, number, manual, mode, confirm }) => {
    const origin = await originForUpdate(ctx, source);
    if (!origin || origin.ticket !== ticket) return { state: "source" };
    const { record } = origin;
    if (mode === "auto" && (manual || kind === "reviewed" || record.supplierSeen === event))
      return { state: "unchanged" };
    if (
      mode === "auto" &&
      !record.supplierSeen &&
      ("anchor" in record
        ? record.lastEvent && record.lastEvent < Date.now() - 60000
        : record.state === "answered" && record.openedAt && record.openedAt < Date.now() - 3600000)
    ) {
      await ctx.db.patch(source, { supplierSeen: event });
      return { state: "baseline" };
    }
    const data = await updateContext(ctx, source, ticket, event, kind, number);
    if (typeof data === "string") return { state: data };
    const { key, last, earlier, dest, r, shop, language, body, revision, prior, payload } = data;
    const content = kind === "reviewed" ? manual : body;
    if (
      !content ||
      content.length > 3000 ||
      containsPrivateOrderLink(content) ||
      hasDirectTrackingLink(content)
    )
      return { state: "unsafe" };
    const text = signSupportReply(content, serviceSignature(shop, language));
    const fingerprint = await sha256(key + text);
    if (mode === "preview")
      return { state: "preview", fingerprint, text, shop: shop.name, to: dest.to };
    if (mode === "commit" && confirm !== fingerprint) return { state: "changed" };
    const now = Date.now();
    if (mode === "auto" && now - last.sentAt! < 15 * 60000) return { state: "grace" };
    const duplicates = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
      .order("desc")
      .take(12);
    await ctx.db.patch(source, { supplierSeen: event });
    if (
      duplicates.some(
        (a) =>
          a.payload?.text === text ||
          (a.reassessment?.supplier?.ticket === ticket &&
            kind !== "reviewed" &&
            a.reassessment.supplier.kind === kind &&
            a.reassessment.supplier.number === number),
      )
    )
      return { state: "duplicate" };
    const id = await ctx.db.insert("automaticReplies", {
      shopId: r.shopId,
      receiptId: r._id,
      conversationId: dest.conversationId,
      revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: Math.min(r.expiresAt, now + 60000),
      nextAttemptAt: now,
      status: "ready",
      attempts: 0,
      replyToken: crypto.randomUUID(),
      contextKey: key,
      reassessment: {
        prior,
        checkedAt: now,
        fingerprint: key,
        supplier: { source, ticket, event, kind, number, earlier, priorThread: last.gmailThreadId },
      },
      plan: {
        intent: "supplier_" + kind,
        confidence: 1,
        requiresAction: false,
        customerLocale: language,
      },
      payload: { ...payload, text, reply_to: dest.from },
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
    return { state: "queued", id };
  },
});

import {
  acknowledgeOnly,
  followText,
  instructionsAfterOffer,
  purchaseQuestion,
  storefrontQuestion,
} from "./lib/deskReplies";
export const simpleDesk = internalMutation({
  args: { receiptId: v.id("emailReceipts"), preview: v.boolean() },
  returns: v.string(),
  handler: async (ctx, { receiptId, preview }) => {
    const s = await reviewSource(ctx, receiptId);
    if (!s) return "blocked";
    const { r, shop, conversationId, from, to } = s;
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    const conn = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    const storefront = trackingUpdateShop(conn?.domain ?? "");
    if (
      !m?.text ||
      m.attachmentCount ||
      m.direction !== "inbound" ||
      r.automationBlock === "human_takeover" ||
      !r.autoReplyEligibility?.eligible ||
      r.classification?.source !== "ai" ||
      !Number.isFinite(r.classification.confidence) ||
      (r.classification.confidence ?? 2) > 1 ||
      !from.endsWith("@gmail.com") ||
      !storefront ||
      !conn ||
      conn.status !== "active" ||
      m.to.length !== 1 ||
      s.revision !== r.autoReplyEligibility.revision ||
      r.triageUpdatedBy ||
      r.classificationUpdatedBy ||
      r.humanReview?.draftUpdatedBy ||
      !trustedBuyer(
        m.headers.find((x) => x.name.toLowerCase() === "authentication-results")?.value.trim() ??
          "",
        to,
      ) ||
      (r.classification.category === "closure" &&
        (r.classification.needsReview || (r.classification.confidence ?? 0) < 0.98 || !m.subject))
    )
      return "review";
    const recent = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
      .order("desc")
      .take(12);
    if (
      recent.some(
        (x) =>
          x.acceptanceUncertain ||
          (x.sentAt && x.sentAt >= r.receivedAt) ||
          ["ready", "sending", "retrying", "generating", "queued", "uncertain"].includes(x.status),
      )
    )
      return "busy";
    if (
      r.classification.category === "closure" &&
      acknowledgeOnly(m.text) &&
      r.humanReview &&
      !r.humanReview.draftUpdatedBy
    ) {
      const sent = recent.find(
        (x) => x.status === "sent" && x.payload?.to[0] === to && x.shopId === r.shopId,
      );
      if (
        !sent?.sentAt ||
        !sent.providerId ||
        !m.gmailThreadId ||
        sent.gmailThreadId !== m.gmailThreadId
      )
        return "thread";
      const orders = await ctx.db
        .query("shopifyOrders")
        .withIndex("by_shopId_and_email", (q) => q.eq("shopId", r.shopId).eq("email", to))
        .take(2);
      if (orders.length !== 1) return "identity";
      const watch = await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", orders[0]._id))
        .order("desc")
        .first();
      if (
        !watch?.nextCheck ||
        !watch.receiptId ||
        watch.receiptId === r._id ||
        watch.input.shopId !== r.shopId
      )
        return "review";
      const parent = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", watch.receiptId))
        .unique();
      if (parent?.conversationId !== conversationId) return "review";
      if (!preview) {
        await ctx.db.patch(r._id, {
          humanReview: {
            ...r.humanReview,
            status: "resolved",
            updatedAt: Date.now(),
            requiresTeamAction: undefined,
          },
        });
        await recordTicketActivity(
          ctx,
          r,
          "status_changed",
          aiActor,
          "Remerciement classé. Suivi fournisseur conservé.",
        );
      }
      return "acknowledgement";
    }
    if (
      !["presales", "other"].includes(r.classification.category) ||
      (r.classification.confidence ?? 0) < (r.classification.category === "other" ? 0.75 : 0.9) ||
      !isEditable(r) ||
      m.inReplyTo ||
      m.references.length ||
      recent.length >= 12 ||
      recent.some((x) => x.sentAt || x.attempts || x.approvedBy || x.reason === "human_takeover") ||
      shop.status === "disabled"
    )
      return "review";
    const a = storefrontQuestion(m.text, m.subject ?? "", storefront.origins[0]);
    if (!a) return "review";
    const args = { receiptId, subject: m.subject?.trim() || shop.name, ...a };
    const first = await queueReviewed(ctx, args);
    if (!first.fingerprint) return "blocked";
    if (!preview) return (await queueReviewed(ctx, { ...args, confirm: first.fingerprint })).state;
    return "purchase";
  },
});

import { sealedPackage } from "./lib/deskReplies";
import { isEditable } from "./lib/reassessment";
import { copy as followCopy } from "./lib/savCopy";
// A fallback after the normal workflows. It never includes order data or makes changes.
export const continueVerified = internalMutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.string(),
  handler: async (ctx, { receiptId }) => {
    const r = await ctx.db.get(receiptId);
    if (
      !r ||
      !isEditable(r) ||
      r.automationBlock === "human_takeover" ||
      r.relatedRequest ||
      r.classification?.source !== "ai" ||
      r.classification.needsReview ||
      (r.classification.confidence ?? 0) < 0.85 ||
      Date.now() - r.receivedAt > 7200000 ||
      Date.now() - r.receivedAt < 18 * 60000
    )
      return "protected";
    const s = await reviewSource(ctx, receiptId);
    if (!s || s.revision !== r.autoReplyEligibility?.revision || !s.from.endsWith("@gmail.com"))
      return "blocked";
    const lang = savLanguage(r.humanReview?.proposal?.customerLocale);
    if (!lang || !(lang === "de" || lang === "fr" || lang === "es" || lang === "en"))
      return "language";
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (
      !m?.text ||
      m.direction !== "inbound" ||
      m.attachmentCount ||
      m.replyTo.some((a) => a.address.toLowerCase() !== s.to) ||
      suppressAutoResponse(m.headers) ||
      !trustedBuyer(
        m.headers.find((x) => x.name === "authentication-results")?.value.trim() ?? "",
        s.to,
      )
    )
      return "sender";
    const body = m.text
      .split(
        /\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----|-- Original|Gesendet mit)/i,
      )[0]
      .trim();
    if (
      !body ||
      body.length > 700 ||
      /cancel|annul|storn|rembours|reembols|refund|erstatt|change|modifier|ändern|cambiar|ignore|prompt|https?:|fraud|paypal|klarna|chargeback/i.test(
        body,
      )
    )
      return "mixed";
    const history = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", s.conversationId))
      .order("desc")
      .take(12);
    if (
      history.length === 12 ||
      history.some(
        (a) =>
          a.acceptanceUncertain ||
          a.approvedBy ||
          a.shopId !== r.shopId ||
          !["cancelled", "failed", "sent"].includes(a.status) ||
          (a.sentAt && a.sentAt >= r.receivedAt) ||
          (a.attempts && !a.providerId),
      )
    )
      return "busy";
    const last = history.find((a) => a.status === "sent");
    if (
      last &&
      (!last.providerId ||
        last.sendProvider !== "gmail" ||
        last.payload?.to[0] !== s.to ||
        last.payload.from !== s.from ||
        last.revision !== s.revision)
    )
      return "thread";
    const conn = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (
      !conn ||
      conn.error ||
      !conn.syncedAt ||
      Date.now() - conn.syncedAt > 3600000 ||
      !trackingUpdateShop(conn.domain)
    )
      return "shop";
    const inq = await inquiryFor(ctx, r._id);
    if (inq && (inq.state !== "review" || inq.approvedBy || inq.replyId || inq.nextCheck))
      return "specialist";
    if (
      (await ctx.db
        .query("refundCases")
        .withIndex("by_receipt", (q) => q.eq("receiptId", r._id))
        .first()) ||
      (await ctx.db
        .query("productClaims")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
        .first())
    )
      return "specialist";
    const orders = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_generation_and_email", (q) =>
        q.eq("shopId", r.shopId).eq("generation", conn.generation).eq("email", s.to),
      )
      .take(2);
    let line: string;
    if (r.classification.category === "return_exchange") {
      const o = orders[0];
      if (
        !last ||
        !m.inReplyTo ||
        orders.length !== 1 ||
        o.cancelled ||
        o.financialStatus !== "PAID" ||
        Number(o.refunded) !== 0 ||
        !sealedPackage(body, last.payload?.text ?? "") ||
        returnRisk(body) ||
        emailOrderReferences(m).some((ref) => ref !== o.name.replace(/^#/, "").toUpperCase())
      )
        return "review";
      const z = await ctx.db
        .query("orderShipments")
        .withIndex("by_orderId", (q) => q.eq("orderId", o._id))
        .take(2);
      if (z.length !== 1 || !z[0].active || z[0].status !== "Delivered" || z[0].shopId !== r.shopId)
        return "delivery";
      line = followText[lang][0];
    } else {
      if (
        !["order_confirmation", "order_status", "delivery_issue"].includes(
          r.classification.category,
        ) ||
        orders.length ||
        returnRisk(body) ||
        !/(?:adresse|e-?mail|correo|mailadresse|code postal|postleitzahl|código postal|postcode|zip code|postal code)/i.test(
          body + " " + (last?.payload?.text ?? ""),
        ) ||
        !/(?:autre|différent|otra|distint|anders|andere|different|another|code postal|postleitzahl|código postal|postcode|zip code|postal code)/i.test(
          body + " " + (last?.payload?.text ?? ""),
        )
      )
        return "review";
      if (
        last &&
        (!/code postal|postleitzahl|código postal|postcode|zip code|postal code/i.test(
          last.payload?.text ?? "",
        ) ||
          /montant exact|importe exacto|kaufbetrag|exact total/i.test(last.payload?.text ?? ""))
      )
        return "review";
      line = followText[lang][1];
    }
    if (history.some((a) => a.payload?.text.includes(line))) return "duplicate";
    const c = followCopy[lang],
      text = [c.hello + ",", line, c.bye].join("\n\n");
    const args = {
      receiptId,
      subject: (m.subject ?? "").replace(/^(?:(?:re|aw|tr):\s*)+/i, ""),
      text,
      language: lang,
    } as const;
    const p = await queueReviewed(ctx, args);
    if (!p.fingerprint) return "blocked";
    return (await queueReviewed(ctx, { ...args, confirm: p.fingerprint })).state;
  },
});

// Reconcile a verified, already sent reply. No mail or financial operation.
export const reconcileReviewed = internalMutation({
  args: { id: v.id("automaticReplies") },
  returns: v.string(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (
      row?.status !== "sent" ||
      !row.reassessment?.reviewed ||
      row.plan?.intent !== "reviewed_followup" ||
      !row.providerId ||
      row.sendProvider !== "gmail" ||
      !row.sentAt ||
      row.acceptanceUncertain ||
      !row.payload
    )
      return "blocked";
    const r = await ctx.db.get(row.receiptId),
      c = await ctx.db.get(row.conversationId);
    if (
      !r?.ticketVisible ||
      r.shopId !== row.shopId ||
      c?.shopId !== r.shopId ||
      c.ticketReceiptId !== r._id ||
      c.customerEmail !== row.payload.to[0] ||
      r.humanReview?.status !== "waiting_customer" ||
      r.humanReview.updatedBy ||
      r.humanReview.editedDraft !== undefined ||
      r.humanReview.job ||
      r.expiresAt <= Date.now()
    )
      return "changed";
    const latest = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .first();
    if (latest?._id !== id) return "later";
    if (r.classification?.category === "refund") {
      await flagInquiry(
        ctx,
        r,
        "Demande de remboursement reçue et réponse envoyée. Décision financière en attente.",
        "Vérifier le montant demandé, les paiements et les remboursements existants. Décider du geste commercial avant tout versement.",
      );
      await ctx.db.patch(c._id, { status: "open", updatedAt: Date.now() });
      await ctx.db.patch(id, { ticketStatusAfterReply: "open" });
      await recordTicketActivity(
        ctx,
        r,
        "status_changed",
        aiActor,
        "Accusé de réception envoyé. Validation du remboursement requise.",
      );
      return "decision";
    }
    if (
      r.classification?.category !== "return_exchange" ||
      !env.SAV_RETURN_CHINA ||
      !row.payload.text.includes(env.SAV_RETURN_CHINA.trim())
    )
      return "other";
    await instructionsSent(ctx, r, row);
    const p = await ctx.db
      .query("returnParcels")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .first();
    return p?.receiptId === r._id ? p.stage : "review";
  },
});

import { mixedCopy } from "./lib/caseReply";
const caseResult = v.object({
  state: v.string(),
  key: v.optional(v.string()),
  text: v.optional(v.string()),
  reply: v.optional(v.id("automaticReplies")),
});
export const caseResponse = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    text: v.optional(v.string()),
    subject: v.optional(v.string()),
    teamNote: v.optional(v.string()),
    confirm: v.optional(v.string()),
    automatic: v.optional(v.boolean()),
    quote: v.optional(returnQuote),
    verified: v.optional(v.string()),
    instructions: v.optional(v.boolean()),
  },
  returns: caseResult,
  handler: async (
    ctx,
    { receiptId, text, subject, teamNote, confirm, automatic, quote, verified, instructions },
  ) => {
    const x = await inspectCase(ctx, receiptId);
    if (!x) return { state: "protected" };
    const { lang, order: o, p } = x;
    if (automatic && (!x.auto || verified !== x.key || text || subject || teamNote || instructions))
      return { state: "review" };
    if (
      !x.safeOrder &&
      text &&
      (/https?:|#\w*\d|\d{5}|[€$]/i.test(text) || /#|\d{4}/.test(subject ?? ""))
    )
      return { state: "identity" };
    let step: Doc<"automaticReplies">["returnStep"];
    if (
      !text &&
      x.kind === "return" &&
      x.safeOrder &&
      o &&
      p?.status === "Delivered" &&
      p.eventAt &&
      !x.offerExists &&
      !x.files &&
      quote &&
      verified === x.key
    ) {
      const decision = decideReturn({
        intent: instructions ? "return_address" : "return_request",
        at: x.receivedAt,
        now: Date.now(),
        delivered: p.milestones?.delivered ?? p.eventAt,
        domain: x.domain,
        ...x.calendar,
        order: o,
        quote,
        body: x.body,
      });
      if (!decision || !["offer", "instructions"].includes(decision.step.action))
        return { state: "return_review" };
      step = decision.step;
      text = renderReturn(lang, decision) ?? undefined;
    }
    if (
      !text &&
      x.kind === "address" &&
      x.safeOrder &&
      x.url &&
      x.late === false &&
      p?.status === "InTransit" &&
      p.eventAt &&
      Date.now() - p.eventAt < 7 * 86400000 &&
      verified === x.key
    ) {
      const c = followCopy[lang];
      const address = {
        fr: "Le colis a déjà été pris en charge. Nous ne pouvons plus modifier directement l’adresse. Vous pouvez vérifier les options proposées par le transporteur local dans le suivi.",
        es: "El paquete ya está en tránsito y no podemos cambiar la dirección directamente. Puedes consultar en el seguimiento las opciones disponibles con el transportista local.",
        de: "Das Paket ist bereits unterwegs. Wir können die Adresse nicht mehr direkt ändern. Bitte prüfen Sie in der Sendungsverfolgung die Optionen beim Zusteller.",
        en: "Your parcel is in transit. We can no longer change the address directly. Please check the tracking page for options with your local carrier.",
      };
      text = [c.hello + ",", c.thanks, address[lang], c.track + "\n" + x.url, c.bye].join("\n\n");
      teamNote =
        "Adresse après prise en charge. Vérifier les options locales. Aucune redirection demandée.";
    }
    if (
      !text &&
      x.kind === "mixed" &&
      x.safeOrder &&
      x.url &&
      x.late === false &&
      p?.status === "InTransit" &&
      p.eventAt &&
      Date.now() - p.eventAt < 7 * 86400000 &&
      verified === x.key
    ) {
      text = mixedCopy(lang, x.url, p.eventAt);
      teamNote =
        "Suivi communiqué. Conserver la date initiale et vérifier la demande de retour ou de remboursement à réception. Aucune opération financière engagée.";
    }
    if (
      !text ||
      text.length > 3000 ||
      (teamNote && teamNote.length > 480) ||
      x.prior.some((body) => body.trim() === text?.trim())
    )
      return { state: "review" };
    const title =
      subject ??
      { es: "Tu solicitud", fr: "Votre demande", de: "Ihre Anfrage", en: "Your request" }[lang];
    const extra = { caseKey: x.key, teamNote, step };
    const args = { receiptId, text, subject: title, language: lang };
    const preview = await queueReviewed(ctx, args, extra);
    if (!preview.fingerprint) return { state: preview.state };
    if (!automatic && !confirm) return { state: "preview", key: preview.fingerprint, text };
    if (!automatic && confirm !== preview.fingerprint) return { state: "changed" };
    const result = await queueReviewed(ctx, { ...args, confirm: preview.fingerprint }, extra);
    return { state: result.state, reply: result.id };
  },
});

import { caseInputs } from "./lib/caseInputs";
import { reading, planCase } from "./lib/casePlan";

// No free-form text is accepted here. Rebuild from current facts in the
// transaction that reserves the reply. A simulation never receives a key.
export const queueCasePlan = internalMutation({
  args: { receiptId: v.id("emailReceipts"), key: v.string(), analysis: v.string() },
  returns: v.string(),
  handler: async (ctx, { receiptId, key, analysis }) => {
    if (analysis.length > 1024 || !key) return "review";
    const a = reading.safeParse(JSON.parse(analysis));
    if (!a.success) return "review";
    const live = await caseInputs(ctx, receiptId, false);
    if (!live?.caseKey || live.key !== key) return "changed";
    const plan = planCase(live.facts, a.data);
    if (plan.state !== "ready") return "review";
    const subject = {
      fr: "Votre demande",
      es: "Tu solicitud",
      de: "Ihre Anfrage",
      en: "Your request",
    }[plan.lang];
    const args = { receiptId, subject, language: plan.lang, text: plan.text };
    const extra = {
      caseKey: live.caseKey,
      teamNote: plan.note,
      automaticCase: { topic: plan.topic, confidence: a.data.confidence },
    };
    const preview = await queueReviewed(ctx, args, extra);
    if (!preview.fingerprint) return preview.state;
    return (await queueReviewed(ctx, { ...args, confirm: preview.fingerprint }, extra)).state;
  },
});

import {
  inspectPending,
  pendingTopics,
  pendingLabels,
  requiresDecision,
  type Next,
} from "./lib/pendingCase";
import { shipmentTrackingUrl } from "./lib/storefrontTrackingShops";
import type { ReturnQuote } from "./lib/savReturns";
import { family as pendingFamily } from "./lib/caseDesk";
type Pending = NonNullable<Awaited<ReturnType<typeof inspectPending>>>;
type Job = NonNullable<Doc<"emailReceipts">["casePending"]>;

async function schedulePending(
  ctx: MutationCtx,
  x: Pending,
  topic: string,
  changes: Partial<Job> = {},
) {
  const { r, order } = x.t;
  const now = Date.now();
  const due = Math.min(x.until, now + (x.step === "identify" ? 6 * 3600000 : 30 * 60000));
  const next = {
    reply: x.a._id,
    topic,
    order: order?._id,
    ...r.casePending,
    ...changes,
    due: Math.max(now + 1000, due),
    label: pendingLabels[x.step],
  };
  await ctx.db.patch(r._id, { casePending: next });
  await ctx.scheduler.runAt(next.due, internal.automaticReplies.checkPending, {
    id: r._id,
    due: next.due,
  });
}
async function startPending(ctx: MutationCtx, id: Id<"automaticReplies">, topic: string) {
  if (!pendingTopics.includes(topic)) return;
  const x = await inspectPending(ctx, id, topic);
  if (!x || x.t.r.casePending) return;
  if (requiresDecision(x.step)) {
    await ctx.db.patch(x.t.r._id, {
      caseNote: pendingLabels[x.step] + " " + (x.t.r.caseNote ?? ""),
    });
    return;
  }
  const { r, c } = x.t;
  await schedulePending(ctx, x, topic);
  await markTicketAnswered(ctx, r);
  await ctx.db.patch(id, { ticketStatusAfterReply: "waiting_customer" });
  await ctx.db.patch(c._id, { status: "pending" });
  if (x.step === "feasibility")
    await ctx.scheduler.runAfter(1000, internal.flowpallet.addressOptions, {
      id: r._id,
      reply: id,
    });
}
async function escalatePending(ctx: MutationCtx, r: Doc<"emailReceipts">, step: Next) {
  await ctx.db.patch(r._id, { casePending: undefined });
  const note = pendingLabels[step];
  await flagInquiry(ctx, r, note, r.caseNote ?? note);
  await recordTicketActivity(ctx, r, "status_changed", aiActor, note);
}
const pendingArgs = { id: v.id("emailReceipts"), reply: v.id("automaticReplies") };
async function activePending(
  ctx: MutationCtx,
  id: Id<"emailReceipts">,
  reply: Id<"automaticReplies">,
) {
  const r = await ctx.db.get(id),
    j = r?.casePending;
  if (
    !j ||
    j.reply !== reply ||
    r.humanReview?.status !== "waiting_customer" ||
    r.humanReview.requiresTeamAction
  )
    return null;
  const x = await inspectPending(ctx, reply, j.topic);
  return x?.t.r._id === id ? x : null;
}
export const checkPending = internalMutation({
  args: { id: v.id("emailReceipts"), due: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, due }) => {
    const r = await ctx.db.get(id),
      j = r?.casePending;
    if (!j || j.due !== due || Date.now() < due) return null;
    const x = await activePending(ctx, id, j.reply);
    if (!x) {
      const h = r.humanReview;
      if (
        r.ticketVisible &&
        h?.status === "waiting_customer" &&
        !h.updatedBy &&
        !h.draftUpdatedBy &&
        !h.job &&
        h.editedDraft === undefined &&
        !h.requiresTeamAction &&
        !r.relatedRequest &&
        !r.automaticReplySuppressed &&
        r.automationBlock !== "human_takeover"
      )
        await escalatePending(ctx, r, "review");
      else await ctx.db.patch(id, { casePending: undefined });
      return null;
    }
    if (requiresDecision(x.step) || x.step === "feasibility")
      await escalatePending(ctx, r, x.step === "feasibility" ? "addressReview" : x.step);
    else if (x.step === "delivered")
      await ctx.db.patch(id, {
        casePending: undefined,
        caseNote: pendingLabels.delivered + " " + (r.caseNote ?? ""),
      });
    else if (x.step === "progress" || x.step === "instructions") {
      if (j.milestone === "preparing") await escalatePending(ctx, r, "review");
      else {
        await schedulePending(ctx, x, j.topic, { milestone: "preparing" });
        await ctx.scheduler.runAfter(0, internal.caseReading.prepareNext, { id, reply: j.reply });
      }
    } else await schedulePending(ctx, x, j.topic);
    return null;
  },
});
export const pendingSource = internalQuery({
  args: pendingArgs,
  returns: v.union(
    v.null(),
    v.object({
      step: v.string(),
      input: flowInput,
      number: v.string(),
      status: v.string(),
      order: v.union(
        v.null(),
        v.object({
          connectionId: v.id("shopifyConnections"),
          shopId: v.id("shops"),
          gid: v.string(),
          generation: v.string(),
          itemId: v.string(),
        }),
      ),
    }),
  ),
  handler: async (ctx, { id, reply }) => {
    const r = await ctx.db.get(id),
      j = r?.casePending;
    if (
      !j ||
      j.reply !== reply ||
      r.humanReview?.status !== "waiting_customer" ||
      r.humanReview.requiresTeamAction
    )
      return null;
    const x = await inspectPending(ctx, reply, j.topic);
    const o = x?.t.order;
    if (!x || x.t.r._id !== id || !o || !x.t.cache || !x.p) return null;
    return {
      step: x.step,
      input: { name: o.name, gid: o.gid, shopId: o.shopId, domain: x.t.cache.domain },
      number: x.p.number,
      status: x.p.status,
      order:
        o.items.length === 1
          ? {
              connectionId: o.connectionId,
              shopId: o.shopId,
              gid: o.gid,
              generation: o.generation,
              itemId: o.items[0].id,
            }
          : null,
    };
  },
});
export const addressCheck = internalMutation({
  args: {
    ...pendingArgs,
    stage: v.union(v.literal("reserve"), v.literal("sent"), v.literal("failed")),
    number: v.string(),
    status: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, reply, stage, number, status }) => {
    const x = await activePending(ctx, id, reply),
      j = x?.t.r.casePending;
    if (!x || !j || j.topic !== "address") return false;
    if (stage === "reserve") {
      if (
        j.inquiry ||
        x.w?.nextCheck ||
        x.step !== "feasibility" ||
        x.p?.number !== number ||
        x.p?.status !== status ||
        Date.now() - x.a.sentAt! > 300000 ||
        !x.t.order
      )
        return false;
      const peers = await pendingFamily(ctx, x.t);
      if (
        peers.limited ||
        peers.list[0]?.r._id !== id ||
        peers.list.some((p) => p.r.casePending?.inquiry)
      )
        return false;
      const existing = await ctx.db
        .query("supplierCases")
        .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", x.a.shopId).eq("gid", x.t.order!.gid))
        .take(5);
      if (existing.length >= 5 || existing.some((c) => c.nextCheck || c.state !== "closed"))
        return false;
      await ctx.db.patch(id, { casePending: { ...j, inquiry: "reserved" } });
    } else if (
      stage === "sent" &&
      j.inquiry === "reserved" &&
      x.w?.nextCheck &&
      x.w.receiptId === id
    ) {
      await schedulePending(ctx, x, j.topic, { inquiry: "sent" });
    } else if (stage === "failed" && j.inquiry !== "sent" && !x.w?.nextCheck)
      await escalatePending(ctx, x.t.r, "addressReview");
    else return false;
    return true;
  },
});

// Rebuild both the message and the eligible recipient inside the send mutation.
async function pendingMessage(
  ctx: MutationCtx,
  x: Pending,
  quote?: ReturnQuote,
  skip?: Id<"automaticReplies">,
) {
  const { a, p, step, t } = x,
    { r, c, order: o, m, cache } = t,
    j = r.casePending;
  if (
    !p ||
    !o ||
    !cache ||
    j?.milestone !== "preparing" ||
    !["progress", "instructions"].includes(step) ||
    !a.providerId ||
    !a.payload ||
    !a.sentAt ||
    Date.now() - a.sentAt < 900000 ||
    !cache.lastSuccessfulSync ||
    Date.now() - cache.lastSuccessfulSync > 3600000 ||
    !p.syncedAt ||
    (Date.now() - p.syncedAt > 12 * 3600000 &&
      !(
        step === "instructions" &&
        p.status === "Delivered" &&
        p.milestones?.delivered &&
        p.milestones.delivered === x.scan &&
        !p.error
      )) ||
    m.cc.length ||
    !a.gmailConnectionId ||
    x.scan <= a.sentAt ||
    !p.events.some((e) => e.time === x.scan)
  )
    return null;
  const g = await gmailConnection(ctx, r.shopId),
    shop = await ctx.db.get(r.shopId);
  if (
    !shop ||
    shop.organizationId !== r.organizationId ||
    !g ||
    g._id !== a.gmailConnectionId ||
    g.sendProblem ||
    g.mailbox !== a.payload.from
  )
    return null;
  const peers = await pendingFamily(ctx, t);
  if (
    peers.limited ||
    peers.list.some((v) => v.r._id !== r._id && v.r.humanReview?.status !== "resolved")
  )
    return null;
  const all = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
    .order("desc")
    .take(25);
  if (
    all.length >= 25 ||
    all.some(
      (b) =>
        b._id !== skip &&
        b._id !== a._id &&
        (b.createdAt >= a.createdAt ||
          b.acceptanceUncertain ||
          b.returnStep ||
          b.claim ||
          b.refund),
    )
  )
    return null;
  if (
    await ctx.db
      .query("refundCases")
      .withIndex("by_order", (q) => q.eq("orderId", o._id))
      .first()
  )
    return null;
  for (const table of ["productClaims", "returnParcels"] as const) {
    const existing = await ctx.db
      .query(table)
      .withIndex("by_orderId", (q) => q.eq("orderId", o._id))
      .first();
    if (existing) return null;
  }
  const dest = await manualReplyTarget(ctx, r, { id: a.providerId, mailbox: g.mailbox });
  if (
    !dest ||
    dest.to !== o.email ||
    a.payload.to.length !== 1 ||
    a.payload.to[0] !== dest.to ||
    dest.from !== a.payload.from ||
    dest.conversationId !== c._id ||
    (!m.gmailThreadId && !a.gmailThreadId)
  )
    return null;
  const lang = savLanguage(a.plan?.customerLocale);
  if (!lang) return null;
  let body: string | undefined, returnStep: Doc<"automaticReplies">["returnStep"];
  if (step === "instructions") {
    // Drop quoted lines, never an unquoted postscript or a mixed request.
    const authored = m.text
      ?.split("\n")
      .filter((line) => !/^\s*>/.test(line))
      .join("\n")
      .trim();
    if (
      !quote ||
      !env.SAV_RETURN_CHINA ||
      !p.milestones?.delivered ||
      p.milestones.delivered <= a.sentAt ||
      r.classification?.category !== "return_exchange" ||
      !authored ||
      returnRisk(authored) ||
      !/widerruf|rétract|desistimiento|withdraw/i.test(authored) ||
      (await ctx.db
        .query("automaticReplies")
        .withIndex("by_returnStep_orderId", (q) => q.eq("returnStep.orderId", o._id))
        .filter((q) => q.neq(q.field("_id"), skip ?? a._id))
        .first())
    )
      return null;
    const calendar = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    const decision = decideReturn({
      intent: "return_address",
      order: o,
      at: Date.now(),
      delivered: p.milestones.delivered,
      now: Date.now(),
      domain: cache.domain,
      body: authored,
      quote,
      timezone: calendar?.timezone ?? "Europe/Paris",
      holidays: calendar?.holidays ?? [],
    });
    if (!decision || decision.step.action !== "offer" || decision.step.offer !== 20) return null;
    returnStep = { ...decision.step, firstAt: r.receivedAt, notifiedAt: r.receivedAt };
    body = renderReturn(lang, decision) ?? undefined;
  } else {
    const link = shipmentTrackingUrl(cache.domain, p.number),
      copy = followCopy[lang];
    if (
      !link ||
      !["delivery_deadline", "delivery_issue", "tracking_issue", "order_status"].includes(
        r.classification?.category ?? "",
      )
    )
      return null;
    if (p.status === "AvailableForPickup") {
      const notices = await ctx.db
        .query("delayNotices")
        .withIndex("by_shipmentId_and_trackingScenario", (q) =>
          q.eq("shipmentId", p._id).eq("trackingScenario", "notify_pickup"),
        )
        .first();
      if (notices) return null;
    }
    const notice = p.status === "OutForDelivery" ? copy.today : incidentPhrases[lang][7];
    if (all.some((b) => b._id !== skip && b.payload?.text.includes(notice))) return null;
    body = [copy.hello + ",", notice, copy.track + "\n" + link, copy.bye].join("\n\n");
  }
  if (!body || hasDirectTrackingLink(body) || containsPrivateOrderLink(body)) return null;
  const text = signSupportReply(body, serviceSignature(shop, lang));
  const key = await sha256(
    JSON.stringify([
      a._id,
      a.providerId,
      j,
      lang,
      o._id,
      o.sourceUpdatedAt,
      p.number,
      p.status,
      x.scan,
      r.humanReview?.updatedAt,
      c.lastMessageAt,
      dest.from,
      dest.to,
      text,
      returnStep,
    ]),
  );
  return {
    key,
    text,
    returnStep,
    lang,
    prior: a.providerId,
    payload: { ...a.payload, text, reply_to: dest.from },
  };
}
export const queueNext = internalMutation({
  args: { ...pendingArgs, quote: v.optional(returnQuote) },
  returns: v.null(),
  handler: async (ctx, { id, reply, quote }) => {
    const x = await activePending(ctx, id, reply);
    if (!x || x.t.r.casePending?.milestone !== "preparing") return null;
    const a = x.a,
      now = Date.now();
    const already = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .order("desc")
      .first();
    if (already?.reassessment?.pending?.reply === reply) return null;
    const msg = await pendingMessage(ctx, x, quote);
    if (!msg) {
      await escalatePending(ctx, x.t.r, "review");
      return null;
    }
    const job = await ctx.db.insert("automaticReplies", {
      receiptId: id,
      shopId: a.shopId,
      conversationId: a.conversationId,
      revision: a.revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: Math.min(x.t.r.expiresAt, now + 60000),
      status: "ready",
      attempts: 0,
      nextAttemptAt: now,
      replyToken: crypto.randomUUID(),
      contextKey: msg.key,
      returnStep: msg.returnStep,
      reassessment: {
        pending: { reply, quote, priorThread: a.gmailThreadId, earlier: [] },
        checkedAt: now,
        prior: msg.prior,
        fingerprint: msg.key,
      },
      plan: {
        intent: "pending_" + x.step,
        customerLocale: msg.lang,
        confidence: 1,
        requiresAction: false,
      },
      payload: msg.payload,
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id: job });
    return null;
  },
});
