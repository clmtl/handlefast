import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { caseInputs } from "./lib/caseInputs";

export const inputs = internalQuery({
  args: { id: v.id("emailReceipts"), historical: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({
      key: v.union(v.null(), v.string()),
      caseKey: v.union(v.null(), v.string()),
      raw: v.optional(v.id("_storage")),
      facts: v.object({
        language: v.string(),
        category: v.string(),
        body: v.string(),
        files: v.number(),
        verified: v.boolean(),
        identified: v.optional(v.boolean()),
        status: v.string(),
        event: v.number(),
        progress: v.optional(v.boolean()),
        survey: v.optional(v.boolean()),
        detail: v.optional(v.string()),
        at: v.number(),
        url: v.string(),
        late: v.boolean(),
        investigation: v.boolean(),
        outstanding: v.boolean(),
        prior: v.array(v.string()),
      }),
    }),
  ),
  handler: (ctx, { id, historical }) => caseInputs(ctx, id, historical),
});

import { inspectPending, pendingLabels, requiresDecision } from "./lib/pendingCase";

// The original supervised messages predate the intent field. Use the topic
// from the first-reply replay, but take all operational facts from the store.
export const pending = internalQuery({
  args: { id: v.id("emailReceipts"), topic: v.string() },
  returns: v.object({
    step: v.string(),
    decision: v.boolean(),
    label: v.string(),
    newer: v.boolean(),
    status: v.string(),
  }),
  handler: async (ctx, { id, topic }) => {
    const rows = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .take(10);
    const sent = rows.filter((x) => x.status === "sent" && x.reassessment?.caseKey);
    const state =
      sent.length === 1 && rows.length < 10
        ? await inspectPending(ctx, sent[0]._id, topic, true)
        : null;
    const step = state?.step ?? "review";
    return {
      step,
      decision: requiresDecision(step),
      label: pendingLabels[step],
      newer: !!state && state.t.c.ticketReceiptId !== id,
      status: state?.p?.status ?? "",
    };
  },
});
