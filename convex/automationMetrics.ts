import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, type QueryCtx, query } from "./_generated/server";
import { listVisibleShops, requireMembership, requireShopMembership } from "./lib/authorization";
import { activeAutoReply, qualityVerdict } from "./lib/automaticReplyPolicy";
import { categoryValidator } from "./lib/emailClassificationPolicy";
import { currentClassification } from "./lib/emailReceiptValidators";
import { replyActor } from "./lib/ticketActivity";

type Reply = Doc<"automaticReplies">;
type Receipt = Doc<"emailReceipts">;

function sentByAi(row: Reply) {
  return row.status === "sent" && !!row.sentAt && replyActor(row).type === "ai";
}

// Check the whole retained thread, including interventions before the reporting period.
// Unknown or truncated history never earns a hands-off resolution.
async function handsOff(
  ctx: QueryCtx,
  receipt: Receipt,
  conversationId: Id<"supportConversations">,
) {
  const thread = await ctx.db.get(conversationId);
  if (!thread || thread.shopId !== receipt.shopId || thread.ticketReceiptId !== receipt._id)
    return false;
  const replies = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId_and_status", (q) =>
      q.eq("conversationId", conversationId).eq("status", "sent"),
    )
    .take(21);
  if (replies.length > 20 || replies.some((r) => r.approvedBy || r.shopId !== receipt.shopId))
    return false;
  const messages = ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", conversationId))
    .order("desc");
  let count = 0;
  for await (const m of messages) {
    if (++count > 20 || !m.receiptId || m.shopId !== receipt.shopId) return false;
    const r = await ctx.db.get(m.receiptId);
    if (!r || r.shopId !== receipt.shopId || r.expiresAt <= Date.now()) return false;
    if (m.direction === "outbound") {
      // A sent Gmail copy is not a second, manual reply.
      if (
        !replies.some(
          (z) =>
            z.providerId &&
            z.payload &&
            r.key === ["gmail", r.shopId, z.payload.from, z.providerId].join(":"),
        )
      )
        return false;
      continue;
    }
    if (
      m.direction !== "inbound" ||
      r.humanReview?.updatedBy ||
      r.humanReview?.draftUpdatedBy ||
      r.classificationUpdatedBy ||
      r.triageUpdatedBy
    )
      return false;
    const history = await ctx.db
      .query("ticketActivity")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
      .take(41);
    if (
      history.length > 40 ||
      history.some((a) => a.actor.type === "human" && a.action !== "translation")
    )
      return false;
  }
  return count > 0;
}

async function followUp(ctx: QueryCtx, row: Reply) {
  if (!row.sentAt) return false;
  const sentAt = row.sentAt;
  const next = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
      q
        .eq("conversationId", row.conversationId)
        .eq("direction", "inbound")
        .gt("receivedAt", sentAt)
        .lte("receivedAt", sentAt + 48 * 3600000),
    )
    .first();
  if (!next?.receiptId || next.shopId !== row.shopId || next.receiptId === row.receiptId)
    return false;
  const r = await ctx.db.get(next.receiptId);
  return (
    !!r &&
    r.shopId === row.shopId &&
    r.triage?.bucket === "sav" &&
    r.classification?.category !== "closure" &&
    r.expiresAt > Date.now()
  );
}

const result = v.object({
  conversationId: v.optional(v.id("supportConversations")),
  next: v.optional(
    v.union(
      v.literal("decision"),
      v.literal("retry"),
      v.literal("improve"),
      v.literal("verify"),
      v.literal("duplicate"),
    ),
  ),
  retryAt: v.optional(v.number()),
  reassessed: v.optional(v.string()),
  recovered: v.boolean(),
  id: v.id("emailReceipts"),
  shopId: v.id("shops"),
  receivedAt: v.number(),
  category: v.optional(categoryValidator),
  subject: v.string(),
  resolution: v.union(v.literal("automatic"), v.literal("other"), v.null()),
  outcome: v.union(
    v.literal("ai"),
    v.literal("silent"),
    v.literal("waiting"),
    v.literal("manual"),
    v.literal("pending"),
    v.literal("blocked"),
  ),
  reason: v.optional(v.string()),
  gap: v.boolean(),
  replies: v.array(
    v.object({
      id: v.id("automaticReplies"),
      sentAt: v.number(),
      followUp: v.boolean(),
      verdict: v.optional(qualityVerdict),
    }),
  ),
});

// Some specialized processes schedule a job before a reply record exists.
async function processing(ctx: QueryCtx, id: Id<"emailReceipts">) {
  const cases = await Promise.all([
    ctx.db
      .query("orderInquiries")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .first(),
    ctx.db
      .query("productClaims")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .first(),
    ctx.db
      .query("refundCases")
      .withIndex("by_receipt", (q) => q.eq("receiptId", id))
      .first(),
  ]);
  return cases.some((c) => c && ["new", "scheduled", "ready"].includes(c.state));
}

async function observation(ctx: QueryCtx, r: Receipt): Promise<typeof result.type> {
  const message = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
  const rows = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .order("desc")
    .take(30);
  const own = rows.filter((row) => row.shopId === r.shopId);
  const ai = own.filter(sentByAi);
  const review = r.humanReview;
  const manual = own.some((row) => row.approvedBy && row.status === "sent" && row.sentAt);
  const silent = r.closure?.state === "done";
  const waiting = r.closure?.state === "waiting";
  const category = currentClassification(r.classification)?.category;
  const last = own.find((z) => !z.approvedBy);
  const pending =
    own.some((z) => z.status !== "sent" && activeAutoReply.has(z.status)) ||
    (!last &&
      (!!r.classificationJob ||
        (!r.automationBlock && !manual && (await processing(ctx, r._id))) ||
        (!!r.closure &&
          ["scheduled", "checking", "notifying", "ready"].includes(r.closure.state))));
  const outcome = ai.length
    ? "ai"
    : manual
      ? "manual"
      : silent
        ? "silent"
        : waiting
          ? "waiting"
          : pending
            ? "pending"
            : "blocked";
  const resolved = r.ticketVisible && review?.status === "resolved";
  const automatic = !!(
    resolved &&
    (ai.length || silent) &&
    !manual &&
    message?.conversationId &&
    (await handsOff(ctx, r, message.conversationId))
  );
  // requiresTeamAction describes who owns the next step, not why routing stopped.
  const decision = last?.reason ?? r.automationBlock;
  const reason =
    last?.status === "failed" || last?.status === "uncertain"
      ? last.status
      : (!decision || decision === "classification_or_rule") &&
          review &&
          review.reason !== "automatic_rule" &&
          review.reason !== "auto_reply_disabled"
        ? review.reason
        : (decision ?? (review?.requiresTeamAction ? "human_required" : review?.reason));
  const gap =
    (outcome === "manual" || outcome === "blocked") &&
    (reason === "no_authorized_rule" ||
      ((category === "other" || category === "presales") &&
        !r.classification?.needsReview &&
        !review?.requiresTeamAction &&
        (reason === "human_required" || reason === "classification_or_rule")));
  const reassessed = r.reassessment;
  const open = r.ticketVisible && review?.status === "open" && !pending;
  const cause = reassessed?.reason === "queued" ? reason : (reassessed?.reason ?? reason);
  const next = !open
    ? undefined
    : cause === "duplicate_request"
      ? "duplicate"
      : reassessed?.retryAt && reassessed.retryAt > Date.now() - 300000
        ? "retry"
        : ["refund", "order_change", "cancellation", "product_issue"].includes(category ?? "") ||
            [
              "sensitive_request",
              "specialist",
              "identity_mismatch",
              "approval_required",
              "unsafe_recipient",
              "uncertain",
              "human_takeover",
            ].includes(cause ?? "")
          ? "decision"
          : gap ||
              [
                "classification_or_rule",
                "email_unavailable",
                "return_history",
                "tracking_unavailable",
                "stale_order",
                "generation_unavailable",
                "provider_unavailable",
                "waiting_update",
                "processing_interrupted",
              ].includes(cause ?? "")
            ? "improve"
            : "verify";
  return {
    conversationId: message?.conversationId,
    next,
    retryAt: next === "retry" ? reassessed?.retryAt : undefined,
    reassessed: reassessed?.reason,
    recovered: ai.some((row) => !!row.reassessment),
    id: r._id,
    shopId: r.shopId,
    receivedAt: r.receivedAt,
    category,
    subject: message?.subject?.trim().slice(0, 160) || "(sans objet)",
    outcome,
    reason,
    gap,
    resolution: resolved ? (automatic ? "automatic" : "other") : null,
    replies: await Promise.all(
      ai.map(async (row) => ({
        id: row._id,
        sentAt: row.sentAt as number,
        followUp: await followUp(ctx, row),
        verdict: row.qualityReview?.verdict,
      })),
    ),
  };
}

export const list = query({
  args: {
    organizationId: v.id("organizations"),
    from: v.number(),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(result),
    continueCursor: v.string(),
    isDone: v.boolean(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(v.literal("SplitRequired"), v.literal("SplitRecommended"), v.null()),
    ),
  }),
  handler: async (ctx, { organizationId, from, paginationOpts }) => {
    const { membership } = await requireMembership(ctx, organizationId);
    const visible = new Set((await listVisibleShops(ctx, membership, 20)).map((s) => s._id));
    const now = Date.now();
    const data = await ctx.db
      .query("emailReceipts")
      .withIndex("by_organizationId_and_triage_bucket_and_receivedAt", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("triage.bucket", "sav")
          .gte("receivedAt", Math.max(from, now - 32 * 86400000)),
      )
      .order("desc")
      .paginate({
        ...paginationOpts,
        numItems: Math.min(10, paginationOpts.numItems),
        maximumBytesRead: 512000,
      });
    const live = data.page.filter(
      (r) =>
        visible.has(r.shopId) &&
        !r.source &&
        !r.gmail?.sent &&
        !r.proactiveNoticeId &&
        r.status === "processed" &&
        r.expiresAt > now &&
        r.autoReplyEligibility?.eligible,
    );
    return { ...data, page: await Promise.all(live.map((r) => observation(ctx, r))) };
  },
});

export const review = mutation({
  args: { id: v.id("automaticReplies"), verdict: v.union(qualityVerdict, v.null()) },
  returns: v.null(),
  handler: async (ctx, { id, verdict }) => {
    const reply = await ctx.db.get(id);
    if (!reply || !sentByAi(reply)) throw new ConvexError("Unavailable");
    const { membership, profile, shop } = await requireShopMembership(ctx, reply.shopId);
    const receipt = await ctx.db.get(reply.receiptId);
    if (
      membership.role === "viewer" ||
      !receipt ||
      receipt.shopId !== reply.shopId ||
      receipt.organizationId !== shop.organizationId ||
      receipt.triage?.bucket !== "sav" ||
      receipt.expiresAt <= Date.now()
    )
      throw new ConvexError("Forbidden");
    await ctx.db.patch(id, {
      qualityReview: verdict ? { verdict, reviewer: profile._id, at: Date.now() } : undefined,
    });
    return null;
  },
});
