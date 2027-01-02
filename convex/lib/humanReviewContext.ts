import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { effectiveReplyPolicy, matchesRule } from "./automaticReplyPolicy";
import { emailOrderReferences } from "./commerceModel";
import { deliveryDeadline } from "./deliveryPolicy";
import { currentClassification } from "./emailReceiptValidators";
import { REVIEW_VERSION, type ReviewWarning, replyBlockReason } from "./humanReviewPolicy";
import { platformNotice, readableText, signatureOnly } from "./mailSignals";
import { redactPrivateOrderLinks, reportedTrackingNumber } from "./savDelivery";
import { requiresSavApproval } from "./savGate";
import { lastMovement } from "./savIncidents";
import { shopifyContactAddress } from "./shopifyContact";
import { shopLocale } from "./shopLanguage";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";

export async function humanReviewContext(
  ctx: MutationCtx | QueryCtx,
  receipt: Doc<"emailReceipts">,
) {
  const classification = currentClassification(receipt.classification);
  const message = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
    .unique();
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", receipt.shopId))
    .unique();
  const cached = message ? await cachedOrderContext(ctx, receipt, message) : null;
  const selected = cached?.identityMatches ? cached.selected : null;
  const usable = selected && selected.placedAt > Date.now() - 365 * 86_400_000 ? selected : null;
  const activeShipments = cached?.shipments.filter((shipment) => shipment.active) ?? [];
  // Shopify sync is incremental. Unchanged orders are still covered by the last successful sync.
  const orderSyncedAt = usable ? Math.max(usable.syncedAt, cached?.lastSuccessfulSync ?? 0) : null;
  const preparingOrder =
    usable &&
    !usable.cancelled &&
    (orderSyncedAt ?? 0) >= Date.now() - 24 * 3600_000 &&
    ["PAID", "PARTIALLY_PAID", "AUTHORIZED"].includes(usable.financialStatus) &&
    usable.fulfillmentStatus === "UNFULFILLED" &&
    !activeShipments.length
      ? usable.name
      : null;
  const shipments = usable ? activeShipments.slice(0, 5) : [];
  const trackingUrls = shipments.map((shipment) =>
    shipmentTrackingUrl(cached?.domain ?? "", shipment.number),
  );
  const isDeliveryRequest = [
    "order_status",
    "delivery_issue",
    "tracking_issue",
    "delivery_deadline",
  ].includes(classification?.category ?? "");
  const reportedNumber = isDeliveryRequest && message ? reportedTrackingNumber(message) : undefined;
  const storefront = trackingUpdateShop(cached?.domain ?? "");
  const reportedTrackingUrl = reportedNumber
    ? shipmentTrackingUrl(cached?.domain ?? "", reportedNumber)
    : null;
  const calendar =
    usable || settings?.deadlinesActivatedAt
      ? await ctx.db
          .query("deliveryPolicies")
          .withIndex("by_shopId", (q) => q.eq("shopId", receipt.shopId))
          .unique()
      : null;
  const timezone = calendar?.timezone ?? "Europe/Paris";
  const deadlineExceeded = usable
    ? Date.now() >
      deliveryDeadline(usable.placedAt, {
        calendar: "business",
        maxDays: 15,
        holidays: calendar?.holidays ?? [],
        timezone,
      })
    : null;
  const verifiedTrackingLinks = trackingUrls.filter((url): url is string => Boolean(url));
  const deliveryLinks = preparingOrder
    ? []
    : ([
        reportedTrackingUrl ? [reportedTrackingUrl] : [],
        verifiedTrackingLinks,
        storefront ? [new URL(storefront.trackingUpdatePage, storefront.origins[0]).href] : [],
      ].find((links) => links.length) ?? []);
  const body = message?.text?.trim() || message?.html?.replace(/<[^>]*>/g, " ").trim() || "";
  const warnings: ReviewWarning[] = [];
  if (!usable)
    warnings.push(
      cached?.selected && !cached.identityMatches ? "identity_mismatch" : "missing_order",
    );
  if (!classification || classification.needsReview) warnings.push("classification_uncertain");
  if (
    message?.attachmentCount &&
    !(
      [
        "order_status",
        "delivery_deadline",
        "tracking_issue",
        "delivery_issue",
        "presales",
      ].includes(classification?.category ?? "") && (await signatureOnly(ctx, message))
    )
  )
    warnings.push("attachments_not_read");
  if (
    body.length > 6000 ||
    (message?.subject?.length ?? 0) > 500 ||
    usable?.detailsTruncated ||
    activeShipments.length > 5
  )
    warnings.push("truncated_input");
  if (
    usable &&
    (!shipments.length ||
      shipments.some(
        (s) =>
          !s.syncedAt ||
          s.error ||
          (!["Delivered", "Returned"].includes(s.status) &&
            s.syncedAt < Date.now() - 12 * 3600_000),
      ))
  )
    warnings.push("stale_tracking");
  const contact = message ? (shopifyContactAddress(message) ?? message.from.address) : null;
  let previous = "";
  if (message)
    for (const reference of [message.inReplyTo, ...[...message.references].reverse()]
      .filter((id): id is string => Boolean(id))
      .slice(0, 20)) {
      const earlier = await ctx.db
        .query("supportMessages")
        .withIndex("by_shopId_and_messageId", (q) =>
          q.eq("shopId", receipt.shopId).eq("messageId", reference),
        )
        .first();
      if (
        earlier &&
        earlier._id !== message._id &&
        (shopifyContactAddress(earlier) ?? earlier.from.address) === contact &&
        (earlier.expiresAt ?? 0) > Date.now()
      ) {
        previous = `${earlier.subject ?? ""}\n${earlier.text ?? earlier.snippet ?? ""}`.slice(
          0,
          1500,
        );
        break;
      }
    }
  if (!previous && message?.conversationId) {
    const recent = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
        q
          .eq("conversationId", message.conversationId)
          .eq("direction", "inbound")
          .lte("receivedAt", message.receivedAt),
      )
      .order("desc")
      .take(5);
    const earlier = recent.find(
      (entry) =>
        entry._id !== message._id &&
        (shopifyContactAddress(entry) ?? entry.from.address) === contact &&
        (entry.expiresAt ?? 0) > Date.now(),
    );
    if (earlier)
      previous = `${earlier.subject ?? ""}\n${earlier.text ?? earlier.snippet ?? ""}`.slice(
        0,
        1500,
      );
  }
  const automatic = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
    .order("desc")
    .first();
  const policy = effectiveReplyPolicy(settings);
  const ruleReason =
    automatic && ["failed", "uncertain", "cancelled"].includes(automatic.status)
      ? ("automatic_unavailable" as const)
      : replyBlockReason(
          !requiresSavApproval() &&
            policy.enabled &&
            Boolean(receipt.autoReplyEligibility?.eligible),
          classification,
          matchesRule(policy.rules, classification),
        );
  const replyLocale = await shopLocale(ctx, receipt.shopId);
  const reason = ruleReason;
  const conversation = message?.conversationId ? await ctx.db.get(message.conversationId) : null;
  const conversationId = message?.conversationId;
  const [thread, sent] = conversationId
    ? await Promise.all([
        ctx.db
          .query("supportMessages")
          .withIndex("by_conversationId_and_receivedAt", (q) =>
            q.eq("conversationId", conversationId),
          )
          .order("desc")
          .take(8),
        ctx.db
          .query("automaticReplies")
          .withIndex("by_conversationId_and_status", (q) =>
            q.eq("conversationId", conversationId).eq("status", "sent"),
          )
          .order("desc")
          .take(5),
      ])
    : [[], []];
  const relatedSent = sent.filter(
    (reply) => reply.shopId === receipt.shopId && reply.payload?.to[0] === contact,
  );
  const history = [
    ...thread
      .filter(
        (entry) =>
          entry._id !== message?._id &&
          entry.shopId === receipt.shopId &&
          (entry.expiresAt ?? 0) > Date.now() &&
          (entry.direction === "inbound"
            ? (shopifyContactAddress(entry) ?? entry.from.address) === contact
            : entry.to.some(({ address }) => address === contact)),
      )
      .map((entry) => ({
        id: entry._id,
        at: entry.receivedAt,
        direction: entry.direction,
        text: (entry.text || entry.snippet || "").slice(0, 1000),
        hasAttachment: entry.attachmentCount > 0,
      })),
    ...relatedSent
      .filter((reply) => reply.sentAt && reply.expiresAt > Date.now() && reply.payload)
      .map((reply) => ({
        id: reply._id,
        at: reply.sentAt ?? 0,
        direction: "outbound" as const,
        text: reply.payload?.text.slice(0, 1000) ?? "",
        hasAttachment: false,
      })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, 8)
    .reverse();
  const lastReply = history.filter((h) => h.direction === "outbound").at(-1);
  const scan = lastMovement(shipments[0]);
  const newScanAfterReply = !!(
    lastReply &&
    shipments.length === 1 &&
    (scan ?? 0) > lastReply.at &&
    (scan ?? 0) <= Date.now()
  );
  const customerLocale = usable?.customerLocale ?? null;
  // Capture only the chosen order, never broad candidates or private delivery addresses.
  const shop = await ctx.db.get(receipt.shopId);
  const input = {
    splitActions: !!settings?.caseActionsAt,
    replyLocale,
    customerLocale,
    shopName: shop?.name ?? null,
    relatedRequest: !!receipt.relatedRequest || receipt.automationBlock === "duplicate_request",
    platformNotice: !!message && platformNotice(message),
    returnPolicy:
      settings?.returnsActivatedAt &&
      storefront &&
      ["return_exchange", "product_issue", "refund"].includes(classification?.category ?? "")
        ? {
            europeanDepot:
              selected?.destination?.country === "ES"
                ? "Salamanca"
                : ["DE", "FR"].includes(selected?.destination?.country ?? "")
                  ? "Eaunes"
                  : null,
          }
        : undefined,
    delivery: {
      preparing: Boolean(preparingOrder),
      deadlineExceeded,
      reportedNumber: reportedNumber ?? null,
      linksPlaceholder: deliveryLinks.length ? "{{DELIVERY_LINKS}}" : null,
    },
    history: history.map(({ id: _id, ...entry }) => ({
      ...entry,
      text: redactPrivateOrderLinks(entry.text),
    })),
    email: {
      subject: redactPrivateOrderLinks(message?.subject?.slice(0, 500) ?? ""),
      body: redactPrivateOrderLinks(readableText(body.slice(0, 6000))),
      previous: redactPrivateOrderLinks(previous),
    },
    classification: classification
      ? {
          category: classification.category,
          needsReview: classification.needsReview,
        }
      : null,
    cachedOrder: usable
      ? {
          name: usable.name,
          financialStatus: usable.financialStatus,
          fulfillmentStatus: usable.fulfillmentStatus,
          cancelled: usable.cancelled,
          total: usable.total,
          refunded: usable.refunded,
          currency: usable.currency,
          syncedAt: new Date(usable.syncedAt).toISOString(),
          items: usable.items
            .slice(0, 5)
            .map((item) => ({ title: item.title.slice(0, 200), quantity: item.quantity })),
          shipments: shipments.map((s, index) => ({
            status: s.status,
            trackingNumberPlaceholder: `{{TRACKING_${index + 1}}}`,
            trackingUrlPlaceholder: trackingUrls[index] ? `{{TRACKING_URL_${index + 1}}}` : null,
            lastMovementAt: s.events.find((event) => event.time)?.time ?? null,
            daysWithoutMovement: s.events[0]?.time
              ? Math.floor((Date.now() - s.events[0].time) / 86_400_000)
              : null,
            syncedAt: s.syncedAt ?? null,
            lastEvent: s.events[0]?.description.slice(0, 300) ?? null,
          })),
        }
      : null,
    warnings,
  };
  const prompt = JSON.stringify(input);
  const noReply = input.relatedRequest || input.platformNotice;
  const contextKey = JSON.stringify({
    ...(noReply ? { noReply } : {}),
    reviewVersion: REVIEW_VERSION,
    signature: [shop?.supportSignatureName ?? null, input.shopName],
    replyLocale,
    customerLocale,
    history: history.map(({ id, at }) => [id, at]),
    classification: classification ?? null,
    classificationUpdatedAt: receipt.classificationUpdatedAt ?? null,
    reason,
    delivery: [timezone, deadlineExceeded, reportedNumber ?? null, preparingOrder, deliveryLinks],
    order: usable
      ? [
          usable._id,
          usable.sourceUpdatedAt,
          usable.generation,
          usable.financialStatus,
          usable.fulfillmentStatus,
          usable.refunded,
          usable.cancelled,
        ]
      : null,
    // A changed/suppressed/manual association invalidates even an otherwise identical order.
    selected: cached?.selected?._id ?? null,
    mode: cached?.mode ?? null,
    identityMatches: cached?.identityMatches ?? null,
    shipments: shipments.map((s, index) => [
      s._id,
      s.number,
      trackingUrls[index],
      s.status,
      lastMovement(s) ?? null,
      s.error ?? null,
      s.milestones ?? null,
      s.events[0]?.description ?? null,
      confirmedChinaDispatch(s),
    ]),
    warnings,
  });
  return {
    automatic,
    noReply,
    conversation,
    prompt,
    automaticPrompt: JSON.stringify({
      email: input.email,
      history: input.history,
      newScanAfterReply,
      classification: input.classification,
      hasOrder: Boolean(usable),
      hasReference: Boolean(message && emailOrderReferences(message).length),
      shipmentStatuses: shipments.map((shipment) => shipment.status),
      preparing: Boolean(preparingOrder),
      deadlineExceeded,
    }),
    contextKey,
    replyLocale,
    reason,
    customerLocale,
    preparingOrder,
    trackingNumbers: shipments.map((shipment) => shipment.number),
    trackingUrls,
    deliveryLinks,
    reportedNumber,
    warnings,
    empty: !body,
    tooLarge: new TextEncoder().encode(prompt).length > 96_000,
    orderSyncedAt,
    deadlineExceeded,
    timezone,
    holidays: calendar?.holidays ?? [],
    scan,
    newScanAfterReply,
    firstContact: history.length === 0,
    cached,
  };
}

// Only an observed physical scan in the origin country can support the dispatch answer.
// Text supplied by the customer, the tracking number and the merchant's language are never evidence.
export function confirmedChinaDispatch(shipment: {
  status: string;
  events: { location: string; time: number | null; description: string }[];
}) {
  if (!["InTransit", "OutForDelivery", "Delivered"].includes(shipment.status)) return false;
  const first = shipment.events
    .filter(
      (e) =>
        e.time && e.location.trim() && !/information received|label created/i.test(e.description),
    )
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0))[0];
  return Boolean(first && /\b(?:CN|China)\b/i.test(first.location));
}
