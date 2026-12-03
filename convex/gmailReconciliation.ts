import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import {
  normalizeReviewStatus,
  type ReviewStatus,
  reviewStatus,
  reviewStatuses,
} from "./lib/humanReviewPolicy";
import { recordTicketActivity, systemActor } from "./lib/ticketActivity";
import { refreshTicket } from "./savTickets";

const pageArgs = { shopId: v.id("shops"), cursor: v.union(v.string(), v.null()) };
const pageResult = v.object({
  cursor: v.union(v.string(), v.null()),
  attached: v.number(),
  grouped: v.number(),
});

export const ticketThreadIds = query({
  args: {
    shopId: v.id("shops"),
    status: v.union(v.literal("open"), v.literal("in_progress")),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({ ids: v.array(v.string()), cursor: v.union(v.string(), v.null()) }),
  handler: async (ctx, { shopId, status, paginationOpts }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const page = await ctx.db
      .query("emailReceipts")
      .withIndex("by_shop_ticket_status_date", (q) =>
        q.eq("shopId", shopId).eq("ticketVisible", true).eq("humanReview.status", status),
      )
      .paginate({ ...paginationOpts, numItems: Math.min(paginationOpts.numItems, 25) });

    const ids = [];
    for (const receipt of page.page) {
      if (receipt.expiresAt <= Date.now()) continue;
      const message = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
        .first();
      if (message?.gmailThreadId) ids.push(message.gmailThreadId);
    }
    return { ids, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const finishImport = mutation({
  args: pageArgs,
  returns: pageResult,
  handler: async (ctx, { shopId, cursor }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    return reconcilePage(ctx, shopId, cursor);
  },
});

export const repairImportedReplies = internalMutation({
  args: pageArgs,
  returns: pageResult,
  handler: async (ctx, { shopId, cursor }) => reconcilePage(ctx, shopId, cursor),
});

async function reconcilePage(ctx: MutationCtx, shopId: Id<"shops">, cursor: string | null) {
  const page = await ctx.db
    .query("supportMessages")
    .withIndex("by_shopId_and_direction_and_receivedAt", (q) =>
      q.eq("shopId", shopId).eq("direction", "outbound"),
    )
    .paginate({ cursor, numItems: 12 });
  let attached = 0;
  let grouped = 0;
  for (const reply of page.page) {
    const result = await reconcileReply(ctx, reply);
    if (!result) continue;
    attached += Number(result.attached);
    grouped += result.grouped;
  }
  return { cursor: page.isDone ? null : page.continueCursor, attached, grouped };
}

async function reconcileReply(ctx: MutationCtx, reply: Doc<"supportMessages">) {
  if (
    !reply.conversationId ||
    !reply.receiptId ||
    (reply.expiresAt ?? 0) <= Date.now() ||
    (await ctx.db.get(reply.receiptId))?.source !== "gmail"
  ) {
    return null;
  }
  const source = await ctx.db.get(reply.conversationId);
  if (!source || source.shopId !== reply.shopId) return null;

  // Outbound copies can arrive before their parent, especially across Gmail threads.
  const references = await referencedMessages(ctx, reply, source.customerEmail);
  const requests = references
    .filter((message) => message.direction === "inbound")
    .sort((a, b) => a.receivedAt - b.receivedAt);
  const targetId =
    requests[0]?.conversationId ??
    references[0]?.conversationId ??
    (reply.gmailThreadId
      ? await gmailConversation(ctx, reply.shopId, reply.gmailThreadId, source.customerEmail, true)
      : null) ??
    source._id;

  let grouped = 0;
  for (const request of requests) {
    if (await mergeImportedRequest(ctx, request, targetId)) grouped++;
  }
  const attached = targetId !== source._id;
  if (attached) {
    await ctx.db.patch(reply._id, { conversationId: targetId, updatedAt: Date.now() });
    await updateLastMessageAt(ctx, source._id);
  }
  if (attached || grouped) {
    await updateLastMessageAt(ctx, targetId);
    await refreshTicket(ctx, targetId);
  }

  // A reply is evidence of activity. Its content determines who needs to act next.
  await updateStatusFromReply(ctx, { ...reply, conversationId: targetId }, "open");
  return { attached, grouped };
}

async function referencedMessages(
  ctx: MutationCtx,
  reply: Doc<"supportMessages">,
  customer: string,
) {
  const keys = new Set([reply.inReplyTo, ...[...reply.references].reverse()]);
  const messages = [];
  for (const key of keys) {
    if (!key || key === reply.messageId) continue;
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_shopId_and_messageId", (q) =>
        q.eq("shopId", reply.shopId).eq("messageId", key),
      )
      .first();
    if (
      !message?.conversationId ||
      message.receivedAt > reply.receivedAt ||
      (message.expiresAt ?? 0) <= Date.now()
    ) {
      continue;
    }
    const conversation = await ctx.db.get(message.conversationId);
    if (conversation?.customerEmail === customer) messages.push(message);
  }
  return messages;
}

async function mergeImportedRequest(
  ctx: MutationCtx,
  request: Doc<"supportMessages">,
  targetId: Id<"supportConversations">,
) {
  const sourceId = request.conversationId;
  if (!sourceId || sourceId === targetId || !request.receiptId) return false;
  const [source, receipt] = await Promise.all([
    ctx.db.get(sourceId),
    ctx.db.get(request.receiptId),
  ]);
  if (
    !source ||
    source.orderGid ||
    source.savWorkflow ||
    source.autoReplyReservedAt ||
    receipt?.source !== "gmail" ||
    receipt.triage?.bucket !== "sav" ||
    receipt.humanReview?.updatedBy ||
    receipt.humanReview?.draftUpdatedBy
  ) {
    return false;
  }
  const [messages, automatic] = await Promise.all([
    ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", sourceId))
      .take(2),
    ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId_and_status", (q) => q.eq("conversationId", sourceId))
      .first(),
  ]);
  if (messages.length !== 1 || messages[0]._id !== request._id || automatic) return false;
  await ctx.db.patch(request._id, { conversationId: targetId, updatedAt: Date.now() });
  await refreshTicket(ctx, sourceId);
  return true;
}

async function updateLastMessageAt(ctx: MutationCtx, conversationId: Id<"supportConversations">) {
  const latest = await latestMessage(ctx, conversationId);
  if (latest) {
    await ctx.db.patch(conversationId, { lastMessageAt: latest.receivedAt, updatedAt: Date.now() });
  }
}

export const setReviewedReplyStatus = internalMutation({
  args: {
    replyId: v.id("supportMessages"),
    expectedTicketId: v.id("emailReceipts"),
    status: reviewStatus,
  },
  returns: v.boolean(),
  handler: async (ctx, { replyId, expectedTicketId, status }) => {
    const reply = await ctx.db.get(replyId);
    if (reply?.direction !== "outbound") return false;
    return updateStatusFromReply(ctx, reply, status, expectedTicketId);
  },
});

async function updateStatusFromReply(
  ctx: MutationCtx,
  reply: Doc<"supportMessages">,
  status: ReviewStatus,
  expectedTicketId?: Id<"emailReceipts">,
) {
  if (
    !reply.conversationId ||
    !reply.receiptId ||
    (reply.expiresAt ?? 0) <= Date.now() ||
    (await ctx.db.get(reply.receiptId))?.source !== "gmail"
  ) {
    return false;
  }
  const conversation = await ctx.db.get(reply.conversationId);
  const ticketId = conversation?.ticketReceiptId;
  if (!ticketId || (expectedTicketId && ticketId !== expectedTicketId)) return false;
  const ticket = await ctx.db.get(ticketId);
  const review = ticket?.humanReview;
  if (
    !ticket?.ticketVisible ||
    ticket.shopId !== reply.shopId ||
    ticket.triage?.bucket !== "sav" ||
    ticket.expiresAt <= Date.now() ||
    ticket.receivedAt >= reply.receivedAt ||
    !review ||
    review.updatedBy ||
    review.draftUpdatedBy ||
    normalizeReviewStatus(review.status) !== "open" ||
    (status === "open" && (review.requiresTeamAction || review.status === "in_progress")) ||
    (await latestMessage(ctx, reply.conversationId))?._id !== reply._id
  ) {
    return false;
  }
  await ctx.db.patch(ticket._id, {
    humanReview: {
      ...review,
      status,
      requiresTeamAction: status === "open" ? true : undefined,
      job: undefined,
      proposal: undefined,
      contextKey: undefined,
      generatedAt: undefined,
      draftLocale: undefined,
      updatedAt: Date.now(),
    },
  });
  await recordTicketActivity(
    ctx,
    ticket,
    "status_changed",
    systemActor,
    `${reviewStatuses[status]} · Réponse Gmail`,
    reply._id,
  );
  return true;
}

function latestMessage(ctx: MutationCtx, conversationId: Id<"supportConversations">) {
  return ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .first();
}

export async function gmailConversation(
  ctx: MutationCtx,
  shopId: Id<"shops">,
  gmailThreadId: string,
  address: string,
  inboundOnly = false,
) {
  const candidates = await ctx.db
    .query("supportMessages")
    .withIndex("by_shopId_and_gmailThreadId", (q) =>
      q.eq("shopId", shopId).eq("gmailThreadId", gmailThreadId),
    )
    .take(50);
  candidates.sort(
    (a, b) => Number(a.direction === "outbound") - Number(b.direction === "outbound"),
  );
  for (const message of candidates) {
    if (
      (inboundOnly && message.direction !== "inbound") ||
      !message.conversationId ||
      (message.expiresAt ?? 0) <= Date.now()
    ) {
      continue;
    }
    const conversation = await ctx.db.get(message.conversationId);
    if (conversation?.customerEmail === address) return conversation._id;
  }
  return null;
}
