import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { type MutationCtx, mutation, type QueryCtx, query } from "./_generated/server";
import { cancelAutomaticReply } from "./automaticReplies";
import { ensureHumanReview } from "./humanReviews";
import { assertCanManageOrganization, requireShopMembership } from "./lib/authorization";
import { humanReviewContext } from "./lib/humanReviewContext";
import {
  defaultSavProfile,
  effectiveSavProcedures,
  savProcedureOverride,
  savProcedures,
  savProfileValidator,
  stepAvailable,
  trackingNoticeMode,
} from "./lib/savPlaybook";

import { humanActor, recordTicketActivity } from "./lib/ticketActivity";

async function shopSettings(ctx: QueryCtx | MutationCtx, shopId: Id<"shops">) {
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
    .unique();
  if (!settings) throw new ConvexError("ShopSettingsNotFound");
  return settings;
}

export const settings = query({
  args: { shopId: v.id("shops") },
  handler: async (ctx, { shopId }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    const settings = await shopSettings(ctx, shopId);
    return {
      canManage: membership.role === "owner" || membership.role === "admin",
      profile: settings.savProfile ?? defaultSavProfile,
      procedures: effectiveSavProcedures(settings.savProcedures),
    };
  },
});

export const saveProfile = mutation({
  args: { shopId: v.id("shops"), profile: savProfileValidator },
  returns: v.null(),
  handler: async (ctx, { shopId, profile }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const settings = await shopSettings(ctx, shopId);
    if (
      !Number.isInteger(profile.stalledDays) ||
      profile.stalledDays < 1 ||
      profile.stalledDays > 90 ||
      Object.values(profile).some((value) => typeof value === "string" && value.length > 1500)
    )
      throw new ConvexError("InvalidSavProfile");
    if (profile.declarationUrl.trim() && !URL.canParse(profile.declarationUrl.trim()))
      throw new ConvexError("InvalidSavProfile");
    if (
      profile.declarationUrl.trim() &&
      new URL(profile.declarationUrl.trim()).protocol !== "https:"
    )
      throw new ConvexError("InvalidSavProfile");
    await ctx.db.patch(settings._id, {
      savProfile: profile,
      savRevision: (settings.savRevision ?? 0) + 1,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const saveProcedure = mutation({
  args: {
    shopId: v.id("shops"),
    procedure: v.object({
      id: savProcedureOverride.fields.id,
      enabled: savProcedureOverride.fields.enabled,
      steps: savProcedureOverride.fields.steps,
      notificationMode: v.optional(trackingNoticeMode),
    }),
  },
  returns: v.null(),
  handler: async (ctx, { shopId, procedure }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const settings = await shopSettings(ctx, shopId);
    const base = savProcedures.find((item) => item.id === procedure.id);
    if (
      !base ||
      procedure.steps.length !== base.steps.length ||
      new Set(procedure.steps.map((step) => step.id)).size !== base.steps.length ||
      procedure.steps.some(
        (step) =>
          !base.steps.some((item) => item.id === step.id) ||
          !step.instructions.trim() ||
          !step.template.trim() ||
          step.instructions.length > 1500 ||
          step.template.length > 1500,
      )
    )
      throw new ConvexError("InvalidSavProcedure");
    if (procedure.notificationMode && !procedure.id.startsWith("notify_"))
      throw new ConvexError("InvalidSavProcedure");
    const previous = settings.savProcedures?.find((item) => item.id === procedure.id);
    const notificationActivatedAt =
      procedure.enabled && procedure.notificationMode && procedure.notificationMode !== "off"
        ? (previous?.notificationActivatedAt ?? Date.now())
        : undefined;
    const others = (settings.savProcedures ?? []).filter((item) => item.id !== procedure.id);
    await ctx.db.patch(settings._id, {
      savProcedures: [...others, { ...procedure, notificationActivatedAt }],
      savRevision: (settings.savRevision ?? 0) + 1,
      updatedAt: Date.now(),
    });
    return null;
  },
});

async function ticket(ctx: QueryCtx | MutationCtx, receiptId: Id<"emailReceipts">) {
  const receipt = await ctx.db.get(receiptId);
  if (
    receipt?.status !== "processed" ||
    receipt.triage?.bucket !== "sav" ||
    receipt.expiresAt <= Date.now()
  )
    return null;
  const auth = await requireShopMembership(ctx, receipt.shopId);
  const message = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (!message?.conversationId || message.direction !== "inbound") return null;
  const conversation = await ctx.db.get(message.conversationId);
  if (conversation?.shopId !== receipt.shopId) return null;
  const latest = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
      q.eq("conversationId", conversation._id).eq("direction", "inbound"),
    )
    .order("desc")
    .first();
  return { auth, conversation, receipt, latest: latest?._id === message._id };
}

export const forTicket = query({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }) => {
    const data = await ticket(ctx, receiptId);
    if (!data) return null;
    const settings = await shopSettings(ctx, data.receipt.shopId);
    const profile = settings.savProfile ?? defaultSavProfile;
    const review = data.receipt.humanReview;
    const currentProposal =
      review?.proposal &&
      !review.job &&
      review.contextKey === (await humanReviewContext(ctx, data.receipt)).contextKey
        ? review.proposal
        : undefined;
    return {
      canManage: data.latest && data.auth.membership.role !== "viewer",
      workflow: data.conversation.savWorkflow ?? null,
      suggestedId: currentProposal?.procedureId ?? null,
      suggestedStepId: currentProposal?.recommendation?.stepId ?? null,
      suggestedAt: currentProposal ? (review?.generatedAt ?? null) : null,
      procedures: effectiveSavProcedures(settings.savProcedures)
        .filter((item) => item.enabled)
        .map((procedure) => ({
          id: procedure.id,
          group: procedure.group,
          label: procedure.label,
          steps: procedure.steps
            .filter((step) => stepAvailable(procedure.id, step.id, profile))
            .map(({ id, label, instructions, confirmation }) => ({
              id,
              label,
              instructions,
              confirmation,
            })),
        })),
    };
  },
});

export const setStep = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    procedureId: v.string(),
    stepId: v.string(),
    confirmed: v.boolean(),
    expectedRevision: v.number(),
    expectedProposalAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { receiptId, procedureId, stepId, confirmed, expectedRevision, expectedProposalAt },
  ) => {
    const data = await ticket(ctx, receiptId);
    if (!data?.latest || data.auth.membership.role === "viewer")
      throw new ConvexError("SavTicketUnavailable");
    const current = data.conversation.savWorkflow;
    if ((current?.revision ?? 0) !== expectedRevision) throw new ConvexError("SavStepChanged");
    const settings = await shopSettings(ctx, data.receipt.shopId);
    const procedure = effectiveSavProcedures(settings.savProcedures).find(
      (item) => item.id === procedureId && item.enabled,
    );
    const step = procedure?.steps.find((item) => item.id === stepId);
    if (
      !step ||
      !stepAvailable(procedureId, stepId, settings.savProfile ?? defaultSavProfile) ||
      (step.confirmation && !confirmed && stepId !== "investigate")
    )
      throw new ConvexError("SavStepUnavailable");

    const review = data.receipt.humanReview;
    const proposal = review?.proposal;
    if (
      expectedProposalAt !== undefined &&
      (review?.generatedAt !== expectedProposalAt ||
        review.job ||
        proposal?.procedureId !== procedureId ||
        proposal.recommendation?.stepId !== stepId ||
        review.contextKey !== (await humanReviewContext(ctx, data.receipt)).contextKey)
    )
      throw new ConvexError("SavProposalChanged");

    const actionConfirmed = Boolean(step.confirmation && confirmed);
    const sameStep =
      current?.procedureId === procedureId &&
      current.stepId === stepId &&
      current.confirmed === actionConfirmed;
    const automatic = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    if (automatic && ["sending", "retrying", "uncertain"].includes(automatic.status))
      throw new ConvexError("SendAlreadyStarted");
    if (
      sameStep &&
      automatic?.status === "sent" &&
      automatic.workflowRevision === current?.revision
    )
      throw new ConvexError("SavStepAlreadySent");
    await ctx.db.patch(data.conversation._id, {
      savWorkflow: {
        procedureId,
        stepId,
        receiptId,
        confirmed: actionConfirmed,
        updatedAt: Date.now(),
        updatedBy: data.auth.profile._id,
        revision: expectedRevision + 1,
      },
    });
    if (automatic && automatic.status !== "sent") await cancelAutomaticReply(ctx, receiptId);
    const useExistingDraft = Boolean(
      expectedProposalAt !== undefined &&
        proposal?.draftReply &&
        proposal.recommendation?.action === "reply" &&
        !step.confirmation,
    );
    const currentReview = (await ctx.db.get(receiptId))?.humanReview;
    if (currentReview && (currentReview.status === "waiting_customer" || useExistingDraft)) {
      await ctx.db.patch(receiptId, {
        humanReview: {
          ...currentReview,
          status:
            currentReview.status === "waiting_customer" ? "in_progress" : currentReview.status,
          updatedAt: Date.now(),
          updatedBy: data.auth.profile._id,
          contextKey: useExistingDraft
            ? (await humanReviewContext(ctx, data.receipt)).contextKey
            : currentReview.contextKey,
        },
      });
    }
    await recordTicketActivity(
      ctx,
      data.receipt,
      "workflow_changed",
      humanActor(data.auth.profile._id),
      `${procedure?.label ?? procedureId} · ${step.label}${actionConfirmed ? " · Action confirmée" : ""}`,
    );
    if (!useExistingDraft) await ensureHumanReview(ctx, receiptId, true, true);
    return null;
  },
});
