import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { requireShopMembership } from "./lib/authorization";
import { categories } from "./lib/emailClassificationPolicy";
import { currentClassification } from "./lib/emailReceiptValidators";
import {
  type ActivityActor,
  activityAction,
  aiActor,
  attribute,
  attribution,
  humanActor,
  replyActor,
  systemActor,
  triageLabels,
} from "./lib/ticketActivity";

type Event = Pick<Doc<"ticketActivity">, "action" | "actor" | "detail" | "at"> & { key: string };

export const list = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.array(
    v.object({
      key: v.string(),
      action: activityAction,
      actor: attribution,
      detail: v.optional(v.string()),
      at: v.number(),
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return [];
    await requireShopMembership(ctx, receipt.shopId);
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .first();
    const conversationId = message?.conversationId;
    const siblings = conversationId
      ? await ctx.db
          .query("supportMessages")
          .withIndex("by_conversationId_and_receivedAt", (q) =>
            q.eq("conversationId", conversationId),
          )
          .order("desc")
          .take(20)
      : [];
    const others = await Promise.all(
      siblings
        .filter(
          (other) =>
            other.receiptId && other.receiptId !== receiptId && other.shopId === receipt.shopId,
        )
        .map((other) => (other.receiptId ? ctx.db.get(other.receiptId) : null)),
    );

    const batches = await Promise.all(
      [receipt, ...others].map(async (item): Promise<Event[]> => {
        if (!item || item.expiresAt <= Date.now() || item.shopId !== receipt.shopId) return [];
        const rows = await ctx.db
          .query("ticketActivity")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", item._id))
          .order("desc")
          .take(25);
        const events: Event[] = rows.map(({ _id, action, actor, detail, at }) => ({
          key: _id,
          action,
          actor,
          detail: action === "classification" ? detail?.split(" · ")[0] : detail,
          at,
        }));
        const legacy = (
          action: Event["action"],
          actor: ActivityActor,
          at: number | undefined,
          detail?: string,
        ) => {
          if (
            at &&
            !events.some((event) => event.action === action && event.actor.type === actor.type)
          )
            events.push({ key: `${item._id}-${action}-${actor.type}`, action, actor, at, detail });
        };
        if (item.triage?.source === "ai")
          legacy("triage", aiActor, item.triageUpdatedAt, triageLabels[item.triage.bucket]);
        if (item.triage?.source === "manual" && item.triageUpdatedBy)
          legacy(
            "triage",
            humanActor(item.triageUpdatedBy),
            item.triageUpdatedAt,
            triageLabels[item.triage.bucket],
          );
        const classification = currentClassification(item.classification);
        if (classification) {
          const { category, source } = classification;
          const actor =
            source === "ai"
              ? aiActor
              : source === "manual" && item.classificationUpdatedBy
                ? humanActor(item.classificationUpdatedBy)
                : null;
          if (actor)
            legacy("classification", actor, item.classificationUpdatedAt, categories[category]);
        }
        const review = item.humanReview;
        if (review?.proposal?.source === "ai")
          legacy("draft_generated", aiActor, review.generatedAt);
        if (review?.draftUpdatedBy)
          legacy("draft_edited", humanActor(review.draftUpdatedBy), review.draftUpdatedAt);
        if (review?.updatedBy && !events.some((event) => event.actor.type === "human"))
          legacy("ticket_updated", humanActor(review.updatedBy), review.updatedAt);
        const replies = await ctx.db
          .query("automaticReplies")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", item._id))
          .order("desc")
          .take(12);
        for (const reply of replies) {
          if (
            reply.status !== "sent" ||
            !reply.sentAt ||
            rows.some((event) => event.action === "reply_sent" && event.referenceId === reply._id)
          )
            continue;
          events.push({
            key: reply._id,
            action: "reply_sent",
            at: reply.sentAt,
            actor: replyActor(reply),
          });
        }
        return events;
      }),
    );
    const events = batches.flat();
    if (conversationId) {
      const row = await ctx.db
        .query("delayNotices")
        .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
        .first();
      if (row && row.shopId === receipt.shopId && row.expiresAt > Date.now() && row.sentAt) {
        if (row.trackingScenario && row.payload)
          events.push({
            key: `${row._id}-draft`,
            action: "notification_generated",
            actor: aiActor,
            at: row.createdAt,
          });
        events.push({
          key: row._id,
          action: "notification_sent",
          at: row.sentAt,
          actor: row.approvedBy ? humanActor(row.approvedBy) : systemActor,
        });
      }
    }
    const actors = new Map<string, ReturnType<typeof attribute>>();
    return await Promise.all(
      events
        .sort((a, b) => b.at - a.at)
        .slice(0, 60)
        .map(async (event) => {
          const key = event.actor.type === "human" ? event.actor.profileId : event.actor.type;
          let actor = actors.get(key);
          if (!actor) {
            actor = attribute(ctx, receipt.organizationId, event.actor);
            actors.set(key, actor);
          }
          return { ...event, actor: await actor };
        }),
    );
  },
});
