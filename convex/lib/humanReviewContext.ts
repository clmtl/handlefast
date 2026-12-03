import type { Doc } from "../_generated/dataModel";
import { env, type MutationCtx, type QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import {
  effectiveReplyPolicy,
  matchesRule,
  orderIdentityDraft,
  renderAutomaticReply,
} from "./automaticReplyPolicy";
import { emailOrderReferences } from "./commerceModel";
import { REVIEW_VERSION, type ReviewWarning, replyBlockReason } from "./humanReviewPolicy";
import {
  carrierTrackingUrl,
  deliveryTimeframe,
  redactPrivateOrderLinks,
  reportedTrackingNumber,
} from "./savDelivery";
import { defaultSavProfile, effectiveSavProcedures, stepAvailable } from "./savPlaybook";
import { shopifyContactAddress } from "./shopifyContact";
import { shopLocale, supportedEmailLanguage } from "./shopLanguage";
import { shipmentTrackingUrl, trackingUpdateShop } from "./storefrontTrackingShops";

export async function humanReviewContext(
  ctx: MutationCtx | QueryCtx,
  receipt: Doc<"emailReceipts">,
) {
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
  const preparingOrder =
    usable &&
    !usable.cancelled &&
    usable.syncedAt >= Date.now() - 24 * 3600_000 &&
    ["PAID", "PARTIALLY_PAID", "AUTHORIZED"].includes(usable.financialStatus) &&
    usable.fulfillmentStatus === "UNFULFILLED" &&
    !activeShipments.length
      ? usable.name
      : null;
  const shipments = usable ? activeShipments.slice(0, 5) : [];
  const trackingUrls = shipments.map((shipment) =>
    shipmentTrackingUrl(cached?.domain ?? "", shipment.number),
  );
  const isDeliveryRequest = ["order_status", "delivery_issue"].includes(
    receipt.classification?.category ?? "",
  );
  const reportedNumber = isDeliveryRequest && message ? reportedTrackingNumber(message) : undefined;
  const storefront = trackingUpdateShop(cached?.domain ?? "");
  const reportedTrackingUrl = reportedNumber
    ? shipmentTrackingUrl(cached?.domain ?? "", reportedNumber)
    : null;
  const promisedDelivery =
    isDeliveryRequest && usable
      ? await ctx.db
          .query("delayNotices")
          .withIndex("by_shopId_and_orderGid_and_trackingScenario_and_deliveryStage", (q) =>
            q
              .eq("shopId", receipt.shopId)
              .eq("orderGid", usable.gid)
              .eq("trackingScenario", undefined)
              .eq("deliveryStage", undefined),
          )
          .unique()
      : null;
  const deadlineExceeded =
    promisedDelivery?.promise && !promisedDelivery.estimated
      ? Date.now() > promisedDelivery.deadlineAt
      : null;
  const verifiedTrackingLinks = trackingUrls.filter((url): url is string => Boolean(url));
  const carrierLinks = reportedNumber
    ? [carrierTrackingUrl(reportedNumber)]
    : shipments.map((shipment) => carrierTrackingUrl(shipment.number));
  const deliveryLinks = preparingOrder
    ? []
    : ([
        reportedTrackingUrl ? [reportedTrackingUrl] : [],
        verifiedTrackingLinks,
        carrierLinks,
        storefront ? [new URL(storefront.trackingUpdatePage, storefront.origins[0]).href] : [],
      ].find((links) => links.length) ?? []);
  const body = message?.text?.trim() || message?.html?.replace(/<[^>]*>/g, " ").trim() || "";
  const warnings: ReviewWarning[] = [];
  if (!usable)
    warnings.push(
      cached?.selected && !cached.identityMatches ? "identity_mismatch" : "missing_order",
    );
  if (!receipt.classification || receipt.classification.needsReview)
    warnings.push("classification_uncertain");
  if ((message?.attachmentCount ?? 0) > 0) warnings.push("attachments_not_read");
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
          env.REQUIRE_EMAIL_APPROVAL !== "true" &&
            policy.enabled &&
            (!policy.preset || Boolean(receipt.autoReplyEligibility?.eligible)),
          receipt.classification,
          matchesRule(policy.rules, receipt.classification),
        );
  const replyLocale = await shopLocale(ctx, receipt.shopId);
  const reason = ruleReason;
  const conversation = message?.conversationId ? await ctx.db.get(message.conversationId) : null;
  const workflow = conversation?.savWorkflow;
  const profile = settings?.savProfile ?? defaultSavProfile;
  const procedures = effectiveSavProcedures(settings?.savProcedures);
  const procedure = procedures.find((item) => item.enabled && item.id === workflow?.procedureId);
  const step = procedure?.steps.find(
    (item) => item.id === workflow?.stepId && stepAvailable(procedure.id, item.id, profile),
  );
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
  const lastSentHere = relatedSent.find((reply) => reply.receiptId === receipt._id);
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
  const matchesInbound =
    workflow &&
    (workflow.receiptId
      ? workflow.receiptId === receipt._id
      : workflow.updatedAt >= receipt.receivedAt);
  const currentStep = Boolean(
    matchesInbound && (!lastSentHere || workflow.revision > (lastSentHere.workflowRevision ?? 0)),
  );
  const selectedStep =
    step && currentStep
      ? {
          procedureId: workflow?.procedureId,
          id: step.id,
          label: step.label,
          instructions: step.instructions,
          template: step.template,
          verifiedAction: workflow?.confirmed ? step.confirmation : null,
        }
      : null;
  const previousStep =
    step && !currentStep
      ? { procedureId: workflow?.procedureId, id: step.id, label: step.label }
      : null;
  const candidates = procedures
    .filter(
      (item) =>
        item.enabled &&
        !item.id.startsWith("notify_") &&
        (item.id === workflow?.procedureId ||
          item.categories.includes(receipt.classification?.category ?? "other")),
    )
    .map(({ id, label, steps }) => ({
      id,
      label,
      steps: steps.filter((item) => stepAvailable(id, item.id, profile)),
    }));
  const playbook = {
    profile,
    selectedStep,
    previousStep,
    candidates: candidates.map((candidate) => ({
      ...candidate,
      steps: candidate.steps.map(({ id, label, template, instructions, confirmation }) => ({
        id,
        label,
        template,
        instructions: instructions.slice(0, 250),
        requiresConfirmation: Boolean(confirmation),
      })),
    })),
  };
  const customerLocale = usable?.customerLocale ?? null;
  // Capture only the chosen order, never broad candidates or private delivery addresses.
  const input = {
    replyLocale,
    customerLocale,
    shopName: conversation ? ((await ctx.db.get(receipt.shopId))?.name ?? null) : null,
    playbook,
    delivery: {
      timeframe: deliveryTimeframe,
      timeframePlaceholder: "{{DELIVERY_TIMEFRAME}}",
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
      body: redactPrivateOrderLinks(body.slice(0, 6000)),
      previous: redactPrivateOrderLinks(previous),
    },
    classification: receipt.classification
      ? {
          category: receipt.classification.category,
          priority: receipt.classification.priority,
          needsReview: receipt.classification.needsReview,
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
  const contextKey = JSON.stringify({
    reviewVersion: REVIEW_VERSION,
    replyLocale,
    customerLocale,
    workflow: workflow ? [workflow.procedureId, workflow.stepId, workflow.revision] : null,
    history: history.map(({ id, at }) => [id, at]),
    savSettings: settings?.savRevision ?? 0,
    classification: receipt.classification ?? null,
    classificationUpdatedAt: receipt.classificationUpdatedAt ?? null,
    reason,
    delivery: [deadlineExceeded, reportedNumber ?? null, preparingOrder, deliveryLinks],
    order: usable ? [usable._id, usable.sourceUpdatedAt, usable.generation] : null,
    // A changed/suppressed/manual association invalidates even an otherwise identical order.
    selected: cached?.selected?._id ?? null,
    mode: cached?.mode ?? null,
    identityMatches: cached?.identityMatches ?? null,
    shipments: shipments.map((s, index) => [
      s._id,
      s.number,
      trackingUrls[index],
      s.status,
      s.eventAt ?? null,
      s.error ?? null,
      s.events[0]?.description ?? null,
    ]),
    warnings,
  });
  return {
    automatic,
    conversation,
    prompt,
    automaticPrompt: JSON.stringify({
      email: input.email,
      classification: input.classification,
      hasOrder: Boolean(usable),
      hasReference: Boolean(message && emailOrderReferences(message).length),
      shipmentStatuses: shipments.map((shipment) => shipment.status),
    }),
    contextKey,
    replyLocale,
    reason,
    customerLocale,
    selectedStep,
    workflowActive: Boolean(procedure && step),
    workflowRevision: procedure && step ? workflow?.revision : undefined,
    preparingOrder,
    trackingNumbers: shipments.map((shipment) => shipment.number),
    trackingUrls,
    deliveryLinks,
    reportedNumber,
    candidates,
    warnings,
    empty: !body,
    tooLarge: new TextEncoder().encode(prompt).length > 96_000,
    orderSyncedAt: usable?.syncedAt ?? null,
    identityMismatch: Boolean(cached?.selected && !cached.identityMatches),
    missingReference: Boolean(
      message &&
        ["order_status", "delivery_issue"].includes(receipt.classification?.category ?? "") &&
        !cached?.selected &&
        emailOrderReferences(message).length === 0,
    ),
  };
}

export function reviewReplyContext(
  review: Doc<"emailReceipts">["humanReview"],
  context: Awaited<ReturnType<typeof humanReviewContext>>,
  classification: Doc<"emailReceipts">["classification"],
  signature: string,
) {
  const current = review?.contextKey === context.contextKey;
  const proposal = current && !review?.job ? review?.proposal : undefined;
  const recommendation = proposal?.recommendation;
  const procedure = context.candidates.find((item) => item.id === proposal?.procedureId);
  const step = procedure?.steps.find((item) => item.id === recommendation?.stepId);
  const pendingStep =
    procedure &&
    step &&
    (context.selectedStep?.id !== step.id || context.selectedStep.procedureId !== procedure.id)
      ? { procedure, step }
      : undefined;
  const language = supportedEmailLanguage(
    (current ? review?.draftLocale : undefined) ?? context.customerLocale,
  );
  const canSuggestDraft =
    !context.workflowActive &&
    language &&
    (!recommendation || (recommendation.action === "reply" && !recommendation.stepId));
  const suggestedDraft =
    canSuggestDraft &&
    language &&
    context.identityMismatch &&
    ["order_status", "delivery_issue"].includes(classification?.category ?? "")
      ? orderIdentityDraft(language, signature)
      : canSuggestDraft && context.missingReference && language
        ? renderAutomaticReply({ intent: "reference", confidence: 1 }, language, "order_status", {
            statuses: [],
            preparing: false,
            missingOrder: true,
            hasReference: false,
            shopName: signature,
          })
        : null;

  return {
    proposal,
    pendingStep,
    suggestedDraft,
    draft:
      review?.draftLocale && !pendingStep?.step.confirmation ? proposal?.draftReply : undefined,
    stepRequiresConfirmation: Boolean(pendingStep?.step.confirmation),
  };
}
