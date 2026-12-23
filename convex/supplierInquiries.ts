import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, query } from "./_generated/server";
import { flagInquiry } from "./automaticReplies";
import { requireShopMembership } from "./lib/authorization";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { deliveryBusinessDay } from "./lib/deliveryPolicy";
import { registerRefund } from "./lib/refundDesk";
import { requiresSavApproval } from "./lib/savGate";
import { lastMovement } from "./lib/savIncidents";
import { gmailConnection, shopSender } from "./lib/shopSender";

export const status = query({
  args: { orderId: v.id("shopifyOrders") },
  returns: v.union(v.null(), v.object({ note: v.string(), remindAt: v.optional(v.number()) })),
  handler: async (ctx, { orderId }) => {
    const o = await ctx.db.get(orderId);
    if (!o) return null;
    const { membership } = await requireShopMembership(ctx, o.shopId);
    if (membership.role === "viewer") return null;
    const c = await ctx.db
      .query("supplierCases")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", o.shopId).eq("gid", o.gid))
      .unique();
    const extra = await ctx.db
      .query("flowWatches")
      .withIndex("by_orderId_and_started", (q) => q.eq("orderId", orderId))
      .order("desc")
      .first();
    if (extra && (!c || extra.started > (c.openedAt ?? c._creationTime))) {
      const hours = extra.reminders === 0 ? 6 : extra.claim && extra.reminders === 1 ? 24 : null;
      return {
        note: extra.note,
        remindAt:
          hours && !extra.paused && extra.nextCheck && !extra.reserved
            ? extra.started + hours * 3600000
            : undefined,
      };
    }
    return c ? { note: c.note, remindAt: c.state === "open" ? c.remindAt : undefined } : null;
  },
});
// Only a verified acknowledgement of this exact tracking investigation can carry
// its reminder forward. Changes, cancellations and urgent deadlines never inherit it.
async function currentInquiryReceipt(
  ctx: MutationCtx,
  row: Doc<"automaticReplies">,
  c: Doc<"supplierCases">,
) {
  const original = await ctx.db.get(row.receiptId);
  if (
    original?.ticketVisible !== false ||
    c.change ||
    c.urgent ||
    original.humanReview?.updatedBy ||
    original.humanReview?.status !== "open" ||
    !original.humanReview.requiresTeamAction
  )
    return original;
  const chat = await ctx.db.get(row.conversationId);
  if (!chat?.ticketReceiptId || chat.shopId !== c.shopId) return original;
  const latest = await ctx.db.get(chat.ticketReceiptId);
  if (
    latest?.closure?.state !== "pending" ||
    latest.closure.supplier !== c._id ||
    latest.shopId !== c.shopId ||
    latest.triage?.bucket !== "sav" ||
    latest.classification?.category !== "closure" ||
    latest.classification.source !== "ai" ||
    !latest.ticketVisible ||
    latest.humanReview?.updatedBy ||
    !latest.humanReview?.requiresTeamAction ||
    latest.autoReplyEligibility?.revision !== row.revision
  )
    return original;
  return latest;
}
function watchTracking(c: Doc<"supplierCases">) {
  return (
    !c.change &&
    !c.urgent?.conditional &&
    [3, 7, 8].includes(c.reason) &&
    !!c.ticketId &&
    !!c.openedAt &&
    Date.now() - c.openedAt < 14 * 86400000
  );
}
// Re-arm previously stopped investigations only when Gmail confirmed the
// original acknowledgement. The monitor rechecks the exact remote thread.
export const resumeTracking = internalMutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.boolean(),
  handler: async (ctx, { receiptId }) => {
    const r = await ctx.db.get(receiptId);
    if (
      !r?.ticketVisible ||
      r.humanReview?.status !== "open" ||
      r.humanReview.updatedBy ||
      r.humanReview.job ||
      r.humanReview.editedDraft !== undefined ||
      requiresSavApproval()
    )
      return false;
    const reply = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .order("desc")
      .first();
    if (
      !reply?.incident ||
      reply.status !== "sent" ||
      reply.approvedBy ||
      !reply.providerId ||
      reply.sendProvider !== "gmail" ||
      reply.shopId !== r.shopId
    )
      return false;
    const c = await ctx.db
      .query("supplierCases")
      .withIndex("by_replyId", (q) => q.eq("replyId", reply._id))
      .unique();
    if (
      !c ||
      !watchTracking(c) ||
      c.shopId !== r.shopId ||
      c.gid !== reply.incident.input.gid ||
      c.nextCheck ||
      c.state !== "answered"
    )
      return false;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    if (!settings?.reassessmentSince || !policy.enabled || policy.revision !== reply.revision)
      return false;
    await ctx.db.patch(c._id, {
      nextCheck: Date.now(),
      note: "Contrôle de la réponse et du suivi en cours.",
    });
    return true;
  },
});
async function end(
  ctx: MutationCtx,
  c: Doc<"supplierCases">,
  state: "review" | "answered" | "closed",
  note: string,
) {
  // A reply ends all reminders. Keep a read-only watch for an exact match, never interpret free text as proof.
  const row = await ctx.db.get(c.replyId);
  const tracking =
    watchTracking(c) &&
    state !== "review" &&
    row?.status === "sent" &&
    row.sendProvider === "gmail" &&
    !!row.providerId;
  const watch =
    tracking ||
    (c.change &&
      c.change.kind !== "reduce" &&
      state !== "review" &&
      c.openedAt &&
      Date.now() - c.openedAt < 14 * 86400000);
  await ctx.db.patch(c._id, { state, note, nextCheck: watch ? Date.now() + 300000 : undefined });
  const receipt = row && (await currentInquiryReceipt(ctx, row, c));
  if (
    tracking &&
    row?.status === "sent" &&
    receipt?.ticketVisible &&
    receipt.humanReview?.status === "open" &&
    !receipt.humanReview.updatedBy &&
    !receipt.humanReview.draftUpdatedBy &&
    !receipt.humanReview.job &&
    receipt.humanReview.editedDraft === undefined
  ) {
    await ctx.scheduler.runAfter(0, internal.reassessment.evaluate, {
      id: receipt._id,
      commit: true,
    });
    if (c.state === state) return;
  }
  if (receipt && receipt.ticketVisible !== false) {
    if (c.change) {
      const latest = await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
        .order("desc")
        .first();
      if (latest?._id !== c.replyId || receipt.humanReview?.status === "waiting_customer") return;
    }
    await flagInquiry(ctx, receipt, note);
  }
}

export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const due = await ctx.db
      .query("supplierCases")
      .withIndex("by_nextCheck", (q) => q.gt("nextCheck", 0).lte("nextCheck", now))
      .take(8);
    for (const c of due) {
      if (c.state === "opening" || c.state === "reminding" || c.state === "cancelling") {
        await end(
          ctx,
          c,
          "review",
          "Transmission interrompue. Vérifier le dossier Flowpallet sans répéter la demande.",
        );
        continue;
      }
      if (!c.ticketId || !c.openedAt || now - c.openedAt > 14 * 86400000) {
        await end(ctx, c, "review", "Vérifier manuellement la suite de l’enquête.");
        continue;
      }
      if (!c.change && !c.urgent?.conditional && watchTracking(c)) {
        const row = await ctx.db.get(c.replyId);
        const receipt = row && (await currentInquiryReceipt(ctx, row, c));
        if (
          c.state === "answered" &&
          receipt?.ticketVisible &&
          receipt.humanReview?.status === "waiting_customer" &&
          !receipt.humanReview.updatedBy &&
          row?.status === "sent"
        ) {
          // Keep reading answers without restarting reminders or reopening the ticket.
          await ctx.db.patch(c._id, { nextCheck: now + 300000 });
          await ctx.scheduler.runAfter(0, internal.flowpallet.customerUpdate, {
            source: c._id,
            automatic: true,
          });
          continue;
        }
        if (
          !receipt?.ticketVisible ||
          receipt.humanReview?.status !== "open" ||
          receipt.humanReview.updatedBy ||
          receipt.humanReview.editedDraft !== undefined ||
          row?.status !== "sent"
        ) {
          await ctx.db.patch(c._id, {
            nextCheck: undefined,
            state: "review",
            note: "Dossier repris ou conversation modifiée. Aucune relance envoyée.",
          });
          continue;
        }
      }
      const next = now + 300000;
      await ctx.db.patch(c._id, {
        nextCheck:
          (c.change || c.urgent) && c.remindAt && c.remindAt > now
            ? Math.min(next, c.remindAt)
            : next,
      });
      await ctx.scheduler.runAfter(0, internal.flowpallet.monitor, {
        caseId: c._id,
        input: c.input,
        ticketId: c.ticketId,
        reason: c.reason,
        change: c.change,
        urgent: c.urgent,
        before: c.before,
        replyId: c.change || c.urgent ? c.replyId : undefined,
        fingerprint: c.fingerprint,
        reminded: !!c.remindedAt,
      });
    }
    return null;
  },
});

export const checked = internalMutation({
  args: {
    caseId: v.id("supplierCases"),
    ticketId: v.optional(v.string()),
    result: v.union(
      v.literal("impossible"),
      v.literal("changed"),
      v.literal("closed"),
      v.literal("quiet"),
      v.literal("holding"),
      v.literal("unavailable"),
      v.literal("answered"),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, { caseId, result, ticketId }) => {
    const c = await ctx.db.get(caseId);
    if (
      !c ||
      !(
        ["open", "reminded"].includes(c.state) ||
        (watchTracking(c) && !!c.nextCheck && ["answered", "closed"].includes(c.state))
      )
    )
      return false;
    const cancel = result === "impossible";
    if (ticketId && ticketId !== c.ticketId) return false;
    if (cancel && (!ticketId || !c.urgent?.conditional || !c.before || ![7, 8].includes(c.reason)))
      return false;
    if (result === "unavailable") {
      if (c.remindAt && Date.now() >= c.remindAt && !c.remindedAt)
        await ctx.db.patch(caseId, {
          note: "Contrôle Flowpallet indisponible. Relance suspendue jusqu’à vérification.",
        });
      return false;
    }
    if (result === "answered") {
      await end(
        ctx,
        c,
        "answered",
        c.change
          ? "Réponse ou changement détecté. Vérifier la demande dans Flowpallet et la commande avant confirmation au client. Remboursement manuel."
          : watchTracking(c)
            ? "Réponse reçue. Surveillance du suivi pour confirmer le prochain mouvement."
            : "Un nouveau message figure dans le dossier Flowpallet. Le lire et répondre au client.",
      );
      return false;
    }
    if (result === "closed" || result === "changed") {
      await end(
        ctx,
        c,
        "closed",
        "Le dossier ou l’acheminement a évolué. Vérifier la situation avant de répondre au client.",
      );
      return false;
    }
    const now = Date.now();
    if (c.state === "closed" || (c.state === "answered" && result !== "holding")) return false;
    if (
      result === "holding" &&
      (!watchTracking(c) || c.urgent || c.remindedAt || ticketId !== c.ticketId)
    )
      return false;
    if (c.state === "answered" && result === "holding" && !c.remindedAt && !c.urgent) {
      await ctx.db.patch(c._id, {
        state: "open",
        note: "Réponse provisoire. Suivi automatique en cours, relance maintenue.",
      });
    }
    if (!c.ticketId || (!cancel && (c.remindedAt || !c.remindAt || now < c.remindAt))) return false;
    const reply = await ctx.db.get(c.replyId);
    const receipt = reply && (await currentInquiryReceipt(ctx, reply, c));
    const conversation = reply && (await ctx.db.get(reply.conversationId));
    const latest =
      reply &&
      (await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
          q.eq("conversationId", reply.conversationId).eq("direction", "inbound"),
        )
        .order("desc")
        .first());
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    const shop = await ctx.db.get(c.shopId);
    const order = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", c.shopId).eq("gid", c.gid))
      .unique();
    const conn = order && (await ctx.db.get(order.connectionId));
    const tracking =
      order &&
      (await ctx.db
        .query("orderShipments")
        .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
        .take(10));
    const calendar = await ctx.db
      .query("deliveryPolicies")
      .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
      .unique();
    if (
      !env.FLOWPALLET_SAV ||
      !policy.enabled ||
      !settings?.incidentsActivatedAt ||
      requiresSavApproval() ||
      !shop ||
      shop.status === "disabled" ||
      !order ||
      order.cancelled ||
      order.financialStatus !== "PAID" ||
      Number(order.refunded) !== 0 ||
      conn?.status !== "active" ||
      conn.generation !== order.generation ||
      conn.domain !== c.input.domain ||
      conn.error ||
      !conn.syncedAt ||
      now - conn.syncedAt > 86400000 ||
      (c.urgent &&
        (!receipt ||
          !settings.deadlinesActivatedAt ||
          !settings.changesActivatedAt ||
          (receipt.receivedAt < settings.deadlinesActivatedAt && !reply?.incident?.reviewedAt) ||
          !reply?.incident?.urgent ||
          reply.incident.urgent.by !== c.urgent.by ||
          reply.incident.urgent.conditional !== c.urgent.conditional ||
          c.urgent.updated !== order.sourceUpdatedAt ||
          c.urgent.cutoff <= now ||
          reply.payload?.to[0] !== order.email ||
          (await gmailConnection(ctx, c.shopId))?._id !== reply.gmailConnectionId ||
          (await shopSender(ctx, shop)) !== reply.payload?.from ||
          !receipt.humanReview?.requiresTeamAction ||
          receipt.humanReview.job ||
          (
            await ctx.db
              .query("automaticReplies")
              .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
              .order("desc")
              .first()
          )?._id !== reply._id)) ||
      (c.change &&
        (!settings.changesActivatedAt ||
          !receipt ||
          receipt.receivedAt < settings.changesActivatedAt ||
          reply?.change?.kind !== c.change.kind ||
          (
            await ctx.db
              .query("automaticReplies")
              .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
              .order("desc")
              .first()
          )?._id !== c.replyId)) ||
      (c.reason === 7 || (c.change && !reply?.change?.number)
        ? order.fulfillmentStatus !== "UNFULFILLED" || tracking?.some((t) => t.active)
        : order.fulfillmentStatus !== "FULFILLED" ||
          tracking?.filter((t) => t.active).length !== 1) ||
      tracking?.some(
        (t) =>
          t.active &&
          (t.error ||
            t.number !== (reply?.change ?? reply?.incident)?.number ||
            t.status !== (reply?.change ?? reply?.incident)?.status ||
            !lastMovement(t) ||
            (lastMovement(t) ?? 0) > ((reply?.change ?? reply?.incident)?.lastScan ?? 0) ||
            !t.syncedAt ||
            (c.reason !== 5 && now - t.syncedAt > 12 * 3600000) ||
            ["Returned", "Returning"].includes(t.status) ||
            (t.status === "Delivered" && c.reason !== 5) ||
            (lastMovement(t) ?? 0) > (c.openedAt ?? 0)),
      ) ||
      !conversation ||
      conversation.status !== "open" ||
      latest?.receiptId !== receipt?._id ||
      (conversation.ticketReceiptId && conversation.ticketReceiptId !== receipt?._id) ||
      !receipt ||
      receipt.ticketVisible === false ||
      receipt.expiresAt <= now ||
      receipt.humanReview?.updatedBy ||
      receipt.humanReview?.editedDraft !== undefined ||
      receipt.humanReview?.status !== "open" ||
      reply?.status !== "sent" ||
      reply.revision !== policy.revision ||
      (receipt.receivedAt < settings.incidentsActivatedAt && !reply.incident?.reviewedAt)
    ) {
      await end(
        ctx,
        c,
        "review",
        "Relance suspendue après une modification du dossier. Vérifier manuellement.",
      );
      return false;
    }
    if (
      !c.change &&
      !c.urgent &&
      !deliveryBusinessDay(now, {
        calendar: "business",
        timezone: calendar?.timezone ?? "Europe/Paris",
        holidays: calendar?.holidays ?? [],
      })
    )
      return false;
    await ctx.db.patch(caseId, {
      state: cancel ? "cancelling" : "reminding",
      nextCheck: now + 120000,
      note: cancel
        ? "Date impossible confirmée. Demande d’annulation en cours."
        : "Relance en cours.",
    });
    return true;
  },
});

export const reminded = internalMutation({
  args: { caseId: v.id("supplierCases"), ok: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { caseId, ok }) => {
    const c = await ctx.db.get(caseId);
    if (c?.state !== "reminding") return null;
    if (!ok)
      await end(
        ctx,
        c,
        "review",
        "Relance non confirmée. Contrôler le fil Flowpallet avant toute action.",
      );
    else
      await ctx.db.patch(caseId, {
        state: "reminded",
        remindedAt: Date.now(),
        nextCheck: Date.now() + (c.urgent?.conditional ? 300000 : 3600000),
        note: "Relance envoyée. Aucune autre relance automatique.",
      });
    return null;
  },
});

// From this point on the ticket is monitored by process 04, without a second reminder.

export const cancellationRequested = internalMutation({
  args: { caseId: v.id("supplierCases"), ok: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { caseId, ok }) => {
    const c = await ctx.db.get(caseId);
    if (!c?.urgent?.conditional || c.state !== "cancelling" || !c.before) return null;
    const row = await ctx.db.get(c.replyId);
    if (!ok || !row?.incident || row.status !== "sent") {
      await end(
        ctx,
        c,
        "review",
        "Annulation non confirmée. Relire le ticket Flowpallet avant toute autre action.",
      );
      return null;
    }
    const note =
      "Date impossible confirmée et annulation demandée. Vérifier l’annulation, valider et effectuer le remboursement manuellement.";
    await ctx.db.patch(caseId, {
      state: "answered",
      nextCheck: Date.now() + 3600000,
      note,
      urgent: undefined,
      change: { kind: "cancel", before: c.before, digest: "" },
      remindAt: undefined,
    });
    await ctx.db.patch(row._id, { change: { kind: "cancel", input: c.input } });
    const saved = await ctx.db.get(row._id);
    const source = await ctx.db.get(row.receiptId);
    if (saved && source) await registerRefund(ctx, source, saved);
    const receipt = await ctx.db.get(row.receiptId);
    if (receipt && receipt.ticketVisible !== false) await flagInquiry(ctx, receipt, note);
    return null;
  },
});
