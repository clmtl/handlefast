import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { cancelAutomaticReply, routeSupportReply } from "./automaticReplies";
import { queueClassification } from "./emailClassification";
import { gmailConversation } from "./gmailReconciliation";
import { suppressAutoResponse } from "./lib/automaticReplyPolicy";
import { emailExpiresAt } from "./lib/emailPolicy";
import { triageDecision } from "./lib/emailTriagePolicy";
import {
  automaticReplyRoute,
  delayReplyRoute,
  normalizeEmailAddress,
  resolveInboundEmailRoute,
} from "./lib/inboundEmailRoutes";
import { shopifyContactAddress } from "./lib/shopifyContact";
import { gmailInboundSyncMailbox, gmailShopMailbox, shopMailAddresses } from "./lib/shopMailboxes";
import { gmailConnection } from "./lib/shopSender";
import { aiActor, recordTicketActivity, triageLabels } from "./lib/ticketActivity";
import { latestSavReceipt, markTicketAnswered, refreshTicket } from "./savTickets";

const maxBodyLength = 12_000;
const maxHeaderCount = 40;
const maxHeaderValueLength = 1_000;
const maxReferenceCount = 20;
const maxAddressCount = 30;

const emailIdentityValidator = v.object({
  address: v.string(),
  name: v.optional(v.string()),
});

const emailHeaderValidator = v.object({
  name: v.string(),
  value: v.string(),
});

const attachmentSummaryValidator = v.object({
  filename: v.optional(v.string()),
  contentType: v.string(),
  size: v.number(),
  disposition: v.optional(v.union(v.literal("attachment"), v.literal("inline"))),
  contentId: v.optional(v.string()),
});

export const ingestFromWorker = internalMutation({
  args: {
    provider: v.literal("cloudflare_email_routing"),
    deliveryKey: v.string(),
    envelopeFrom: v.string(),
    envelopeTo: v.string(),
    from: emailIdentityValidator,
    to: v.array(emailIdentityValidator),
    cc: v.array(emailIdentityValidator),
    replyTo: v.array(emailIdentityValidator),
    subject: v.optional(v.string()),
    text: v.optional(v.string()),
    html: v.optional(v.string()),
    snippet: v.optional(v.string()),
    headers: v.array(emailHeaderValidator),
    messageId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.array(v.string()),
    attachments: v.array(attachmentSummaryValidator),
    receivedAt: v.number(),
    sentAt: v.optional(v.number()),
    rawSize: v.number(),
    receiptId: v.optional(v.id("emailReceipts")),
    processingAttempt: v.optional(v.number()),
    triage: v.optional(triageDecision),
  },
  returns: v.union(
    v.object({ status: v.literal("duplicate"), deliveryId: v.id("inboundEmailDeliveries") }),
    v.object({ status: v.literal("unmatched"), deliveryId: v.id("inboundEmailDeliveries") }),
    v.object({
      status: v.literal("filtered"),
      deliveryId: v.id("inboundEmailDeliveries"),
      supportMessageId: v.id("supportMessages"),
    }),
    v.object({
      status: v.literal("received"),
      deliveryId: v.id("inboundEmailDeliveries"),
      conversationId: v.id("supportConversations"),
      supportMessageId: v.id("supportMessages"),
    }),
  ),
  handler: async (ctx, args) => {
    const now = Date.now();
    const deliveryKey = args.deliveryKey.trim();
    const receipt = args.receiptId ? await ctx.db.get(args.receiptId) : null;
    if (
      args.receiptId &&
      (!receipt ||
        receipt.expiresAt <= now ||
        receipt.status !== "processing" ||
        receipt.attempts !== args.processingAttempt ||
        receipt.key !== deliveryKey)
    ) {
      throw new ConvexError("StaleEmailProcessing");
    }
    const receivedAt = receipt?.receivedAt ?? now;

    const existingDelivery = await ctx.db
      .query("inboundEmailDeliveries")
      .withIndex("by_deliveryKey", (q) => q.eq("deliveryKey", deliveryKey))
      .unique();

    if (existingDelivery?.status === "received" || existingDelivery?.status === "duplicate") {
      return {
        status: "duplicate" as const,
        deliveryId: existingDelivery._id,
      };
    }

    const envelopeTo = normalizeEmailAddress(args.envelopeTo);
    const route = await resolveInboundEmailRoute(ctx, envelopeTo);

    const shop = route ? await ctx.db.get(route.shopId) : null;
    if (route?.status !== "active" || !shop || shop.status === "disabled") {
      if (receipt) {
        await ctx.db.patch(receipt._id, {
          status: "paused",
          error: "ReceptionDisabled",
          updatedAt: now,
        });
      }
      if (existingDelivery) {
        return { status: "unmatched" as const, deliveryId: existingDelivery._id };
      }
      const messageId = normalizeOptionalString(args.messageId);
      const deliveryId = await ctx.db.insert("inboundEmailDeliveries", {
        provider: args.provider,
        deliveryKey,
        envelopeFrom: normalizeEmailAddress(args.envelopeFrom),
        envelopeTo,
        ...(messageId ? { messageId } : {}),
        receivedAt,
        rawSize: args.rawSize,
        status: "unmatched",
        error: "InboundEmailRouteNotFound",
        createdAt: now,
        updatedAt: now,
      });

      return {
        status: "unmatched" as const,
        deliveryId,
      };
    }

    const normalizedFrom = normalizeEmailIdentity(args.from, args.envelopeFrom);
    const replyTo = normalizeEmailIdentities(args.replyTo);
    const gmail = receipt?.gmail;
    const sent = gmail?.sent ?? false;
    const identities = shopMailAddresses(shop);
    const recipient = sent
      ? [...args.to, ...args.cc]
          .map((item) => normalizeEmailAddress(item.address))
          .find((address) => !identities.includes(address))
      : undefined;
    const customerEmail =
      recipient ??
      shopifyContactAddress({ from: normalizedFrom, replyTo }) ??
      normalizedFrom.address;
    const subject = truncateOptional(args.subject, 1_000);
    const messageId = normalizeOptionalString(args.messageId);
    const gmailCopyTo = gmailInboundSyncMailbox(shop._id);
    const direct = gmail || (await gmailConnection(ctx, shop._id));
    const duplicate =
      (gmailCopyTo &&
        !sent &&
        ((await findGmailCopyOriginal(ctx, shop._id, gmailCopyTo, args)) ||
          (await findSentGmailCopy(ctx, shop, messageId, normalizedFrom.address)))) ||
      ((direct || gmailCopyTo) &&
        messageId &&
        (await findStoredMessage(ctx, shop._id, messageId, normalizedFrom.address, now, sent))) ||
      (await findGmailSpamDuplicate(ctx, shop, args, now));
    if (duplicate) {
      if (gmail && !duplicate.gmailThreadId)
        await ctx.db.patch(duplicate._id, { gmailThreadId: gmail.threadId });
      if (receipt) {
        // Hide the duplicate immediately and let retention reclaim its stored MIME.
        await ctx.db.patch(receipt._id, {
          status: "processed",
          expiresAt: now,
          automaticReplySuppressed: true,
          ticketVisible: false,
          updatedAt: now,
        });
      }
      return { status: "duplicate" as const, deliveryId: duplicate.deliveryId };
    }
    const inReplyTo = normalizeOptionalString(args.inReplyTo);
    const references = normalizeReferences(args.references);
    const delay = await delayReplyRoute(ctx, envelopeTo);
    const threadId = gmail?.threadId;
    const notice =
      delay?.notice ??
      (threadId && !sent
        ? await ctx.db
            .query("delayNotices")
            .withIndex("by_shopId_and_gmailThreadId", (q) =>
              q.eq("shopId", shop._id).eq("gmailThreadId", threadId),
            )
            .first()
        : null);
    const proactive =
      notice?.payload?.to[0] === customerEmail && notice.expiresAt > now ? notice : null;
    const thread = {
      route,
      customerEmail,
      subject,
      inReplyTo,
      references,
      now,
      receivedAt,
      replyAddress: envelopeTo,
    };
    const priorReply = threadId
      ? await ctx.db
          .query("automaticReplies")
          .withIndex("by_shopId_and_gmailThreadId", (q) =>
            q.eq("shopId", shop._id).eq("gmailThreadId", threadId),
          )
          .first()
      : null;
    const existing =
      (threadId && (await gmailConversation(ctx, shop._id, threadId, customerEmail))) ||
      (priorReply?.payload?.to[0] === customerEmail &&
        priorReply.sentAt &&
        priorReply.conversationId) ||
      proactive?.conversationId ||
      (await findReferencedConversation(ctx, thread));
    const followUp =
      receipt &&
      existing &&
      args.triage?.bucket === "review" &&
      !suppressAutoResponse(args.headers) &&
      (await latestSavReceipt(ctx, existing));
    const decision =
      receipt?.triage?.source === "manual"
        ? receipt.triage
        : proactive || followUp
          ? {
              bucket: "sav" as const,
              reason: "post_purchase",
              source: "rules" as const,
              version: 1,
            }
          : args.triage;
    const conversationId =
      (sent && recipient && identities.includes(normalizedFrom.address)) ||
      !decision ||
      decision.bucket === "sav"
        ? (existing ?? (await createConversation(ctx, thread)))
        : undefined;

    const deliveryFields = {
      organizationId: route.organizationId,
      shopId: route.shopId,
      routeId: route._id,
      ...(receipt ? { receiptId: receipt._id } : {}),
      provider: gmail ? ("gmail_api" as const) : args.provider,
      deliveryKey,
      envelopeFrom: gmail ? normalizedFrom.address : normalizeEmailAddress(args.envelopeFrom),
      envelopeTo,
      ...(messageId ? { messageId } : {}),
      receivedAt,
      rawSize: args.rawSize,
      status: "received" as const,
      createdAt: now,
      updatedAt: now,
    };
    const deliveryId = existingDelivery
      ? existingDelivery._id
      : await ctx.db.insert("inboundEmailDeliveries", deliveryFields);
    if (existingDelivery) {
      await ctx.db.replace(deliveryId, {
        ...deliveryFields,
        createdAt: existingDelivery.createdAt,
      });
    }

    const text = truncateOptional(args.text, maxBodyLength);
    const html = truncateOptional(args.html, maxBodyLength);
    const snippet = buildSnippet(args.snippet, text, html);
    const attachmentSummaries = normalizeAttachmentSummaries(args.attachments);
    const supportMessageId = await ctx.db.insert("supportMessages", {
      organizationId: route.organizationId,
      shopId: route.shopId,
      conversationId,
      routeId: route._id,
      deliveryId,
      ...(receipt ? { receiptId: receipt._id } : {}),
      expiresAt: receipt?.expiresAt ?? emailExpiresAt(receivedAt),
      gmailThreadId: threadId,
      direction: sent ? "outbound" : "inbound",
      from: normalizedFrom,
      to: normalizeEmailIdentities(args.to, args.envelopeTo),
      cc: normalizeEmailIdentities(args.cc),
      replyTo,
      ...(subject ? { subject } : {}),
      ...(text ? { text } : {}),
      ...(html ? { html } : {}),
      ...(snippet ? { snippet } : {}),
      headers: normalizeHeaders(args.headers),
      ...(messageId ? { messageId } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      references,
      receivedAt,
      ...(args.sentAt !== undefined && Number.isFinite(args.sentAt) ? { sentAt: args.sentAt } : {}),
      rawSize: args.rawSize,
      attachmentCount: attachmentSummaries.length,
      createdAt: now,
      updatedAt: now,
    });

    for (const attachment of attachmentSummaries) {
      await ctx.db.insert("emailAttachments", {
        organizationId: route.organizationId,
        shopId: route.shopId,
        messageId: supportMessageId,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
        contentType: attachment.contentType,
        size: attachment.size,
        ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
        ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
        createdAt: now,
      });
    }

    if (conversationId) {
      const conversation = await ctx.db.get(conversationId);
      await ctx.db.patch(conversationId, {
        lastMessageAt: Math.max(conversation?.lastMessageAt ?? 0, receivedAt),
        status: sent ? (conversation?.status ?? "pending") : "open",
        updatedAt: now,
      });
    }

    if (receipt) {
      const queueGmailCopy =
        !direct &&
        gmailCopyTo &&
        envelopeTo !== route.address &&
        ![...args.to, ...args.cc].some((address) =>
          [gmailCopyTo, ...shopMailAddresses(shop)].includes(
            normalizeEmailAddress(address.address),
          ),
        );
      await ctx.db.patch(receipt._id, {
        status: "processed",
        proactiveNoticeId: proactive?._id,
        ...(gmail ? { envelopeFrom: normalizedFrom.address } : {}),
        automaticReplySuppressed: sent || suppressAutoResponse(args.headers),
        error: undefined,
        updatedAt: now,
        ...(queueGmailCopy ? { gmailCopy: { status: "queued", attempts: 0 } as const } : {}),
        ...(decision
          ? { triage: decision, automaticTriage: args.triage, triageUpdatedAt: now }
          : {}),
      });
      if (queueGmailCopy)
        await ctx.scheduler.runAfter(0, internal.gmailReplyCopyProcessing.send, {
          receiptId: receipt._id,
        });
      if (decision?.source === "ai")
        await recordTicketActivity(ctx, receipt, "triage", aiActor, triageLabels[decision.bucket]);
      if (decision?.bucket === "sav" && conversationId)
        await refreshTicket(ctx, conversationId, receipt._id);
      if (decision?.bucket === "sav" && !receipt.classification)
        await queueClassification(ctx, receipt._id);
      if (decision?.bucket === "sav") await routeSupportReply(ctx, receipt._id, true);
    }
    // A reply written in Gmail can be synchronized before the inbound MIME
    // has finished classification. Reconcile in both arrival orders.
    if (direct && conversationId && (sent || decision?.bucket === "sav")) {
      const latest = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_receivedAt", (q) =>
          q.eq("conversationId", conversationId),
        )
        .order("desc")
        .first();
      if (
        latest?.direction === "outbound" &&
        latest.gmailThreadId &&
        latest.receiptId &&
        (await ctx.db.get(latest.receiptId))?.gmail?.sent
      ) {
        const ticket = await latestSavReceipt(ctx, conversationId);
        const outbound = ticket
          ? await ctx.db
              .query("automaticReplies")
              .withIndex("by_receiptId", (q) => q.eq("receiptId", ticket._id))
              .order("desc")
              .first()
          : null;
        const ourCopy =
          (outbound?.closure || outbound?.identification || outbound?.claim) &&
          outbound.status === "sent" &&
          outbound.providerId &&
          (await ctx.db.get(latest.receiptId))?.key ===
            `gmail:${outbound.shopId}:${outbound.payload?.from}:${outbound.providerId}`;
        if (
          ticket &&
          !ourCopy &&
          ticket.receivedAt < latest.receivedAt &&
          // Gmail can import our own acknowledgement while a team action is still pending.
          !(
            ticket.humanReview?.requiresTeamAction && outbound?.ticketStatusAfterReply === "open"
          ) &&
          (!ticket.humanReview ||
            ticket.humanReview.updatedAt <= latest.receivedAt ||
            !ticket.humanReview.updatedBy)
        ) {
          await cancelAutomaticReply(ctx, ticket._id);
          await markTicketAnswered(ctx, ticket);
          await ctx.db.patch(conversationId, { status: "pending" });
        }
      }
    }
    if (sent) return { status: "filtered" as const, deliveryId, supportMessageId };
    await ctx.db.patch(route._id, {
      lastReceivedAt: Math.max(route.lastReceivedAt ?? 0, receivedAt),
      updatedAt: now,
    });
    const supportEmail = shop.supportEmail;
    const addresses = shopMailAddresses(shop);
    // This confirms receipt on the route, never permission to send as the mailbox.
    if (
      supportEmail &&
      supportEmail !== route.address &&
      route.verifiedSupportEmail !== supportEmail &&
      envelopeTo === route.address &&
      decision?.bucket !== "setup" &&
      normalizedFrom.address !== "forwarding-noreply@google.com" &&
      !suppressAutoResponse(args.headers) &&
      [...args.to, ...args.cc].some((to) => addresses.includes(normalizeEmailAddress(to.address)))
    ) {
      await ctx.db.patch(route._id, { verifiedAt: now, verifiedSupportEmail: supportEmail });
    }
    const connectionTest = await ctx.db
      .query("emailConnectionTests")
      .withIndex("by_routeId", (q) => q.eq("routeId", route._id))
      .order("desc")
      .first();
    if (
      connectionTest &&
      !connectionTest.verifiedAt &&
      connectionTest.supportEmail === supportEmail &&
      connectionTest.expiresAt > now &&
      subject?.includes(String(connectionTest._id)) &&
      args.to.some((to) => normalizeEmailAddress(to.address) === connectionTest.supportEmail)
    ) {
      await ctx.db.patch(connectionTest._id, { verifiedAt: now });
      await ctx.db.patch(route._id, {
        verifiedAt: now,
        verifiedSupportEmail: connectionTest.supportEmail,
      });
    }

    if (!conversationId) return { status: "filtered" as const, deliveryId, supportMessageId };
    return {
      status: "received" as const,
      deliveryId,
      conversationId,
      supportMessageId,
    };
  },
});

async function findGmailSpamDuplicate(
  ctx: MutationCtx,
  shop: Doc<"shops">,
  args: {
    subject?: string;
    from: { address: string };
    headers: Array<{ name: string; value: string }>;
  },
  now: number,
) {
  if (!args.subject || !/^\[Spam Gmail\] HFGM[0-9A-F]{1,40} - /u.test(args.subject)) return null;

  const header = (name: string) => singleHeader(args.headers, name);
  if (header("x-handlefast-spam") !== "gmail" || header("auto-submitted") !== "auto-generated") {
    return null;
  }
  const originalId = header("x-handlefast-original-message-id");
  const originalFrom = header("x-handlefast-original-from");
  if (!originalId || originalId.length > 700 || !originalFrom) return null;
  if (normalizeEmailAddress(args.from.address) === gmailShopMailbox(shop._id)) {
    const copy = await findSentGmailCopy(ctx, shop, originalId, originalFrom);
    if (copy) return copy;
  }
  return findStoredMessage(ctx, shop._id, originalId, originalFrom, now);
}

async function findSentGmailCopy(
  ctx: MutationCtx,
  shop: Doc<"shops">,
  messageId: string | null,
  from: string,
) {
  if (
    !shop.supportEmail ||
    normalizeEmailAddress(from) !== normalizeEmailAddress(shop.supportEmail)
  )
    return null;
  // SES assigns the RFC Message-ID. Gmail's spam relay keeps it as an original
  // message header but does not copy our custom receipt header.
  const providerId = messageId?.match(/^<([a-f0-9-]+)@(?:[a-z0-9-]+\.)?amazonses\.com>$/i)?.[1];
  if (!providerId) return null;
  const original = await ctx.db
    .query("emailReceipts")
    .withIndex("by_shopId_and_gmailCopy_sentMessageId", (q) =>
      q.eq("shopId", shop._id).eq("gmailCopy.sentMessageId", providerId),
    )
    .first();
  if (original?.gmailCopy?.status !== "sent" || original.status !== "processed") return null;
  return ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", original._id))
    .first();
}

async function findStoredMessage(
  ctx: MutationCtx,
  shopId: Id<"shops">,
  messageId: string,
  from: string,
  now: number,
  sent = false,
) {
  const candidates = await ctx.db
    .query("supportMessages")
    .withIndex("by_shopId_and_messageId", (q) => q.eq("shopId", shopId).eq("messageId", messageId))
    .take(20);
  for (const candidate of candidates) {
    if (candidate.direction !== (sent ? "outbound" : "inbound") || candidate.from.address !== from)
      continue;
    if (candidate.expiresAt !== undefined && candidate.expiresAt <= now) continue;
    const originalReceipt = candidate.receiptId ? await ctx.db.get(candidate.receiptId) : null;
    if (
      originalReceipt?.status === "processed" &&
      originalReceipt.rawStorageId &&
      originalReceipt.expiresAt > now
    ) {
      return candidate;
    }
  }
  return null;
}

async function findGmailCopyOriginal(
  ctx: MutationCtx,
  shopId: Id<"shops">,
  gmailCopyTo: string,
  args: { to: Array<{ address: string }>; headers: Array<{ name: string; value: string }> },
) {
  const mirrorId = singleHeader(args.headers, "x-handlefast-gmail-copy");
  if (!mirrorId || !args.to.some(({ address }) => normalizeEmailAddress(address) === gmailCopyTo))
    return null;
  const receiptId = ctx.db.normalizeId("emailReceipts", mirrorId);
  const receipt = receiptId ? await ctx.db.get(receiptId) : null;
  if (receipt?.shopId !== shopId || !receipt.gmailCopy || receipt.status !== "processed")
    return null;
  return ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
    .first();
}

function singleHeader(headers: Array<{ name: string; value: string }>, name: string) {
  const matches = headers.filter((item) => item.name.toLowerCase() === name);
  return matches.length === 1 ? matches[0].value.trim() : undefined;
}

type ConversationInput = {
  route: Doc<"inboundEmailRoutes">;
  replyAddress?: string;
  customerEmail: string;
  subject: string | null;
  inReplyTo: string | null;
  references: string[];
  now: number;
  receivedAt: number;
};

export async function getOrCreateConversationId(ctx: MutationCtx, args: ConversationInput) {
  return (await findReferencedConversation(ctx, args)) ?? (await createConversation(ctx, args));
}

async function findReferencedConversation(ctx: MutationCtx, args: ConversationInput) {
  const proactive = args.replyAddress ? await delayReplyRoute(ctx, args.replyAddress) : null;
  if (
    proactive?.route._id === args.route._id &&
    proactive.notice.payload?.to[0] === args.customerEmail &&
    proactive.notice.conversationId
  ) {
    const conversation = await ctx.db.get(proactive.notice.conversationId);
    if (conversation?.customerEmail === args.customerEmail) return conversation._id;
  }
  const outgoing = args.replyAddress ? await automaticReplyRoute(ctx, args.replyAddress) : null;
  if (
    outgoing?.route._id === args.route._id &&
    outgoing.reply.payload?.to[0] === args.customerEmail
  ) {
    const conversation = await ctx.db.get(outgoing.reply.conversationId);
    if (conversation?.customerEmail === args.customerEmail) return conversation._id;
  }
  return await getConversationIdByReferences(ctx, args.route.shopId, args.customerEmail, [
    args.inReplyTo,
    ...[...args.references].reverse(),
  ]);
}

async function createConversation(ctx: MutationCtx, args: ConversationInput) {
  return await ctx.db.insert("supportConversations", {
    organizationId: args.route.organizationId,
    shopId: args.route.shopId,
    routeId: args.route._id,
    customerEmail: args.customerEmail,
    ...(args.subject ? { subject: args.subject } : {}),
    status: "open",
    lastMessageAt: args.receivedAt,
    createdAt: args.now,
    updatedAt: args.now,
  });
}

async function getConversationIdByReferences(
  ctx: MutationCtx,
  shopId: Id<"shops">,
  customerEmail: string,
  references: Array<string | null>,
) {
  for (const reference of references) {
    if (!reference) {
      continue;
    }

    const referencedMessages = await ctx.db
      .query("supportMessages")
      .withIndex("by_shopId_and_messageId", (q) =>
        q.eq("shopId", shopId).eq("messageId", reference),
      )
      .take(1);
    const referencedMessage = referencedMessages[0];

    if (!referencedMessage?.conversationId || (referencedMessage.expiresAt ?? 0) <= Date.now())
      continue;
    const conversation = await ctx.db.get(referencedMessage.conversationId);
    if (conversation?.shopId === shopId && conversation.customerEmail === customerEmail)
      return conversation._id;
  }

  return null;
}

function normalizeEmailIdentity(value: { address: string; name?: string }, fallback = "") {
  const address =
    normalizeEmailAddress(value.address || fallback).slice(0, 320) || "unknown@unknown.invalid";
  const name = truncateOptional(value.name, 256);
  return {
    address,
    ...(name ? { name } : {}),
  };
}

function normalizeEmailIdentities(
  values: Array<{ address: string; name?: string }>,
  fallback = "",
) {
  const normalized = values
    .slice(0, maxAddressCount)
    .map((value) => normalizeEmailIdentity(value))
    .filter((value) => value.address !== "unknown@unknown.invalid");

  if (normalized.length > 0) {
    return normalized;
  }

  const fallbackAddress = normalizeEmailAddress(fallback);
  return fallbackAddress ? [{ address: fallbackAddress }] : [];
}

function normalizeHeaders(headers: Array<{ name: string; value: string }>) {
  return headers.slice(0, maxHeaderCount).map((header) => ({
    name: header.name.trim().toLowerCase().slice(0, 120),
    value: header.value.trim().slice(0, maxHeaderValueLength),
  }));
}

function normalizeReferences(references: string[]) {
  return references
    .map((reference) => reference.trim())
    .filter(Boolean)
    .slice(-maxReferenceCount);
}

function normalizeAttachmentSummaries(
  attachments: Array<{
    filename?: string;
    contentType: string;
    size: number;
    disposition?: "attachment" | "inline";
    contentId?: string;
  }>,
) {
  return attachments.slice(0, 100).map((attachment) => {
    const filename = truncateOptional(attachment.filename, 512);
    const contentId = truncateOptional(attachment.contentId, 512);
    return {
      ...(filename ? { filename } : {}),
      contentType: attachment.contentType.trim().slice(0, 256) || "application/octet-stream",
      size: Math.max(0, Math.trunc(attachment.size)),
      ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
      ...(contentId ? { contentId } : {}),
    };
  });
}

function normalizeOptionalString(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function truncateOptional(value: string | undefined, maxLength: number) {
  const trimmed = normalizeOptionalString(value);
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function buildSnippet(snippet: string | undefined, text: string | null, html: string | null) {
  const source = normalizeOptionalString(snippet) ?? text ?? stripHtml(html ?? "");
  return source.replace(/\s+/g, " ").trim().slice(0, 240) || null;
}

function stripHtml(value: string) {
  return value.replace(/<[^>]*>/g, " ");
}
