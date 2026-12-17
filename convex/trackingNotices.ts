import { v } from "convex/values";
import { env, internalMutation, query } from "./_generated/server";
import { requireShopMembership } from "./lib/authorization";
import { attribute, humanActor, systemActor } from "./lib/ticketActivity";
import { inspectTrackingNotice, saveTrackingNoticeDraft } from "./lib/trackingNotice";
import { trackingScenario } from "./lib/trackingScenario";

export const list = query({
  args: { shopId: v.id("shops"), scenario: trackingScenario },
  handler: async (ctx, { shopId, scenario }) => {
    const { membership, shop } = await requireShopMembership(ctx, shopId);
    const rows = await ctx.db
      .query("delayNotices")
      .withIndex("by_shopId_and_trackingScenario_and_updatedAt", (q) =>
        q.eq("shopId", shopId).eq("trackingScenario", scenario),
      )
      .order("desc")
      .take(20);
    return await Promise.all(
      rows.map(async (row) => ({
        id: row._id,
        orderName: row.orderName,
        updatedAt: row.updatedAt,
        status: row.status,
        reason: row.reason,
        text: row.payload?.text ?? null,
        to: row.payload?.to[0] ?? null,
        subject: row.payload?.subject ?? null,
        sentBy: row.sentAt
          ? await attribute(
              ctx,
              shop.organizationId,
              row.approvedBy ? humanActor(row.approvedBy) : systemActor,
            )
          : null,
        canApprove:
          membership.role === "owner" &&
          row.status === "none" &&
          row.reason === "approval_required" &&
          Boolean(
            row.payload && (await inspectTrackingNotice(ctx, row))?.contextKey === row.contextKey,
          ),
        canCancel:
          membership.role !== "viewer" &&
          (["queued", "retrying"].includes(row.status) ||
            (row.status === "none" && row.reason === "approval_required")),
      })),
    );
  },
});

export const claimDraft = internalMutation({
  args: { id: v.id("delayNotices") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.reason !== "preparing_draft" || row.token || row.status !== "none") return null;
    const info = await inspectTrackingNotice(ctx, row);
    if (!info || !env.OPENAI_API_KEY) {
      await ctx.db.patch(id, {
        status: "failed",
        reason: "draft_unavailable",
        updatedAt: Date.now(),
      });
      return null;
    }
    const token = crypto.randomUUID();
    await ctx.db.patch(id, { token });
    return { token, contextKey: info.contextKey, prompt: info.prompt };
  },
});

export const finishDraft = internalMutation({
  args: {
    id: v.id("delayNotices"),
    token: v.string(),
    contextKey: v.string(),
    mail: v.union(v.null(), v.object({ subject: v.string(), text: v.string() })),
  },
  returns: v.null(),
  handler: async (ctx, { id, token, contextKey, mail }) => {
    const row = await ctx.db.get(id);
    if (row?.reason !== "preparing_draft" || row.token !== token || row.status !== "none")
      return null;
    const info = await inspectTrackingNotice(ctx, row);
    await ctx.db.patch(id, { token: undefined });
    if (
      !mail ||
      !info ||
      info.contextKey !== contextKey ||
      !(await saveTrackingNoticeDraft(ctx, row, info, mail))
    )
      await ctx.db.patch(id, {
        status: "failed",
        reason: "draft_unavailable",
        updatedAt: Date.now(),
      });
    return null;
  },
});

export const expireDraft = internalMutation({
  args: { id: v.id("delayNotices") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.reason === "preparing_draft" && row.createdAt <= Date.now() - 120_000)
      await ctx.db.patch(id, {
        status: "failed",
        reason: "draft_unavailable",
        token: undefined,
        updatedAt: Date.now(),
      });
    return null;
  },
});
