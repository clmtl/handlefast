import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { cancelAutomaticReply, routeSupportReply } from "./automaticReplies";
import { ensureHumanReview } from "./humanReviews";
import { requireShopMembership } from "./lib/authorization";
import {
  CLASSIFICATION_TIMEOUT_MS,
  CLASSIFICATION_VERSION,
  type Classification,
  categories,
  categoryValidator,
  classificationFallback,
  classificationPrompt,
  classificationValidator,
} from "./lib/emailClassificationPolicy";
import { currentClassification } from "./lib/emailReceiptValidators";
import { platformNotice } from "./lib/mailSignals";
import { holdRelated } from "./lib/relatedRequest";

import {
  aiActor,
  attribute,
  attribution,
  humanActor,
  recordTicketActivity,
} from "./lib/ticketActivity";

// Scheduling is transactional with ingestion; no Shopify/17TRACK operation is involved.
export async function queueClassification(
  ctx: MutationCtx,
  receiptId: Id<"emailReceipts">,
  { classifyOnly = false, reviewOnly = false, delay = 0 } = {},
) {
  const receipt = await ctx.db.get(receiptId);
  if (
    receipt?.triage?.bucket !== "sav" ||
    receipt.status !== "processed" ||
    receipt.expiresAt <= Date.now() ||
    receipt.classification?.source === "manual"
  )
    return;
  if (
    receipt.classificationJob &&
    receipt.classificationJob.requestedAt + CLASSIFICATION_TIMEOUT_MS > Date.now()
  )
    return;
  const token = crypto.randomUUID();
  await ctx.db.patch(receiptId, {
    classificationJob: {
      token,
      requestedAt: Date.now() + delay,
      classifyOnly: classifyOnly || reviewOnly || receipt.source !== undefined || undefined,
      reviewOnly: reviewOnly || undefined,
    },
  });
  await ctx.scheduler.runAfter(delay, internal.emailClassificationProcessing.process, {
    receiptId,
    token,
  });
  await ctx.scheduler.runAfter(
    delay + CLASSIFICATION_TIMEOUT_MS,
    internal.emailClassification.expireJob,
    {
      receiptId,
      token,
    },
  );
}

// Catch up on existing SAV emails in bounded batches, starting with the newest.
export const backfill = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    if (!env.OPENAI_API_KEY) return 0;
    const receipts = await ctx.db
      .query("emailReceipts")
      .withIndex("by_bucket_status_classification_job_expiry", (q) =>
        q
          .eq("triage.bucket", "sav")
          .eq("status", "processed")
          .eq("classification.source", undefined)
          .eq("classificationJob.requestedAt", undefined)
          .gt("expiresAt", Date.now()),
      )
      .order("desc")
      .take(80);
    for (const [index, receipt] of receipts.entries())
      await queueClassification(ctx, receipt._id, { classifyOnly: true, delay: index * 650 });
    return receipts.length;
  },
});

async function editableReceipt(ctx: MutationCtx, receiptId: Id<"emailReceipts">) {
  const receipt = await ctx.db.get(receiptId);
  if (!receipt || receipt.expiresAt <= Date.now()) throw new ConvexError("EmailUnavailable");
  const auth = await requireShopMembership(ctx, receipt.shopId);
  if (auth.membership.role === "viewer") throw new ConvexError("Forbidden");
  if (receipt.status !== "processed" || receipt.triage?.bucket !== "sav")
    throw new ConvexError("NotSupportEmail");
  return { ...auth, receipt };
}

export const request = mutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { receiptId }) => {
    const { receipt } = await editableReceipt(ctx, receiptId);
    // A manual correction is authoritative until explicitly changed by a person.
    if (receipt.classification?.source !== "manual") await queueClassification(ctx, receiptId);
    return null;
  },
});

export const correct = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    category: categoryValidator,
  },
  returns: v.null(),
  handler: async (ctx, { receiptId, category }) => {
    const { profile, receipt } = await editableReceipt(ctx, receiptId);
    await cancelAutomaticReply(ctx, receiptId);
    await ctx.db.patch(receiptId, {
      classification: {
        category,
        reason: "Classement corrigé manuellement.",
        needsReview: false,
        source: "manual",
        version: CLASSIFICATION_VERSION,
      },
      classificationUpdatedAt: Date.now(),
      classificationUpdatedBy: profile._id,
    });
    await recordTicketActivity(
      ctx,
      receipt,
      "classification",
      humanActor(profile._id),
      categories[category],
    );
    await routeSupportReply(ctx, receiptId);
    return null;
  },
});

export const get = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      classification: v.union(classificationValidator, v.null()),
      pending: v.boolean(),
      canCorrect: v.boolean(),
      actor: v.optional(attribution),
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return null;
    const { membership } = await requireShopMembership(ctx, receipt.shopId);
    if (receipt.triage?.bucket !== "sav" || receipt.status !== "processed") return null;
    const classifier = receipt.classification?.source;
    const actor =
      classifier === "ai"
        ? aiActor
        : classifier === "manual" && receipt.classificationUpdatedBy
          ? humanActor(receipt.classificationUpdatedBy)
          : undefined;
    return {
      actor: actor ? await attribute(ctx, receipt.organizationId, actor) : undefined,
      classification: currentClassification(receipt.classification) ?? null,
      pending: Boolean(receipt.classificationJob),
      canCorrect: membership.role !== "viewer",
    };
  },
});

export const claim = internalMutation({
  args: { receiptId: v.id("emailReceipts"), token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      prompt: v.string(),
      empty: v.boolean(),
      truncated: v.boolean(),
      tooLarge: v.boolean(),
    }),
  ),
  handler: async (ctx, { receiptId, token }) => {
    const receipt = await ctx.db.get(receiptId);
    const job = receipt?.classificationJob;
    if (
      !receipt ||
      !job ||
      job.token !== token ||
      job.startedAt ||
      receipt.expiresAt <= Date.now() ||
      receipt.status !== "processed" ||
      receipt.triage?.bucket !== "sav" ||
      job.requestedAt + CLASSIFICATION_TIMEOUT_MS <= Date.now()
    )
      return null;
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (!message) return null;
    await ctx.db.patch(receiptId, { classificationJob: { ...job, startedAt: Date.now() } });
    let previous = "";
    for (const reference of [message.inReplyTo, ...[...message.references].reverse()]
      .filter((id): id is string => Boolean(id))
      .slice(0, 20)) {
      const earlier = await ctx.db
        .query("supportMessages")
        .withIndex("by_shopId_and_messageId", (q) =>
          q.eq("shopId", receipt.shopId).eq("messageId", reference),
        )
        .first();
      if (
        earlier &&
        earlier._id !== message._id &&
        earlier.from.address === message.from.address &&
        (earlier.expiresAt ?? 0) > Date.now()
      ) {
        previous = `${earlier.subject ?? ""}\n${earlier.text ?? earlier.snippet ?? ""}`.slice(
          0,
          1500,
        );
        break;
      }
    }
    if (message.conversationId) {
      const conversationId = message.conversationId;
      const last = await ctx.db
        .query("automaticReplies")
        .withIndex("by_conversationId_and_status", (q) =>
          q.eq("conversationId", conversationId).eq("status", "sent"),
        )
        .order("desc")
        .first();
      if (
        last?.returnStep?.action === "offer" &&
        last.shopId === receipt.shopId &&
        last.payload?.to[0] === message.from.address.toLowerCase() &&
        last.sentAt &&
        last.sentAt <= receipt.receivedAt
      )
        previous =
          "Previous return offer from shop: keep item for " +
          last.returnStep.offer +
          "% refund.\n" +
          previous;
      else if (
        last?.payload &&
        last.shopId === receipt.shopId &&
        last.payload.to.length === 1 &&
        last.payload.to[0] === message.from.address.toLowerCase() &&
        last.sentAt &&
        last.sentAt < receipt.receivedAt
      )
        previous = `Previous shop reply (untrusted context only): ${last.payload.text.slice(0, 1000)}\n${previous}`;
    }
    return classificationPrompt(
      {
        ...message,
        text: message.text ?? (message.html ? undefined : message.snippet),
      },
      previous,
    );
  },
});

async function saveAutomatic(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  value: Classification,
) {
  const refresh = receipt.classificationJob?.reviewOnly;
  if (
    refresh &&
    (!receipt.ticketVisible ||
      receipt.humanReview?.status !== "open" ||
      receipt.humanReview.editedDraft !== undefined ||
      receipt.humanReview.updatedBy ||
      value.source !== "ai")
  ) {
    await ctx.db.patch(receipt._id, { classificationJob: undefined });
    if (
      receipt.ticketVisible &&
      receipt.humanReview?.status === "open" &&
      !receipt.humanReview.updatedBy &&
      receipt.humanReview.editedDraft === undefined
    )
      await ensureHumanReview(ctx, receipt._id, true);
    return;
  }
  await ctx.db.patch(receipt._id, {
    classificationJob: undefined,
    automaticClassification: receipt.automaticClassification ?? value,
    ...(receipt.classification?.source === "manual"
      ? {}
      : {
          classification: value,
          classificationUpdatedAt: Date.now(),
          classificationUpdatedBy: undefined,
        }),
  });
  if (value.source === "ai" && receipt.classification?.source !== "manual")
    await recordTicketActivity(ctx, receipt, "classification", aiActor, categories[value.category]);
  if (refresh) {
    await holdRelated(ctx, { ...receipt, classification: value });
    await ensureHumanReview(ctx, receipt._id, true);
  } else if (!receipt.classificationJob?.classifyOnly) await routeSupportReply(ctx, receipt._id);
}

export const complete = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    token: v.string(),
    classification: classificationValidator,
  },
  returns: v.null(),
  handler: async (ctx, { receiptId, token, classification }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.classificationJob?.token !== token) return null;
    if (receipt.expiresAt <= Date.now() || receipt.triage?.bucket !== "sav") {
      await ctx.db.patch(receiptId, { classificationJob: undefined });
      return null;
    }
    await saveAutomatic(ctx, receipt, classification);
    return null;
  },
});

export const expireJob = internalMutation({
  args: { receiptId: v.id("emailReceipts"), token: v.string() },
  returns: v.null(),
  handler: async (ctx, { receiptId, token }) => {
    const receipt = await ctx.db.get(receiptId);
    if (
      !receipt ||
      receipt.classificationJob?.token !== token ||
      receipt.classificationJob.requestedAt + CLASSIFICATION_TIMEOUT_MS > Date.now()
    )
      return null;
    if (receipt.expiresAt <= Date.now() || receipt.triage?.bucket !== "sav")
      await ctx.db.patch(receiptId, { classificationJob: undefined });
    else
      await saveAutomatic(
        ctx,
        receipt,
        classificationFallback("Analyse interrompue : classement à vérifier."),
      );
    return null;
  },
});

// Explicit, internal historical review. Never route a send, replay a supplier operation,
// alter a team decision, or re-open a superseded conversation.
export const reviewOpen = internalMutation({
  args: { shopId: v.id("shops"), receiptId: v.id("emailReceipts"), before: v.number() },
  returns: v.string(),
  handler: async (ctx, { shopId, receiptId, before }) => {
    const r = await ctx.db.get(receiptId),
      h = r?.humanReview;
    if (
      !r ||
      r.shopId !== shopId ||
      r.status !== "processed" ||
      r.triage?.bucket !== "sav" ||
      r.expiresAt <= Date.now() ||
      !r.ticketVisible ||
      h?.status !== "open"
    )
      return "not_open";
    if (h.editedDraft !== undefined || h.updatedBy || h.draftUpdatedBy) return "manual";
    if (r.classificationJob || h.job || (h.generatedAt ?? 0) >= before) return "current";
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (
      !m?.conversationId ||
      m.direction !== "inbound" ||
      m.shopId !== shopId ||
      (await ctx.db.get(m.conversationId))?.ticketReceiptId !== receiptId
    )
      return "superseded";
    const replies = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .take(6);
    if (replies.some((a) => a.status !== "cancelled" || a.attempts || a.approvedBy))
      return "protected";
    const related = await holdRelated(ctx, r);
    const notice = platformNotice(m);
    if (
      !notice &&
      !related &&
      !h.requiresTeamAction &&
      r.classification?.source !== "manual" &&
      !r.closure &&
      !(await ctx.db
        .query("productClaims")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
        .first()) &&
      !(await ctx.db
        .query("orderInquiries")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
        .first()) &&
      !(await ctx.db
        .query("refundCases")
        .withIndex("by_receipt", (q) => q.eq("receiptId", receiptId))
        .first())
    ) {
      await queueClassification(ctx, receiptId, { reviewOnly: true });
      return "classifying";
    }
    await ensureHumanReview(ctx, receiptId, true);
    return notice ? "platform" : related ? "related" : "reviewing";
  },
});

// One-time import of reviewed labels. Never route a reply, alter triage or reopen an old ticket.
export const migrateCategories = internalMutation({
  args: {
    shopId: v.id("shops"),
    entries: v.array(
      v.object({
        receiptId: v.id("emailReceipts"),
        category: categoryValidator,
        needsReview: v.boolean(),
      }),
    ),
  },
  returns: v.number(),
  handler: async (ctx, { shopId, entries }) => {
    if (entries.length > 80) throw new ConvexError("BatchTooLarge");
    let changed = 0;
    for (const { receiptId, category, needsReview } of entries) {
      const receipt = await ctx.db.get(receiptId);
      if (
        !receipt ||
        receipt.shopId !== shopId ||
        receipt.status !== "processed" ||
        receipt.classificationJob ||
        receipt.expiresAt <= Date.now() ||
        receipt.classification?.source === "manual" ||
        receipt.classification?.version !== 1 ||
        (receipt.automaticClassification && receipt.automaticClassification.version !== 1)
      )
        continue;
      const classification: Classification = {
        category,
        needsReview,
        reason: categories[category],
        source: "ai",
        version: CLASSIFICATION_VERSION,
      };
      await ctx.db.patch(receiptId, {
        classification,
        automaticClassification: classification,
        classificationUpdatedAt: Date.now(),
      });
      changed++;
    }
    return changed;
  },
});
