"use node";

import { Buffer } from "node:buffer";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { MAX_EMAIL_BYTES, RAW_EMAIL_CONTENT_TYPE } from "./lib/emailPolicy";
import { accessToken, GmailError, gmailGet } from "./lib/gmailApi";

type Page = {
  nextPageToken?: string;
  messages?: { id: string }[];
  historyId?: string;
  history?: {
    messagesAdded?: { message: { id: string } }[];
    labelsAdded?: { message: { id: string }; labelIds: string[] }[];
  }[];
};
type Raw = { raw?: string; threadId: string; internalDate: string; labelIds?: string[] };

// Snapshot before listing the mailbox. History after this id covers messages
// arriving during pagination, including while a previous cursor has expired.
export async function changes(
  access: string,
  row: { scanSince?: number; historyId: string; page?: string },
) {
  const params = new URLSearchParams({ maxResults: "10" });
  if (row.page) params.set("pageToken", row.page);
  if (row.scanSince !== undefined) {
    params.set("q", `after:${Math.floor(row.scanSince / 1000)}`);
    const page = await gmailGet<Page>(access, `messages?${params}`);
    return {
      ids: (page.messages ?? []).map((m) => m.id).reverse(),
      page: page.nextPageToken,
      scanSince: page.nextPageToken ? row.scanSince : undefined,
    };
  }
  params.set("startHistoryId", row.historyId);
  params.append("historyTypes", "messageAdded");
  params.append("historyTypes", "labelAdded");
  const page = await gmailGet<Page>(access, `history?${params}`);
  if (!page.historyId) throw new GmailError("history");
  const ids = new Set<string>();
  for (const entry of page.history ?? []) {
    for (const { message } of entry.messagesAdded ?? []) ids.add(message.id);
    for (const { message, labelIds } of entry.labelsAdded ?? []) {
      if (labelIds.some((label) => label === "INBOX" || label === "SENT")) ids.add(message.id);
    }
  }
  return {
    ids: [...ids],
    page: page.nextPageToken,
    historyId: page.nextPageToken ? undefined : page.historyId,
  };
}

export const run = internalAction({
  args: { id: v.id("gmailConnections"), lease: v.string() },
  returns: v.null(),
  handler: async (ctx, claim): Promise<null> => {
    const row = await ctx.runQuery(internal.gmailConnections.credentials, claim);
    if (!row) return null;
    try {
      const access = await accessToken(row);
      let result: Awaited<ReturnType<typeof changes>>;
      try {
        result = await changes(access, row);
      } catch (error) {
        if (
          !(
            error instanceof GmailError &&
            (error.status === 404 || (error.status === 400 && row.page))
          )
        )
          throw error;
        const { historyId } = await gmailGet<{ historyId: string }>(access, "profile");
        await ctx.runMutation(internal.gmailConnections.complete, {
          ...claim,
          historyId,
          scanSince: row.scanSince ?? (row.lastSync ?? row._creationTime) - 3600_000,
        });
        return null;
      }
      const { ids, ...cursor } = result;
      let skipped = false;
      for (const messageId of ids) {
        let message: Raw;
        try {
          message = await gmailGet<Raw>(
            access,
            `messages/${encodeURIComponent(messageId)}?format=raw`,
          );
        } catch (error) {
          if (error instanceof GmailError && error.status === 404) continue;
          throw error;
        }
        const labels = message.labelIds ?? [];
        if (labels.some((label) => ["SPAM", "TRASH", "DRAFT"].includes(label))) continue;
        const receivedAt = Math.min(Number(message.internalDate), Date.now());
        if (!message.raw || !Number.isFinite(receivedAt) || !message.threadId)
          throw new GmailError("message");
        const raw = Buffer.from(message.raw, "base64url");
        // Replies sent by HandleFast already live in the transactional outbox.
        if (
          labels.includes("SENT") &&
          /^X-HandleFast-Direct:\s*1\s*$/im.test(
            raw.toString("latin1", 0, 131072).split(/\r?\n\r?\n/, 1)[0],
          )
        )
          continue;
        if (raw.length > MAX_EMAIL_BYTES) {
          skipped = true;
          continue;
        }
        const storageId = await ctx.storage.store(
          new Blob([new Uint8Array(raw)], { type: RAW_EMAIL_CONTENT_TYPE }),
        );
        // Failed writes leave an unowned blob for emailRetention.reconcileUploads.
        // Never delete on an ambiguous commit. Retrying the same Gmail id is safe.
        await ctx.runMutation(internal.gmailConnections.storeMessage, {
          ...claim,
          messageId,
          threadId: message.threadId,
          sent: labels.includes("SENT"),
          receivedAt,
          storageId,
        });
      }
      await ctx.runMutation(internal.gmailConnections.complete, { ...claim, ...cursor, skipped });
    } catch (error) {
      await ctx.runMutation(internal.gmailConnections.complete, {
        ...claim,
        problem: error instanceof GmailError ? error.reason : "unavailable",
      });
    }
    return null;
  },
});
