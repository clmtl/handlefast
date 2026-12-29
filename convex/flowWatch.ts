import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { flagInquiry } from "./automaticReplies";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { emailOrderReferences, orderName } from "./lib/commerceModel";
import { type FlowInput, flowInput } from "./lib/flowLogistics";
import { requiresSavApproval } from "./lib/savGate";
import { shopifyContactAddress } from "./lib/shopifyContact";
import { recordTicketActivity, systemActor } from "./lib/ticketActivity";

import { caseReminder, reminderAt } from "./lib/supplierMemory";
const hour = 3600000;
type Watch = Doc<"flowWatches">;
export function dueTime(
  x: Pick<Watch, "paused" | "started" | "reminders"> &
    Partial<Pick<Watch, "lastReminder" | "stage" | "verifiedPhone">>,
) {
  if (x.paused) return null;
  return reminderAt(
    x.started,
    x.reminders,
    !!x.verifiedPhone || ["Sourcing", "Processing"].includes(x.stage ?? ""),
    x.lastReminder,
  );
}
async function source(ctx: MutationCtx, i: FlowInput) {
  const o = await ctx.db
    .query("shopifyOrders")
    .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", i.shopId).eq("gid", i.gid))
    .unique();
  if (!o || o.name !== i.name) return null;
  const shop = await ctx.db.get(o.shopId),
    conn = await ctx.db.get(o.connectionId);
  if (
    !shop ||
    shop.status === "disabled" ||
    shop.organizationId !== o.organizationId ||
    conn?.status !== "active" ||
    conn.shopId !== o.shopId ||
    conn.domain !== i.domain ||
    conn.generation !== o.generation
  )
    return null;
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", i.shopId))
    .unique();
  return {
    o,
    cases: !!settings?.caseActionsAt,
    policy: effectiveReplyPolicy(settings),
    healthy: !conn.error && !!conn.syncedAt && Date.now() - conn.syncedAt < 3600000,
  };
}
async function linked(
  ctx: MutationCtx,
  receiptId: Id<"emailReceipts">,
  o: Doc<"shopifyOrders">,
  phone = false,
) {
  const r = await ctx.db.get(receiptId);
  if (
    !r?.ticketVisible ||
    r.shopId !== o.shopId ||
    r.organizationId !== o.organizationId ||
    r.expiresAt <= Date.now() ||
    r.triage?.bucket !== "sav" ||
    r.status !== "processed"
  )
    return null;
  const m = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (
    !m?.conversationId ||
    m.shopId !== o.shopId ||
    m.direction !== "inbound" ||
    (await ctx.db.get(m.conversationId))?.ticketReceiptId !== receiptId
  )
    return null;
  const link = await ctx.db
    .query("orderLinks")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (
    link
      ? link.orderId !== o._id
      : phone && !o.email
        ? !emailOrderReferences(m).includes(orderName(o.name))
        : !o.email ||
          (shopifyContactAddress(m) ?? m.from.address.toLowerCase()) !== o.email.toLowerCase()
  )
    return null;
  return r;
}
export const enroll = internalMutation({
  args: {
    verifiedPhone: v.optional(v.boolean()),
    urgentOnce: v.optional(v.boolean()),
    reviewedEvent: v.optional(v.string()),
    input: flowInput,
    ticket: v.string(),
    anchor: v.string(),
    stage: v.string(),
    started: v.number(),
    claim: v.boolean(),
    receiptId: v.optional(v.id("emailReceipts")),
  },
  returns: v.union(v.id("flowWatches"), v.null()),
  handler: async (ctx, a) => {
    const s = await source(ctx, a.input);
    if (
      !s ||
      !/^\d+$/.test(a.ticket) ||
      !/^[a-f0-9]{64}$/.test(a.anchor) ||
      a.started > Date.now() + 60000 ||
      a.started < 0
    )
      return null;
    if (a.receiptId && !(await linked(ctx, a.receiptId, s.o, a.verifiedPhone))) return null;
    const prev = await ctx.db
      .query("flowWatches")
      .withIndex("by_ticket", (q) => q.eq("ticket", a.ticket))
      .unique();
    if (
      prev &&
      prev.orderId === s.o._id &&
      prev.anchor === a.anchor &&
      prev.failures &&
      !prev.reserved &&
      !prev.lease &&
      prev.nextCheck
    ) {
      await ctx.db.patch(prev._id, { nextCheck: Date.now() });
      await ctx.scheduler.runAfter(0, internal.flowWatch.scan, {});
    }
    // A reply sent before the operator initiated the supplier request is
    // not a later takeover. Never reset an attempted or uncertain write.
    if (
      prev &&
      prev.orderId === s.o._id &&
      prev.anchor === a.anchor &&
      prev.started === a.started &&
      prev.receiptId &&
      prev.receiptId === a.receiptId &&
      prev.paused &&
      prev.note === "Surveillance Flowpallet en lecture seule." &&
      !prev.reminders &&
      !prev.reserved &&
      !prev.lastEvent &&
      prev.revision === s.policy.revision
    ) {
      const h = (await ctx.db.get(prev.receiptId))?.humanReview;
      if (
        h?.updatedBy &&
        h.updatedAt < prev.started &&
        h.status === "waiting_customer" &&
        prev.checked &&
        prev.checked - prev.started < 6 * hour
      ) {
        await ctx.db.patch(prev._id, { paused: false, nextCheck: Date.now(), lease: undefined });
        await ctx.scheduler.runAfter(0, internal.flowWatch.scan, {});
      }
    }
    if (prev && (prev.orderId !== s.o._id || prev.anchor === a.anchor || a.started <= prev.started))
      return prev.orderId === s.o._id && prev.anchor === a.anchor ? prev._id : null;
    const { reviewedEvent, ...details } = a;
    const values = {
      supplierSeen: reviewedEvent ?? "pending",
      ...details,
      receiptId: a.receiptId ?? prev?.receiptId,
      orderId: s.o._id,
      revision: s.policy.revision,
      paused: !!reviewedEvent,
      reminders: 0,
      failures: 0,
      nextCheck: Date.now(),
      note: "Suivi Flowpallet activé sur le serveur.",
    };
    if (prev) {
      if (prev.reserved) return null;
      await ctx.db.replace(prev._id, values);
    }
    const id = prev ? prev._id : await ctx.db.insert("flowWatches", values);
    await ctx.scheduler.runAfter(0, internal.flowWatch.scan, {});
    return id;
  },
});
export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const list = await ctx.db
      .query("flowWatches")
      .withIndex("by_nextCheck", (q) => q.gt("nextCheck", 0).lte("nextCheck", now))
      .take(12);
    for (const w of list) {
      // A crash after a reserved write is ambiguous. Never replay that write.
      const lease = crypto.randomUUID();
      await ctx.db.patch(w._id, {
        lease,
        nextCheck: now + 5 * 60000,
        ...(w.reserved
          ? {
              reserved: undefined,
              uncertain: true,
              paused: true,
              note: "Relance à vérifier dans Flowpallet. Aucun nouvel envoi.",
            }
          : {}),
      });
      await ctx.scheduler.runAfter(list.indexOf(w) * 8500, internal.flowpallet.watchQuestion, {
        id: w._id,
        lease,
        input: w.input,
        ticket: w.ticket,
        anchor: w.anchor,
        reminders: w.reminders,
        previous: w.observed,
        caseActions: Boolean(
          (
            await ctx.db
              .query("shopSettings")
              .withIndex("by_shopId", (q) => q.eq("shopId", w.input.shopId))
              .unique()
          )?.caseActionsAt,
        ),
        refresh: !w.failures && !!w.receiptId && (!w.lastReview || now - w.lastReview > 1800000),
        checkCard:
          !w.followup &&
          !w.uncertain &&
          !w.claim &&
          now - w.started >= 6 * hour &&
          now - w.started < 72 * hour &&
          (w.verifiedPhone || ["Sourcing", "Processing"].includes(w.stage))
            ? w.verifiedPhone
              ? "phone"
              : "hold"
            : undefined,
      });
    }
    return null;
  },
});
const key = { id: v.id("flowWatches"), lease: v.string() };
export const checked = internalMutation({
  args: {
    ...key,
    state: v.union(
      v.literal("offline"),
      v.literal("closed"),
      v.literal("pending"),
      v.literal("answered"),
    ),
    stage: v.optional(v.string()),
    hash: v.optional(v.string()),
    signal: v.optional(
      v.object({
        excerpt: v.string(),
        human: v.boolean(),
        at: v.optional(v.number()),
        decision: v.optional(v.string()),
      }),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, lease, state, stage, hash, signal }) => {
    const w = await ctx.db.get(id),
      now = Date.now();
    if (!w || w.lease !== lease || w.reserved || !w.nextCheck || w.nextCheck < now) return false;
    const s = await source(ctx, w.input);
    if (!s || s.o._id !== w.orderId || state === "offline" || !s.healthy) {
      await ctx.db.patch(id, {
        lease: undefined,
        checked: now,
        failures: w.failures + 1,
        nextCheck: now + Math.min(hour, 120000 * 2 ** Math.min(w.failures, 5)),
        note: "Contrôle indisponible. Nouvelle vérification programmée, sans relance.",
      });
      return false;
    }
    const r = w.receiptId ? await linked(ctx, w.receiptId, s.o, w.verifiedPhone) : null;
    const h = r?.humanReview;
    const takeover =
      !!w.receiptId &&
      (!h ||
        h.status === "resolved" ||
        (!!h.updatedBy && h.updatedAt >= w.started) ||
        !!h.job ||
        h.editedDraft !== undefined);
    const normal = await ctx.db
      .query("supplierCases")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", s.o.shopId).eq("gid", s.o.gid))
      .first();
    const claims = await ctx.db
      .query("productClaims")
      .withIndex("by_orderId", (q) => q.eq("orderId", s.o._id))
      .take(10);
    const managed =
      !!(normal && (normal.nextCheck || normal.ticketId === w.ticket)) ||
      claims.length === 10 ||
      claims.some((x) => x.ticketId === w.ticket || !!x.nextCheck);
    const closed = state === "closed",
      event = closed || state === "answered" || stage !== w.stage;
    const usefulAt = Math.max(
      w.started,
      w.usefulAt ?? 0,
      w.followup === "sent" ? (w.followupAt ?? 0) : 0,
      w.evidence === "sent" ? (w.evidenceAt ?? 0) : 0,
      signal?.at && signal.at <= now ? signal.at : 0,
    );
    const expired = now - (s.cases ? w.started : usefulAt) >= 72 * hour;
    const decision = closed ? undefined : signal?.decision;
    const escalated = expired ? w.escalated : undefined;
    const escalation =
      expired &&
      !escalated &&
      !closed &&
      !s.o.cancelled &&
      s.o.financialStatus === "PAID" &&
      !managed &&
      h?.status !== "resolved";
    // Resume only after two reads agree on a still unanswered ticket.
    const resume =
      s.cases &&
      state === "pending" &&
      !signal?.human &&
      !decision &&
      !w.decision &&
      !w.escalated &&
      !w.supplierHuman &&
      !w.followup &&
      !w.evidence &&
      !w.claim &&
      !w.failures &&
      !!hash &&
      w.observed === hash &&
      !!stage &&
      stage === w.stage &&
      !!r &&
      !r.relatedRequest &&
      s.o.financialStatus === "PAID" &&
      !Number(s.o.refunded) &&
      !h?.draftUpdatedBy;
    const shipments =
      s.cases && stage === "Shipped" && !w.claim && state === "pending"
        ? await ctx.db
            .query("orderShipments")
            .withIndex("by_orderId", (q) => q.eq("orderId", s.o._id))
            .take(20)
        : [];
    const paused =
      shipments.length === 20 ||
      shipments.some((p) => p.active && p.status === "Delivered") ||
      (w.paused && !resume) ||
      w.uncertain === true ||
      stage === "Cancel" ||
      expired ||
      event ||
      takeover ||
      managed ||
      s.o.cancelled ||
      s.o.financialStatus === "REFUNDED" ||
      !s.policy.enabled ||
      s.policy.revision !== w.revision ||
      requiresSavApproval();
    const due = s.cases ? caseReminder({ ...w, paused }, now) : dueTime({ ...w, paused });
    const reserve = !!(due && now >= due && state === "pending" && hash && stage !== "Cancel");
    const note =
      !closed && (escalation || escalated)
        ? "72 h écoulées. Vérifier la réponse et la prochaine action."
        : closed
          ? "Dossier Flowpallet clôturé ou remplacé."
          : event
            ? "Nouveau message ou changement dans Flowpallet. Relances suspendues."
            : paused
              ? "Surveillance Flowpallet en lecture seule."
              : reserve
                ? "Relance Flowpallet en cours."
                : w.reminders
                  ? "Relance envoyée. Suivi Flowpallet actif."
                  : "En attente du fournisseur. Suivi Flowpallet actif.";
    const notify =
      !takeover &&
      !managed &&
      r &&
      h &&
      ((event && (hash !== w.observed || !w.paused)) ||
        closed ||
        (!paused && now - w.started >= 24 * hour && !w.lastEvent));
    await ctx.db.patch(id, {
      escalated: escalation ? now : escalated,
      usefulAt,
      decision,
      supplierExcerpt: signal?.excerpt,
      supplierHuman: signal?.human,
      lease: reserve ? lease : undefined,
      reserved: reserve ? now : undefined,
      checked: now,
      failures: 0,
      observed: hash,
      ...(s.cases && stage && stage !== "Cancel" && !closed ? { stage } : {}),
      lastReview:
        state === "answered" &&
        (!w.lastReview || hash !== w.observed || now - w.lastReview > 1800000)
          ? now
          : w.lastReview,
      paused,
      note,
      lastEvent: notify ? now : w.lastEvent,
      nextCheck: closed
        ? undefined
        : reserve
          ? now + 5 * 60000
          : Math.min(
              now +
                (w.receiptId && now - w.started < 14 * 24 * hour ? 180000 : paused ? hour : 600000),
              due ?? Infinity,
            ),
    });
    if (
      !closed &&
      !reserve &&
      !managed &&
      !takeover &&
      !w.uncertain &&
      state === "answered" &&
      hash &&
      s.policy.enabled &&
      s.policy.revision === w.revision &&
      !requiresSavApproval() &&
      !expired
    ) {
      if (
        (!w.evidence || w.evidence === "sent") &&
        r?.classification?.category === "product_issue" &&
        hash !== w.observed
      )
        await ctx.scheduler.runAfter(5000, internal.flowpallet.followExisting, {
          id,
          kind: w.evidence === "sent" ? "compact" : "proof",
          automatic: true,
        });
      if (!w.followup && hash !== w.observed && !w.claim && s.o.items.length === 1)
        await ctx.scheduler.runAfter(10000, internal.flowpallet.checkClarification, {
          id,
          input: w.input,
          anchor: w.anchor,
          ticket: w.ticket,
        });
    }
    // Undo only the automatic Flowpallet flag. Never archive new customer input or a manual handover.
    if (
      !closed &&
      !takeover &&
      !managed &&
      !expired &&
      !decision &&
      !w.uncertain &&
      stage !== "Cancel" &&
      r?.ticketVisible &&
      r.shopId === s.o.shopId &&
      h?.status === "open" &&
      h.requiresTeamAction &&
      !h.updatedBy &&
      !h.draftUpdatedBy &&
      h.reason === "sensitive_request" &&
      !["refund", "cancellation"].includes(r.classification?.category ?? "")
    ) {
      const sent = await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
        .order("desc")
        .first();
      const m = sent?.conversationId && (await ctx.db.get(sent.conversationId));
      if (
        sent?.status === "sent" &&
        sent.sendProvider === "gmail" &&
        sent.providerId &&
        sent.sentAt &&
        sent.sentAt > r.receivedAt &&
        sent.ticketStatusAfterReply === "waiting_customer" &&
        m?.ticketReceiptId === r._id &&
        sent.shopId === r.shopId &&
        w.lastEvent &&
        h.updatedAt <= w.lastEvent + 5000
      ) {
        await ctx.db.patch(r._id, {
          humanReview: {
            ...h,
            status: "waiting_customer",
            requiresTeamAction: undefined,
            updatedAt: now,
          },
        });
        await recordTicketActivity(
          ctx,
          r,
          "status_changed",
          systemActor,
          "Réponse Gmail vérifiée. Suivi en attente du fournisseur.",
        );
      }
    }
    if (escalation && r) {
      await recordTicketActivity(ctx, r, "status_changed", systemActor, note);
      if (s.cases && !takeover && !h?.updatedBy && !h?.draftUpdatedBy && !h?.requiresTeamAction)
        await flagInquiry(
          ctx,
          r,
          note,
          "Vérifier le dernier échange Flowpallet. Décider de la suite avant toute autre relance.",
        );
    }
    if (notify && r) {
      const summary = event ? note : "Aucune réponse définitive du fournisseur après 24 h.";
      await recordTicketActivity(ctx, r, "status_changed", systemActor, summary);
      if (h?.status === "waiting_customer" && (closed || stage === "Cancel" || decision))
        await flagInquiry(ctx, r, decision ?? summary);
      if (event && (s.cases || r.classification?.category === "delivery_issue"))
        await ctx.scheduler.runAfter(0, internal.reassessment.evaluate, {
          id: r._id,
          commit: true,
        });
    }
    return reserve;
  },
});
export const finish = internalMutation({
  args: { ...key, ok: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, lease, ok }) => {
    const w = await ctx.db.get(id);
    if (!w?.reserved || w.lease !== lease) return null;
    await ctx.db.patch(id, {
      lease: undefined,
      reserved: undefined,
      reminders: w.reminders + (ok ? 1 : 0),
      paused: !ok,
      uncertain: !ok,
      lastReminder: Date.now(),
      checked: Date.now(),
      nextCheck: Date.now() + 600000,
      note: ok
        ? "Relance confirmée dans le ticket Flowpallet."
        : "Envoi incertain. Vérifier le fil avant toute autre action.",
    });
    return null;
  },
});

import { internalQuery } from "./_generated/server";
export const supplierSource = internalQuery({
  args: { source: v.union(v.id("flowWatches"), v.id("supplierCases")) },
  handler: async (ctx, { source }) => {
    const w = await ctx.db.get(source);
    if (!w) return null;
    if ("anchor" in w)
      return { input: w.input, ticket: w.ticket, seen: w.supplierSeen, anchor: w.anchor };
    if (!w.ticketId) return null;
    return {
      input: w.input,
      ticket: w.ticketId,
      seen: w.supplierSeen,
      reason: w.reason,
      change: w.change,
      urgent: w.urgent,
    };
  },
});

// An operator binds a previously verified phone-only order to its already
// answered thread. Never infer ownership from a name or an email alone.
export const bindPhone = internalMutation({
  args: {
    id: v.id("flowWatches"),
    receiptId: v.id("emailReceipts"),
    replyId: v.id("automaticReplies"),
    ticket: v.string(),
  },
  handler: async (ctx, args) => {
    const w = await ctx.db.get(args.id),
      a = await ctx.db.get(args.replyId);
    if (
      !w ||
      w.receiptId ||
      w.ticket !== args.ticket ||
      a?.receiptId !== args.receiptId ||
      a.shopId !== w.input.shopId ||
      a.sendProvider !== "gmail" ||
      a.status !== "sent" ||
      !a.providerId ||
      a.plan?.intent !== "reviewed_followup"
    )
      return false;
    const s = await source(ctx, w.input);
    if (!s || s.o.email || s.o._id !== w.orderId || !(await linked(ctx, args.receiptId, s.o, true)))
      return false;
    await ctx.db.patch(w._id, {
      receiptId: args.receiptId,
      verifiedPhone: true,
      supplierSeen: "pending",
      nextCheck: Date.now(),
    });
    return true;
  },
});

import { trackingUpdateShop } from "./lib/storefrontTrackingShops";

const draftArgs = {
  id: v.id("flowWatches"),
  ticket: v.string(),
  anchor: v.string(),
  card: v.string(),
  kind: v.union(v.literal("changeAddr"), v.literal("onHold")),
};
export const reserveDraft = internalMutation({
  args: { ...draftArgs, commit: v.boolean(), updated: v.optional(v.number()) },
  returns: v.union(
    v.null(),
    v.object({
      connectionId: v.id("shopifyConnections"),
      updated: v.number(),
      generation: v.string(),
      run: v.union(v.id("flowDraftRuns"), v.null()),
    }),
  ),
  handler: async (ctx, { id, ticket, anchor, card, kind, commit, updated }) => {
    const w = await ctx.db.get(id);
    if (
      !w ||
      !w.nextCheck ||
      w.ticket !== ticket ||
      w.anchor !== anchor ||
      w.reserved ||
      w.claim ||
      requiresSavApproval() ||
      !trackingUpdateShop(w.input.domain) ||
      Date.now() - w.started > 48 * 3600000 ||
      (kind === "changeAddr" && (!w.verifiedPhone || !w.receiptId)) ||
      (kind === "onHold" && w.verifiedPhone)
    )
      return null;
    const s = await source(ctx, w.input);
    if (
      !s?.healthy ||
      s.o._id !== w.orderId ||
      !s.policy.enabled ||
      s.policy.revision !== w.revision ||
      s.o.cancelled ||
      s.o.financialStatus !== "PAID" ||
      Number(s.o.refunded) !== 0 ||
      (commit && updated !== s.o.sourceUpdatedAt) ||
      (kind === "onHold" && s.o.fulfillmentStatus !== "UNFULFILLED")
    )
      return null;
    if (w.receiptId) {
      const r = await linked(ctx, w.receiptId, s.o, w.verifiedPhone);
      const h = r?.humanReview;
      if (
        !h ||
        h.status === "resolved" ||
        h.job ||
        h.editedDraft !== undefined ||
        r?.relatedRequest ||
        (h.updatedBy && h.updatedAt >= w.started && h.status !== "waiting_customer")
      )
        return null;
    }
    if (
      await ctx.db
        .query("flowDraftRuns")
        .withIndex("by_ticket", (q) => q.eq("ticket", ticket))
        .first()
    )
      return null;
    const run = commit
      ? await ctx.db.insert("flowDraftRuns", {
          watch: id,
          ticket,
          card,
          kind,
          state: "reserved",
          at: Date.now(),
        })
      : null;
    if (run)
      await ctx.scheduler.runAfter(120000, internal.flowWatch.finishDraft, {
        run,
        submitted: false,
      });
    return {
      connectionId: s.o.connectionId,
      generation: s.o.generation,
      updated: s.o.sourceUpdatedAt,
      run,
    };
  },
});
export const finishDraft = internalMutation({
  args: { run: v.id("flowDraftRuns"), submitted: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { run, submitted }) => {
    const job = await ctx.db.get(run);
    if (!job || job.state !== "reserved") return null;
    await ctx.db.patch(run, { state: submitted ? "submitted" : "review" });
    const w = await ctx.db.get(job.watch);
    if (w && w.ticket === job.ticket) {
      const note = submitted
        ? "Demande soumise à Flowpallet. En attente de confirmation."
        : "Soumission Flowpallet à vérifier. Aucun nouvel envoi automatique.";
      await ctx.db.patch(w._id, { paused: true, note });
      const r = w.receiptId && (await ctx.db.get(w.receiptId));
      if (r) await recordTicketActivity(ctx, r, "status_changed", systemActor, note);
    }
    return null;
  },
});

const followArgs = { id: v.id("flowWatches"), proof: v.boolean() };
export const followContext = internalMutation({
  args: {
    ...followArgs,
    link: v.optional(v.boolean()),
    compact: v.optional(v.boolean()),
    expected: v.optional(v.string()),
    photos: v.optional(v.array(v.object({ hash: v.string(), storageId: v.id("_storage") }))),
  },
  handler: async (ctx, { id, proof, expected, photos, compact, link }) => {
    const w = await ctx.db.get(id);
    if (
      !w?.nextCheck ||
      !w.observed ||
      w.reserved ||
      w.uncertain ||
      w.failures ||
      w.followup === "reserved" ||
      w.evidence === "reserved" ||
      (link
        ? proof || w.followup !== "sent" || !w.supplierHuman
        : compact
          ? !proof || w.evidence !== "sent"
          : proof
            ? w.evidence && w.evidence !== "private"
            : w.followup) ||
      requiresSavApproval()
    )
      return null;
    const s = await source(ctx, w.input);
    if (
      !s?.healthy ||
      s.o._id !== w.orderId ||
      !s.policy.enabled ||
      s.policy.revision !== w.revision ||
      s.o.cancelled ||
      s.o.financialStatus !== "PAID" ||
      Number(s.o.refunded) !== 0
    )
      return null;
    const m =
      w.receiptId &&
      (await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", w.receiptId))
        .unique());
    const r = w.receiptId && (await ctx.db.get(w.receiptId));
    const c = m?.conversationId && (await ctx.db.get(m.conversationId));
    const latest = c?.ticketReceiptId && (await ctx.db.get(c.ticketReceiptId));
    if (proof) {
      const archived = !!(
        r &&
        m &&
        c &&
        latest?.ticketVisible &&
        latest.shopId === r.shopId &&
        latest.humanReview?.status === "resolved" &&
        latest.classification?.category === "closure" &&
        latest.receivedAt > r.receivedAt &&
        emailOrderReferences(m).includes(orderName(w.input.name))
      );
      if (
        !r?.rawStorageId ||
        !m ||
        !c ||
        c.shopId !== w.input.shopId ||
        r.shopId !== w.input.shopId ||
        r.organizationId !== s.o.organizationId ||
        m.shopId !== r.shopId ||
        !r.humanReview ||
        !["open", "waiting_customer"].includes(r.humanReview.status) ||
        r.humanReview.updatedBy ||
        r.humanReview.editedDraft !== undefined ||
        r.humanReview.job ||
        (!r.ticketVisible && !archived) ||
        r.expiresAt <= Date.now() ||
        r.classification?.category !== "product_issue" ||
        m.direction !== "inbound" ||
        !s.o.email ||
        m.from.address.toLowerCase() !== s.o.email.toLowerCase() ||
        c.customerEmail !== s.o.email ||
        s.o.items.length !== 1 ||
        !m.attachmentCount ||
        m.attachmentCount > 3 ||
        emailOrderReferences(m).some((x) => x !== orderName(w.input.name))
      )
        return null;
      const link = await ctx.db
        .query("orderLinks")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
        .unique();
      if (link && link.orderId !== s.o._id) return null;
      const claims = await ctx.db
        .query("productClaims")
        .withIndex("by_orderId", (q) => q.eq("orderId", w.orderId))
        .take(10);
      if (claims.some((x) => x.ticketId || x.nextCheck) || claims.length === 10) return null;
    }
    const previous = compact
      ? await ctx.db
          .query("claimPhotos")
          .withIndex("by_claimId", (q) => q.eq("claimId", id))
          .take(2)
      : [];
    if (
      compact &&
      (previous.length !== 1 || previous[0].expires <= Date.now() || c?.ticketReceiptId !== r?._id)
    )
      return null;
    const version = JSON.stringify([
      previous[0]?.storageId,
      w.observed,
      w.anchor,
      w.ticket,
      s.o.sourceUpdatedAt,
      r?.updatedAt,
      c?.lastMessageAt,
      latest?.updatedAt,
      latest?._id,
      r?.rawStorageId,
      w.receiptId,
    ]);
    if (expected) {
      if (version !== expected || (proof && (!photos?.length || photos.length > 3))) return null;
      if (proof)
        for (const p of photos ?? [])
          await ctx.db.insert("claimPhotos", {
            ...p,
            claimId: id,
            expires: Date.now() + 48 * hour,
          });
      await ctx.db.patch(id, {
        ...(proof
          ? { evidence: "reserved", evidenceAt: Date.now() }
          : { followup: "reserved", followupAt: Date.now() }),
        paused: true,
      });
      await ctx.scheduler.runAfter(150000, internal.flowWatch.followDone, { id, proof, ok: false });
    }
    return {
      version,
      input: w.input,
      ticket: w.ticket,
      anchor: w.anchor,
      hash: w.observed,
      original: previous[0]?.storageId,
      raw: r?.rawStorageId,
      count: m?.attachmentCount ?? 0,
      item: s.o.items[0]?.title ?? "",
      current: c?.ticketReceiptId === r?._id,
      order: w.orderId,
      stage: w.stage,
    };
  },
});
export const followDone = internalMutation({
  args: { ...followArgs, ok: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, proof, ok }) => {
    const w = await ctx.db.get(id);
    if (!w || (proof ? w.evidence : w.followup) !== "reserved") return null;
    const state = ok ? "sent" : "review";
    const note = ok
      ? proof
        ? "Preuves produit envoyées au fournisseur."
        : "Précision demandée au fournisseur."
      : "Envoi incertain. Vérifier le ticket avant toute intervention.";
    await ctx.db.patch(id, {
      ...(proof ? { evidence: state } : { followup: state }),
      uncertain: !ok,
      ...(ok ? { usefulAt: Date.now(), escalated: undefined } : {}),
      note,
      nextCheck: Date.now() + 120000,
    });
    if (w.receiptId) {
      const r = await ctx.db.get(w.receiptId);
      if (r) await recordTicketActivity(ctx, r, "status_changed", systemActor, note);
    }
    return null;
  },
});

import { query } from "./_generated/server";
import { requireInboxScope, listVisibleShops } from "./lib/authorization";
export const desk = query({
  args: { organizationId: v.id("organizations"), shopId: v.optional(v.id("shops")) },
  returns: v.array(
    v.object({
      id: v.id("flowWatches"),
      shop: v.string(),
      shopId: v.id("shops"),
      order: v.string(),
      ticket: v.string(),
      receipt: v.optional(v.id("emailReceipts")),
      group: v.string(),
      excerpt: v.optional(v.string()),
      human: v.optional(v.boolean()),
      reason: v.string(),
      next: v.string(),
      at: v.optional(v.number()),
      checked: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, { organizationId, shopId }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId });
    const visible = await listVisibleShops(ctx, membership, 100);
    const out = [];
    for (const shop of visible) {
      if (shopId && shop._id !== shopId) continue;
      const rows = await ctx.db
        .query("flowWatches")
        .withIndex("by_shop_started", (q) => q.eq("input.shopId", shop._id))
        .order("desc")
        .take(50);
      for (const w of rows) {
        const o = await ctx.db.get(w.orderId);
        if (!o || o.shopId !== shop._id || o.organizationId !== organizationId) continue;
        const r = w.receiptId && (await ctx.db.get(w.receiptId));
        const receipt =
          r?.shopId === shop._id &&
          r.organizationId === organizationId &&
          r.ticketVisible &&
          r.expiresAt > Date.now()
            ? r
            : undefined;
        const resolved = receipt?.humanReview?.status === "resolved";
        const archivedMessage =
          !receipt && w.receiptId
            ? await ctx.db
                .query("supportMessages")
                .withIndex("by_receiptId", (q) => q.eq("receiptId", w.receiptId))
                .first()
            : null;
        const thread = archivedMessage?.conversationId
          ? await ctx.db.get(archivedMessage.conversationId)
          : null;
        const current = thread?.ticketReceiptId && (await ctx.db.get(thread.ticketReceiptId));
        const related =
          current?.ticketVisible &&
          current.shopId === shop._id &&
          current.organizationId === organizationId &&
          current.expiresAt > Date.now() &&
          thread?.shopId === shop._id &&
          thread.customerEmail === o.email
            ? current
            : undefined;
        const cancelled = w.stage === "Cancel" && o.financialStatus === "PAID";
        const issue = receipt?.classification?.category === "delivery_issue";
        const pending = w.evidence === "reserved" || w.followup === "reserved" || !!w.reserved;
        const missingContact = !o.email && !receipt && !!w.nextCheck;
        const photoReview = w.evidence === "private";
        const stopped =
          !!w.decision ||
          missingContact ||
          photoReview ||
          w.uncertain ||
          w.failures > 0 ||
          cancelled ||
          (w.escalated && !resolved);
        const reason = missingContact
          ? "Aucun e-mail ni fil client vérifié. Alerte interne uniquement, sans SMS ni frais."
          : photoReview
            ? "Photos reçues à contrôler avant transmission. Ne pas les redemander."
            : w.uncertain
              ? "Envoi incertain. Vérifier le fil avant de répondre."
              : cancelled
                ? "Annulation fournisseur avec commande Shopify payée."
                : w.failures
                  ? "Contrôle fournisseur indisponible."
                  : w.evidence === "sent"
                    ? "Preuves produit transmises."
                    : w.followup === "sent"
                      ? "Précision demandée au fournisseur."
                      : w.note;
        const group =
          o.financialStatus === "REFUNDED" || (!w.nextCheck && resolved)
            ? "Traité"
            : pending
              ? "Automatisation"
              : stopped
                ? "Décision requise"
                : issue
                  ? "Incident de livraison"
                  : receipt?.humanReview?.status === "waiting_customer" && !w.paused
                    ? "Attente client"
                    : !w.nextCheck
                      ? "Décision requise"
                      : "Attente fournisseur";
        const at = dueTime(w);
        out.push({
          id: w._id,
          shop: shop.name,
          shopId: shop._id,
          order: o.name,
          ticket: w.ticket,
          receipt: receipt?._id ?? related?._id,
          group,
          reason:
            w.decision ??
            (w.escalated &&
            !resolved &&
            !missingContact &&
            !cancelled &&
            !photoReview &&
            !w.uncertain &&
            !w.failures
              ? "72 h sans échange utile."
              : reason),
          excerpt: w.supplierExcerpt,
          human: w.supplierHuman,
          checked: w.checked,
          next:
            group === "Traité"
              ? "Aucune action"
              : group === "Décision requise"
                ? w.uncertain
                  ? "Vérifier la réception avant tout renvoi"
                  : cancelled
                    ? "Vérifier le débit et demander le motif d’annulation"
                    : w.decision
                      ? "Contrôler la demande dans le fil"
                      : w.failures
                        ? "Vérifier la connexion fournisseur"
                        : missingContact
                          ? "Chercher un fil vérifié, sans SMS"
                          : photoReview
                            ? "Examiner les pièces"
                            : w.escalated
                              ? "Vérifier la dernière réponse et décider de la relance"
                              : "Vérifier la clôture fournisseur"
                : at
                  ? "Relance si nécessaire"
                  : "Contrôle du fil",
          at: group === "Traité" || group === "Décision requise" ? undefined : (at ?? w.nextCheck),
        });
      }
    }
    return out;
  },
});
export const privateProof = internalMutation({
  args: { id: v.id("flowWatches"), hash: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { id, hash }) => {
    const w = await ctx.db.get(id);
    if (!w?.receiptId || w.evidence || w.observed !== hash || !w.nextCheck) return false;
    const r = await ctx.db.get(w.receiptId);
    if (!r || r.shopId !== w.input.shopId || r.classification?.category !== "product_issue")
      return false;
    await ctx.db.patch(id, { evidence: "private", evidenceAt: Date.now() });
    await recordTicketActivity(
      ctx,
      r,
      "status_changed",
      systemActor,
      "Photos reçues. Contrôle de confidentialité nécessaire avant transmission.",
    );
    return true;
  },
});

// Refresh existing watches after a routing change. No enrollment, lease takeover or reminder reset.
export const refreshReviews = internalMutation({
  args: { ids: v.array(v.id("flowWatches")) },
  returns: v.number(),
  handler: async (ctx, { ids }) => {
    if (ids.length > 30) return 0;
    let n = 0;
    for (const id of new Set(ids)) {
      const w = await ctx.db.get(id);
      if (
        !w?.nextCheck ||
        w.reserved ||
        w.lease ||
        !w.paused ||
        w.failures ||
        w.uncertain ||
        w.evidence === "reserved" ||
        w.followup === "reserved"
      )
        continue;
      await ctx.db.patch(id, { nextCheck: Date.now() + n++ * 11000 });
    }
    await ctx.scheduler.runAfter(500, internal.flowWatch.scan, {});
    return n;
  },
});
