"use node";
import { v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, env, internalAction } from "./_generated/server";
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
    reason: incidentReason,
    fingerprint: v.string(),
    reminded: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { caseId, input, ticketId, reason, fingerprint, reminded }) => {
    const verified = await verify(input);
    const result = async (): Promise<
      "unavailable" | "closed" | "changed" | "answered" | "quiet"
    > => {
      if (!verified || verified.data.ticketUnavailable) return "unavailable";
      if (verified.bound.activeId !== ticketId) return "closed";
      if (verified.data.ticket?.unread || !(await verified.bound.hasOnlyInitial(reason, reminded)))
        return "answered";
      if (verified.data.trackingUnavailable || verified.data.parcels.some((p) => p.degraded))
        return "unavailable";
      return flowFingerprint(verified.data) !== fingerprint ? "changed" : "quiet";
    };
    const proceed = await ctx.runMutation(internal.supplierInquiries.checked, {
      caseId,
      result: await result().catch(() => "unavailable" as const),
    });
    if (proceed && verified) {
      const ok = await verified.bound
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
