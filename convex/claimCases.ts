import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  query,
} from "./_generated/server";
import { hasShopAccess, requireInboxScope, requireShopMembership } from "./lib/authorization";
import { AUTO_REPLY_WINDOW, signSupportReply, validMessageId } from "./lib/automaticReplyPolicy";
import { message } from "./lib/claimCopy";
import { type Claim, checked, claimStop } from "./lib/claimDesk";
import {
  agreement,
  analysis,
  choice,
  claimFields,
  hour,
  labels,
  nextStep,
  riskHold,
  spec,
  states,
} from "./lib/claimPolicy";
import { visibleTask } from "./lib/closureDesk";
import { humanReviewContext } from "./lib/humanReviewContext";
import { savLanguage, serviceSignature } from "./lib/savCopy";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";

const idType = v.id("productClaims");
const photoInfo = v.object({ storageId: v.id("_storage"), hash: v.string() });
const job = v.object({
  c: v.object({ ...claimFields, _id: idType, _creationTime: v.number() }),
  token: v.string(),
  prompt: v.string(),
  body: v.string(),
  due: v.number(),
  raw: v.optional(v.id("_storage")),
  count: v.number(),
  items: v.array(
    v.object({ title: v.string(), variant: v.string(), id: v.string(), quantity: v.number() }),
  ),
  gmail: v.id("gmailConnections"),
  thread: v.optional(v.string()),
  after: v.number(),
  verifiedTracking: v.array(v.object({ number: v.string(), status: v.string() })),
  earlier: v.array(v.string()),
  messageId: v.string(),
  previous: v.optional(v.string()),
});
async function exclusive(ctx: MutationCtx, c: Claim) {
  if (!c.orderId) return true;
  const orders = await ctx.db
    .query("productClaims")
    .withIndex("by_orderId", (q) => q.eq("orderId", c.orderId))
    .order("desc")
    .take(8);
  if (
    orders.length === 8 ||
    orders.some(
      (z) =>
        z._id !== c._id &&
        z._id !== c.previous &&
        (z.state !== "done" || z.ticketId || z.choice === "extra"),
    )
  )
    return false;
  const o = await ctx.db.get(c.orderId);
  if (!o || o.cancelled || o.financialStatus !== "PAID" || Number(o.refunded) !== 0) return false;
  const other = await ctx.db
    .query("supplierCases")
    .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", c.shopId).eq("gid", o.gid))
    .order("desc")
    .first();
  return !other?.nextCheck;
}
export const lock = internalMutation({
  args: { id: idType },
  returns: v.union(v.null(), job),
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (!c?.nextCheck || c.nextCheck > now) return null;
    if (c.effect)
      return claimStop(
        ctx,
        id,
        "Résultat Flowpallet incertain. Vérifier le ticket avant toute nouvelle action.",
      );
    const x = await checked(ctx, c);
    if (!x || !(await exclusive(ctx, c)) || now - c.createdAt > 14 * 24 * hour)
      return claimStop(
        ctx,
        id,
        "Vérifier l’identité, la commande, le fil ou un autre dossier en cours.",
      );
    const token = crypto.randomUUID(),
      m = x.target.message;
    if (!validMessageId(m.messageId)) return claimStop(ctx, id);
    await ctx.db.patch(id, { token, nextCheck: now + 120000 });
    const prev = c.previous ? await ctx.db.get(c.previous) : null;
    return {
      c,
      token,
      body: x.body,
      prompt: c.analysis ? "" : (await humanReviewContext(ctx, x.r)).automaticPrompt,
      due: x.r.receivedAt + AUTO_REPLY_DELAY,
      raw: x.r.rawStorageId,
      count: m.attachmentCount,
      verifiedTracking: x.cache.shipments
        .filter(
          (s) =>
            s.active &&
            !s.error &&
            s.eventAt &&
            x.order &&
            s.eventAt >= x.order.placedAt &&
            s.syncedAt &&
            (s.status === "Delivered" || now - s.syncedAt < 12 * hour),
        )
        .map((s) => ({ number: s.number, status: s.status ?? "" })),
      items:
        x.order?.items.map(({ id, title, variant, quantity }) => ({
          id,
          title,
          variant,
          quantity,
        })) ?? [],
      gmail: x.gmail._id,
      thread: m.gmailThreadId,
      after: m.receivedAt,
      earlier: x.earlier,
      messageId: m.messageId,
      previous: prev?.kind,
    };
  },
});
export const reserve = internalMutation({
  args: {
    id: idType,
    token: v.string(),
    effect: v.union(v.literal("open"), v.literal("authorize"), v.literal("six"), v.literal("day")),
    photos: v.optional(v.array(photoInfo)),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, token, effect, photos }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (
      !c ||
      c.token !== token ||
      c.effect ||
      !c.analysis ||
      !c.spec ||
      !c.fingerprint ||
      !c.orderId ||
      now > (c.nextCheck ?? 0) - 30000 ||
      !(await exclusive(ctx, c))
    )
      return false;
    const x = await checked(ctx, c);
    if (
      !x?.verified ||
      now < x.r.receivedAt + AUTO_REPLY_DELAY ||
      riskHold(x.body, c.analysis) ||
      c.spec.item !== x.order?.items[c.analysis.line]?.id
    )
      return false;
    if (effect === "authorize") {
      const settings = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", x.r.shopId))
        .unique();
      // Customer consent permits an offer, never a warehouse instruction.
      if (settings?.caseActionsAt) return false;
    }
    if (effect === "open") {
      if (
        c.state !== "scheduled" ||
        c.ticketId ||
        !photos ||
        photos.length > 3 ||
        (photos.length && (!c.analysis.safeImage || !c.analysis.clear)) ||
        (!photos.length && !["missing", "description"].includes(c.spec.kind)) ||
        photos.length !== c.photoCount
      )
        return false;
      for (const photo of photos)
        await ctx.db.insert("claimPhotos", { ...photo, claimId: id, expires: now + 48 * hour });
    } else if (
      !c.ticketId ||
      !c.openedAt ||
      (effect === "authorize" &&
        (c.authorizedAt ||
          !c.analysis.wantsReplacement ||
          !agreement(x.body) ||
          c.spec.kind === "description" ||
          c.analysis.asksRefund)) ||
      (effect !== "authorize" &&
        nextStep(now - (c.authorizedAt ?? c.openedAt), c.reminders) !== effect)
    )
      return false;
    await ctx.db.patch(id, { effect, updatedAt: now, note: "Vérification Flowpallet en cours" });
    return true;
  },
});
export const finish = internalMutation({
  args: {
    id: idType,
    token: v.string(),
    a: v.optional(analysis),
    action: v.optional(choice),
    note: v.string(),
    link: v.optional(v.string()),
    item: v.optional(v.string()),
    cents: v.optional(v.number()),
    original: v.optional(v.string()),
    s: v.optional(spec),
    fingerprint: v.optional(v.string()),
    hash: v.optional(v.string()),
    photoCount: v.optional(v.number()),
    ticketId: v.optional(v.string()),
    refund: v.optional(v.boolean()),
    poll: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { id, token, a, action, note, link } = args;
    const c = await ctx.db.get(id),
      now = Date.now();
    if (!c || c.token !== token) return null;
    const x = await checked(ctx, c);
    if (args.ticketId && c.effect === "open")
      await ctx.db.patch(id, { ticketId: args.ticketId, openedAt: now });
    if (!x || now > (c.nextCheck ?? 0) - 10000 || !(await exclusive(ctx, c)))
      return claimStop(ctx, id);
    const lang = savLanguage(a?.locale);
    const base = {
      token: undefined,
      updatedAt: now,
      checkedAt: now,
      kind: a?.unsafe ? ("danger" as const) : (a?.kind ?? c.kind),
      analysis: a ?? c.analysis,
      alert: c.alert || a?.kind === "description",
      lang: lang ?? c.lang,
      note,
      item: args.item ?? c.item,
      cents: args.cents ?? c.cents,
      original: args.original ?? c.original,
      spec: args.s ?? c.spec,
      fingerprint: args.fingerprint ?? c.fingerprint,
      photoCount: args.photoCount ?? c.photoCount,
      evidenceHash: args.hash ?? c.evidenceHash,
    };
    await ctx.db.patch(id, base);
    if (
      c.state === "scheduled" &&
      action &&
      action !== "manual" &&
      ((args.cents !== undefined && c.cents !== args.cents) ||
        (args.item !== undefined && c.item !== args.item))
    )
      return claimStop(ctx, id, "Le montant ou l’article a changé.");
    if (!a || !lang || riskHold(x.body, a) || action === "manual")
      return claimStop(ctx, id, note, args.refund);
    if (c.state === "new" && c.ticketId && a.kind === "accept") {
      const due = Math.max(now, x.r.receivedAt + AUTO_REPLY_DELAY);
      await ctx.db.patch(id, { state: "scheduled", nextCheck: due });
      await ctx.scheduler.runAt(due, internal.claimProcessing.process, { id });
      return null;
    }
    if (args.poll) {
      if (!c.ticketId || !c.openedAt || c.effect === "open") return claimStop(ctx, id);
      const authorized = c.effect === "authorize" ? now : c.authorizedAt;
      const reminders = c.reminders + Number(c.effect === "day" || c.effect === "six");
      const state = c.state === "tracking" ? "tracking" : authorized ? "authorized" : "open";
      const deadline = (authorized ?? c.openedAt) + (reminders === 0 ? 6 : 24) * hour;
      await ctx.db.patch(id, {
        state,
        effect: undefined,
        authorizedAt: authorized,
        reminders,
        nextCheck: state === "tracking" ? now + 1800000 : Math.min(now + 300000, deadline),
        preview: undefined,
      });
      if (reminders >= 2 || (state !== "tracking" && now >= deadline && reminders === 1))
        return claimStop(
          ctx,
          id,
          "24 h sans confirmation. Reprendre le dossier et vérifier Flowpallet.",
        );
      return null;
    }
    if (!action || !validMessageId(x.target.message.messageId)) return claimStop(ctx, id);
    const body = signSupportReply(message(lang, action, link), serviceSignature(x.shop, lang));
    const due = x.r.receivedAt + AUTO_REPLY_DELAY;
    if (c.state === "new") {
      await ctx.db.patch(id, {
        state: "scheduled",
        choice: action,
        preview: body,
        nextCheck: Math.max(now, due),
        link,
      });
      await ctx.scheduler.runAt(Math.max(now, due), internal.claimProcessing.process, { id });
      return null;
    }
    if (
      now < due ||
      (c.state === "scheduled" && (c.choice !== action || c.preview !== body)) ||
      (action === "opened" && (!args.ticketId || c.effect !== "open")) ||
      (["booked", "tracking"].includes(action) && !c.authorizedAt)
    )
      return claimStop(ctx, id);
    const wait = ["opened", "booked", "refund", "wear"].includes(action);
    const { message: m, from, to } = x.target;
    if (!validMessageId(m.messageId)) return claimStop(ctx, id);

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
        intent: `claim_${action}`,
        confidence: a.confidence,
        customerLocale: lang,
        requiresAction: false,
      },
      claim: { id, wait, ignoreId: x.parent?.providerId, earlier: x.earlier },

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
      state: "ready",
      replyId,
      choice: action,
      preview: body,
      link,
      nextCheck: undefined,
      effect: undefined,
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
      .query("productClaims")
      .withIndex("by_nextCheck", (q) => q.gt("nextCheck", 0).lte("nextCheck", now))
      .take(30);
    for (const c of rows)
      await ctx.scheduler.runAfter(0, internal.claimProcessing.process, { id: c._id });
    for (const p of await ctx.db
      .query("claimPhotos")
      .withIndex("by_expires", (q) => q.lte("expires", now))
      .take(30)) {
      await ctx.storage.delete(p.storageId);
      await ctx.db.delete(p._id);
    }
    return null;
  },
});
export const photo = internalQuery({
  args: { hash: v.string() },
  returns: v.union(v.null(), v.id("_storage")),
  handler: async (ctx, { hash }) => {
    const p = await ctx.db
      .query("claimPhotos")
      .withIndex("by_hash", (q) => q.eq("hash", hash))
      .unique();
    if (!p || p.expires <= Date.now()) return null;
    const watch = ctx.db.normalizeId("flowWatches", p.claimId);
    if (watch) {
      const w = await ctx.db.get(watch);
      const r = w?.receiptId && (await ctx.db.get(w.receiptId));
      if (!w?.evidence || !r) return null;
      const msg = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
        .unique();
      const c = msg?.conversationId && (await ctx.db.get(msg.conversationId));
      const current = c?.ticketReceiptId && (await ctx.db.get(c.ticketReceiptId));
      return current?.ticketVisible &&
        current.shopId === r.shopId &&
        current.expiresAt > Date.now() &&
        r.expiresAt > Date.now() &&
        r.shopId === w.input.shopId
        ? p.storageId
        : null;
    }
    const claim = ctx.db.normalizeId("productClaims", p.claimId);
    if (!claim) return null;
    const c = await ctx.db.get(claim);
    if (!c || (!c.ticketId && c.effect !== "open")) return null;
    const r = await ctx.db.get(c.receiptId);
    return r && r.expiresAt > Date.now() && r.ticketVisible !== false ? p.storageId : null;
  },
});
export const list = query({
  args: { organizationId: v.id("organizations") },
  returns: v.array(
    v.object({
      id: idType,
      shopId: v.id("shops"),
      shop: v.string(),
      receiptId: v.id("emailReceipts"),
      at: v.number(),
      reason: v.string(),
      note: v.string(),
      state: v.string(),
      ticket: v.optional(v.string()),
      item: v.optional(v.string()),
      reminders: v.number(),
      canStop: v.boolean(),
      urgent: v.boolean(),
      alert: v.boolean(),
    }),
  ),
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId }),
      out = [];
    for (const state of states) {
      const rows = await ctx.db
        .query("productClaims")
        .withIndex("by_organizationId_and_state_and_updatedAt", (q) =>
          q.eq("organizationId", organizationId).eq("state", state),
        )
        .order("desc")
        .take(50);
      for (const c of rows) {
        if (!hasShopAccess(membership, c.shopId) || (state === "done" && c.choice !== "tracking"))
          continue;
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
        out.push({
          id: c._id,
          shopId: c.shopId,
          shop: shop.name,
          receiptId: r._id,
          at: c.updatedAt,
          reason: labels[c.kind],
          note: c.note,
          state,
          ticket: c.ticketId,
          item: c.item,
          reminders: c.reminders,
          canStop:
            r._id === c.receiptId &&
            membership.role !== "viewer" &&
            !c.effect &&
            state !== "review" &&
            state !== "done",
          urgent: c.kind === "danger",
          alert: !!c.alert,
        });
      }
    }
    return out.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at);
  },
});
export const takeover = mutation({
  args: { id: idType },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id);
    if (!c) throw new ConvexError("Unavailable");
    const { membership, profile } = await requireShopMembership(ctx, c.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    const row = c.replyId ? await ctx.db.get(c.replyId) : null;
    if (c.effect || row?.status === "sending") throw new ConvexError("AlreadyStarted");
    if (row?.status === "ready")
      await ctx.db.patch(row._id, { status: "cancelled", reason: "human_takeover" });
    await ctx.db.patch(id, { handledBy: profile._id });
    return claimStop(ctx, id, "Dossier repris par l’équipe.");
  },
});
