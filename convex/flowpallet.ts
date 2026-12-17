"use node";
import { v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, env, internalAction } from "./_generated/server";
import { changeKind, changeMeta, changeTarget } from "./lib/changePolicy";
import { type FlowInput, type FlowResult, flowInput, flowResult } from "./lib/flowLogistics";
import { readFlow, verifiedFlow } from "./lib/flowReader";
import { incidentReason } from "./lib/incidentModel";
import { flowFingerprint } from "./lib/savIncidents";

async function lookup(input: FlowInput): Promise<FlowResult | null> {
  if (!env.FLOWPALLET_SAV) return null;
  try {
    return await readFlow(env.FLOWPALLET_SAV, input);
  } catch {
    return null;
  }
}

export const forOrder = internalAction({
  args: { input: flowInput },
  returns: v.union(flowResult, v.null()),
  handler: async (_ctx, { input }): Promise<FlowResult | null> => lookup(input),
});

export const forEmail = action({
  args: { receiptId: v.id("emailReceipts"), orderId: v.id("shopifyOrders") },
  returns: v.union(flowResult, v.null()),
  handler: async (ctx, { receiptId, orderId }): Promise<FlowResult | null> => {
    // Reuse the authenticated shop and receipt scope, never take provider identifiers from the browser.
    const source = await ctx.runQuery(api.orderContext.forEmail, { receiptId });
    const order = source?.selected;
    if (!source?.canEdit || !order || order._id !== orderId || !source.identityMatches) return null;
    return lookup({
      domain: source.domain,
      shopId: order.shopId,
      gid: order.gid,
      name: order.name,
    });
  },
});

async function verify(input: FlowInput) {
  const raw = env.FLOWPALLET_SAV;
  return raw ? verifiedFlow(raw, input).catch(() => null) : null;
}
export const dispatch = internalAction({
  args: { id: v.id("automaticReplies") },
  returns: v.boolean(),
  handler: async (ctx, { id }): Promise<boolean> => {
    const step = await ctx.runQuery(internal.automaticReplies.dueIncident, { id });
    if (!step) return true;
    const verified = await verify(step.input);
    const claim: { open?: Id<"supplierCases"> } | null = await ctx.runMutation(
      internal.automaticReplies.reserveIncident,
      { id, flow: verified?.data ?? null, activeId: verified?.bound.activeId ?? null },
    );
    if (!claim || !verified) return false;
    if (!claim.open) return true;
    let ticketId: string | null = null;
    if (step.reason) {
      try {
        ticketId = await verified.bound.perform({ type: "open", reason: step.reason });
      } catch {
        // Reconcile an ambiguous POST by reading the thread. Never repeat the POST.
        const recheck = await verify(step.input);
        if (
          recheck?.bound.activeId &&
          (await recheck.bound.hasOnlyInitial(step.reason).catch(() => false))
        )
          ticketId = recheck.bound.activeId;
      }
    }
    return ctx.runMutation(internal.automaticReplies.finishInquiry, {
      caseId: claim.open,
      ticketId,
    });
  },
});
export const monitor = internalAction({
  args: {
    caseId: v.id("supplierCases"),
    input: flowInput,
    ticketId: v.string(),
    reason: v.union(incidentReason, v.literal(9), v.literal(10), v.literal(11)),
    change: v.optional(changeMeta),
    replyId: v.optional(v.id("automaticReplies")),
    fingerprint: v.string(),
    reminded: v.boolean(),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { caseId, input, ticketId, reason, fingerprint, reminded, change, replyId },
  ) => {
    const verified = await verify(input);
    if (
      verified &&
      change &&
      replyId &&
      (!verified.bound.activeId || verified.bound.activeId === ticketId) &&
      (await verified.bound.applied(change).catch(() => false)) &&
      (await freshOrder(ctx, replyId, input, change.kind === "cancel").catch(() => false))
    ) {
      await ctx.runAction(internal.automaticReplyProcessing.confirmChange, {
        caseId,
        replyId,
        ticketId,
        checkedAt: verified.data.checkedAt,
      });
      return null;
    }
    const result = async (): Promise<
      "unavailable" | "closed" | "changed" | "answered" | "quiet"
    > => {
      if (!verified || verified.data.ticketUnavailable) return "unavailable";
      if (verified.bound.activeId !== ticketId) return "closed";
      if (
        verified.data.ticket?.unread ||
        !(change
          ? await verified.bound.quietChange(change, reminded)
          : reason === 9 || reason === 10 || reason === 11
            ? false
            : await verified.bound.hasOnlyInitial(reason, reminded))
      )
        return "answered";
      if (verified.data.trackingUnavailable || verified.data.parcels.some((p) => p.degraded))
        return "unavailable";
      if (change && !reminded && replyId && !(await freshOrder(ctx, replyId, input)))
        return "changed";
      return flowFingerprint(verified.data) !== fingerprint ? "changed" : "quiet";
    };
    const proceed = await ctx.runMutation(internal.supplierInquiries.checked, {
      caseId,
      result: await result().catch(() => "unavailable" as const),
    });
    if (proceed && verified) {
      const ok = change
        ? await verified.bound.remindChange(change, ticketId).catch(() => false)
        : reason === 9 || reason === 10 || reason === 11
          ? false
          : await verified.bound
              .perform({ type: "remind", ticketId, reason })
              .then((id) => id === ticketId)
              .catch(() => false);
      await ctx.runMutation(internal.supplierInquiries.reminded, { caseId, ok });
    }
    return null;
  },
});

// Read-only rollout check. No identifiers, credentials or message contents in the result.
export const checkInquiry = internalAction({
  args: { input: flowInput },
  returns: v.object({
    matched: v.boolean(),
    detail: v.boolean(),
    tracking: v.boolean(),
    active: v.boolean(),
  }),
  handler: async (_ctx, { input }) => {
    const found = await verify(input);
    return {
      matched: !!found,
      detail: !!found && (await found.bound.matchesDetail().catch(() => false)),
      tracking:
        !!found && !found.data.trackingUnavailable && found.data.parcels.every((p) => !p.degraded),
      active: !!found?.bound.activeId,
    };
  },
});

import type { ActionCtx } from "./_generated/server";
import { normalizeOrder, ORDER_QUERY, shopifyGraphql } from "./lib/commerceProviders";
import { accessToken } from "./shopifySync";

async function freshOrder(
  ctx: ActionCtx,
  id: Id<"automaticReplies">,
  input: FlowInput,
  refunded = false,
) {
  const facts = await ctx.runQuery(internal.automaticReplies.changeSource, { id, refunded });
  if (!facts) return false;
  const row = await ctx.runQuery(internal.shopifyConnection.credentials, {
    connectionId: facts.connectionId,
  });
  if (
    row?.status !== "active" ||
    row.shopId !== input.shopId ||
    row.domain !== input.domain ||
    row.generation !== facts.generation
  )
    return false;
  const data = (await shopifyGraphql(row.domain, await accessToken(ctx, row), ORDER_QUERY, {
    id: input.gid,
  })) as { order: unknown };
  const o = normalizeOrder(data.order);
  return (
    o.gid === input.gid &&
    o.name === input.name &&
    o.email === facts.email &&
    o.sourceUpdatedAt === facts.updatedAt &&
    !o.detailsTruncated &&
    (refunded
      ? o.cancelled && o.financialStatus === "REFUNDED" && Number(o.refunded) > 0
      : !o.cancelled && o.financialStatus === "PAID" && Number(o.refunded) === 0)
  );
}
export const openChange = internalAction({
  args: {
    id: v.id("automaticReplies"),
    input: flowInput,
    kind: changeKind,
    target: changeTarget,
    country: v.string(),
    items: v.array(v.object({ id: v.string(), quantity: v.number() })),
  },
  returns: v.null(),
  handler: async (ctx, { id, input, ...spec }): Promise<null> => {
    const verified = await verify(input);
    const request = verified && (await verified.bound.planChange(spec).catch(() => null));
    const fresh = request && (await freshOrder(ctx, id, input).catch(() => false));
    const caseId: Id<"supplierCases"> | null = await ctx.runMutation(
      internal.automaticReplies.reserveChange,
      { id, input, meta: fresh ? request.meta : null, flow: verified?.data ?? null },
    );
    if (!caseId || !request) return null;
    let ticketId: string | null = null;
    try {
      ticketId = await request.open();
    } catch {
      // No automatic repeat, even for an ambiguous transport failure.
      const recheck = await verify(input);
      if (
        recheck?.bound.activeId &&
        (await recheck.bound.quietChange(request.meta, false).catch(() => false))
      )
        ticketId = recheck.bound.activeId;
    }
    await ctx.runMutation(internal.automaticReplies.finishChange, { caseId, ticketId });
    return null;
  },
});
export const checkChange = internalAction({
  args: {
    id: v.id("automaticReplies"),
    step: v.object({
      input: flowInput,
      ticketId: v.optional(v.string()),
      change: v.optional(changeMeta),
    }),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, step }): Promise<boolean> => {
    const verified = await verify(step.input);
    const ok =
      verified &&
      (await freshOrder(ctx, id, step.input).catch(() => false)) &&
      (!step.change ||
        (verified.bound.activeId === step.ticketId &&
          !verified.data.ticket?.unread &&
          (await verified.bound.quietChange(step.change, false).catch(() => false))));
    return ctx.runMutation(internal.automaticReplies.verifyChange, {
      id,
      flow: ok ? verified.data : null,
      activeId: verified?.bound.activeId ?? null,
    });
  },
});
