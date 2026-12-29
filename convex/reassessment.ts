import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  type ActionCtx,
  env,
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import {
  AUTO_REPLY_WINDOW,
  effectiveReplyPolicy,
  validMessageId,
} from "./lib/automaticReplyPolicy";
import { normalizeOrder, ORDER_FIELDS, ORDER_QUERY, shopifyGraphql } from "./lib/commerceProviders";
import { corroboratedStatus, type FlowResult } from "./lib/flowLogistics";
import type { IncidentStep } from "./lib/incidentModel";
import { foundReply, missingLanguage, movingParcel } from "./lib/missingEmail";
import { type Checked, inspectAgain, retryWindow } from "./lib/reassessment";
import { compose, planAgain, planTransit, supplierUpdate } from "./lib/reassessmentCopy";
import { dispatchChaser, holdRelated } from "./lib/relatedRequest";
import { clarificationReply, dispatchRegistration } from "./lib/savClarifications";
import { savLanguage } from "./lib/savCopy";
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./lib/savDelivery";
import { requiresSavApproval } from "./lib/savGate";
import { flowFingerprint } from "./lib/savIncidents";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";
import { fetchReturnQuote } from "./lib/savReturnOrder";
import { trackingUpdateShop } from "./lib/storefrontTrackingShops";
import {
  compatibleTransit,
  pickupInquiryReply,
  transitReply,
  transitScan,
} from "./lib/transitUpdate";
import { accessToken } from "./shopifySync";
import { requestParcel } from "./storefrontTracking";

const arg = { id: v.id("emailReceipts"), reviewedMissingOrder: v.optional(v.id("shopifyOrders")) };
const minute = 60000;
export const enable = internalMutation({
  args: { organizationId: v.id("organizations"), shops: v.array(v.id("shops")) },
  handler: async (ctx, { organizationId, shops }) => {
    if (requiresSavApproval() || shops.length !== 9 || new Set(shops).size !== 9)
      throw new Error("Scope");
    const now = Date.now();
    for (const shopId of shops) {
      const s = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const c = await ctx.db
        .query("shopifyConnections")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      if (
        !s?.parcelsActivatedAt ||
        !effectiveReplyPolicy(s).enabled ||
        !c ||
        c.status !== "active" ||
        !trackingUpdateShop(c.domain) ||
        (await ctx.db.get(shopId))?.organizationId !== organizationId
      )
        throw new Error("Disabled");
      if (!s.reassessmentSince) await ctx.db.patch(s._id, { reassessmentSince: now });
    }
    return shops.length;
  },
});
export const configureCases = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    shops: v.array(v.id("shops")),
    enabled: v.boolean(),
    followups: v.optional(v.boolean()),
  },
  returns: v.number(),
  handler: async (ctx, { organizationId, shops, enabled, followups }) => {
    if (shops.length !== 9 || new Set(shops).size !== 9) throw Error("Scope");
    for (const shopId of shops) {
      const shop = await ctx.db.get(shopId);
      const settings = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      const c = await ctx.db
        .query("shopifyConnections")
        .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
        .unique();
      if (
        shop?.organizationId !== organizationId ||
        !settings ||
        (enabled &&
          (!settings.reassessmentSince ||
            !effectiveReplyPolicy(settings).enabled ||
            requiresSavApproval() ||
            c?.status !== "active" ||
            !trackingUpdateShop(c.domain)))
      )
        throw Error("Disabled");
      await ctx.db.patch(settings._id, {
        caseActionsAt: enabled ? (settings.caseActionsAt ?? Date.now()) : undefined,
        caseFollowupsAt:
          !enabled || followups === false
            ? undefined
            : followups
              ? (settings.caseFollowupsAt ?? Date.now())
              : settings.caseFollowupsAt,
      });
    }
    return shops.length;
  },
});
export const source = internalQuery({
  args: arg,
  handler: (ctx, { id, reviewedMissingOrder }) =>
    inspectAgain(ctx, id, undefined, reviewedMissingOrder),
});

type Verdict = {
  reason: string;
  text?: string;
  confidence?: number;
  language?: string;
  intent?: string;
  pickupFingerprint?: string;
};
async function decide(ctx: ActionCtx, s: Checked): Promise<Verdict> {
  const hold = (reason: string) => ({ reason });
  const o = s.order,
    parcel = s.shipment;
  if (s.clarification) {
    const text = clarificationReply(s.clarification, s.shop);
    if (hasDirectTrackingLink(text) || containsPrivateOrderLink(text))
      return hold("review_required");
    return {
      reason: "ready",
      intent: s.clarification,
      language: "de",
      confidence: s.confidence,
      text,
    };
  }
  const key = env.OPENAI_API_KEY;
  if (!key) return hold("provider_unavailable");
  let allowed: "ask" | "progress" | "cost" | "pickup" = "ask",
    stage = "unidentified",
    grams: number | undefined;
  if (o) {
    const cred = await ctx.runQuery(internal.shopifyConnection.credentials, {
      connectionId: o.connectionId,
    });
    if (
      !cred ||
      cred.generation !== o.generation ||
      cred.shopId !== s.shopId ||
      cred.domain !== s.domain
    )
      return hold("stale_order");
    const raw = (await shopifyGraphql(
      cred.domain,
      await accessToken(ctx, cred),
      s.confirmation
        ? "query SupportConfirmation($id: ID!) { order(id: $id) { confirmationNumber " +
            ORDER_FIELDS +
            " } }"
        : ORDER_QUERY,
      {
        id: o.gid,
      },
    )) as { order: unknown };
    if (
      s.confirmation &&
      (raw.order as { confirmationNumber?: string } | null)?.confirmationNumber !== s.confirmation
    )
      return hold("identity_mismatch");
    const live = normalizeOrder(raw.order);
    if (
      s.missing &&
      (!raw.order ||
        (raw.order as { email?: unknown }).email !== null ||
        live.recipientName !== o.recipientName ||
        live.placedAt !== o.placedAt ||
        live.total !== o.total ||
        live.currency !== o.currency)
    )
      return hold("identity_mismatch");
    if (
      live.gid !== o.gid ||
      live.name !== o.name ||
      (s.missing ? !!live.email : live.email !== s.to) ||
      live.cancelled ||
      live.financialStatus !== "PAID" ||
      Number(live.refunded) !== 0 ||
      live.fulfillmentStatus !== o.fulfillmentStatus ||
      live.detailsTruncated ||
      live.sourceUpdatedAt !== o.sourceUpdatedAt
    )
      return hold("stale_order");
    if (
      !parcel ||
      live.tracking.length !== 1 ||
      live.tracking[0].number !== parcel.number ||
      o.fulfillmentStatus !== "FULFILLED"
    )
      return hold("tracking_unavailable");
    if (s.category === "return_exchange") {
      if (
        !/frais|co[uû]t|combien/i.test(s.body) ||
        s.first ||
        parcel.status !== "Delivered" ||
        o.items.length !== 1 ||
        o.items[0].quantity !== 1 ||
        !s.scan ||
        s.scan > s.receivedAt ||
        s.receivedAt - s.scan > 30 * 86400000 ||
        !s.previous ||
        !/retour/i.test(s.previous)
      )
        return hold("return_history");
      const quote = await fetchReturnQuote(ctx, {
        shopId: s.shopId,
        connectionId: o.connectionId,
        generation: o.generation,
        gid: o.gid,
        itemId: o.items[0].id,
      });
      if (quote.updatedAt !== o.sourceUpdatedAt) return hold("stale_order");
      grams = quote.grams;
      allowed = "cost";
      stage = "delivered";
    } else {
      const f: FlowResult | null = await ctx.runAction(internal.flowpallet.forOrder, {
        input: { domain: s.domain, shopId: s.shopId, gid: o.gid, name: o.name },
        expectedTicket: s.inquiry?.ticket,
      });
      if (
        f?.stage !== "Shipped" ||
        f.ticketUnavailable ||
        f.trackingUnavailable ||
        f.parcels.length !== 1 ||
        f.parcels[0].number !== parcel.number ||
        Date.now() - f.checkedAt > minute
      )
        return hold("tracking_unavailable");
      const p = f.parcels[0];
      if (!s.inquiry && f.ticket) return hold("supplier_wait");
      if (
        parcel.registered &&
        !parcel.error &&
        parcel.events[0]?.time &&
        parcel.syncedAt &&
        parcel.syncedAt <= Date.now() &&
        parcel.syncedAt >= parcel.events[0].time
      )
        p.status = corroboratedStatus(p, {
          number: parcel.number,
          status: parcel.status,
          time: parcel.events[0].time,
        });
      if (
        s.category === "delivery_issue" &&
        parcel.status === "Delivered" &&
        !s.transit &&
        !s.missing &&
        !s.prior &&
        !s.inquiry &&
        !s.previous &&
        s.first
      ) {
        const at = parcel.milestones?.delivered;
        if (
          !at ||
          !parcel.registered ||
          parcel.error ||
          p.degraded ||
          p.status !== "Delivered" ||
          at !== p.lastScan ||
          at !== s.scan ||
          at !== parcel.events[0]?.time ||
          !parcel.syncedAt ||
          parcel.syncedAt < at ||
          parcel.syncedAt > Date.now() ||
          at > s.receivedAt ||
          at < o.placedAt ||
          Date.now() - at > 30 * 86400000
        )
          return hold("tracking_unavailable");
        const plan = await planAgain(key, s, "delivered", "Delivered");
        if (!plan || plan.language !== savLanguage(s.lang) || Date.now() - f.checkedAt > minute)
          return hold("review_required");
        const text = compose(s, plan);
        if (!text) return hold("review_required");
        return {
          reason: "ready",
          intent: plan.choice,
          confidence: plan.confidence,
          language: plan.language,
          text,
        };
      }
      if (
        !p.degraded &&
        // A refresh is read-only. Local confirmation is still required before sending.
        p.lastScan &&
        p.lastScan <= Date.now() &&
        p.lastScan > Math.max(s.scan ?? 0, parcel.syncedAt ?? 0) &&
        ["InTransit", "OutForDelivery"].includes(p.status) &&
        ["InfoReceived", "InTransit", "Unavailable"].includes(parcel.status)
      )
        return hold("carrier_refresh");
      if (
        s.inquiry &&
        !s.transit &&
        !s.missing &&
        s.inquiry.sent &&
        s.inquiry.sent < Date.now() &&
        (!s.inquiry.originalNumber || s.inquiry.originalNumber === parcel.number)
      ) {
        const scan = transitScan({ ...f, ticket: null }, o, parcel, Date.now());
        if (
          scan &&
          scan > s.inquiry.sent &&
          p.lastScan &&
          p.lastScan > s.inquiry.sent &&
          p.status === parcel.status &&
          !p.degraded &&
          s.late !== null
        ) {
          const language = savLanguage(s.inquiry.language);
          if (!language) return hold("review_required");
          if (!s.prior && !(await planAgain(key, s, "progress", parcel.status)))
            return hold("review_required");
          const text = transitReply(
            language,
            s.shop,
            s.domain,
            parcel.number,
            scan,
            s.timezone,
            s.late,
            false,
          );
          if (text && !hasDirectTrackingLink(text) && !containsPrivateOrderLink(text))
            return { reason: "ready", intent: "carrier_update", confidence: 1, language, text };
        }
        if (s.inquiry.reason !== 3 || !s.prior || !f.ticket?.messages.length)
          return hold("supplier_wait");
      }
      if (s.prior && !f.ticket?.messages.length) return hold("supplier_wait");
      if (
        !s.transit &&
        !s.prior &&
        !s.missing &&
        !s.inquiry &&
        !s.previous &&
        ["order_status", "delivery_deadline"].includes(s.category) &&
        s.confidence >= 0.85 &&
        dispatchChaser(s.body) &&
        s.late !== null
      ) {
        const scan = transitScan(f, o, parcel, Date.now());
        if (
          !scan &&
          s.late === false &&
          parcel.status === "InfoReceived" &&
          p.status === "InTransit" &&
          !p.degraded &&
          p.lastScan &&
          p.lastScan <= Date.now() &&
          Date.now() - p.lastScan < 72 * 3600000 &&
          parcel.registered &&
          !parcel.error &&
          !parcel.milestones?.delivered &&
          parcel.syncedAt &&
          parcel.syncedAt >= p.lastScan &&
          parcel.syncedAt <= Date.now() &&
          Date.now() - parcel.syncedAt < 12 * 3600000 &&
          s.scan &&
          s.scan >= o.placedAt &&
          s.scan < p.lastScan &&
          parcel.events[0]?.time === s.scan
        ) {
          const text = dispatchRegistration(s.shop, s.domain, parcel.number);
          if (text && !hasDirectTrackingLink(text) && !containsPrivateOrderLink(text))
            return {
              reason: "ready",
              intent: "dispatch_registration",
              language: "de",
              confidence: s.confidence,
              text,
            };
        }
        if (!scan) return hold("tracking_unavailable");
        const text = transitReply(
          "de",
          s.shop,
          s.domain,
          parcel.number,
          scan,
          s.timezone,
          s.late,
          false,
        );
        if (!text || hasDirectTrackingLink(text) || containsPrivateOrderLink(text))
          return hold("review_required");
        return {
          reason: "ready",
          intent: "dispatch_progress",
          language: "de",
          confidence: s.confidence,
          text,
        };
      }
      if (
        s.labelInquiryEnabled &&
        parcel.status === "InfoReceived" &&
        parcel.registered &&
        !parcel.error &&
        parcel.syncedAt &&
        parcel.syncedAt <= Date.now() &&
        Date.now() - parcel.syncedAt < 12 * 3600000 &&
        !parcel.milestones?.delivered &&
        p.status === "InfoReceived" &&
        !p.degraded &&
        p.lastScan &&
        p.lastScan === s.scan &&
        p.lastScan >= o.placedAt &&
        p.lastScan <= Date.now() &&
        !f.ticket
      ) {
        const plan = await planTransit(key, s);
        if (plan.reason !== null) return hold(plan.reason);
        if (plan.kind !== "request" || !compatibleTransit(plan.kind, s.category, s.body))
          return hold("transit_intent");
        const text = pickupInquiryReply(plan.language, s.shop, s.domain, parcel.number);
        if (
          !text ||
          hasDirectTrackingLink(text) ||
          containsPrivateOrderLink(text) ||
          Date.now() - f.checkedAt > minute
        )
          return hold("review_required");
        return {
          reason: "ready",
          intent: "pickup_inquiry",
          language: plan.language,
          confidence: plan.confidence,
          text,
          pickupFingerprint: flowFingerprint(f),
        };
      }
      if (s.transit) {
        const scan = transitScan(f, o, parcel, Date.now());
        if (!scan || s.late === null) return hold("tracking_unavailable");
        if (s.previous && !s.newScan && s.category !== "refund" && s.category !== "cancellation")
          return hold("waiting_update");
        const plan = await planTransit(key, s);
        if (plan.reason !== null) return hold(plan.reason);
        if (
          !compatibleTransit(plan.kind, s.category, s.body) ||
          (s.reviewingRefund && plan.kind !== "request")
        )
          return hold("transit_intent");
        const firm = plan.kind === "request";
        const text = transitReply(
          plan.language,
          s.shop,
          s.domain,
          parcel.number,
          scan,
          s.timezone,
          s.late,
          firm,
        );
        if (
          !text ||
          hasDirectTrackingLink(text) ||
          containsPrivateOrderLink(text) ||
          Date.now() - f.checkedAt > minute
        )
          return hold("review_required");
        return {
          reason: "ready",
          intent: firm ? "transit_request" : "transit_update",
          language: plan.language,
          confidence: plan.confidence,
          text,
        };
      }
      if (s.missing) {
        if (
          !movingParcel(f, o.placedAt, parcel.number, Date.now(), parcel) ||
          parcel.error ||
          (parcel.status !== "Unavailable" && parcel.status !== p.status)
        )
          return hold("tracking_unavailable");
        const input = [s.subject, s.body].join(" ");
        const language = missingLanguage(input);
        if (!language) return hold("review_required");
        const text = foundReply(
          s.domain,
          parcel.number,
          s.shop,
          language,
          /rembours|reembols|devuelvan|erstattung|refund/i.test(input),
        );
        if (!text || hasDirectTrackingLink(text) || containsPrivateOrderLink(text))
          return hold("review_required");
        return {
          reason: "ready",
          intent: "missing_contact_shipped",
          confidence: 1,
          language,
          text,
        };
      }
      if (
        parcel.error ||
        !parcel.syncedAt ||
        Date.now() - parcel.syncedAt > 12 * 3600000 ||
        !["InfoReceived", "InTransit", "OutForDelivery"].includes(parcel.status) ||
        !s.scan ||
        s.scan < o.placedAt ||
        s.scan > Date.now() ||
        Date.now() - s.scan >
          (parcel.status === "InTransit" &&
          !parcel.milestones?.localCourier &&
          parcel.registered &&
          p.lastScan === s.scan
            ? 7
            : 5) *
            86400000 ||
        (parcel.status === "OutForDelivery" && Date.now() - s.scan > 12 * 3600000) ||
        p.degraded ||
        p.status !== parcel.status ||
        !p.lastScan ||
        p.lastScan < o.placedAt ||
        p.lastScan > Date.now() ||
        (s.late && !s.prior)
      )
        return hold("tracking_unavailable");
      if (s.prior) {
        const note = f.ticket?.messages.at(-1)?.text;
        const update = note && supplierUpdate(s, note);
        if (!update) return hold("supplier_wait");
        return { reason: "ready", intent: "logistics_update", confidence: s.confidence, ...update };
      }
      if (s.previous && !s.prior && !s.newScan && !s.hasReference) return hold("waiting_update");
      allowed = /recog(?:er|ida)|retirarlo en persona/i.test(s.body) ? "pickup" : "progress";
      stage = parcel.status;
    }
  }
  const plan = await planAgain(key, s, allowed, stage);
  if (!plan) return hold("review_required");
  const text = compose(s, plan, grams);
  if (!text || hasDirectTrackingLink(text) || containsPrivateOrderLink(text))
    return hold("review_required");
  return {
    reason: "ready",
    intent: plan.choice,
    confidence: plan.confidence,
    language: plan.language,
    text,
  };
}

const verdict = v.object({
  reason: v.string(),
  text: v.optional(v.string()),
  confidence: v.optional(v.number()),
  language: v.optional(v.string()),
  intent: v.optional(v.string()),
  pickupFingerprint: v.optional(v.string()),
});
export const finish = internalMutation({
  args: { ...arg, key: v.optional(v.string()), result: verdict, started: v.number() },
  handler: async (ctx, { id, key, result, started, reviewedMissingOrder }): Promise<string> => {
    const r = await ctx.db.get(id);
    const now = Date.now();
    if (
      !r?.ticketVisible ||
      r.humanReview?.status !== "open" ||
      now - started > 90000 ||
      (r.reassessment?.at ?? 0) >= started
    )
      return "changed";
    const current = await inspectAgain(ctx, id, undefined, reviewedMissingOrder);
    if (
      (current.reason === null ? current.key : undefined) !== key ||
      (!key && current.reason !== result.reason)
    )
      return "changed";
    const attempts = (r.reassessment?.attempts ?? 0) + 1;
    const { reason, text, intent, confidence, language } = result;
    if (reason !== "ready") {
      if (
        reason === "tracking_unavailable" &&
        current.reason === null &&
        current.transit &&
        !current.confirmation &&
        current.shipment?.status === "Unavailable" &&
        !current.shipment.storefrontTrackingRequestedAt
      ) {
        await requestParcel(ctx, current.shipment, now);
      }
      if (
        reason === "carrier_refresh" &&
        current.reason === null &&
        current.shipment &&
        current.order &&
        !current.confirmation &&
        (current.shipment.syncedAt ?? 0) < now - 30 * minute &&
        (current.shipment.storefrontRefreshUntil ?? 0) < now
      ) {
        await requestParcel(ctx, current.shipment, now);
        await ctx.db.patch(current.shipment._id, { autoTrackAt: now });
        await ctx.scheduler.runAfter(0, internal.orderTracking.refreshStorefront, {
          domain: current.domain,
        });
      }
      const retry = [
        "carrier_refresh",
        "tracking_unavailable",
        "stale_order",
        "waiting_update",
        "supplier_wait",
        "provider_unavailable",
        "already_sent",
      ].includes(reason);
      const next =
        reason === "carrier_refresh"
          ? now + 3 * minute
          : now + Math.min(360, 30 * 2 ** Math.min(4, attempts - 1)) * minute;
      const retryAt = retry && next < r.receivedAt + retryWindow ? next : undefined;
      await ctx.db.patch(id, { reassessment: { at: now, attempts, reason, retryAt } });
      return reason;
    }
    if (
      current.reason !== null ||
      !key ||
      !text ||
      !language ||
      !confidence ||
      !intent ||
      (current.clarification
        ? current.clarification !== intent ||
          language !== "de" ||
          text !== clarificationReply(current.clarification, current.shop)
        : ["cancel_number", "question"].includes(intent)) ||
      current.transit !==
        ["transit_update", "transit_request", "pickup_inquiry"].includes(intent) ||
      (current.reviewingRefund && intent !== "transit_request") ||
      (await holdRelated(ctx, r))
    )
      return "changed";
    const { conversationId, revision, messageId, from, to, prior } = current;
    let incident: IncidentStep | undefined;
    if (intent === "pickup_inquiry") {
      const o = current.order,
        p = current.shipment;
      if (
        !current.labelInquiryEnabled ||
        !result.pickupFingerprint ||
        !o ||
        !p ||
        p.status !== "InfoReceived" ||
        !current.scan ||
        !p.registered ||
        p.error ||
        current.scan < o.placedAt ||
        current.scan > now ||
        p.milestones?.delivered ||
        !p.syncedAt ||
        p.syncedAt > now ||
        now - p.syncedAt >= 12 * 3600000
      )
        return "changed";
      incident = {
        input: { domain: current.domain, shopId: current.shopId, gid: o.gid, name: o.name },
        number: p.number,
        status: p.status,
        lastScan: current.scan,
        reason: 8 as const,
        fingerprint: result.pickupFingerprint,
      };
    }
    const reply = await ctx.db.insert("automaticReplies", {
      incident,
      shopId: r.shopId,
      receiptId: id,
      conversationId,
      revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: now + 5 * minute,
      nextAttemptAt: now,
      status: "ready",
      attempts: 0,
      replyToken: crypto.randomUUID(),
      contextKey: key,
      reassessment: {
        reviewedMissingOrder,
        missingOrder: current.missing ? current.order?._id : undefined,
        fingerprint: key,
        prior,
        checkedAt: now,
      },
      plan: {
        intent: `followup_${intent}`,
        requiresAction: false,
        confidence,
        customerLocale: language,
      },
      payload: {
        from,
        to: [to],
        reply_to: from,
        text,
        subject: `Re: ${current.subject
          .replace(/[\r\n]/g, " ")
          .replace(/^re:\s*/i, "")
          .slice(0, 450)}`,
        headers: {
          "In-Reply-To": messageId,
          References: [...current.references, messageId]
            .filter(validMessageId)
            .slice(-20)
            .join(" "),
          "Auto-Submitted": "auto-replied",
          "X-Auto-Response-Suppress": "All",
          "X-HandleFast-Auto-Reply": "1",
        },
      },
    });
    await ctx.db.patch(id, { reassessment: { at: now, attempts, reason: "queued" } });
    await ctx.db.patch(conversationId, { autoReplyReservedAt: now });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id: reply });
    return "queued";
  },
});
export const evaluate = internalAction({
  args: { ...arg, commit: v.optional(v.boolean()) },
  returns: verdict,
  handler: async (ctx, { id, commit, reviewedMissingOrder }): Promise<Verdict> => {
    const started = Date.now();
    const s: Awaited<ReturnType<typeof inspectAgain>> = await ctx.runQuery(
      internal.reassessment.source,
      { id, reviewedMissingOrder },
    );
    const result: Verdict =
      s.reason === null
        ? await decide(ctx, s).catch(() => ({ reason: "provider_unavailable" }))
        : { reason: s.reason };
    if (!commit) return result;
    const reason: string = await ctx.runMutation(internal.reassessment.finish, {
      id,
      result,
      reviewedMissingOrder,
      started,
      key: s.reason === null ? s.key : undefined,
    });
    return { reason };
  },
});
export const sweep = internalMutation({
  args: { cursor: v.optional(v.string()), since: v.optional(v.number()) },
  handler: async (ctx, { cursor, since }) => {
    if (requiresSavApproval()) return;
    const now = Date.now();
    // Convex cursors bind both ends of the index range. Anchor every page
    // to the first sweep time, even while the 15 minute threshold advances.
    const start = since ?? now - retryWindow;
    const through = start + retryWindow - AUTO_REPLY_DELAY;
    const page = await ctx.db
      .query("emailReceipts")
      .withIndex("by_ticketVisible_and_receivedAt", (q) =>
        q.eq("ticketVisible", true).gte("receivedAt", start).lte("receivedAt", through),
      )
      .paginate({ cursor: cursor ?? null, numItems: 60, maximumBytesRead: 1000000 });
    for (const r of page.page) {
      if (
        ["order_confirmation", "return_exchange", "delivery_issue", "order_status"].includes(
          r.classification?.category ?? "",
        ) &&
        r.autoReplyEligibility?.eligible &&
        r.humanReview?.status === "open" &&
        !r.humanReview.job &&
        !r.humanReview.updatedBy &&
        !r.continuationChecked &&
        r.receivedAt >= now - 2 * 3600000 &&
        now - r.receivedAt >= 18 * 60000
      ) {
        await ctx.db.patch(r._id, { continuationChecked: now });
        await ctx.scheduler.runAfter(0, internal.automaticReplies.continueVerified, {
          receiptId: r._id,
        });
      }
      if (
        r.classification?.category === "order_confirmation" &&
        r.humanReview?.status === "open" &&
        !r.deskChecked &&
        r.autoReplyEligibility?.eligible &&
        r.receivedAt >= now - 2 * 3600000 &&
        !r.humanReview.updatedBy &&
        !r.humanReview.job &&
        r.automationBlock !== "human_takeover"
      )
        await ctx.scheduler.runAfter(0, internal.reassessment.postalReview, { id: r._id });
      if (
        r.humanReview?.status === "open" &&
        !r.humanReview.updatedBy &&
        !r.humanReview.job &&
        r.autoReplyEligibility?.eligible &&
        r.receivedAt >= now - 2 * 3600000 &&
        ["closure", "presales", "other"].includes(r.classification?.category ?? "") &&
        !r.deskChecked &&
        !r.closure
      ) {
        await ctx.db.patch(r._id, { deskChecked: now });
        await ctx.scheduler.runAfter(0, internal.automaticReplies.simpleDesk, {
          receiptId: r._id,
          preview: false,
        });
      }
      if (
        !r.caseFollowupChecked &&
        !r.closure &&
        r.autoReplyEligibility?.eligible &&
        r.humanReview?.status === "open" &&
        !r.humanReview.job &&
        !r.humanReview.updatedBy &&
        !r.humanReview.draftUpdatedBy &&
        now - r.receivedAt >= 23 * minute &&
        now - r.receivedAt < AUTO_REPLY_WINDOW
      ) {
        const config = await ctx.db
          .query("shopSettings")
          .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
          .unique();
        if (
          config?.caseFollowupsAt &&
          r.receivedAt >= config.caseFollowupsAt &&
          config.caseActionsAt &&
          effectiveReplyPolicy(config).enabled
        ) {
          await ctx.db.patch(r._id, { caseFollowupChecked: now });
          await ctx.scheduler.runAfter(0, internal.caseReading.follow, { id: r._id });
        }
      }
      if (
        !r.caseChecked &&
        r.humanReview?.status === "open" &&
        !r.humanReview.job &&
        !r.humanReview.updatedBy &&
        !r.humanReview.draftUpdatedBy &&
        r.autoReplyEligibility?.eligible &&
        r.receivedAt <= now - 20 * minute &&
        (r.reassessment || r.closure?.state === "review")
      ) {
        const cfg = await ctx.db
          .query("shopSettings")
          .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
          .unique();
        if (
          cfg?.caseActionsAt &&
          r.receivedAt >= cfg.caseActionsAt &&
          effectiveReplyPolicy(cfg).enabled
        ) {
          if (!r.closure) {
            await ctx.db.patch(r._id, { caseChecked: now });
            if (r.classification?.category === "other")
              await ctx.scheduler.runAfter(0, internal.savTickets.routeCase, {
                receiptId: r._id,
                automatic: true,
              });
            await ctx.scheduler.runAfter(0, internal.reassessment.processCase, {
              id: r._id,
              automatic: true,
            });
          } else if (r.closure.state === "review" && now - r.receivedAt > AUTO_REPLY_WINDOW) {
            await ctx.db.patch(r._id, { caseChecked: now });
            await ctx.scheduler.runAfter(0, internal.savTickets.routeCase, {
              receiptId: r._id,
              automatic: true,
            });
            await ctx.scheduler.runAfter(5000, internal.closures.retryVerified, {
              receiptId: r._id,
              preview: false,
            });
          }
        }
      }
      if (
        r.humanReview?.status !== "open" ||
        r.humanReview.job ||
        !r.autoReplyEligibility?.eligible ||
        (r.reassessment && (!r.reassessment.retryAt || r.reassessment.retryAt > now))
      )
        continue;
      const s = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
        .unique();
      if (
        !s?.reassessmentSince ||
        !effectiveReplyPolicy(s).enabled ||
        (!r.reassessment && r.receivedAt < s.reassessmentSince)
      )
        continue;
      await ctx.scheduler.runAfter(0, internal.reassessment.evaluate, { id: r._id, commit: true });
    }
    if (!page.isDone)
      await ctx.scheduler.runAfter(500, internal.reassessment.sweep, {
        cursor: page.continueCursor,
        since: start,
      });
  },
});

import { recordTicketActivity, systemActor } from "./lib/ticketActivity";
// A postcode can help an operator locate a candidate, never authorize disclosure.
export const postalReview = internalMutation({
  args: { id: v.id("emailReceipts") },
  handler: async (ctx, { id }) => {
    const r = await ctx.db.get(id);
    if (
      !r?.ticketVisible ||
      r.classification?.category !== "order_confirmation" ||
      !r.autoReplyEligibility?.eligible ||
      r.humanReview?.status !== "open" ||
      r.humanReview.updatedBy ||
      r.humanReview.job ||
      r.automationBlock === "human_takeover" ||
      r.deskChecked ||
      r.receivedAt > Date.now() - AUTO_REPLY_DELAY ||
      r.expiresAt <= Date.now() ||
      requiresSavApproval()
    )
      return false;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (!settings?.reassessmentSince || !effectiveReplyPolicy(settings).enabled) return false;
    await ctx.db.patch(id, { deskChecked: Date.now() });
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .unique();
    if (!m?.conversationId || m.direction !== "inbound" || m.shopId !== r.shopId) return false;
    const c = await ctx.db.get(m.conversationId);
    if (
      c?.ticketReceiptId !== id ||
      c.shopId !== r.shopId ||
      c.customerEmail !== m.from.address.toLowerCase()
    )
      return false;
    const sent = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(10);
    if (
      sent.some((a) => a.acceptanceUncertain || (a.sentAt && a.sentAt >= r.receivedAt)) ||
      !sent.some(
        (a) =>
          a.status === "sent" &&
          a.providerId &&
          a.shopId === r.shopId &&
          a.payload?.to[0] === c.customerEmail &&
          /code postal|postal code|postcode|postleitzahl|código postal|zip code/i.test(
            a.payload.text,
          ),
      )
    )
      return false;
    const msgs = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(8);
    const clean = (t: string) =>
      t
        .split(/\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----)/i)[0]
        .slice(0, 1200);
    const parts = msgs
      .filter((x) => x.direction === "inbound" && x.from.address.toLowerCase() === c.customerEmail)
      .map((x) => clean(x.text ?? ""));
    const codes = new Set(parts.join(" ").match(/\b\d{4,5}\b/g) ?? []);
    if (codes.size !== 1) return false;
    const words =
      " " +
      parts
        .join(" ")
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^\p{L}]+/gu, " ") +
      " ";
    const orders = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_placedAt", (q) =>
        q.eq("shopId", r.shopId).gte("placedAt", Date.now() - 30 * 86400000),
      )
      .order("desc")
      .take(80);
    const found = orders.filter(
      (o) =>
        o.organizationId === r.organizationId &&
        o.destination &&
        codes.has(o.destination.zip) &&
        o.recipientName &&
        o.recipientName.split(" ").every((n) => words.includes(" " + n + " ")),
    );
    const note =
      found.length === 1
        ? "Nom et code postal concordants parmi les commandes récentes. Piste à vérifier dans Shopify " +
          found[0].name +
          (found[0].email === c.customerEmail ? "." : " avec e-mail différent ou absent.") +
          " Vérifier l’identité avant toute communication."
        : "Recherche par nom et code postal non concluante parmi les commandes récentes. Vérifier dans Shopify.";
    await recordTicketActivity(ctx, r, "status_changed", systemActor, note);
    return true;
  },
});

import { inspectCase } from "./lib/caseReply";
const caseArg = { id: v.id("emailReceipts") };
export const caseSource = internalQuery({
  args: caseArg,
  returns: v.union(
    v.null(),
    v.object({
      key: v.string(),
      kind: v.string(),
      auto: v.boolean(),
      domain: v.string(),
      shopId: v.id("shops"),
      gid: v.string(),
      name: v.string(),
      itemId: v.string(),
      generation: v.string(),
      connectionId: v.id("shopifyConnections"),
      updated: v.number(),
      number: v.string(),
      status: v.string(),
      email: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const x = await inspectCase(ctx, id);
    if (!x?.order || !x.safeOrder || !x.p || !x.kind || !x.order.items.length) return null;
    const o = x.order;
    return {
      key: x.key,
      kind: x.kind,
      auto: x.auto,
      domain: x.domain,
      shopId: x.shopId,
      gid: o.gid,
      name: o.name,
      itemId: o.items[0].id,
      generation: o.generation,
      connectionId: o.connectionId,
      updated: o.sourceUpdatedAt,
      number: x.p.number,
      status: x.p.status ?? "",
      email: x.email,
    };
  },
});
const caseResult = v.object({
  state: v.string(),
  key: v.optional(v.string()),
  text: v.optional(v.string()),
  reply: v.optional(v.id("automaticReplies")),
});
export const processCase = internalAction({
  args: {
    ...caseArg,
    automatic: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
    instructions: v.optional(v.boolean()),
  },
  returns: caseResult,
  handler: async (
    ctx,
    { id, automatic, confirm, instructions },
  ): Promise<typeof caseResult.type> => {
    const x = await ctx.runQuery(internal.reassessment.caseSource, { id });
    if (!x || (automatic && !x.auto)) return { state: "review" };
    try {
      const cred = await ctx.runQuery(internal.shopifyConnection.credentials, {
        connectionId: x.connectionId,
      });
      if (
        !cred ||
        cred.generation !== x.generation ||
        cred.shopId !== x.shopId ||
        cred.domain !== x.domain
      )
        return { state: "changed" };
      const raw = (await shopifyGraphql(cred.domain, await accessToken(ctx, cred), ORDER_QUERY, {
        id: x.gid,
      })) as { order: unknown };
      const o = normalizeOrder(raw.order);
      if (
        o.sourceUpdatedAt !== x.updated ||
        o.name !== x.name ||
        o.gid !== x.gid ||
        o.email !== x.email ||
        o.cancelled ||
        o.financialStatus !== "PAID" ||
        Number(o.refunded) ||
        o.fulfillmentStatus !== "FULFILLED" ||
        o.tracking.length !== 1 ||
        o.tracking[0].number !== x.number
      )
        return { state: "changed" };
      const f: FlowResult | null = await ctx.runAction(internal.flowpallet.forOrder, {
        input: { domain: x.domain, shopId: x.shopId, gid: x.gid, name: x.name },
      });
      if (
        !f ||
        f.stage !== "Shipped" ||
        f.ticketUnavailable ||
        f.trackingUnavailable ||
        f.parcels.length !== 1 ||
        f.parcels[0].degraded ||
        ![f.parcels[0].number, f.parcels[0].localNumber].includes(x.number) ||
        (automatic && f.ticket) ||
        ![x.status, x.status === "Delivered" ? "D" : "-"].includes(f.parcels[0].status)
      )
        return { state: "supplier_review" };
      const quote =
        x.kind === "return"
          ? await fetchReturnQuote(ctx, {
              shopId: x.shopId,
              connectionId: x.connectionId,
              generation: x.generation,
              gid: x.gid,
              itemId: x.itemId,
            })
          : undefined;
      return await ctx.runMutation(internal.automaticReplies.caseResponse, {
        receiptId: id,
        automatic,
        confirm,
        instructions,
        verified: x.key,
        quote,
      });
    } catch {
      return { state: "provider_review" };
    }
  },
});

import { ticket, untouched } from "./lib/caseDesk";
export const onMovement = internalMutation({
  args: { orderId: v.id("shopifyOrders") },
  returns: v.null(),
  handler: async (ctx, { orderId }) => {
    const o = await ctx.db.get(orderId);
    if (!o?.email || o.cancelled || requiresSavApproval()) return null;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", o.shopId))
      .unique();
    if (!settings?.caseActionsAt || !effectiveReplyPolicy(settings).enabled) return null;
    const list = await ctx.db
      .query("supportConversations")
      .withIndex("by_shopId_and_customerEmail", (q) =>
        q.eq("shopId", o.shopId).eq("customerEmail", o.email!),
      )
      .take(12);
    if (list.length === 12) return null;
    for (const c of list) {
      if (!c.ticketReceiptId || c.lastMessageAt < settings.caseActionsAt) continue;
      const t = await ticket(ctx, c.ticketReceiptId);
      if (
        !t ||
        t.order?._id !== orderId ||
        !untouched(t.r) ||
        t.r.receivedAt < settings.caseActionsAt ||
        !t.r.autoReplyEligibility?.eligible ||
        t.r.receivedAt + AUTO_REPLY_DELAY > Date.now() ||
        Date.now() - t.r.receivedAt > retryWindow ||
        t.r.closure ||
        t.r.reassessment?.reason === "queued"
      )
        continue;
      if (t.r.caseChecked) await ctx.db.patch(t.r._id, { caseChecked: undefined });
      // A timing remark can warrant an update only after a new scan.
      if (
        t.r.caseFollowupChecked &&
        settings.caseFollowupsAt &&
        t.r.receivedAt >= settings.caseFollowupsAt &&
        t.r.classification?.category === "other" &&
        Date.now() - t.r.receivedAt < AUTO_REPLY_WINDOW &&
        t.cache?.shipments.some(
          (p) => p.active && (p.events[0]?.time ?? 0) > t.r.caseFollowupChecked!,
        )
      )
        await ctx.db.patch(t.r._id, { caseFollowupChecked: undefined });
      await ctx.scheduler.runAfter(0, internal.reassessment.evaluate, {
        id: t.r._id,
        commit: true,
      });
    }
    return null;
  },
});
