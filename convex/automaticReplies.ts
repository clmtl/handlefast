import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { ensureHumanReview } from "./humanReviews";
import { requireShopMembership } from "./lib/authorization";
import {
  AUTO_REPLY_COOLDOWN,
  AUTO_REPLY_LEASE,
  AUTO_REPLY_WINDOW,
  activeAutoReply,
  autoReplyStatus,
  effectiveReplyPolicy,
  matchesRule,
  planValidator,
  renderAutomaticReply,
  signSupportReply,
  supportSignature,
  suppressAutoResponse,
  validMailbox,
  validMessageId,
} from "./lib/automaticReplyPolicy";
import { emailOrderReferences } from "./lib/commerceModel";
import { replyTarget, sendClaim } from "./lib/gmailApi";
import { humanReviewContext, reviewReplyContext } from "./lib/humanReviewContext";
import { storedReviewStatus } from "./lib/humanReviewPolicy";
import { replyAlias } from "./lib/inboundEmailRoutes";
import { manualReplyTarget } from "./lib/manualReply";
import { carrierTrackingUrl, containsPrivateOrderLink } from "./lib/savDelivery";
import { writeSavStep } from "./lib/savTicketWorkflow";
import { normalizeCustomerLocale, supportedEmailLanguage } from "./lib/shopLanguage";
import { gmailConnection, shopSender } from "./lib/shopSender";
import { shipmentTrackingUrl } from "./lib/storefrontTrackingShops";
import {
  attribute,
  attribution,
  humanActor,
  recordTicketActivity,
  replyActor,
} from "./lib/ticketActivity";
import { cachedOrderContext } from "./orderContext";
import { markTicketAnswered } from "./savTickets";

async function inspect(ctx: MutationCtx, receipt: Doc<"emailReceipts">, revision: number) {
  if (env.REQUIRE_EMAIL_APPROVAL === "true") return { blocked: "approval_required" } as const;
  if (
    receipt.source !== undefined ||
    receipt.proactiveNoticeId ||
    receipt.status !== "processed" ||
    receipt.triage?.bucket !== "sav" ||
    receipt.triage.reason === "presales" ||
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
  const classification = receipt.classification;
  if (
    classification?.source !== "ai" ||
    classification.needsReview ||
    !Number.isFinite(classification.confidence) ||
    (classification.confidence ?? 0) < 0.9 ||
    (classification.confidence ?? 0) > 1 ||
    !matchesRule(policy.rules, classification)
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
    !validMessageId(message.messageId) ||
    !validMailbox(message.from.address) ||
    receipt.automaticReplySuppressed ||
    suppressAutoResponse(message.headers)
  )
    return { blocked: "automatic_or_invalid_message" } as const;
  const sender = message.from.address.toLowerCase();
  if (
    sender === route.address ||
    sender === from ||
    sender === shop.supportEmail?.toLowerCase() ||
    /(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)@/i.test(sender) ||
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
  const context = await humanReviewContext(ctx, receipt);
  if (context.workflowActive) return { blocked: "human_takeover" } as const;
  if (context.orderSyncedAt !== null && context.orderSyncedAt < Date.now() - 24 * 3600_000)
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
  return { blocked: null, from, shop, route, settings, message, classification, context };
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
          settings?.autoReplyEnabled &&
            settings.autoReplyRules?.length &&
            settings.autoReplyActivatedAt &&
            receipt.receivedAt >= settings.autoReplyActivatedAt,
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
    const info = await inspect(ctx, receipt, receipt.autoReplyEligibility.revision);
    if (info.blocked === null) {
      const conversation = info.message.conversationId
        ? await ctx.db.get(info.message.conversationId)
        : null;
      if (
        conversation &&
        (conversation.autoReplyReservedAt ?? 0) <= Date.now() - AUTO_REPLY_COOLDOWN &&
        receipt.receivedAt + AUTO_REPLY_WINDOW > Date.now()
      ) {
        const id = await ctx.db.insert("automaticReplies", {
          receiptId,
          shopId: receipt.shopId,
          conversationId: conversation._id,
          status: "queued",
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
  }
  await ensureHumanReview(ctx, receiptId);
}

async function stop(ctx: MutationCtx, row: Doc<"automaticReplies">, reason: string) {
  if (row.status === "sent") return;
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
    workflowRevision: v.optional(v.number()),
    // Previously loaded clients still submit a status. Every accepted reply now waits for the customer.
    ticketStatusAfterReply: v.optional(storedReviewStatus),
    expectedReply: v.optional(
      v.object({ generatedAt: v.optional(v.number()), draftUpdatedAt: v.optional(v.number()) }),
    ),
  },

  returns: v.null(),
  handler: async (ctx, { receiptId, text, to, from, workflowRevision, expectedReply }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt) throw new ConvexError("EmailUnavailable");
    const { membership, profile, shop } = await requireShopMembership(ctx, receipt.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    const existing = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    const target = await manualReplyTarget(ctx, receipt, existing?.status === "sent");
    const signature = supportSignature(shop);
    const body = signSupportReply(text, signature);
    if (containsPrivateOrderLink(body)) throw new ConvexError("PrivateOrderLink");
    if (!target || !body || body.length > 6000 || target.to !== to || target.from !== from)
      throw new ConvexError("ManualReplyUnavailable");
    if (shop.supportSignatureName && body !== text.trim())
      throw new ConvexError("SignatureChanged");
    const context = await humanReviewContext(ctx, receipt);
    if (context.workflowRevision !== workflowRevision) throw new ConvexError("SavStepChanged");
    const review = receipt.humanReview;
    if (review?.status === "resolved") throw new ConvexError("ManualReplyUnavailable");
    const reply = expectedReply
      ? reviewReplyContext(review, context, receipt.classification, signature)
      : undefined;
    if (
      expectedReply &&
      (!review ||
        review.job ||
        (review.proposal && review.contextKey !== context.contextKey) ||
        review.generatedAt !== expectedReply.generatedAt ||
        review.draftUpdatedAt !== expectedReply.draftUpdatedAt ||
        review.status === "waiting_customer" ||
        reply?.stepRequiresConfirmation)
    )
      throw new ConvexError("SavProposalChanged");

    const approvedStep =
      reply?.proposal?.recommendation?.action === "reply" ? reply.pendingStep : undefined;
    const approvedRevision = approvedStep ? (target.workflow?.revision ?? 0) + 1 : workflowRevision;
    const followUp = Boolean(
      existing?.status === "sent" &&
        approvedRevision &&
        approvedRevision > (existing.workflowRevision ?? 0),
    );
    if (existing && !followUp && (existing.attempts > 0 || existing.status !== "cancelled"))
      throw new ConvexError("ReplyAlreadyQueued");
    if (approvedStep && approvedRevision)
      await writeSavStep(
        ctx,
        receipt,
        target.conversationId,
        {
          procedureId: approvedStep.procedure.id,
          stepId: approvedStep.step.id,
          confirmed: false,
          updatedBy: profile._id,
          revision: approvedRevision,
        },
        `${approvedStep.procedure.label} · ${approvedStep.step.label}`,
      );
    const replaceId = !followUp ? existing?._id : undefined;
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
      workflowRevision: approvedRevision,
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
    if (!row) return null;
    return {
      status: row.status,
      manual: Boolean(row.approvedBy),
      actor: await attribute(ctx, receipt.organizationId, replyActor(row)),
      text: row.payload?.text ?? null,
      to: row.payload?.to[0] ?? null,
      sentAt: row.sentAt ?? null,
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
      prompt: v.string(),
      contextKey: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "queued") return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    const info = await inspect(ctx, receipt, row.revision);
    if (info.blocked !== null || row.expiresAt <= Date.now()) {
      await stop(ctx, row, info.blocked ?? "expired");
      return null;
    }
    const token = crypto.randomUUID();
    await ctx.db.patch(id, {
      status: "generating",
      token,
      nextAttemptAt: Date.now() + AUTO_REPLY_LEASE,
    });
    return {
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
  },
  returns: v.null(),
  handler: async (ctx, { id, token, contextKey, plan }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "generating" || row.token !== token) return null;
    const receipt = await ctx.db.get(row.receiptId);
    if (!receipt) return null;
    const info = await inspect(ctx, receipt, row.revision);
    if (info.blocked !== null || row.expiresAt <= Date.now()) {
      await stop(ctx, row, info.blocked ?? "expired");
      return null;
    }
    if (info.context.contextKey !== contextKey) {
      await stop(ctx, row, "context_changed");
      return null;
    }
    const cached = await cachedOrderContext(ctx, receipt, info.message),
      order = cached?.identityMatches ? cached.selected : null;
    const preparing = Boolean(order && info.context.preparingOrder);
    if (
      plan.intent === "tracking" &&
      ((info.context.warnings.includes("stale_tracking") && !preparing) ||
        !order ||
        order.syncedAt < Date.now() - 24 * 3600_000 ||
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
    const language = supportedEmailLanguage(locale);
    const procedureId =
      plan.intent === "tracking"
        ? "order_tracking"
        : plan.intent === "reference"
          ? "order_lookup"
          : null;
    if (
      !language ||
      info.settings?.savProcedures?.some((procedure) => procedure.id === procedureId)
    ) {
      await stop(ctx, row, "human_required");
      return null;
    }
    const shipments = cached?.shipments.filter((shipment) => shipment.active) ?? [];
    const trackingUrls =
      order && cached
        ? shipments.map(
            (shipment) =>
              shipmentTrackingUrl(cached.domain, shipment.number) ??
              carrierTrackingUrl(shipment.number),
          )
        : [];
    const text = renderAutomaticReply(plan, language, info.classification.category, {
      orderName: order?.name,
      trackingUrls,
      statuses: shipments.map((shipment) => shipment.status),
      preparing,
      missingOrder: !order,
      hasReference: emailOrderReferences(info.message).length > 0,
      shopName: supportSignature(info.shop),
    });
    if (!text) {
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
      to: [info.message.from.address],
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
    await ctx.db.patch(id, {
      status: "ready",
      plan,
      payload,
      contextKey,
      token: undefined,
      nextAttemptAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
    return null;
  },
});

export const preparationFailed = internalMutation({
  args: { id: v.id("automaticReplies"), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, token }) => {
    const row = await ctx.db.get(id);
    if (row?.status === "generating" && row.token === token) {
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
    if (row.approvedBy) {
      const target = await manualReplyTarget(ctx, receipt, Boolean(row.workflowRevision));
      if (
        !target ||
        target.from !== row.payload.from ||
        target.to !== row.payload.to[0] ||
        target.conversationId !== row.conversationId ||
        (row.workflowRevision && target.workflow?.revision !== row.workflowRevision)
      ) {
        await stop(ctx, row, "context_or_deadline_changed");
        return null;
      }
    } else {
      const info = await inspect(ctx, receipt, row.revision);
      if (
        info.blocked !== null ||
        info.context.contextKey !== row.contextKey ||
        info.from !== row.payload.from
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
    await ctx.db.patch(id, {
      gmailThreadId,
      status: "sent",
      providerId,
      sentAt: Date.now(),
      ticketStatusAfterReply: "waiting_customer",
      token: undefined,
      reason: undefined,
    });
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
      await markTicketAnswered(ctx, receipt, row.approvedBy);
    }
    const conversation = await ctx.db.get(row.conversationId);
    if (
      conversation &&
      (!conversation.ticketReceiptId || conversation.ticketReceiptId === row.receiptId)
    ) {
      await ctx.db.patch(conversation._id, { status: "pending", updatedAt: Date.now() });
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
    const retry = retryable && row.attempts < 3 && Date.now() + 60_000 < row.expiresAt;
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
