"use node";
import { type Infer, v } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, env, internalAction } from "./_generated/server";
import { changeKind, changeMeta, changeTarget } from "./lib/changePolicy";
import { type FlowInput, type FlowResult, flowInput, flowResult } from "./lib/flowLogistics";
import { questionHash, readFlow, verifiedFlow } from "./lib/flowReader";
import { currentThread, accessToken as gmailAccess } from "./lib/gmailApi";
import { incidentReason, urgentInquiry } from "./lib/incidentModel";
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
  args: {
    input: flowInput,
    deadline: v.optional(v.boolean()),
    expectedTicket: v.optional(v.string()),
  },
  returns: v.union(flowResult, v.null()),
  handler: async (_ctx, { input, deadline, expectedTicket }): Promise<FlowResult | null> => {
    if (expectedTicket) {
      const f = await verify(input);
      if (
        !f ||
        f.data.ticketUnavailable ||
        (f.bound.activeId && f.bound.activeId !== expectedTicket)
      )
        return null;
      return f.data;
    }
    if (!deadline) return lookup(input);
    return (await verify(input, true))?.data ?? null;
  },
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

async function verify(input: FlowInput, eta = false) {
  const raw = env.FLOWPALLET_SAV;
  const result = raw ? await verifiedFlow(raw, input).catch(() => null) : null;
  if (result && eta) {
    const value = await result.bound.expected().catch(() => undefined);
    if (value) result.data.parcels[0].expected = value;
  }
  return result;
}
export const dispatch = internalAction({
  args: { id: v.id("automaticReplies") },
  returns: v.boolean(),
  handler: async (ctx, { id }): Promise<boolean> => {
    const step = await ctx.runQuery(internal.automaticReplies.dueIncident, { id });
    if (!step) return true;
    const verified = await verify(step.input, step.deadline);
    const ok =
      verified && (!step.deadline || (await freshOrder(ctx, id, step.input).catch(() => false)));
    const before =
      verified && step.urgent?.conditional
        ? await verified.bound.conditionalState(step.urgent).catch(() => null)
        : null;
    const claim: { open?: Id<"supplierCases"> } | null = await ctx.runMutation(
      internal.automaticReplies.reserveIncident,
      {
        id,
        before: before ?? undefined,
        flow: ok ? verified.data : null,
        activeId: verified?.bound.activeId ?? null,
      },
    );
    if (!claim || !verified) return false;
    if (!claim.open) return true;
    let ticketId: string | null = null;
    if (step.reason) {
      try {
        ticketId = await verified.bound.perform({
          type: "open",
          reason: step.reason,
          urgent: step.urgent,
          before: before ?? undefined,
        });
      } catch {
        // Reconcile an ambiguous POST by reading the thread. Never repeat the POST.
        const recheck = await verify(step.input);
        if (
          recheck?.bound.activeId &&
          (await recheck.bound.hasOnlyInitial(step.reason, false, step.urgent).catch(() => false))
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
    urgent: v.optional(urgentInquiry),
    before: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { caseId, input, ticketId, reason, fingerprint, reminded, change, replyId, urgent, before },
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
    let holding = false;
    const result = async (): Promise<
      "unavailable" | "closed" | "changed" | "answered" | "quiet" | "impossible"
    > => {
      if (!verified || verified.data.ticketUnavailable) return "unavailable";
      if (verified.bound.activeId !== ticketId) return "closed";
      if (urgent) {
        if (
          !replyId ||
          urgent.cutoff <= Date.now() ||
          flowFingerprint(verified.data) !== fingerprint ||
          !verified.data.ticket ||
          !/^(pending|in ?process)$/i.test(verified.data.ticket.status)
        )
          return "changed";
        if (
          urgent.conditional &&
          before &&
          (reason === 7 || reason === 8) &&
          (await verified.bound.impossible(reason, urgent, reminded, before))
        ) {
          return (await freshOrder(ctx, replyId, input, false, true)) ? "impossible" : "changed";
        }
      }
      if (
        !change &&
        !urgent &&
        !reminded &&
        (reason === 3 || reason === 7 || reason === 8) &&
        !verified.data.trackingUnavailable &&
        !verified.data.parcels.some((p) => p.degraded) &&
        flowFingerprint(verified.data) === fingerprint &&
        (await verified.bound.pendingUpdate(reason))
      ) {
        holding = true;
        return "quiet";
      }
      if (
        verified.data.ticket?.unread ||
        !(change
          ? await verified.bound.quietChange(change, reminded)
          : reason === 9 || reason === 10 || reason === 11
            ? false
            : await verified.bound.hasOnlyInitial(reason, reminded, urgent))
      )
        return "answered";
      if (verified.data.trackingUnavailable || verified.data.parcels.some((p) => p.degraded))
        return "unavailable";
      if ((change || urgent) && !reminded && replyId && !(await freshOrder(ctx, replyId, input)))
        return "changed";
      return flowFingerprint(verified.data) !== fingerprint ? "changed" : "quiet";
    };
    const status = await result().catch(() => "unavailable" as const);
    const proceed = await ctx.runMutation(internal.supplierInquiries.checked, {
      caseId,
      result: holding ? "holding" : status,
      ticketId,
    });
    if (status === "answered" && !holding)
      await ctx.scheduler.runAfter(1000, internal.flowpallet.customerUpdate, {
        source: caseId,
        automatic: true,
      });
    if (proceed && verified) {
      if (status === "impossible") {
        const ok = !!(
          urgent?.conditional &&
          before &&
          replyId &&
          (reason === 7 || reason === 8) &&
          (await freshOrder(ctx, replyId, input, false, true).catch(() => false)) &&
          (await verified.bound.cancelVerified(reason, urgent, reminded, before).catch(() => false))
        );
        await ctx.runMutation(internal.supplierInquiries.cancellationRequested, { caseId, ok });
        return null;
      }
      const ok = change
        ? await verified.bound.remindChange(change, ticketId).catch(() => false)
        : reason === 9 || reason === 10 || reason === 11
          ? false
          : await verified.bound
              .perform({ type: "remind", ticketId, reason, urgent, before, pending: holding })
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
  checkThread = false,
) {
  const facts = await ctx.runQuery(internal.automaticReplies.changeSource, { id, refunded });
  if (!facts) return false;
  if (checkThread) {
    if (!facts.gmail?.threadId || !facts.payload) return false;
    const gmail = await ctx.runQuery(internal.gmailConnections.credentials, { id: facts.gmail.id });
    if (
      !gmail ||
      gmail.mailbox !== facts.payload.from ||
      !(await currentThread(await gmailAccess(gmail), facts.gmail, facts.payload))
    )
      return false;
  }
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

import { catalogCheck } from "./lib/flowReader";
export const productStatus = internalAction({
  args: {
    shopId: v.id("shops"),
    domain: v.string(),
    title: v.string(),
    product: v.string(),
    variants: v.array(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      matched: v.boolean(),
      connected: v.array(v.string()),
      blocked: v.array(v.string()),
    }),
  ),
  handler: async (_ctx, args) => {
    try {
      return env.FLOWPALLET_SAV ? await catalogCheck(env.FLOWPALLET_SAV, args) : null;
    } catch {
      return null;
    }
  },
});

// Accessible only from the deployment operator console. Preview before posting,
// and discard the approval if the provider state has changed.
const questionResult = v.union(
  v.null(),
  v.object({
    key: v.string(),
    ticket: v.optional(v.string()),
    address: v.optional(
      v.object({
        country: v.string(),
        city: v.string(),
        postcode: v.string(),
        address1: v.string(),
        address2: v.optional(v.union(v.string(), v.null())),
      }),
    ),
    stage: v.string(),
    existing: v.union(v.string(), v.null()),
    messages: v.array(v.object({ date: v.string(), text: v.string() })),
    watching: v.optional(v.boolean()),
  }),
);
export const reviewedQuestion = internalAction({
  args: {
    input: flowInput,
    reason: v.union(v.literal(8), v.literal(9), v.literal(10)),
    urgentOnce: v.optional(v.boolean()),
    text: v.string(),
    claim: v.optional(v.boolean()),
    verifiedPhone: v.optional(v.boolean()),
    receiptId: v.optional(v.id("emailReceipts")),
    confirm: v.optional(v.string()),
  },
  returns: questionResult,
  handler: async (
    ctx,
    { input, reason, text, confirm, claim, receiptId, verifiedPhone, urgentOnce },
  ): Promise<Infer<typeof questionResult>> => {
    const live = await verify(input);
    if (!live || live.data.ticketUnavailable) return null;
    const result = await live.bound.reviewedQuestion(reason, text, confirm);
    const watching: boolean | undefined = result.ticket
      ? !!(await ctx.runMutation(internal.flowWatch.enroll, {
          input,
          ticket: result.ticket,
          started: Date.now(),
          stage: live.data.stage,
          claim: claim ?? false,
          urgentOnce,
          verifiedPhone,
          receiptId,
          anchor: questionHash(text),
        }))
      : undefined;
    return {
      ...result,
      watching,
      stage: live.data.stage,
      existing: live.bound.activeId,
      messages: live.data.ticket?.messages ?? [],
    };
  },
});

// A house number can only be appended to an otherwise exact, verified
// address on an existing case. The provider must still approve the card.
export const reviewHouseNumber = internalAction({
  args: {
    id: v.id("shopifyOrders"),
    receiptId: v.id("emailReceipts"),
    input: flowInput,
    ticket: v.string(),
    street: v.string(),
    house: v.string(),
    confirm: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { id, receiptId, input, ticket, street, house, confirm },
  ): Promise<{ state: string; key?: string; cardFields?: string[] }> => {
    const source = await ctx.runQuery(internal.refundChecks.snapshot, { id, receiptId });
    const o = source?.order;
    if (
      !o ||
      !o.email ||
      source.customer !== o.email.toLowerCase() ||
      o.shopId !== input.shopId ||
      o.name !== input.name ||
      o.gid !== input.gid ||
      o.cancelled ||
      o.fulfillmentStatus !== "UNFULFILLED" ||
      o.financialStatus !== "PAID" ||
      o.destination?.country !== "DE" ||
      !o.recipientName
    )
      return { state: "order_changed" };
    const live = await verify(input);
    if (!live || live.data.ticketUnavailable) return { state: "unavailable" };
    return live.bound.houseNumber(
      {
        ticket,
        street,
        house,
        name: o.recipientName,
        city: o.destination.city,
        zip: o.destination.zip,
      },
      confirm,
    );
  },
});

// Backfill a reviewed ticket without posting anything. Only an exact match
// against the most recent messages on the bound provider order is eligible.
export const adoptQuestion = internalAction({
  args: {
    input: flowInput,
    ticket: v.string(),
    text: v.string(),
    reviewedAnswer: v.optional(v.string()),
    started: v.number(),
    claim: v.boolean(),
    receiptId: v.optional(v.id("emailReceipts")),
  },
  returns: v.union(v.id("flowWatches"), v.null()),
  handler: async (ctx, { text, reviewedAnswer, ...a }): Promise<Id<"flowWatches"> | null> => {
    const live = await verify(a.input);
    const anchor = questionHash(text);
    if (
      !live ||
      live.bound.activeId !== a.ticket ||
      !live.data.ticket?.messages.some((m) => questionHash(m.text) === anchor)
    )
      return null;
    // When resuming an existing answered thread, never replay the update
    // the operator already read. Require exact live text and supplier role.
    const answer =
      reviewedAnswer && a.receiptId
        ? await live.bound.latestSupplier(a.ticket, anchor).catch(() => null)
        : null;
    if (reviewedAnswer !== undefined && (!answer || answer.text !== reviewedAnswer)) return null;
    return ctx.runMutation(internal.flowWatch.enroll, {
      reviewedEvent: answer?.hash,
      ...a,
      stage: live.data.stage,
      anchor,
    });
  },
});
export const watchQuestion = internalAction({
  args: {
    id: v.id("flowWatches"),
    lease: v.string(),
    input: flowInput,
    ticket: v.string(),
    anchor: v.string(),
    reminders: v.number(),
    previous: v.optional(v.string()),
    refresh: v.optional(v.boolean()),
    caseActions: v.optional(v.boolean()),
    checkCard: v.optional(v.union(v.literal("phone"), v.literal("hold"))),
  },
  returns: v.null(),
  handler: async (
    ctx,
    { id, lease, input, ticket, anchor, reminders, checkCard, previous, refresh, caseActions },
  ) => {
    const live = await verify(input);
    const read =
      live && live.bound.activeId === ticket
        ? await live.bound
            .watched(ticket, anchor, reminders, undefined, caseActions)
            .catch(() => null)
        : null;
    const state =
      !live || live.data.ticketUnavailable
        ? "offline"
        : live.bound.activeId !== ticket
          ? "closed"
          : !read
            ? "offline"
            : read.pending
              ? "pending"
              : "answered";
    const send = await ctx.runMutation(internal.flowWatch.checked, {
      id,
      lease,
      state,
      hash: read?.hash,
      signal: read?.signal,
      stage: live?.data.stage,
    });
    if (state === "answered" && read && !read.draft && live && checkCard) {
      const kind = await live.bound.pendingCard(ticket, anchor).catch(() => null);
      if (kind && kind === checkCard)
        await ctx.scheduler.runAfter(5000, internal.flowpallet.followExisting, {
          id,
          kind,
          automatic: true,
        });
    }
    if (state === "answered" && read?.draft)
      await ctx.scheduler.runAfter(0, internal.flowpallet.processDraft, {
        id,
        input,
        ticket,
        anchor,
      });
    if (state === "answered" && (previous !== read?.hash || refresh))
      await ctx.scheduler.runAfter(1000, internal.flowpallet.customerUpdate, {
        source: id,
        automatic: true,
      });
    if (send && read && live) {
      const fresh = await verify(input);
      const ok = !!(
        fresh &&
        fresh.data.stage === live.data.stage &&
        fresh.bound.activeId === ticket &&
        (
          await fresh.bound
            .watched(ticket, anchor, reminders, read.hash, caseActions)
            .catch(() => null)
        )?.sent
      );
      await ctx.runMutation(internal.flowWatch.finish, { id, lease, ok });
    }
    return null;
  },
});

// Operator diagnostic for one active thread. Never return credentials,
// customer content, attachment URLs or provider identifiers.
export const watchHealth = internalAction({
  args: { input: flowInput, ticket: v.string(), anchor: v.string(), reminders: v.number() },
  returns: v.string(),
  handler: async (_ctx, { input, ticket, anchor, reminders }): Promise<string> => {
    const live = await verify(input);
    if (!live) return "unavailable";
    if (live.bound.activeId !== ticket) return "changed";
    try {
      const result = await live.bound.watched(ticket, anchor, reminders);
      return result.pending ? "pending" : "review";
    } catch (err) {
      if (err instanceof Error && "issues" in err && Array.isArray(err.issues))
        return err.issues
          .slice(0, 5)
          .map((x) => String(x.path) + " " + String(x.code))
          .join(", ");
      return err instanceof Error ? err.name : "unavailable";
    }
  },
});

import { caseText } from "./lib/incidentModel";
import { reviewSupplier } from "./lib/supplierReview";
import { supplierFact } from "./lib/supplierUpdates";

type NoticeResult = {
  state: string;
  fingerprint?: string;
  text?: string;
  shop?: string;
  to?: string;
  id?: Id<"automaticReplies">;
};
export const customerUpdate = internalAction({
  args: {
    source: v.union(v.id("flowWatches"), v.id("supplierCases")),
    manual: v.optional(v.string()),
    confirm: v.optional(v.string()),
    automatic: v.optional(v.boolean()),
  },
  handler: async (ctx, { source, manual, confirm, automatic }): Promise<NoticeResult> => {
    const s = await ctx.runQuery(internal.flowWatch.supplierSource, { source });
    if (!s) return { state: "source" };
    const live = await verify(s.input);
    if (!live || live.data.ticketUnavailable || live.bound.activeId !== s.ticket)
      return { state: "changed" };
    const anchor =
      "anchor" in s
        ? s.anchor
        : (s.change?.digest ??
          (s.reason === 3 || s.reason === 5 || s.reason === 7 || s.reason === 8
            ? questionHash(caseText(s.reason, s.urgent))
            : ""));
    if (!anchor) return { state: "anchor" };
    const answer = await live.bound.latestSupplier(s.ticket, anchor).catch(() => null);
    if (!answer) return { state: "unverified" };
    if (!manual && !answer.human) return { state: "review" };
    const known = supplierFact(answer.text, live.data);
    const kind =
      manual && !automatic
        ? "reviewed"
        : (known ??
          (s.seen === answer.hash
            ? null
            : await reviewSupplier(answer.history, answer.text, live.data).catch(() => null)));
    if (
      kind &&
      !known &&
      kind !== "reviewed" &&
      (await live.bound.latestSupplier(s.ticket, anchor))?.hash !== answer.hash
    )
      return { state: "changed" };
    if (!kind) return { state: "review" };
    return ctx.runMutation(internal.automaticReplies.supplierUpdate, {
      source,
      ticket: s.ticket,
      event: answer.hash,
      kind,
      number: kind === "moving" || kind === "shipping" ? live.data.parcels[0]?.number : undefined,
      manual,
      mode: automatic ? "auto" : confirm ? "commit" : "preview",
      confirm,
    });
  },
});

import { matchesShipping } from "./lib/flowDraft";

const draftHost = "https://handlefast-flow-drafts.bk201li.workers.dev";
async function draftService(job: object) {
  if (!env.FLOW_DRAFT_ACCESS) return "disabled";
  const res = await fetch(draftHost, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(80000),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + env.FLOW_DRAFT_ACCESS,
    },
    body: JSON.stringify(job),
  });
  if (!res.ok) throw Error("Unavailable");
  return String(((await res.json()) as { state: string }).state);
}
export const draftHealth = internalAction({
  args: {
    scope: v.union(v.literal("personal"), v.literal("company")),
    login: v.optional(v.boolean()),
  },
  returns: v.string(),
  handler: async (_ctx, { scope, login }) => draftService({ check: !login, scope, login }),
});
export const processDraft = internalAction({
  args: { id: v.id("flowWatches"), ticket: v.string(), input: flowInput, anchor: v.string() },
  returns: v.string(),
  handler: async (ctx, { id, ticket, input, anchor }): Promise<string> => {
    let run: Id<"flowDraftRuns"> | null = null;
    try {
      const live = await verify(input);
      if (
        !live ||
        live.data.ticketUnavailable ||
        live.data.trackingUnavailable ||
        live.data.parcels.some((p) => ["D", "Delivered", "Returned", "R"].includes(p.status))
      )
        return "unavailable";
      const plan = await live.bound.draft(ticket, anchor);
      if (!plan) return "review";
      const args = { id, ticket, anchor, card: plan.id, kind: plan.kind };
      const facts = await ctx.runMutation(internal.flowWatch.reserveDraft, {
        ...args,
        commit: false,
      });
      if (!facts) return "blocked";
      if ((await draftService({ check: true, scope: plan.scope })) !== "configured") return "setup";
      const row = await ctx.runQuery(internal.shopifyConnection.credentials, {
        connectionId: facts.connectionId,
      });
      if (
        !row ||
        row.status !== "active" ||
        row.generation !== facts.generation ||
        row.domain !== input.domain ||
        row.shopId !== input.shopId
      )
        return "connection";
      const query = ORDER_QUERY.replace(
        "shippingAddress { name",
        "test phone shippingAddress { address1 address2 country name",
      );
      const { order } = (await shopifyGraphql(row.domain, await accessToken(ctx, row), query, {
        id: input.gid,
      })) as { order: { phone?: string; test?: boolean; shippingAddress: unknown } };
      const o = normalizeOrder(order);
      if (
        o.gid !== input.gid ||
        o.name !== input.name ||
        order.test !== false ||
        o.cancelled ||
        o.financialStatus !== "PAID" ||
        Number(o.refunded) !== 0 ||
        o.detailsTruncated ||
        (plan.kind === "changeAddr"
          ? !plan.address ||
            order.phone !== plan.address.phone ||
            !matchesShipping(plan.address, order.shippingAddress)
          : o.fulfillmentStatus !== "UNFULFILLED")
      )
        return "changed";
      const fresh = await verify(input);
      if (
        !fresh ||
        fresh.data.stage !== live.data.stage ||
        fresh.data.trackingUnavailable ||
        fresh.data.parcels.some((p) => ["D", "Delivered", "Returned", "R"].includes(p.status)) ||
        JSON.stringify(await fresh.bound.draft(ticket, anchor)) !== JSON.stringify(plan)
      )
        return "changed";
      const lock = await ctx.runMutation(internal.flowWatch.reserveDraft, {
        ...args,
        commit: true,
        updated: facts.updated,
      });
      if (!lock?.run) return "blocked";
      run = lock.run;
      const state = await draftService({
        ...plan,
        ticket,
        domain: input.domain,
        name: input.name,
        until: Date.now() + 65000,
      });
      await ctx.runMutation(internal.flowWatch.finishDraft, {
        run,
        submitted: state === "submitted",
      });
      return state === "submitted" ? "submitted" : "review";
    } catch {
      if (run) await ctx.runMutation(internal.flowWatch.finishDraft, { run, submitted: false });
      return "review";
    }
  },
});

import { proof as proofImages } from "./lib/proof";
import { digest as proofHash, nonce as proofKey } from "./lib/claimEvidence";
import { inspect as inspectProof } from "./claimProvider";
const inquiries = {
  link: "Please post the product link, the proposed variant details and your colleague’s response directly in this ticket so we can review them against the original order. Keep the original selection unchanged.",
  compact:
    "As requested, here is the same photo compressed for review. Please confirm it opens and check the item against the ordered variant.",
  proof:
    "Please review the attached product evidence against the exact ordered variant, verify the item as packed and confirm your findings.",
  phone:
    "Please confirm whether the carrier accepted the submitted phone update, whether stock is available and the actual handover date. Do not modify the address.",
  hold: "Please confirm whether the submitted hold is active, whether the exact original variant can be restocked and the earliest dispatch date.",
  stock:
    "Please confirm availability of the original variant and a dispatch date. If unavailable, please provide photos, price, specifications and lead time for the closest alternative for customer review only.",
  return:
    "Please reconcile the return scan with the previous tracking update. Confirm the current location, reason for return, warehouse receipt, any existing new tracking and options for redelivery.",
  address:
    "Please confirm the corrected delivery details are recorded and verify with the local carrier whether a further delivery attempt is scheduled. The customer disputes the reported visit.",
  cancellation:
    "Please confirm why the order is cancelled in your system, whether it physically shipped and whether supplier credit was recorded.",
  mismatch:
    "Please confirm whether the ordered colour and SKU match the actual packed goods and provide packing evidence and the latest physical scan.",
  trace:
    "Please verify the last physical carrier scan, actual handover, local tracking number and confirmed delivery or pickup arrangements.",
  stop: "Please confirm whether interception is still possible and whether the carrier has taken physical possession. Do not intercept or change the order.",
};
export const followExisting = internalAction({
  args: {
    id: v.id("flowWatches"),
    kind: v.union(
      v.literal("link"),
      v.literal("compact"),
      v.literal("proof"),
      v.literal("phone"),
      v.literal("hold"),
      v.literal("stock"),
      v.literal("return"),
      v.literal("address"),
      v.literal("cancellation"),
      v.literal("mismatch"),
      v.literal("trace"),
      v.literal("stop"),
    ),
    reviewedJpeg: v.optional(v.string()),
    automatic: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
  },
  returns: v.object({
    state: v.string(),
    fingerprint: v.optional(v.string()),
    count: v.optional(v.number()),
  }),
  handler: async (
    ctx,
    { id, kind, automatic, confirm, reviewedJpeg },
  ): Promise<{ state: string; fingerprint?: string; count?: number }> => {
    if (
      reviewedJpeg !== undefined &&
      (automatic || kind !== "proof" || !/^[a-f0-9]{64}$/.test(reviewedJpeg))
    )
      return { state: "review" };
    const link = kind === "link";
    const compact = kind === "compact";
    const proof = compact || kind === "proof";
    if (automatic && !proof && !["stock", "return", "phone", "hold"].includes(kind))
      return { state: "review" };
    const s = await ctx.runMutation(internal.flowWatch.followContext, { id, proof, compact, link });
    if (!s || (automatic && proof && !s.current)) return { state: "blocked" };
    const body =
      inquiries[kind] +
      " Information only. No substitution, cancellation, refund, new shipment or extra charge authorized.";
    const live = await verify(s.input);
    if (
      !live ||
      live.bound.activeId !== s.ticket ||
      live.data.stage !== s.stage ||
      !(await live.bound.replyChecked(s.ticket, s.anchor, s.hash, body, [], false, compact))
    )
      return { state: "changed" };
    if (
      automatic &&
      !proof &&
      (kind === "phone" || kind === "hold"
        ? await live.bound.pendingCard(s.ticket, s.anchor)
        : await clarification(live, s.ticket, s.anchor)) !== kind
    )
      return { state: "review" };
    if (link) {
      const answer = await live.bound.latestSupplier(s.ticket, s.anchor);
      if (!answer?.human || !/confirm the product details.{0,50}link/i.test(answer.text))
        return { state: "review" };
    }
    let images: Awaited<ReturnType<typeof proofImages>> = [];
    if (proof) {
      const answer = await live.bound.latestSupplier(s.ticket, s.anchor);
      if (
        !answer ||
        (compact && automatic && !answer.human) ||
        (compact
          ? !/photo was too large to open.{0,30}compress and resend/i.test(answer.text)
          : !/(?:provide|send|share|attach|upload).{0,55}(?:photo|picture|image)/i.test(
              answer.text,
            )) ||
        !s.raw ||
        live.data.stage !== "Shipped" ||
        live.data.parcels.length !== 1 ||
        !["D", "Delivered"].includes(live.data.parcels[0].status)
      )
        return { state: "request" };
      const check = await inspectProof(ctx, s.order, s.input.shopId);
      if (
        check.items.length !== 1 ||
        check.items[0].tracking !== live.data.parcels[0].number ||
        check.flow?.bound.activeId !== s.ticket
      )
        return { state: "shipment" };
      if (compact) {
        const original = s.original && (await ctx.storage.get(s.original));
        if (
          !original ||
          original.type !== "image/jpeg" ||
          original.size < 1000000 ||
          original.size > 7000000
        )
          return { state: "review" };
        images = [
          {
            image: compactJpeg(await original.arrayBuffer()),
            type: "image/jpeg",
            extension: "jpg",
          },
        ];
      } else
        images = await proofImages(await ctx.storage.get(s.raw), s.item, s.count, reviewedJpeg);
      if (!images.length) {
        if (automatic) await ctx.runMutation(internal.flowWatch.privateProof, { id, hash: s.hash });
        return { state: "no_safe_photo" };
      }
    }
    const fingerprint = proofHash(
      JSON.stringify([s.version, body, images.map((i) => proofHash(i.image))]),
    );
    if (!automatic && confirm !== fingerprint)
      return { state: confirm ? "changed" : "preview", fingerprint, count: images.length };
    const keys = images.map(() => proofKey(32));
    const photos: { storageId: Id<"_storage">; hash: string }[] = [];
    let reserved = false,
      ok = false;
    try {
      for (const [i, p] of images.entries())
        photos.push({
          storageId: await ctx.storage.store(new Blob([new Uint8Array(p.image)], { type: p.type })),
          hash: proofHash(keys[i]),
        });
      const fresh = await verify(s.input);
      if (
        !fresh ||
        fresh.bound.activeId !== s.ticket ||
        fresh.data.stage !== s.stage ||
        (proof && JSON.stringify(fresh.data.parcels) !== JSON.stringify(live.data.parcels))
      )
        return { state: "changed" };
      reserved = !!(await ctx.runMutation(internal.flowWatch.followContext, {
        id,
        proof,
        link,
        expected: s.version,
        compact,
        photos,
      }));
      if (!reserved) return { state: "busy" };
      ok = await fresh.bound.replyChecked(
        s.ticket,
        s.anchor,
        s.hash,
        body,
        keys.map(
          (k, i) =>
            globalThis.process.env.CONVEX_SITE_URL +
            "/claim-photo/" +
            k +
            "." +
            images[i].extension,
        ),
        true,
        compact,
      );
      return { state: ok ? "sent" : "review", count: images.length };
    } finally {
      if (!reserved) for (const p of photos) await ctx.storage.delete(p.storageId);
      else await ctx.runMutation(internal.flowWatch.followDone, { id, proof, ok });
    }
  },
});
async function clarification(
  live: NonNullable<Awaited<ReturnType<typeof verify>>>,
  ticket: string,
  anchor: string,
) {
  const answer = await live.bound.latestSupplier(ticket, anchor);
  if (!answer?.human || live.data.ticketUnavailable || live.data.trackingUnavailable) return null;
  const fact = supplierFact(answer.text, live.data);
  if (
    fact === "stock" &&
    ["Processing", "Sourcing"].includes(live.data.stage) &&
    !answer.history.some((t) =>
      /^1 .*(alternative|different color|instead|substitute|other colo|refund request)/i.test(t),
    )
  )
    return "stock" as const;
  if (
    fact === "returned" &&
    !answer.history.some((t) => /^1 .*(return|new tracking|redelivery)/i.test(t))
  )
    return "return" as const;
  return null;
}
export const checkClarification = internalAction({
  args: { id: v.id("flowWatches"), input: flowInput, ticket: v.string(), anchor: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, input, ticket, anchor }) => {
    const live = await verify(input);
    if (!live || live.bound.activeId !== ticket) return null;
    const kind = await clarification(live, ticket, anchor);
    if (kind)
      await ctx.scheduler.runAfter(0, internal.flowpallet.followExisting, {
        id,
        kind,
        automatic: true,
      });
    return null;
  },
});
import { compactJpeg } from "./lib/compactJpeg";

// A feasibility question never submits an address or requests a redirection.
export const addressOptions = internalAction({
  args: { id: v.id("emailReceipts"), reply: v.id("automaticReplies") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const s = await ctx.runQuery(internal.automaticReplies.pendingSource, args);
    if (!s || s.step !== "feasibility") return null;
    const { number, status } = s;
    const update = (stage: "reserve" | "sent" | "failed"): Promise<boolean> =>
      ctx.runMutation(internal.automaticReplies.addressCheck, { ...args, stage, number, status });
    const text =
      "Information only. Is a delivery address correction still possible? Please confirm the local carrier, the applicable procedure and any deadline. Do not change the address, redirect, hold or cancel the parcel. No charges or replacement authorized.";
    try {
      const f = await verify(s.input),
        p = f?.data.parcels[0];
      if (
        !f ||
        f.bound.activeId ||
        f.data.ticketUnavailable ||
        f.data.trackingUnavailable ||
        f.data.stage !== "Shipped" ||
        f.data.parcels.length !== 1 ||
        !p ||
        p.degraded ||
        p.number !== number ||
        !(p.status === status || (p.status === "T" && status === "InTransit"))
      )
        throw Error("changed");
      const preview = await f.bound.reviewedQuestion(9, text);
      if (!preview.key || !(await update("reserve"))) return null;
      const refreshed = await verify(s.input);
      if (
        !refreshed ||
        refreshed.bound.activeId ||
        refreshed.data.stage !== f.data.stage ||
        refreshed.data.ticketUnavailable ||
        refreshed.data.trackingUnavailable ||
        refreshed.data.parcels.length !== 1 ||
        refreshed.data.parcels[0].number !== number ||
        refreshed.data.parcels[0].status !== p.status
      )
        throw Error("stale");
      const started = Date.now();
      const result = await refreshed.bound.reviewedQuestion(9, text, preview.key);
      if (
        !result.ticket ||
        !(await ctx.runMutation(internal.flowWatch.enroll, {
          input: s.input,
          ticket: result.ticket,
          started,
          stage: f.data.stage,
          claim: false,
          urgentOnce: true,
          receiptId: args.id,
          anchor: questionHash(text),
        }))
      )
        throw Error("unconfirmed");
      await update("sent");
    } catch {
      await update("failed");
    }
    return null;
  },
});
