import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { suppressAutoResponse, validMailbox } from "./automaticReplyPolicy";
import { shopifyContactAddress } from "./shopifyContact";
import { shopSender } from "./shopSender";

export async function manualReplyTarget(
  ctx: QueryCtx | MutationCtx,
  receipt: Doc<"emailReceipts">,
  knownSent?: { mailbox: string; id: string },
) {
  if (
    receipt.expiresAt <= Date.now() ||
    receipt.status !== "processed" ||
    receipt.triage?.bucket !== "sav" ||
    (receipt.automaticReplySuppressed && !receipt.proactiveNoticeId)
  )
    return null;
  const [shop, route, message] = await Promise.all([
    ctx.db.get(receipt.shopId),
    ctx.db.get(receipt.routeId),
    ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
      .unique(),
  ]);
  if (
    !shop ||
    shop.status === "disabled" ||
    route?.status !== "active" ||
    route.shopId !== shop._id ||
    !message?.conversationId ||
    message.direction !== "inbound" ||
    suppressAutoResponse(message.headers)
  )
    return null;
  const to = shopifyContactAddress(message) ?? message.from.address.toLowerCase();
  if (
    !validMailbox(to) ||
    to === route.address ||
    to === shop.supportEmail?.toLowerCase() ||
    /(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)(?:[+._-][^@]*)?@/i.test(to) ||
    message.replyTo.some((reply) => reply.address.toLowerCase() !== to)
  )
    return null;
  const messages = ctx.db.query("supportMessages");
  const latest = await messages
    .withIndex("by_conversationId_and_receivedAt", (q) =>
      q.eq("conversationId", message.conversationId),
    )
    .order("desc")
    .first();
  if (latest?._id !== message._id) {
    if (!knownSent || latest?.direction !== "outbound" || !latest.receiptId) return null;
    const copy = await ctx.db.get(latest.receiptId);
    if (
      !copy?.gmail?.sent ||
      copy.key !== `gmail:${receipt.shopId}:${knownSent.mailbox}:${knownSent.id}`
    )
      return null;
    const pair = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) =>
        q.eq("conversationId", message.conversationId),
      )
      .order("desc")
      .take(2);
    if (pair[1]?._id !== message._id) return null;
  }
  const from = await shopSender(ctx, shop);
  if (!from || to === from) return null;
  return {
    from,
    to,
    route,
    message,
    conversationId: message.conversationId,
  };
}
