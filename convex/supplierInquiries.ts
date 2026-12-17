import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { env, internalMutation, type MutationCtx, query } from "./_generated/server";
import { flagInquiry } from "./automaticReplies";
import { requireShopMembership } from "./lib/authorization";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { deliveryBusinessDay } from "./lib/deliveryPolicy";
import { requiresSavApproval } from "./lib/savGate";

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
    return c ? { note: c.note, remindAt: c.state === "open" ? c.remindAt : undefined } : null;
  },
});
async function end(
  ctx: MutationCtx,
  c: Doc<"supplierCases">,
  state: "review" | "answered" | "closed",
  note: string,
) {
  // A reply ends all reminders. Keep a read-only watch for an exact match, never interpret free text as proof.
  const watch =
    c.change &&
    c.change.kind !== "reduce" &&
    state !== "review" &&
    c.openedAt &&
    Date.now() - c.openedAt < 14 * 86400000;
  await ctx.db.patch(c._id, { state, note, nextCheck: watch ? Date.now() + 3600000 : undefined });
  const row = await ctx.db.get(c.replyId);
  const receipt = row && (await ctx.db.get(row.receiptId));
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
      if (c.state === "opening" || c.state === "reminding") {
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
      const next = now + 3600000;
      await ctx.db.patch(c._id, {
        nextCheck: c.change && c.remindAt && c.remindAt > now ? Math.min(next, c.remindAt) : next,
      });
      await ctx.scheduler.runAfter(0, internal.flowpallet.monitor, {
        caseId: c._id,
        input: c.input,
        ticketId: c.ticketId,
        reason: c.reason,
        change: c.change,
        replyId: c.change ? c.replyId : undefined,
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
    result: v.union(
      v.literal("changed"),
      v.literal("closed"),
      v.literal("quiet"),
      v.literal("unavailable"),
      v.literal("answered"),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, { caseId, result }) => {
    const c = await ctx.db.get(caseId);
    if (!c || !["open", "reminded"].includes(c.state)) return false;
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
    if (c.remindedAt || !c.remindAt || now < c.remindAt || !c.ticketId) return false;
    const reply = await ctx.db.get(c.replyId);
    const receipt = reply && (await ctx.db.get(reply.receiptId));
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
            !t.eventAt ||
            t.eventAt > ((reply?.change ?? reply?.incident)?.lastScan ?? 0) ||
            !t.syncedAt ||
            (c.reason !== 5 && now - t.syncedAt > 12 * 3600000) ||
            ["Returned", "Returning"].includes(t.status) ||
            (t.status === "Delivered" && c.reason !== 5) ||
            (t.eventAt ?? 0) > (c.openedAt ?? 0)),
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
      receipt.receivedAt < settings.incidentsActivatedAt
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
      !deliveryBusinessDay(now, {
        calendar: "business",
        timezone: calendar?.timezone ?? "Europe/Paris",
        holidays: calendar?.holidays ?? [],
      })
    )
      return false;
    await ctx.db.patch(caseId, {
      state: "reminding",
      nextCheck: now + 120000,
      note: "Relance en cours.",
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
        nextCheck: Date.now() + 3600000,
        note: "Relance envoyée. Aucune autre relance automatique.",
      });
    return null;
  },
});
