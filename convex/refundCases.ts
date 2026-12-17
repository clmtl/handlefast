import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, type MutationCtx, mutation, query } from "./_generated/server";
import { ensureHumanReview } from "./humanReviews";
import {
  assertCanManageOrganization,
  hasShopAccess,
  requireInboxScope,
  requireShopMembership,
} from "./lib/authorization";
import { AUTO_REPLY_WINDOW, signSupportReply, validMessageId } from "./lib/automaticReplyPolicy";
import { visibleTask } from "./lib/closureDesk";
import { humanReviewContext } from "./lib/humanReviewContext";
import { currentParcel, manualParcel, matches, parcelDecision } from "./lib/parcelDesk";
import { assessment } from "./lib/parcelPolicy";
import { decide, result } from "./lib/refundDecision";
import { type Case, refundContext, refundStop } from "./lib/refundDesk";
import { reasons } from "./lib/refundPolicy";
import { savLanguage, serviceSignature } from "./lib/savCopy";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";

async function handoff(ctx: MutationCtx, c: Case, note?: string) {
  if (c.parcelJob) await manualParcel(ctx, c, note ?? "Vérification humaine nécessaire.");
  await refundStop(ctx, c._id, note);
  await ensureHumanReview(ctx, c.receiptId);
  return null;
}
export const claim = internalMutation({
  args: { id: v.id("refundCases") },
  returns: v.union(
    v.null(),
    v.object({
      token: v.string(),
      domain: v.string(),
      shopId: v.id("shops"),
      prompt: v.string(),
      body: v.string(),
      parcel: v.optional(
        v.object({
          raw: v.optional(v.id("_storage")),
          count: v.number(),
          assessment: v.optional(assessment),
          number: v.optional(v.string()),
          carrier: v.optional(v.number()),
          registered: v.optional(v.boolean()),
        }),
      ),
      saved: v.optional(result),
      watching: v.boolean(),
      order: v.optional(
        v.object({
          connectionId: v.id("shopifyConnections"),
          generation: v.string(),
          gid: v.string(),
          email: v.string(),
          itemId: v.string(),
        }),
      ),
    }),
  ),
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (
      !c ||
      !["new", "watch", "ready"].includes(c.state) ||
      c.replyId ||
      (c.token && (c.nextCheck ?? 0) > now) ||
      (c.state === "ready" && (c.nextCheck ?? 0) > now)
    )
      return null;
    const x = await refundContext(ctx, c);
    if (
      !x ||
      !c.until ||
      now >= c.until ||
      (!c.parent && c.state === "new" && now > x.r.receivedAt + AUTO_REPLY_WINDOW)
    )
      return handoff(ctx, c);
    const o = x.order,
      token = crypto.randomUUID();
    const p = c.parcelJob ? await currentParcel(ctx, c) : null;
    if (
      c.parcelJob &&
      (!x.safe ||
        !x.verified ||
        !x.target.message.gmailThreadId ||
        (p && (!matches(p, c) || p.closedBy)))
    )
      return handoff(ctx, c);
    await ctx.db.patch(id, { token, nextCheck: now + 120000 });
    return {
      token,
      domain: x.cache.domain,
      shopId: c.shopId,
      body: x.body,
      watching: c.state === "watch",
      parcel: c.parcelJob
        ? {
            raw: x.r.rawStorageId,
            count: x.target.message.attachmentCount,
            assessment: c.assessment,
            number: p?.number,
            carrier: p?.carrier,
            registered: p?.registered,
          }
        : undefined,
      prompt: c.state === "new" ? (await humanReviewContext(ctx, x.r)).automaticPrompt : "",
      saved:
        c.state !== "new"
          ? {
              kind: c.kind,
              locale: c.lang ?? "",
              confidence: 1,
              codeText: c.code ?? "",
              missingError: !!c.missingError,
              missingProof: !!c.missingProof,
              alreadyChased: false,
            }
          : undefined,
      order: o?.email
        ? {
            connectionId: o.connectionId,
            generation: o.generation,
            gid: o.gid,
            email: o.email,
            itemId: o.items[0]?.id ?? "",
          }
        : undefined,
    };
  },
});

export const finish = internalMutation({
  args: { id: v.id("refundCases"), token: v.string(), a: v.optional(result) },
  returns: v.null(),
  handler: async (ctx, { id, token, a }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (!c || c.token !== token || c.replyId) return null;
    const x = await refundContext(ctx, c);
    if (!a || !x || !c.until || c.until <= now || now > (c.nextCheck ?? 0) - 60000)
      return handoff(ctx, c);
    const d = c.parcelJob ? await parcelDecision(ctx, c, x, a) : decide(c, x, a),
      lang = savLanguage(a.locale);
    const body =
      lang && d.body ? signSupportReply(d.body, serviceSignature(x.shop, lang)) : undefined;
    const base = {
      token: undefined,
      updatedAt: now,
      checkedAt: now,
      assessment: c.parcelJob ? a.assessment : undefined,
      kind: a.kind,
      lang: lang ?? undefined,
      note: d.note,
      code: a.codeText || undefined,
      missingError: a.missingError,
      missingProof: a.missingProof,
      eligible: !!d.eligible,
      preview: body,
      cents: d.cents,
      offer: d.step?.offer ?? c.offer,
    };
    if (d.mode === "review") {
      await ctx.db.patch(id, { ...base, state: "review", nextCheck: undefined });
      await ensureHumanReview(ctx, c.receiptId);
      return null;
    }
    if (d.mode === "watch") {
      await ctx.db.patch(id, { ...base, state: "watch", nextCheck: now + 300000 });
      return null;
    }
    if (!lang || !body || body.length > 6000 || !d.intent) return handoff(ctx, c);
    const fingerprint = JSON.stringify([d.intent, body, d.tx, d.cents, d.step]);
    if (c.state === "ready" && fingerprint !== c.fingerprint)
      return handoff(ctx, c, "Les informations ont changé avant l’envoi. Vérification requise.");
    const due = x.r.receivedAt + AUTO_REPLY_DELAY;
    if (now < due) {
      await ctx.db.patch(id, {
        ...base,
        state: "ready",
        intent: d.intent,
        fingerprint,
        nextCheck: due,
      });
      await ctx.scheduler.runAt(due, internal.refundProcessing.process, { id });
      return null;
    }
    if (!c.parent && now > x.r.receivedAt + AUTO_REPLY_WINDOW && c.state !== "watch")
      return handoff(ctx, c);
    if (d.tx && c.orderId) {
      for (const state of ["done", "ready"] as const) {
        const peers = await ctx.db
          .query("refundCases")
          .withIndex("by_order", (q) => q.eq("orderId", c.orderId).eq("state", state))
          .take(20);
        for (const peer of peers) {
          if (peer._id === id || !peer.replyId) continue;
          const row = await ctx.db.get(peer.replyId);
          if (
            row?.refund?.tx === d.tx &&
            (row.status !== "sent" || (row.sentAt ?? 0) >= x.r.receivedAt || !row.refund.close)
          )
            return handoff(ctx, c, "Une autre confirmation existe pour la même opération.");
        }
      }
    }
    const { message: m, from, to } = x.target;
    if (!validMessageId(m.messageId)) return handoff(ctx, c);
    const replyId = await ctx.db.insert("automaticReplies", {
      receiptId: c.receiptId,
      shopId: c.shopId,
      conversationId: c.conversationId,
      revision: c.revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: Math.min(now + AUTO_REPLY_WINDOW, x.r.expiresAt),
      nextAttemptAt: now,
      status: "ready",
      attempts: 0,
      replyToken: crypto.randomUUID(),
      plan: {
        intent: `refund_${d.intent}`,
        confidence: a.confidence,
        customerLocale: lang,
        requiresAction: false,
      },
      refund: { id, close: !!d.close, wait: !!d.wait, tx: d.tx, ignoreId: x.parent?.providerId },
      returnStep: d.step,
      payload: {
        from,
        to: [to],
        reply_to: from,
        text: body,
        subject:
          "Re: " +
          (m.subject ?? "")
            .replace(/[\r\n]/g, " ")
            .replace(/^re:\s*/i, "")
            .slice(0, 450),
        headers: {
          "In-Reply-To": m.messageId,
          References: [...m.references, m.messageId].filter(validMessageId).slice(-20).join(" "),
          "Auto-Submitted": "auto-replied",
          "X-HandleFast-Auto-Reply": "yes",
        },
      },
    });
    await ctx.db.patch(id, {
      ...base,
      replyId,
      state: "ready",
      intent: d.intent,
      fingerprint,
      nextCheck: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id: replyId });
    return null;
  },
});
export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("refundCases")
      .withIndex("by_next", (q) => q.gt("nextCheck", 0).lte("nextCheck", now))
      .take(25);
    for (const row of rows)
      await ctx.scheduler.runAfter(0, internal.refundProcessing.process, { id: row._id });
    return null;
  },
});

const item = v.object({
  id: v.id("refundCases"),
  receiptId: v.id("emailReceipts"),
  shopId: v.id("shops"),
  shop: v.string(),
  order: v.string(),
  url: v.optional(v.string()),
  reason: v.string(),
  note: v.string(),
  received: v.number(),
  updated: v.number(),
  preview: v.optional(v.string()),
  amount: v.optional(v.number()),
  approve: v.boolean(),
  approved: v.boolean(),
  watch: v.boolean(),
  scheduled: v.optional(v.number()),
  locked: v.boolean(),
});
export const list = query({
  args: { organizationId: v.id("organizations") },
  returns: v.object({ manage: v.boolean(), items: v.array(item), limited: v.boolean() }),
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId });
    const items = [];
    let limited = false;
    for (const state of ["watch", "review", "ready"] as const) {
      const rows = await ctx.db
        .query("refundCases")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId).eq("state", state))
        .order("desc")
        .take(101);
      if (rows.length > 100) limited = true;
      for (const c of rows.slice(0, 100)) {
        if (c.parcelJob || !hasShopAccess(membership, c.shopId)) continue;
        const r = await visibleTask(ctx, c);
        if (
          !r ||
          r.expiresAt <= Date.now() ||
          r.ticketVisible === false ||
          r.triage?.bucket !== "sav" ||
          r.humanReview?.status === "resolved"
        )
          continue;
        const shop = await ctx.db.get(c.shopId);
        if (!shop || shop.organizationId !== organizationId) continue;
        const order = c.orderId ? await ctx.db.get(c.orderId) : null;
        const conn =
          order?.shopId === c.shopId && order.generation === c.generation
            ? await ctx.db.get(order.connectionId)
            : null;
        const gid = order?.gid.match(/^gid:\/\/shopify\/Order\/(\d+)$/)?.[1];
        const handle = conn?.domain.match(/^([a-z0-9-]+)\.myshopify\.com$/)?.[1];
        const url =
          gid && handle && conn?.shopId === c.shopId && conn.generation === c.generation
            ? `https://admin.shopify.com/store/${handle}/orders/${gid}`
            : undefined;
        const watch = state === "watch" && r._id === c.receiptId;
        items.push({
          id: c._id,
          shopId: c.shopId,
          receiptId: r._id,
          shop: shop.name,
          order: url && order ? order.name : "",
          url,
          reason: reasons[c.kind],
          note: c.note,
          received: r.receivedAt,
          updated: c.updatedAt,
          preview: r._id === c.receiptId ? c.preview : undefined,
          amount: c.cents,
          approve: !!(
            watch &&
            c.eligible &&
            c.cents &&
            url &&
            !c.approvedBy &&
            c.checkedAt &&
            Number(order?.refunded) === 0
          ),
          approved: !!c.approvedBy,
          watch,
          scheduled: state === "ready" ? r.receivedAt + AUTO_REPLY_DELAY : undefined,
          locked: !!c.token || (!!c.replyId && state === "ready"),
        });
      }
    }
    return { manage: ["admin", "owner"].includes(membership.role), items, limited };
  },
});
export const decideCase = mutation({
  args: {
    id: v.id("refundCases"),
    updated: v.number(),
    action: v.union(v.literal("approve"), v.literal("dismiss"), v.literal("check")),
    amount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { id, updated, action, amount }) => {
    const c = await ctx.db.get(id);
    if (
      !c ||
      updated !== c.updatedAt ||
      c.token ||
      (c.replyId && c.state === "ready") ||
      !["watch", "review", "ready"].includes(c.state)
    )
      throw new ConvexError("CaseChanged");
    const { membership, profile, shop } = await requireShopMembership(ctx, c.shopId);
    assertCanManageOrganization(membership);
    if (shop.organizationId !== c.organizationId) throw new ConvexError("Forbidden");
    const now = Date.now();
    if (action === "dismiss") {
      await ctx.db.patch(id, {
        state: "dismissed",
        closedBy: profile._id,
        updatedAt: now,
        nextCheck: undefined,
        preview: undefined,
      });
      await ensureHumanReview(ctx, c.receiptId);
      return null;
    }
    if (c.state !== "watch" || !c.until || c.until <= now) throw new ConvexError("CaseChanged");
    if (action === "approve") {
      const x = await refundContext(ctx, c);
      if (
        !c.eligible ||
        c.approvedBy ||
        !c.checkedAt ||
        now - c.checkedAt > 360000 ||
        !x?.safe ||
        !x.order ||
        !x.verified ||
        !amount ||
        amount !== c.cents ||
        amount < 1 ||
        amount > Math.round(Number(x.order.total) * 100) ||
        Number(x.order.refunded) !== 0
      )
        throw new ConvexError("CaseChanged");
      const others = await ctx.db
        .query("refundCases")
        .withIndex("by_order", (q) => q.eq("orderId", c.orderId).eq("state", "watch"))
        .take(2);
      if (others.length !== 1) throw new ConvexError("CaseChanged");
      await ctx.db.patch(id, { approvedBy: profile._id, approvedAt: now });
    }
    await ctx.db.patch(id, { nextCheck: now, updatedAt: now });
    await ctx.scheduler.runAfter(0, internal.refundProcessing.process, { id });
    return null;
  },
});
