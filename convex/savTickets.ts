import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { reviewStatuses } from "./lib/humanReviewPolicy";
import { humanActor, recordTicketActivity } from "./lib/ticketActivity";

export async function latestSavReceipt(
  ctx: QueryCtx | MutationCtx,
  conversationId: Id<"supportConversations">,
) {
  const now = Date.now();
  const messages = ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
      q.eq("conversationId", conversationId).eq("direction", "inbound"),
    )
    .order("desc");
  for await (const message of messages) {
    if (!message.receiptId || (message.expiresAt ?? 0) <= now) continue;
    const receipt = await ctx.db.get(message.receiptId);
    if (
      receipt?.triage?.bucket === "sav" &&
      receipt.status === "processed" &&
      receipt.expiresAt > now
    )
      return receipt;
  }
  return null;
}

// The list indexes contain only the newest SAV inbound receipt of each conversation.
export async function refreshTicket(
  ctx: MutationCtx,
  conversationId: Id<"supportConversations">,
  followUpId?: Id<"emailReceipts">,
) {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;
  const latest = await latestSavReceipt(ctx, conversationId);
  const previousId = conversation.ticketReceiptId;
  const previous = previousId && previousId !== latest?._id ? await ctx.db.get(previousId) : null;
  if (previous?.ticketVisible) await ctx.db.patch(previous._id, { ticketVisible: false });
  if (latest && !latest.ticketVisible) await ctx.db.patch(latest._id, { ticketVisible: true });

  const previousReview = previous?.humanReview;
  if (
    latest &&
    latest._id === followUpId &&
    previousReview &&
    (previousReview.status === "in_progress" ||
      (previousReview.status === "open" && previousReview.requiresTeamAction))
  ) {
    const { createdAt, updatedBy, reason } = previousReview;
    await ctx.db.patch(latest._id, {
      humanReview: {
        status: "open",
        requiresTeamAction: true,
        reason,
        createdAt,
        updatedAt: Date.now(),
        updatedBy,
      },
    });
  }
  if (previousId !== latest?._id)
    await ctx.db.patch(conversationId, { ticketReceiptId: latest?._id });
  return latest;
}

export async function markTicketAnswered(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  approvedBy?: Id<"profiles">,
) {
  if (receipt.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now()) return;
  const now = Date.now();
  const review = receipt.humanReview;
  await ctx.db.patch(receipt._id, {
    humanReview: {
      status: "waiting_customer",
      reason: review?.reason ?? "auto_reply_disabled",
      createdAt: review?.createdAt ?? now,
      updatedAt: now,
      updatedBy: approvedBy ?? review?.updatedBy,
    },
  });
  if (approvedBy && review?.status !== "waiting_customer")
    await recordTicketActivity(
      ctx,
      receipt,
      "status_changed",
      humanActor(approvedBy),
      reviewStatuses.waiting_customer,
    );
}

export const migrateInProgress = internalMutation({
  args: {
    table: v.union(v.literal("emailReceipts"), v.literal("automaticReplies")),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    nextCursor: v.union(v.string(), v.null()),
    changed: v.number(),
    ticketsMoved: v.number(),
  }),
  handler: async (ctx, { table, cursor }) => {
    const pagination = { cursor, numItems: 150, maximumBytesRead: 2 * 1024 * 1024 };
    let changed = 0;
    let ticketsMoved = 0;
    if (table === "automaticReplies") {
      const page = await ctx.db.query(table).paginate(pagination);
      for (const reply of page.page) {
        if (reply.ticketStatusAfterReply !== "in_progress") continue;
        await ctx.db.patch(reply._id, { ticketStatusAfterReply: "open" });
        changed++;
      }
      return { nextCursor: page.isDone ? null : page.continueCursor, changed, ticketsMoved };
    }
    const now = Date.now();
    const page = await ctx.db.query(table).paginate(pagination);
    for (const receipt of page.page) {
      const review = receipt.humanReview;
      if (!review) continue;
      const proposal = review.proposal;
      const recommendation = proposal?.recommendation;
      const migrateStatus = review.status === "in_progress";
      const migrateAfterReply =
        proposal !== undefined && recommendation?.afterReply === "in_progress";
      if (!migrateStatus && !migrateAfterReply) continue;
      await ctx.db.patch(receipt._id, {
        humanReview: {
          ...review,
          ...(migrateStatus && { status: "open", requiresTeamAction: true }),
          ...(migrateAfterReply && {
            proposal: {
              ...proposal,
              recommendation: { ...recommendation, afterReply: "open" },
            },
          }),
        },
      });
      if (migrateStatus && receipt.ticketVisible && receipt.expiresAt > now) ticketsMoved++;
      changed++;
    }
    return { nextCursor: page.isDone ? null : page.continueCursor, changed, ticketsMoved };
  },
});

export const backfill = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ nextCursor: v.union(v.string(), v.null()) }),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("emailReceipts").paginate({ cursor, numItems: 60 });
    const now = Date.now();
    for (const receipt of page.page) {
      if (
        receipt.triage?.bucket !== "sav" ||
        receipt.status !== "processed" ||
        receipt.expiresAt <= now
      )
        continue;
      const message = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
        .first();
      if (message?.direction === "outbound") continue;
      const latest = message?.conversationId
        ? await refreshTicket(ctx, message.conversationId)
        : receipt;
      if (latest?._id !== receipt._id) {
        if (receipt.ticketVisible !== false)
          await ctx.db.patch(receipt._id, { ticketVisible: false });
        continue;
      }
      if (!message?.conversationId && !receipt.ticketVisible)
        await ctx.db.patch(receipt._id, { ticketVisible: true });
      const review = latest.humanReview;
      if (!review || review.status === "resolved") {
        const reply = await ctx.db
          .query("automaticReplies")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", latest._id))
          .order("desc")
          .first();
        if (
          reply?.status === "sent" &&
          reply.sentAt &&
          (!review || review.updatedAt === reply.sentAt)
        )
          await markTicketAnswered(ctx, latest);
      }
    }
    return { nextCursor: page.isDone ? null : page.continueCursor };
  },
});

// Used for a single incoming email confirmed to be a continuation sent under a new subject.
export const mergeSingleMessageTicket = internalMutation({
  args: { sourceId: v.id("supportConversations"), targetId: v.id("supportConversations") },
  returns: v.boolean(),
  handler: async (ctx, { sourceId, targetId }) => {
    if (sourceId === targetId) return false;
    const [source, target] = await Promise.all([ctx.db.get(sourceId), ctx.db.get(targetId)]);
    if (
      !source ||
      !target ||
      source.shopId !== target.shopId ||
      source.customerEmail !== target.customerEmail ||
      source.orderGid
    )
      throw new ConvexError("TicketsDoNotMatch");
    const messages = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", sourceId))
      .take(2);
    if (!messages.length) return false;
    const [message] = messages;
    const relatedReply = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId_and_status", (q) => q.eq("conversationId", sourceId))
      .first();
    if (
      messages.length !== 1 ||
      message.direction !== "inbound" ||
      !message.receiptId ||
      relatedReply ||
      !(await latestSavReceipt(ctx, targetId))
    )
      throw new ConvexError("TicketMergeUnavailable");
    const receipt = await ctx.db.get(message.receiptId);
    if (receipt?.triage?.bucket !== "sav") throw new ConvexError("TicketMergeUnavailable");
    const now = Date.now();
    await ctx.db.patch(message._id, { conversationId: targetId, updatedAt: now });
    await ctx.db.patch(targetId, {
      lastMessageAt: Math.max(target.lastMessageAt, message.receivedAt),
      updatedAt: now,
    });
    await refreshTicket(ctx, sourceId);
    await refreshTicket(ctx, targetId);
    return true;
  },
});

import { resolveAnsweredCopy } from "./lib/relatedRequest";
export const reconcileCopies = internalMutation({
  args: { primary: v.id("emailReceipts"), preview: v.optional(v.boolean()) },
  handler: async (ctx, { primary, preview }) => {
    const copies = await ctx.db
      .query("emailReceipts")
      .withIndex("by_relatedRequest", (q) => q.eq("relatedRequest", primary))
      .take(10);
    let resolved = 0;
    for (const r of copies) if (await resolveAnsweredCopy(ctx, r, preview)) resolved++;
    return resolved;
  },
});
