"use node";

import { Buffer } from "node:buffer";
import { v } from "convex/values";
import PostalMime from "postal-mime";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { validMailbox } from "./lib/automaticReplyPolicy";
import { type EmailDelivery, sendRawShopEmail } from "./lib/sesEmail";

const retainedHeaders = new Set([
  "subject",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "content-language",
  "in-reply-to",
  "references",
]);

export async function buildGmailReplyCopy(
  original: Buffer,
  from: string,
  to: string,
  receiptId: string,
) {
  const end = original
    .subarray(0, 128 * 1024)
    .toString("latin1")
    .match(/\r?\n\r?\n/);
  if (end?.index === undefined) throw new Error("MissingOriginalHeaders");
  const originalHeaders = original.subarray(0, end.index).toString("latin1");
  const parsed = await PostalMime.parse(`${originalHeaders}\r\n\r\n`);
  const replyTo = parsed.replyTo?.[0]?.address ?? parsed.from?.address;
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    ...(replyTo && validMailbox(replyTo) ? [`Reply-To: ${replyTo}`] : []),
    "Auto-Submitted: auto-generated",
    "X-Auto-Response-Suppress: All",
    `X-HandleFast-Gmail-Copy: ${receiptId}`,
    ...originalHeaders
      .split(/\r?\n(?![ \t])/)
      .filter((header) => retainedHeaders.has(header.split(":", 1)[0].toLowerCase()))
      .map((header) => header.replace(/\r?\n/g, "\r\n")),
  ];
  return Buffer.concat([
    Buffer.from(`${headers.join("\r\n")}\r\n\r\n`, "latin1"),
    original.subarray(end.index + end[0].length),
  ]);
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
      const mime = await buildGmailReplyCopy(
        Buffer.from(await original.arrayBuffer()),
        copy.from,
        copy.to,
        receiptId,
      );
      delivery = await sendRawShopEmail(copy.from, copy.to, mime.toString("base64"));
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
