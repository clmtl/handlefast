import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { gmailInboundSyncMailbox } from "./lib/shopMailboxes";
import { gmailConnection, verifiedShopSender } from "./lib/shopSender";

export const claim = internalMutation({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (receipt?.gmailCopy?.status !== "queued") return null;
    if (await gmailConnection(ctx, receipt.shopId)) {
      await ctx.db.patch(receiptId, { gmailCopy: undefined });
      return null;
    }
    const shop = await ctx.db.get(receipt.shopId);
    const from = shop?.status !== "disabled" ? verifiedShopSender(shop) : undefined;
    const to = gmailInboundSyncMailbox(receipt.shopId);
    const attempts = receipt.gmailCopy.attempts + 1;
    if (!receipt.rawStorageId || !from || !to || receipt.expiresAt <= Date.now()) {
      await ctx.db.patch(receiptId, { gmailCopy: { status: "failed", attempts } });
      return null;
    }
    await ctx.db.patch(receiptId, { gmailCopy: { status: "sending", attempts } });
    await ctx.scheduler.runAfter(120_000, internal.gmailReplyCopies.markUncertain, {
      receiptId,
      attempts,
    });
    return { from, to, storageId: receipt.rawStorageId, attempts };
  },
});

export const complete = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    attempts: v.number(),
    delivery: v.union(
      v.object({ id: v.string() }),
      v.object({ retryable: v.boolean(), definite: v.boolean() }),
    ),
  },
  handler: async (ctx, { receiptId, attempts, delivery }) => {
    const receipt = await ctx.db.get(receiptId);
    if (
      !receipt?.gmailCopy ||
      receipt.gmailCopy.attempts !== attempts ||
      !["sending", "uncertain"].includes(receipt.gmailCopy.status)
    )
      return;
    if ("id" in delivery) {
      await ctx.db.patch(receiptId, {
        gmailCopy: { status: "sent", attempts, sentMessageId: delivery.id },
      });
    } else if (delivery.retryable && delivery.definite && attempts < 4) {
      await ctx.db.patch(receiptId, { gmailCopy: { status: "queued", attempts } });
      await ctx.scheduler.runAfter(
        30_000 * 2 ** (attempts - 1),
        internal.gmailReplyCopyProcessing.send,
        {
          receiptId,
        },
      );
    } else {
      await ctx.db.patch(receiptId, {
        gmailCopy: { status: delivery.definite ? "failed" : "uncertain", attempts },
      });
    }
  },
});

export const markUncertain = internalMutation({
  args: { receiptId: v.id("emailReceipts"), attempts: v.number() },
  handler: async (ctx, { receiptId, attempts }) => {
    const receipt = await ctx.db.get(receiptId);
    if (receipt?.gmailCopy?.status === "sending" && receipt.gmailCopy.attempts === attempts) {
      // SES cannot safely retry a send whose result was lost.
      await ctx.db.patch(receiptId, { gmailCopy: { status: "uncertain", attempts } });
    }
  },
});

export const retryFailed = internalMutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.boolean(),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (
      receipt?.gmailCopy?.status !== "failed" ||
      receipt.expiresAt <= Date.now() ||
      !gmailInboundSyncMailbox(receipt.shopId)
    )
      return false;
    await ctx.db.patch(receiptId, { gmailCopy: { ...receipt.gmailCopy, status: "queued" } });
    await ctx.scheduler.runAfter(0, internal.gmailReplyCopyProcessing.send, { receiptId });
    return true;
  },
});
