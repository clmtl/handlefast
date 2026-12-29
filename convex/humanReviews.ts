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
import { categoryValidator } from "./lib/emailClassificationPolicy";
import { currentClassification } from "./lib/emailReceiptValidators";
import { flowInput } from "./lib/flowLogistics";
import { humanReviewContext } from "./lib/humanReviewContext";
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
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./lib/savDelivery";
import { aiActor, humanActor, recordTicketActivity } from "./lib/ticketActivity";

function blocksReview(reply: Doc<"automaticReplies"> | null) {
  return Boolean(
    reply &&
      activeAutoReply.has(reply.status) &&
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
  if (blocksReview(automatic)) return;
  const now = Date.now();
  let review = receipt.humanReview ?? {
    status: "open" as const,
    reason: context.reason,
    createdAt: now,
    updatedAt: now,
  };
  if (review.job && review.job.requestedAt + REVIEW_TIMEOUT > now && !replaceJob) return;
  // Keep the alert visible while category is prepared; its completion calls us again.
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
  if (!closing && automatic && blocksReview(automatic))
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
) {
  return !context.automatic || context.automatic.attempts === 0
    ? await manualReplyTarget(ctx, receipt)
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
    if (blocksReview(context.automatic)) return false;
    const draft = receipt.humanReview?.proposal?.draftReply;
    return Boolean(
      receipt.humanReview?.contextKey === context.contextKey &&
        draft &&
        signSupportReply(draft, supportSignature(shop, receipt.humanReview?.draftLocale)).length <=
          6000 &&
        (await reviewSendTarget(ctx, receipt, context)),
    );
  },
});

import { caseInfo } from "./lib/caseDesk";
const caseView = v.object({
  shop: v.id("shops"),
  status: v.string(),
  due: v.optional(v.number()),
  reason: v.string(),
  links: v.array(
    v.object({
      id: v.id("emailReceipts"),
      at: v.number(),
      files: v.number(),
      topic: v.string(),
      state: v.string(),
    }),
  ),
});

export const get = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      dossier: v.union(caseView, v.null()),
      review: v.union(humanReviewValidator, v.null()),
      canManage: v.boolean(),
      stale: v.boolean(),
      sendTarget: v.union(v.null(), v.object({ to: v.string(), from: v.string() })),
      draftLanguageMatches: v.boolean(),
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
    if (blocksReview(context.automatic)) return null;
    const target =
      membership.role === "viewer" || receipt.humanReview?.status === "resolved"
        ? null
        : await reviewSendTarget(ctx, receipt, context);
    return {
      dossier: await caseInfo(ctx, receipt),
      signatureName: supportSignature(shop, receipt.humanReview?.draftLocale),
      sendTarget: target ? { to: target.to, from: target.from } : null,
      review: receipt.humanReview
        ? { ...receipt.humanReview, status: normalizeReviewStatus(receipt.humanReview.status) }
        : null,
      canManage: membership.role !== "viewer",
      stale: Boolean(
        receipt.humanReview?.proposal && receipt.humanReview.contextKey !== context.contextKey,
      ),
      reason: context.reason,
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
        category: currentClassification(receipt.classification)?.category ?? null,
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
      flow: v.optional(flowInput),
      carrier: v.optional(v.object({ number: v.string(), status: v.string(), time: v.number() })),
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
    const order = context.cached?.selected;
    const incident = [
      "tracking_issue",
      "delivery_issue",
      "delivery_deadline",
      "order_status",
    ].includes(currentClassification(receipt.classification)?.category ?? "");
    const active = context.cached?.shipments.filter((s) => s.active) ?? [];
    const parcel = active.length === 1 ? active[0] : null;
    const time = parcel?.events.find((e) => e.time !== null)?.time;
    return {
      carrier:
        parcel &&
        time &&
        order &&
        time >= order.placedAt &&
        time <= Date.now() &&
        !context.warnings.length &&
        context.cached?.identityMatches &&
        context.cached.mode === "automatic"
          ? { number: parcel.number, status: parcel.status, time }
          : undefined,
      flow:
        incident && context.cached?.identityMatches && order && context.cached.mode === "automatic"
          ? {
              shopId: receipt.shopId,
              domain: context.cached.domain,
              gid: order.gid,
              name: order.name,
            }
          : undefined,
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
) {
  if (!draft.trim() || containsPrivateOrderLink(draft) || hasDirectTrackingLink(draft)) return "";
  const links = new Set<string>();
  const text = draft
    .replaceAll("{{DELIVERY_LINKS}}", context.deliveryLinks.join("\n"))
    .replaceAll("{{ORDER_STATUS_URL}}", "")
    .replace(/\{\{TRACKING_(URL_)?(\d+)\}\}/g, (_, url: string | undefined, index: string) => {
      const parcel = Number(index) - 1;
      const link = context.trackingUrls[parcel];
      if (link) links.add(link);
      return (url ? link : context.trackingNumbers[parcel]) ?? "";
    });
  const additions = [...links].filter((value) => value && !text.includes(value));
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
    const recommendation = context.noReply
      ? { action: "team" as const }
      : proposal.recommendation && proposal.source === "ai" && (proposal.confidence ?? 0) >= 0.8
        ? { action: proposal.recommendation.action }
        : undefined;
    const canDraft =
      proposal.customerLocale &&
      !proposal.procedureId &&
      !proposal.recommendation?.stepId &&
      (!recommendation || recommendation.action === "reply");
    const requiresTeamAction =
      recommendation?.action === "team" &&
      currentContext &&
      context.conversation?.ticketReceiptId === receiptId &&
      normalizeReviewStatus(review.status) === "open" &&
      !(review.updatedBy && review.updatedAt > job.requestedAt) &&
      !blocksReview(context.automatic);
    await saveProposal(
      ctx,
      receipt,
      currentContext
        ? {
            ...proposal,
            procedureId: undefined,
            recommendation,
            draftReply: canDraft ? renderReviewDraft(proposal.draftReply, context) : "",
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
