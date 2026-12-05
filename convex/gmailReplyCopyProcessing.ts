"use node";

import { Buffer } from "node:buffer";
import { v } from "convex/values";
import PostalMime, { type Address } from "postal-mime";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { validMailbox } from "./lib/automaticReplyPolicy";
import { type EmailDelivery, sendShopInboxCopy } from "./lib/sesEmail";

export async function buildGmailReplyCopy(original: ArrayBuffer, receiptId: string) {
  const message = await PostalMime.parse(original, {
    attachmentEncoding: "base64",
    maxHeadersSize: 128 * 1024,
    maxNestingDepth: 32,
  });
  const addresses = (values: Address[]) =>
    values.flatMap((item) => ("group" in item ? (item.group ?? []) : [item]));
  const replyTo = addresses([...(message.replyTo ?? []), ...(message.from ? [message.from] : [])])
    .map((item) => item.address ?? "")
    .find(validMailbox);
  return {
    subject: message.subject?.replace(/[\r\n]/g, " ").trim() || "Réponse client",
    text: message.text || (!message.html ? "Ce message ne contient pas de texte." : undefined),
    html: message.html,
    replyTo,
    headers: {
      "In-Reply-To": message.inReplyTo ?? "",
      References: message.references ?? "",
      "Auto-Submitted": "auto-generated",
      "X-Auto-Response-Suppress": "All",
      "X-HandleFast-Gmail-Copy": receiptId,
    },
    attachments: message.attachments.map((attachment, index) => {
      const contentId = attachment.contentId?.replace(/^<|>$/g, "");
      const source = attachment.content;
      const base64 =
        typeof source === "string"
          ? source
          : Buffer.from(source instanceof ArrayBuffer ? new Uint8Array(source) : source).toString(
              "base64",
            );
      return {
        filename: attachment.filename?.replace(/[\r\n]/g, "").trim() || `attachment-${index + 1}`,
        contentType: attachment.mimeType || "application/octet-stream",
        base64,
        contentId,
        inline: attachment.disposition === "inline" || Boolean(contentId),
      };
    }),
  };
}

export const send = internalAction({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }): Promise<void> => {
    const copy = await ctx.runMutation(internal.gmailReplyCopies.claim, { receiptId });
    if (!copy) return;
    let delivery: EmailDelivery;
    try {
      const original = await ctx.storage.get(copy.storageId);
      if (!original) throw new Error("MissingOriginalEmail");
      const message = await buildGmailReplyCopy(await original.arrayBuffer(), receiptId);
      delivery = await sendShopInboxCopy({ ...message, from: copy.from, to: copy.to });
    } catch {
      delivery = { retryable: false, definite: true };
    }
    await ctx.runMutation(internal.gmailReplyCopies.complete, {
      receiptId,
      attempts: copy.attempts,
      delivery,
    });
  },
});
