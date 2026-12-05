import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { cancelAutomaticReply } from "./automaticReplies";
import { hasShopAccess, requireInboxScope, requireShopMembership } from "./lib/authorization";
import { activeAutoReply, signSupportReply, supportSignature } from "./lib/automaticReplyPolicy";
import { categoryValidator, priorityValidator } from "./lib/emailClassificationPolicy";
import { humanReviewContext, reviewReplyContext } from "./lib/humanReviewContext";
import {
  blockReason,
  hasAiDraftCandidate,
  humanReviewValidator,
  normalizeReviewStatus,
  proposalValidator,
  REVIEW_TIMEOUT,
  REVIEW_VERSION,
  type ReviewStatus,
  reviewFallback,
  reviewStatus,
  reviewStatuses,
  suggestedStatus,
  warningValidator,
} from "./lib/humanReviewPolicy";
import { manualReplyTarget } from "./lib/manualReply";
import {
  containsPrivateOrderLink,
  deliveryTimeframeCopy,
  preparingDeliveryReply,
} from "./lib/savDelivery";

import { aiActor, humanActor, recordTicketActivity } from "./lib/ticketActivity";

function canFollowUp(reply: Doc<"automaticReplies"> | null, workflowRevision?: number) {
  return Boolean(
    reply?.status === "sent" &&
      workflowRevision &&
      workflowRevision > (reply.workflowRevision ?? 0),
  );
}

function blocksReview(reply: Doc<"automaticReplies"> | null, workflowRevision?: number) {
  return Boolean(
    reply &&
      activeAutoReply.has(reply.status) &&
      !canFollowUp(reply, workflowRevision) &&
      !(
        reply.status === "sent" &&
        (normalizeReviewStatus(reply.ticketStatusAfterReply) ?? "open") === "open"
      ),
  );
}

export async function ensureHumanReview(
  ctx: MutationCtx,
  receiptId: Id<"emailReceipts">,
  regenerate = false,
  replaceJob = false,
) {
  const receipt = await ctx.db.get(receiptId);
  if (
    receipt?.triage?.bucket !== "sav" ||
    receipt.status !== "processed" ||
    receipt.humanReview?.status === "resolved" ||
    receipt.expiresAt <= Date.now()
  )
    return;
  const automatic = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .first();
  const context = await humanReviewContext(ctx, receipt);
  if (blocksReview(automatic, context.workflowRevision)) return;
  const now = Date.now();
  let review = receipt.humanReview ?? {
    status: "open" as const,
    reason: context.reason,
    createdAt: now,
    updatedAt: now,
  };
  if (review.job && review.job.requestedAt + REVIEW_TIMEOUT > now && !replaceJob) return;
  // Keep the alert visible while category/importance is prepared; its completion calls us again.
  if (!receipt.classificationJob && (!review.proposal || regenerate)) {
    const token = crypto.randomUUID();
    review = { ...review, reason: context.reason, job: { token, requestedAt: now } };
    await ctx.scheduler.runAfter(0, internal.humanReviewProcessing.process, { receiptId, token });
    await ctx.scheduler.runAfter(REVIEW_TIMEOUT, internal.humanReviews.expireJob, {
      receiptId,
      token,
    });
  }
  await ctx.db.patch(receiptId, { humanReview: review });
}

async function editableReview(ctx: MutationCtx, receiptId: Id<"emailReceipts">, closing = false) {
  const receipt = await ctx.db.get(receiptId);
  if (!receipt || receipt.expiresAt <= Date.now()) throw new ConvexError("EmailUnavailable");
  const auth = await requireShopMembership(ctx, receipt.shopId);
  if (auth.membership.role === "viewer") throw new ConvexError("Forbidden");
  if (receipt.triage?.bucket !== "sav" || receipt.status !== "processed")
    throw new ConvexError("NotSupportEmail");
  const automatic = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .first();
  if (
    !closing &&
    automatic &&
    blocksReview(automatic, (await humanReviewContext(ctx, receipt)).workflowRevision)
  )
    throw new ConvexError("AutomaticReplyActive");
  return { ...auth, receipt, automatic };
}

export const request = mutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { receiptId }) => {
    const { profile } = await editableReview(ctx, receiptId);
    await ensureHumanReview(ctx, receiptId, true);
    const receipt = await ctx.db.get(receiptId);
    if (receipt?.humanReview)
      await ctx.db.patch(receiptId, {
        humanReview: { ...receipt.humanReview, updatedBy: profile._id, updatedAt: Date.now() },
      });
    if (receipt?.humanReview?.job)
      await recordTicketActivity(ctx, receipt, "generation_requested", humanActor(profile._id));
    return null;
  },
});

export const refreshIfNeeded = mutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { receiptId }) => {
    const { receipt } = await editableReview(ctx, receiptId);
    const review = receipt.humanReview;
    if (
      (review?.proposal?.version ?? 0) < REVIEW_VERSION ||
      review?.contextKey !== (await humanReviewContext(ctx, receipt)).contextKey
    )
      await ensureHumanReview(ctx, receiptId, true);
    return null;
  },
});

export const setStatus = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    status: reviewStatus,
    expectedProposalAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { receiptId, status, expectedProposalAt }) => {
    const closing = status === "resolved";
    const { receipt, profile, automatic } = await editableReview(ctx, receiptId, closing);
    const review = receipt.humanReview;
    if (!review && !closing) throw new ConvexError("ReviewUnavailable");
    if (
      expectedProposalAt !== undefined &&
      (!review ||
        review.generatedAt !== expectedProposalAt ||
        review.job ||
        suggestedStatus(review.proposal?.recommendation?.action) !== status ||
        review.contextKey !== (await humanReviewContext(ctx, receipt)).contextKey)
    )
      throw new ConvexError("SavProposalChanged");
    if (review?.status === status) return null;
    const now = Date.now();
    const pendingReply =
      automatic && activeAutoReply.has(automatic.status) && automatic.status !== "sent";
    if (closing) {
      if (pendingReply && automatic.attempts > 0) throw new ConvexError("SendAlreadyStarted");
      const message = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
        .first();
      const conversation = message?.conversationId
        ? await ctx.db.get(message.conversationId)
        : null;
      if (
        receipt.ticketVisible === false ||
        (conversation?.ticketReceiptId && conversation.ticketReceiptId !== receiptId)
      )
        throw new ConvexError("TicketChanged");
      if (conversation) await ctx.db.patch(conversation._id, { status: "closed", updatedAt: now });
    }
    await ctx.db.patch(receiptId, {
      humanReview: {
        reason: "auto_reply_disabled",
        createdAt: now,
        ...review,
        status,
        requiresTeamAction: undefined,
        updatedAt: now,
        updatedBy: profile._id,
      },
    });
    if (closing && pendingReply) {
      await cancelAutomaticReply(ctx, receiptId);
      await recordTicketActivity(ctx, receipt, "reply_cancelled", humanActor(profile._id));
    }
    await recordTicketActivity(
      ctx,
      receipt,
      "status_changed",
      humanActor(profile._id),
      reviewStatuses[status],
    );
    return null;
  },
});

export const saveDraft = mutation({
  args: { receiptId: v.id("emailReceipts"), draft: v.string() },
  returns: v.null(),
  handler: async (ctx, { receiptId, draft }) => {
    const { receipt, profile } = await editableReview(ctx, receiptId);
    if (!receipt.humanReview) throw new ConvexError("ReviewUnavailable");
    if (draft.length > 6000) throw new ConvexError("DraftTooLong");
    await ctx.db.patch(receiptId, {
      humanReview: {
        ...receipt.humanReview,
        editedDraft: draft.trim(),
        draftUpdatedAt: Date.now(),
        draftUpdatedBy: profile._id,
      },
    });
    await recordTicketActivity(ctx, receipt, "draft_edited", humanActor(profile._id));
    return null;
  },
});

async function reviewSendTarget(
  ctx: QueryCtx,
  receipt: Doc<"emailReceipts">,
  context: Awaited<ReturnType<typeof humanReviewContext>>,
  reply: ReturnType<typeof reviewReplyContext>,
) {
  const automatic = context.automatic;
  return !automatic ||
    automatic.attempts === 0 ||
    canFollowUp(automatic, context.workflowRevision) ||
    (automatic.status === "sent" &&
      reply.proposal?.recommendation?.action === "reply" &&
      reply.pendingStep &&
      !reply.stepRequiresConfirmation)
    ? await manualReplyTarget(ctx, receipt, automatic?.status === "sent")
    : null;
}

export const hasDraftToApprove = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.boolean(),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return false;
    const { shop } = await requireShopMembership(ctx, receipt.shopId);
    if (receipt.triage?.bucket !== "sav" || !hasAiDraftCandidate(receipt.humanReview)) return false;
    const context = await humanReviewContext(ctx, receipt);
    if (blocksReview(context.automatic, context.workflowRevision)) return false;
    const reply = reviewReplyContext(
      receipt.humanReview,
      context,
      receipt.classification,
      supportSignature(shop),
    );
    return Boolean(
      reply.draft &&
        signSupportReply(reply.draft, supportSignature(shop)).length <= 6000 &&
        (await reviewSendTarget(ctx, receipt, context, reply)),
    );
  },
});

export const get = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      review: v.union(humanReviewValidator, v.null()),
      canManage: v.boolean(),
      stale: v.boolean(),
      sendTarget: v.union(v.null(), v.object({ to: v.string(), from: v.string() })),
      draftLanguageMatches: v.boolean(),
      suggestedStepPending: v.boolean(),
      stepRequiresConfirmation: v.boolean(),
      workflowRevision: v.optional(v.number()),
      suggestedDraft: v.union(v.string(), v.null()),
      signatureName: v.union(v.string(), v.null()),
      reason: blockReason,
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return null;
    const { membership, shop } = await requireShopMembership(ctx, receipt.shopId);
    if (receipt.triage?.bucket !== "sav" || receipt.status !== "processed") return null;
    const context = await humanReviewContext(ctx, receipt);
    if (blocksReview(context.automatic, context.workflowRevision)) return null;
    const reply = reviewReplyContext(
      receipt.humanReview,
      context,
      receipt.classification,
      supportSignature(shop),
    );
    const target =
      membership.role === "viewer" || receipt.humanReview?.status === "resolved"
        ? null
        : await reviewSendTarget(ctx, receipt, context, reply);
    return {
      suggestedDraft: reply.suggestedDraft,
      suggestedStepPending: Boolean(reply.pendingStep),
      stepRequiresConfirmation: reply.stepRequiresConfirmation,
      signatureName: supportSignature(shop),
      sendTarget: target ? { to: target.to, from: target.from } : null,
      review: receipt.humanReview
        ? { ...receipt.humanReview, status: normalizeReviewStatus(receipt.humanReview.status) }
        : null,
      canManage: membership.role !== "viewer",
      stale: Boolean(
        receipt.humanReview?.proposal && receipt.humanReview.contextKey !== context.contextKey,
      ),
      reason: context.reason,
      workflowRevision: context.workflowRevision,
      draftLanguageMatches: Boolean(
        receipt.humanReview?.draftLocale && receipt.humanReview.contextKey === context.contextKey,
      ),
    };
  },
});

function reviewList(
  ctx: QueryCtx,
  shopId: Id<"shops">,
  status: ReviewStatus,
  ticketsOnly?: boolean,
) {
  const receipts = ctx.db.query("emailReceipts");
  return (
    ticketsOnly
      ? receipts.withIndex("by_shop_ticket_status_date", (q) =>
          q.eq("shopId", shopId).eq("ticketVisible", true).eq("humanReview.status", status),
        )
      : receipts.withIndex("by_shop_bucket_reviewStatus_receivedAt", (q) =>
          q.eq("shopId", shopId).eq("triage.bucket", "sav").eq("humanReview.status", status),
        )
  ).order("desc");
}

export const overview = query({
  args: {
    shopId: v.optional(v.id("shops")),
    organizationId: v.optional(v.id("organizations")),
    asOf: v.number(),
    ticketsOnly: v.optional(v.boolean()),
  },
  returns: v.object({
    open: v.number(),
    inProgress: v.number(),
    waiting: v.number(),
    openMore: v.boolean(),
    inProgressMore: v.boolean(),
    waitingMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const { shopId, organizationId, membership } = await requireInboxScope(ctx, args);
    const now = Math.max(args.asOf, Date.now());
    const visibleShopIds =
      !shopId && membership.restrictedShopIds?.length
        ? (
            await ctx.db
              .query("shops")
              .withIndex("by_organizationId", (q) => q.eq("organizationId", organizationId))
              .take(100)
          )
            .filter((shop) => hasShopAccess(membership, shop._id))
            .map((shop) => shop._id)
        : null;
    const [countOpen, countWaiting] = await Promise.all(
      (["open", "waiting_customer"] as const).map(async (status) => {
        if (visibleShopIds) {
          let count = 0;
          for (const id of visibleShopIds) {
            const rows = await reviewList(ctx, id, status, true).take(51);
            count += rows.filter((receipt) => receipt.expiresAt > now).length;
            if (count > 50) break;
          }
          return count;
        }
        const rows = await (shopId
          ? reviewList(ctx, shopId, status, args.ticketsOnly)
          : ctx.db
              .query("emailReceipts")
              .withIndex("by_org_ticket_status_date", (q) =>
                q
                  .eq("organizationId", organizationId)
                  .eq("ticketVisible", true)
                  .eq("humanReview.status", status),
              )
              .order("desc")
        ).take(51);
        return rows.filter((receipt) => receipt.expiresAt > now).length;
      }),
    );
    return {
      open: Math.min(50, countOpen),
      waiting: Math.min(50, countWaiting),
      openMore: countOpen > 50,
      // Older open dashboards still read these fields.
      inProgress: 0,
      inProgressMore: false,
      waitingMore: countWaiting > 50,
    };
  },
});

export const list = query({
  args: {
    shopId: v.id("shops"),
    status: reviewStatus,
    ticketsOnly: v.optional(v.boolean()),
    asOf: v.number(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(
      v.object({
        receiptId: v.id("emailReceipts"),
        conversationId: v.optional(v.id("supportConversations")),
        subject: v.string(),
        from: v.string(),
        receivedAt: v.number(),
        summary: v.union(v.string(), v.null()),
        pending: v.boolean(),
        category: v.union(categoryValidator, v.null()),
        priority: v.union(priorityValidator, v.null()),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, { shopId, status, asOf, paginationOpts, ticketsOnly }) => {
    await requireShopMembership(ctx, shopId);
    const result = await reviewList(ctx, shopId, status, ticketsOnly).paginate({
      ...paginationOpts,
      numItems: Math.min(50, paginationOpts.numItems),
    });
    const page = [];
    for (const receipt of result.page) {
      if (receipt.expiresAt <= Math.max(asOf, Date.now())) continue;
      const message = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
        .unique();
      page.push({
        receiptId: receipt._id,
        conversationId: message?.conversationId,
        subject: message?.subject ?? "(sans objet)",
        from: message?.from.address ?? receipt.envelopeFrom,
        receivedAt: receipt.receivedAt,
        summary: receipt.humanReview?.proposal?.summary ?? null,
        pending: Boolean(receipt.humanReview?.job || receipt.classificationJob),
        category: receipt.classification?.category ?? null,
        priority: receipt.classification?.priority ?? null,
      });
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

export const claim = internalMutation({
  args: { receiptId: v.id("emailReceipts"), token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      prompt: v.string(),
      contextKey: v.string(),
      empty: v.boolean(),
      tooLarge: v.boolean(),
      warnings: v.array(warningValidator),
    }),
  ),
  handler: async (ctx, { receiptId, token }) => {
    const receipt = await ctx.db.get(receiptId),
      job = receipt?.humanReview?.job;
    if (
      !receipt ||
      !job ||
      job.token !== token ||
      job.startedAt ||
      job.requestedAt + REVIEW_TIMEOUT <= Date.now() ||
      receipt.triage?.bucket !== "sav" ||
      receipt.expiresAt <= Date.now()
    )
      return null;
    const context = await humanReviewContext(ctx, receipt);
    await ctx.db.patch(receiptId, {
      humanReview: {
        ...receipt.humanReview,
        status: receipt.humanReview?.status ?? "open",
        reason: context.reason,
        createdAt: receipt.humanReview?.createdAt ?? Date.now(),
        updatedAt: receipt.humanReview?.updatedAt ?? Date.now(),
        job: { ...job, startedAt: Date.now() },
      },
    });
    return {
      prompt: context.prompt,
      contextKey: context.contextKey,
      empty: context.empty,
      tooLarge: context.tooLarge,
      warnings: context.warnings,
    };
  },
});

function renderReviewDraft(
  draft: string,
  context: Pick<
    Awaited<ReturnType<typeof humanReviewContext>>,
    "deliveryLinks" | "preparingOrder" | "trackingNumbers" | "trackingUrls"
  >,
  customerLocale: string,
  delivery: "preparing" | "tracking" | null,
) {
  if (!draft.trim()) return "";
  if (delivery === "preparing" && context.preparingOrder) {
    const preparing = preparingDeliveryReply(customerLocale, context.preparingOrder);
    if (preparing) return preparing;
  }
  if (containsPrivateOrderLink(draft)) return "";
  const timeframe = delivery ? deliveryTimeframeCopy(customerLocale) : "";
  const links = new Set<string>();
  const text = draft
    .replaceAll("{{DELIVERY_TIMEFRAME}}", timeframe)
    .replaceAll("{{DELIVERY_LINKS}}", delivery ? context.deliveryLinks.join("\n") : "")
    .replaceAll("{{ORDER_STATUS_URL}}", "")
    .replace(/\{\{TRACKING_(URL_)?(\d+)\}\}/g, (_, url: string | undefined, index: string) => {
      const parcel = Number(index) - 1;
      const link = context.trackingUrls[parcel];
      if (link) links.add(link);
      return (url ? link : context.trackingNumbers[parcel]) ?? "";
    });
  if (delivery) for (const link of context.deliveryLinks) links.add(link);
  const additions = [timeframe, ...links].filter((value) => value && !text.includes(value));
  return [text.trim(), ...additions].filter(Boolean).join("\n\n").slice(0, 6000);
}

async function saveProposal(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  proposal: InferProposal,
  contextKey: string,
  draftLocale?: string,
  requiresTeamAction?: boolean,
) {
  const review = receipt.humanReview;
  if (!review) return;
  const { job: _, ...rest } = review;
  await ctx.db.patch(receipt._id, {
    humanReview: {
      ...rest,
      ...(requiresTeamAction && { requiresTeamAction: true }),
      proposal,
      contextKey,
      draftLocale,
      generatedAt: Date.now(),
    },
  });
}
type InferProposal = NonNullable<NonNullable<Doc<"emailReceipts">["humanReview"]>["proposal"]>;

export const complete = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    token: v.string(),
    contextKey: v.string(),
    proposal: proposalValidator,
  },
  returns: v.null(),
  handler: async (ctx, { receiptId, token, contextKey, proposal }) => {
    const receipt = await ctx.db.get(receiptId);
    const review = receipt?.humanReview;
    const job = review?.job;
    if (!receipt || !review || job?.token !== token) return null;
    if (receipt.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now()) {
      await ctx.db.patch(receiptId, { humanReview: undefined });
      return null;
    }
    const context = await humanReviewContext(ctx, receipt);
    const currentContext = context.contextKey === contextKey;
    const candidate = context.candidates.find((item) => item.id === proposal.procedureId);
    const step = candidate?.steps.find((item) => item.id === proposal.recommendation?.stepId);
    const selected = context.selectedStep;
    const validStep = selected
      ? selected.id === step?.id && selected.procedureId === candidate?.id
      : Boolean(step);
    const recommendation =
      proposal.recommendation && proposal.source === "ai" && (proposal.confidence ?? 0) >= 0.8
        ? {
            action: proposal.recommendation.action,
            stepId: validStep ? step?.id : undefined,
          }
        : undefined;
    const canDraft =
      proposal.customerLocale &&
      (!recommendation || recommendation.action === "reply") &&
      (!proposal.recommendation?.stepId || validStep) &&
      (!step?.confirmation || Boolean(selected?.verifiedAction) || selected?.id === "investigate");
    const procedureId = selected?.procedureId ?? candidate?.id;
    const stepId = selected?.id ?? step?.id;
    const trackingReply =
      (procedureId === "order_tracking" && stepId !== "pickup") ||
      (procedureId === "stalled_parcel" && stepId === "investigate") ||
      ((!procedureId || procedureId === "order_lookup") && Boolean(context.reportedNumber));
    const preparingReply =
      context.preparingOrder &&
      ((procedureId === "order_tracking" && stepId !== "pickup") ||
        ["order_confirmation", "order_lookup", "shipping_estimate"].includes(procedureId ?? "") ||
        (!procedureId && receipt.classification?.category === "order_status"));
    const requiresTeamAction =
      recommendation?.action === "team" &&
      currentContext &&
      context.conversation?.ticketReceiptId === receiptId &&
      normalizeReviewStatus(review.status) === "open" &&
      !(review.updatedBy && review.updatedAt > job.requestedAt) &&
      !blocksReview(context.automatic, context.workflowRevision);
    await saveProposal(
      ctx,
      receipt,
      currentContext
        ? {
            ...proposal,
            procedureId: candidate?.id,
            recommendation,
            draftReply:
              canDraft && proposal.customerLocale
                ? renderReviewDraft(
                    proposal.draftReply,
                    context,
                    proposal.customerLocale,
                    preparingReply ? "preparing" : trackingReply ? "tracking" : null,
                  )
                : "",
          }
        : reviewFallback(
            "Le contexte a changé pendant la préparation. Régénérer la proposition avant de l’utiliser.",
          ),
      contextKey,
      currentContext ? proposal.customerLocale : undefined,
      requiresTeamAction,
    );
    if (currentContext && proposal.source === "ai")
      await recordTicketActivity(
        ctx,
        receipt,
        "draft_generated",
        aiActor,
        canDraft && proposal.draftReply
          ? `Brouillon · ${proposal.customerLocale}`
          : "Résumé et proposition",
      );
    return null;
  },
});

export const expireJob = internalMutation({
  args: { receiptId: v.id("emailReceipts"), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { receiptId, token }) => {
    const receipt = await ctx.db.get(receiptId),
      job = receipt?.humanReview?.job;
    if (!receipt || !job || job.token !== token || job.requestedAt + REVIEW_TIMEOUT > Date.now())
      return null;
    if (receipt.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now())
      await ctx.db.patch(receiptId, { humanReview: undefined });
    else {
      const context = await humanReviewContext(ctx, receipt);
      await saveProposal(
        ctx,
        receipt,
        reviewFallback("Préparation interrompue : la demande reste à traiter manuellement."),
        context.contextKey,
      );
    }
    return null;
  },
});
