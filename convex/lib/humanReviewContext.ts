import type { Doc } from "../_generated/dataModel";
import { env, type MutationCtx, type QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { effectiveReplyPolicy, matchesRule } from "./automaticReplyPolicy";
import { emailOrderReferences } from "./commerceModel";
import { type ReviewWarning, replyBlockReason } from "./humanReviewPolicy";
import { defaultSavProfile, effectiveSavProcedures, stepAvailable } from "./savPlaybook";
import { shopLocale } from "./shopLanguage";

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
  const shipments = usable ? activeShipments.slice(0, 5) : [];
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
        earlier.from.address === message.from.address &&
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
        entry.from.address === message.from.address &&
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
  const selectedStep = step
    ? {
        procedureId: workflow?.procedureId,
        label: step.label,
        instructions: step.instructions,
        template: step.template,
        verifiedAction: workflow?.confirmed ? step.confirmation : null,
      }
    : null;
  const candidates = procedures
    .filter(
      (item) =>
        item.enabled &&
        !item.id.startsWith("notify_") &&
        item.categories.some(
          (category) => category === (receipt.classification?.category ?? "other"),
        ),
    )
    .map(({ id, label, steps }) => ({
      id,
      label,
      steps: steps
        .filter((item) => !item.confirmation && stepAvailable(id, item.id, profile))
        .map(({ label, template }) => ({ label, template: template.slice(0, 750) })),
    }));
  const playbook = { profile, selectedStep, candidates };
  const customerLocale = usable?.customerLocale ?? null;
  // Capture only the chosen order, never broad candidates or private delivery addresses.
  const input = {
    replyLocale,
    customerLocale,
    shopName: conversation ? ((await ctx.db.get(receipt.shopId))?.name ?? null) : null,
    playbook,
    email: { subject: message?.subject?.slice(0, 500) ?? "", body: body.slice(0, 6000), previous },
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
          statusUrlPlaceholder: usable.customerStatusUrl ? "{{ORDER_STATUS_URL}}" : null,
          shipments: shipments.map((s, index) => ({
            status: s.status,
            trackingNumberPlaceholder: `{{TRACKING_${index + 1}}}`,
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
    replyLocale,
    customerLocale,
    workflow: workflow ? [workflow.procedureId, workflow.stepId, workflow.revision] : null,
    savSettings: settings?.savRevision ?? 0,
    classification: receipt.classification ?? null,
    classificationUpdatedAt: receipt.classificationUpdatedAt ?? null,
    reason,
    order: usable ? [usable._id, usable.sourceUpdatedAt, usable.generation] : null,
    // A changed/suppressed/manual association invalidates even an otherwise identical order.
    selected: cached?.selected?._id ?? null,
    mode: cached?.mode ?? null,
    identityMatches: cached?.identityMatches ?? null,
    shipments: shipments.map((s) => [
      s._id,
      s.status,
      s.eventAt ?? null,
      s.error ?? null,
      s.events[0]?.description ?? null,
    ]),
    warnings,
  });
  return {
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
    orderStatusUrl: usable?.customerStatusUrl,
    trackingNumbers: shipments.map((shipment) => shipment.number),
    procedureIds: candidates.map((item) => item.id),
    warnings,
    empty: !body,
    tooLarge: new TextEncoder().encode(prompt).length > 48_000,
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
