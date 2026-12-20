"use node";

import { Buffer } from "node:buffer";
import { v } from "convex/values";
import PostalMime from "postal-mime";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { validMailbox } from "./lib/automaticReplyPolicy";
import { trustedBuyer } from "./lib/changePolicy";
import { orderReferences } from "./lib/commerceModel";
import { MAX_EMAIL_BYTES, RAW_EMAIL_CONTENT_TYPE } from "./lib/emailPolicy";
import { emailBodyText } from "./lib/emailTranslationPolicy";
import { GmailError, gmailApi, gmailGet, mailboxGrant } from "./lib/gmailApi";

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
      const { access, canMove } = await mailboxGrant(row);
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
        if (labels.some((label) => ["TRASH", "DRAFT"].includes(label))) continue;
        if (labels.includes("SPAM")) {
          if (labels.includes("SENT") || row.scanSince !== undefined || !message.raw) continue;
          try {
            const checked = await verifiedSpam(message.raw);
            if (
              !checked ||
              !(await ctx.runQuery(internal.gmailConnections.customerOrder, {
                id: row._id,
                sender: checked.sender,
                ref: checked.ref,
              }))
            )
              continue;
            if (canMove) await restoreInbox(access, messageId).catch(() => false);
          } catch {
            continue;
          }
        }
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

export async function verifiedSpam(raw: string) {
  if (raw.length > MAX_EMAIL_BYTES * 1.4) return null;
  const m = await PostalMime.parse(Buffer.from(raw, "base64url"));
  const sender = m.from?.address?.toLowerCase();
  const auth = m.headers.find((h) => h.key === "authentication-results")?.value.trim();
  const refs = orderReferences(m.subject ?? "");
  if (
    !sender ||
    !validMailbox(sender) ||
    !m.messageId ||
    !auth ||
    !/^mx\.google\.com;/i.test(auth) ||
    !trustedBuyer(auth, sender) ||
    refs.length !== 1 ||
    m.headers.filter((h) => h.key === "from").length !== 1 ||
    m.headers.some((h) =>
      ["auto-submitted", "list-unsubscribe", "list-id", "x-handlefast-spam"].includes(h.key),
    ) ||
    m.replyTo?.some((x) => x.address?.toLowerCase() !== sender)
  )
    return null;
  return {
    sender,
    ref: refs[0],
    messageId: m.messageId,
    body: emailBodyText(m.text, m.html).slice(0, 1200),
  };
}

async function restoreInbox(access: string, id: string) {
  const response = await fetch(gmailApi + "messages/" + encodeURIComponent(id) + "/modify", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: JSON.stringify({ removeLabelIds: ["SPAM"], addLabelIds: ["INBOX"] }),
  });
  if (!response.ok) return false;
  const after = (await response.json()) as { id: string; labelIds?: string[] };
  return after.id === id && !!after.labelIds?.includes("INBOX") && !after.labelIds.includes("SPAM");
}

export const checkRelay = internalAction({
  args: { receiptId: v.id("emailReceipts"), restore: v.optional(v.boolean()) },
  returns: v.object({ state: v.string(), body: v.optional(v.string()) }),
  handler: async (ctx, { receiptId, restore }): Promise<{ state: string; body?: string }> => {
    const relay = await ctx.runQuery(internal.gmailConnections.relaySource, { receiptId });
    if (!relay) return { state: "unavailable" };
    const g = await ctx.runQuery(internal.gmailConnections.credentials, { id: relay.connection });
    if (!g) return { state: "unavailable" };
    const { access, canMove } = await mailboxGrant(g);
    const raw = await gmailGet<Raw>(access, "messages/" + relay.id + "?format=raw");
    if (
      !raw.raw ||
      !raw.labelIds ||
      raw.labelIds.some((x) => ["TRASH", "SENT", "DRAFT"].includes(x))
    )
      return { state: "excluded" };
    const proof = await verifiedSpam(raw.raw);
    if (
      !proof ||
      proof.sender !== relay.sender ||
      proof.messageId !== relay.messageId ||
      !(await ctx.runQuery(internal.gmailConnections.customerOrder, {
        id: g._id,
        sender: proof.sender,
        ref: proof.ref,
      }))
    )
      return { state: "unverified" };
    const state = !raw.labelIds.includes("SPAM")
      ? "not_spam"
      : !canMove
        ? "needs_modify"
        : !restore
          ? "ready"
          : (await restoreInbox(access, relay.id))
            ? "restored"
            : "failed";
    if (
      restore &&
      raw.threadId &&
      Number(raw.internalDate) > 0 &&
      Number(raw.internalDate) <= Date.now()
    ) {
      const bytes = Buffer.from(raw.raw, "base64url");
      if (bytes.length <= MAX_EMAIL_BYTES) {
        const storageId = await ctx.storage.store(
          new Blob([new Uint8Array(bytes)], { type: RAW_EMAIL_CONTENT_TYPE }),
        );
        await ctx.runMutation(internal.gmailConnections.storeMessage, {
          relay: receiptId,
          id: g._id,
          messageId: relay.id,
          threadId: raw.threadId,
          receivedAt: Number(raw.internalDate),
          sent: false,
          storageId,
        });
      }
    }
    return { state, body: proof.body };
  },
});

// Inspect only the Gmail thread linked to a visible ticket. Never infer
// consent to reply from this read or present a suggested reply as sent.
export const auditThread = internalAction({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }): Promise<unknown> => {
    const s = await ctx.runQuery(internal.gmailConnections.auditSource, { receiptId });
    if (!s) return null;
    const row = await ctx.runQuery(internal.gmailConnections.credentials, { id: s.id });
    if (!row) return null;
    const { access } = await mailboxGrant(row);
    const thread = await gmailGet<{
      messages: {
        id: string;
        internalDate: string;
        labelIds?: string[];
        snippet?: string;
        payload?: { headers?: { name: string; value: string }[] };
      }[];
    }>(
      access,
      "threads/" +
        encodeURIComponent(s.threadId) +
        "?format=full&fields=messages(id,internalDate,labelIds,snippet,payload(headers))",
    );
    return thread.messages.slice(-12).map((m) => {
      const field = (k: string) =>
        m.payload?.headers?.find((h) => h.name.toLowerCase() === k)?.value.trim();
      const sent = !!m.labelIds?.includes("SENT");
      return {
        id: m.id,
        delta: Number(m.internalDate) - s.at,
        sent,
        parent: field("message-id") === s.parent,
        copyOfParent: field("x-handlefast-gmail-copy") === receiptId,
        ses: field("message-id")?.endsWith("amazonses.com>") ? field("message-id") : undefined,
        customer:
          field(sent ? "to" : "from")
            ?.toLowerCase()
            .includes(s.customer) ?? false,
        draft: m.labelIds?.includes("DRAFT") ?? false,
        snippet: m.snippet?.slice(0, 200),
      };
    });
  },
});
