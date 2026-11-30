import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";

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

  if (latest && latest._id === followUpId && previous?.humanReview?.status === "in_progress") {
    const { createdAt, updatedBy, reason } = previous.humanReview;
    await ctx.db.patch(latest._id, {
      humanReview: {
        status: "in_progress",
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

export async function markTicketAnswered(ctx: MutationCtx, receipt: Doc<"emailReceipts">) {
  if (receipt.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now()) return;
  const now = Date.now();
  const review = receipt.humanReview;
  await ctx.db.patch(receipt._id, {
    humanReview: {
      status: "resolved",
      reason: review?.reason ?? "auto_reply_disabled",
      createdAt: review?.createdAt ?? now,
      updatedAt: now,
      updatedBy: review?.updatedBy,
    },
  });
}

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
      if (!latest.humanReview) {
        const reply = await ctx.db
          .query("automaticReplies")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", latest._id))
          .first();
        if (reply?.status === "sent") await markTicketAnswered(ctx, latest);
      }
    }
    return { nextCursor: page.isDone ? null : page.continueCursor };
  },
});
