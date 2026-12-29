import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { reviewStatuses } from "./lib/humanReviewPolicy";
import { humanActor, recordTicketActivity } from "./lib/ticketActivity";

export async function latestSavReceipt(
  ctx: QueryCtx | MutationCtx,
  conversationId: Id<"supportConversations">,
) {
  const now = Date.now();
  const messages = ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
      q.eq("conversationId", conversationId).eq("direction", "inbound"),
    )
    .order("desc");
  for await (const message of messages) {
    if (!message.receiptId || (message.expiresAt ?? 0) <= now) continue;
    const receipt = await ctx.db.get(message.receiptId);
    if (
      receipt?.triage?.bucket === "sav" &&
      receipt.status === "processed" &&
      receipt.expiresAt > now
    )
      return receipt;
  }
  return null;
}

// The list indexes contain only the newest SAV inbound receipt of each conversation.
export async function refreshTicket(
  ctx: MutationCtx,
  conversationId: Id<"supportConversations">,
  followUpId?: Id<"emailReceipts">,
) {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;
  const latest = await latestSavReceipt(ctx, conversationId);
  const previousId = conversation.ticketReceiptId;
  const previous = previousId && previousId !== latest?._id ? await ctx.db.get(previousId) : null;
  if (previous?.ticketVisible) await ctx.db.patch(previous._id, { ticketVisible: false });
  if (latest && !latest.ticketVisible) await ctx.db.patch(latest._id, { ticketVisible: true });

  const previousReview = previous?.humanReview;
  if (
    latest &&
    latest._id === followUpId &&
    previousReview &&
    (previousReview.status === "in_progress" ||
      (previousReview.status === "open" && previousReview.requiresTeamAction))
  ) {
    const { createdAt, updatedBy, reason } = previousReview;
    await ctx.db.patch(latest._id, {
      humanReview: {
        status: "open",
        requiresTeamAction: true,
        reason,
        createdAt,
        updatedAt: Date.now(),
        updatedBy,
      },
    });
  }
  if (previousId !== latest?._id)
    await ctx.db.patch(conversationId, { ticketReceiptId: latest?._id });
  return latest;
}

export async function markTicketAnswered(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  approvedBy?: Id<"profiles">,
) {
  if (receipt.triage?.bucket !== "sav" || receipt.expiresAt <= Date.now()) return;
  const now = Date.now();
  const review = receipt.humanReview;
  await ctx.db.patch(receipt._id, {
    humanReview: {
      status: "waiting_customer",
      reason: review?.reason ?? "auto_reply_disabled",
      createdAt: review?.createdAt ?? now,
      updatedAt: now,
      updatedBy: approvedBy ?? review?.updatedBy,
    },
  });
  if (approvedBy && review?.status !== "waiting_customer")
    await recordTicketActivity(
      ctx,
      receipt,
      "status_changed",
      humanActor(approvedBy),
      reviewStatuses.waiting_customer,
    );
}

export const migrateInProgress = internalMutation({
  args: {
    table: v.union(v.literal("emailReceipts"), v.literal("automaticReplies")),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    nextCursor: v.union(v.string(), v.null()),
    changed: v.number(),
    ticketsMoved: v.number(),
  }),
  handler: async (ctx, { table, cursor }) => {
    const pagination = { cursor, numItems: 150, maximumBytesRead: 2 * 1024 * 1024 };
    let changed = 0;
    let ticketsMoved = 0;
    if (table === "automaticReplies") {
      const page = await ctx.db.query(table).paginate(pagination);
      for (const reply of page.page) {
        if (reply.ticketStatusAfterReply !== "in_progress") continue;
        await ctx.db.patch(reply._id, { ticketStatusAfterReply: "open" });
        changed++;
      }
      return { nextCursor: page.isDone ? null : page.continueCursor, changed, ticketsMoved };
    }
    const now = Date.now();
    const page = await ctx.db.query(table).paginate(pagination);
    for (const receipt of page.page) {
      const review = receipt.humanReview;
      if (!review) continue;
      const proposal = review.proposal;
      const recommendation = proposal?.recommendation;
      const migrateStatus = review.status === "in_progress";
      const migrateAfterReply =
        proposal !== undefined && recommendation?.afterReply === "in_progress";
      if (!migrateStatus && !migrateAfterReply) continue;
      await ctx.db.patch(receipt._id, {
        humanReview: {
          ...review,
          ...(migrateStatus && { status: "open", requiresTeamAction: true }),
          ...(migrateAfterReply && {
            proposal: {
              ...proposal,
              recommendation: { ...recommendation, afterReply: "open" },
            },
          }),
        },
      });
      if (migrateStatus && receipt.ticketVisible && receipt.expiresAt > now) ticketsMoved++;
      changed++;
    }
    return { nextCursor: page.isDone ? null : page.continueCursor, changed, ticketsMoved };
  },
});

export const backfill = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ nextCursor: v.union(v.string(), v.null()) }),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("emailReceipts").paginate({ cursor, numItems: 60 });
    const now = Date.now();
    for (const receipt of page.page) {
      if (
        receipt.triage?.bucket !== "sav" ||
        receipt.status !== "processed" ||
        receipt.expiresAt <= now
      )
        continue;
      const message = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
        .first();
      if (message?.direction === "outbound") continue;
      const latest = message?.conversationId
        ? await refreshTicket(ctx, message.conversationId)
        : receipt;
      if (latest?._id !== receipt._id) {
        if (receipt.ticketVisible !== false)
          await ctx.db.patch(receipt._id, { ticketVisible: false });
        continue;
      }
      if (!message?.conversationId && !receipt.ticketVisible)
        await ctx.db.patch(receipt._id, { ticketVisible: true });
      const review = latest.humanReview;
      if (!review || review.status === "resolved") {
        const reply = await ctx.db
          .query("automaticReplies")
          .withIndex("by_receiptId", (q) => q.eq("receiptId", latest._id))
          .order("desc")
          .first();
        if (
          reply?.status === "sent" &&
          reply.sentAt &&
          (!review || review.updatedAt === reply.sentAt)
        )
          await markTicketAnswered(ctx, latest);
      }
    }
    return { nextCursor: page.isDone ? null : page.continueCursor };
  },
});

// Used for a single incoming email confirmed to be a continuation sent under a new subject.
export const mergeSingleMessageTicket = internalMutation({
  args: { sourceId: v.id("supportConversations"), targetId: v.id("supportConversations") },
  returns: v.boolean(),
  handler: async (ctx, { sourceId, targetId }) => {
    if (sourceId === targetId) return false;
    const [source, target] = await Promise.all([ctx.db.get(sourceId), ctx.db.get(targetId)]);
    if (
      !source ||
      !target ||
      source.shopId !== target.shopId ||
      source.customerEmail !== target.customerEmail ||
      source.orderGid
    )
      throw new ConvexError("TicketsDoNotMatch");
    const messages = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", sourceId))
      .take(2);
    if (!messages.length) return false;
    const [message] = messages;
    const relatedReply = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId_and_status", (q) => q.eq("conversationId", sourceId))
      .first();
    if (
      messages.length !== 1 ||
      message.direction !== "inbound" ||
      !message.receiptId ||
      relatedReply ||
      !(await latestSavReceipt(ctx, targetId))
    )
      throw new ConvexError("TicketMergeUnavailable");
    const receipt = await ctx.db.get(message.receiptId);
    if (receipt?.triage?.bucket !== "sav") throw new ConvexError("TicketMergeUnavailable");
    const now = Date.now();
    await ctx.db.patch(message._id, { conversationId: targetId, updatedAt: now });
    await ctx.db.patch(targetId, {
      lastMessageAt: Math.max(target.lastMessageAt, message.receivedAt),
      updatedAt: now,
    });
    await refreshTicket(ctx, sourceId);
    await refreshTicket(ctx, targetId);
    return true;
  },
});

import { resolveAnsweredCopy } from "./lib/relatedRequest";
export const reconcileCopies = internalMutation({
  args: { primary: v.id("emailReceipts"), preview: v.optional(v.boolean()) },
  handler: async (ctx, { primary, preview }) => {
    const copies = await ctx.db
      .query("emailReceipts")
      .withIndex("by_relatedRequest", (q) => q.eq("relatedRequest", primary))
      .take(10);
    let resolved = 0;
    for (const r of copies) if (await resolveAnsweredCopy(ctx, r, preview)) resolved++;
    return resolved;
  },
});

import { aiActor } from "./lib/ticketActivity";

// Operator-confirmed silent resolutions never generate an outbound message.
// The supplier check is external (personal WhatsApp) and must be fresh.
export const reviewedResolution = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    evidence: v.union(
      v.object({
        kind: v.literal("reviewedThread"),
        primary: v.id("emailReceipts"),
        order: v.string(),
        original: v.string(),
        newer: v.string(),
      }),
      v.object({ kind: v.literal("answeredCopy"), primary: v.id("emailReceipts") }),
      v.object({
        kind: v.literal("dimensions"),
        askedAt: v.number(),
        silenceCheckedAt: v.number(),
      }),
    ),
  },
  handler: async (ctx, { receiptId, evidence }) => {
    const r = await ctx.db.get(receiptId),
      h = r?.humanReview,
      now = Date.now();
    if (
      !r?.ticketVisible ||
      r.status !== "processed" ||
      r.triage?.bucket !== "sav" ||
      r.expiresAt <= now ||
      h?.status !== "open" ||
      h.updatedBy ||
      h.editedDraft !== undefined ||
      h.job
    )
      return false;
    const message = (id: Id<"emailReceipts">) =>
      ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
        .unique();
    const m = await message(receiptId);
    if (!m?.conversationId || m.direction !== "inbound" || m.shopId !== r.shopId) return false;
    const c = await ctx.db.get(m.conversationId);
    if (c?.ticketReceiptId !== receiptId) return false;
    const latest = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .first();
    if (latest?._id !== m._id) return false;
    const old = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .take(10);
    if (
      old.length === 10 ||
      old.some(
        (a) =>
          (a.attempts &&
            !(
              evidence.kind === "reviewedThread" &&
              a.status === "failed" &&
              a.reason === "provider_rejected" &&
              !a.sentAt
            )) ||
          a.providerId ||
          a.acceptanceUncertain ||
          !["cancelled", "failed"].includes(a.status),
      )
    )
      return false;
    let note: string;
    if (evidence.kind === "dimensions") {
      if (
        r.classification?.category !== "product_question" ||
        !/(?:dimension|maße|abmessung|medidas|afmetingen)/iu.test(m.text ?? "") ||
        m.attachmentCount ||
        evidence.askedAt < r.receivedAt ||
        evidence.silenceCheckedAt < evidence.askedAt + 86400000 ||
        evidence.silenceCheckedAt > now ||
        now - evidence.silenceCheckedAt > 300000 ||
        old.some((a) => a.product?.answeredAt)
      )
        return false;
      note =
        "Dimensions demandées au fournisseur. Aucune réponse après 24 h, vérification effectuée. Aucun mail envoyé.";
    } else {
      const p = await ctx.db.get(evidence.primary),
        pm = await message(evidence.primary);
      if (
        !p ||
        !pm?.conversationId ||
        p.organizationId !== r.organizationId ||
        p._id === receiptId ||
        p.expiresAt <= now ||
        pm.shopId !== p.shopId ||
        p.humanReview?.status !== "waiting_customer"
      )
        return false;
      const reply = await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", p._id))
        .order("desc")
        .first();
      if (
        reply?.status !== "sent" ||
        reply.sendProvider !== "gmail" ||
        !reply.providerId ||
        reply.payload?.to[0] !== pm.from.address.toLowerCase() ||
        !reply.sentAt ||
        reply.sentAt <= r.receivedAt
      )
        return false;
      if (evidence.kind === "reviewedThread") {
        const main = await ctx.db.get(pm.conversationId);
        if (
          !p.ticketVisible ||
          p.shopId !== r.shopId ||
          main?.ticketReceiptId !== p._id ||
          pm.direction !== "inbound" ||
          pm.conversationId === m.conversationId ||
          pm.receivedAt <= m.receivedAt ||
          pm.receivedAt - m.receivedAt > 3 * 86400000 ||
          m.from.address.toLowerCase() !== pm.from.address.toLowerCase() ||
          m.attachmentCount ||
          h.draftUpdatedBy ||
          !m.text?.trim() ||
          m.text.trim() !== evidence.original ||
          pm.text?.trim().split(/\r?\n\r?\n/)[0] !== evidence.newer ||
          !evidence.newer ||
          !(
            (r.classification?.category === "delivery_issue" &&
              p.classification?.category === "delivery_issue") ||
            (r.classification?.category === "return_exchange" &&
              p.classification?.category === "product_issue")
          )
        )
          return false;
        const orders = await ctx.db
          .query("shopifyOrders")
          .withIndex("by_shopId_and_email", (q) =>
            q.eq("shopId", r.shopId).eq("email", m.from.address.toLowerCase()),
          )
          .take(2);
        if (
          orders.length !== 1 ||
          orders[0].name !== evidence.order ||
          orders[0].organizationId !== r.organizationId
        )
          return false;
        const rows = await ctx.db
          .query("automaticReplies")
          .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
          .order("desc")
          .take(20);
        if (
          rows.length === 20 ||
          rows.some(
            (x) => x.acceptanceUncertain || !["cancelled", "failed", "sent"].includes(x.status),
          )
        )
          return false;
        note =
          "Demande reprise dans le fil plus récent de la même commande. Réponse Gmail vérifiée. Le dossier principal reste actif.";
      } else {
        const orig = m.headers
          .find((x) => x.name === "x-handlefast-original-message-id")
          ?.value.trim();
        if (
          orig &&
          p.gmail &&
          p.shopId === r.shopId &&
          orig === pm.messageId &&
          m.headers.some((x) => x.name === "x-handlefast-spam" && x.value === "gmail") &&
          m.headers.some(
            (x) =>
              x.name === "x-handlefast-original-from" &&
              x.value.toLowerCase() === pm.from.address.toLowerCase(),
          )
        ) {
          note = "Copie du relais Gmail. Réponse envoyée sur le message original authentifié.";
        } else {
          if (
            r.automationBlock !== "duplicate_request" ||
            !m.text ||
            m.text.trim().length < 55 ||
            m.from.address.toLowerCase() !== pm.from.address.toLowerCase()
          )
            return false;
          const related = await ctx.db
            .query("supportMessages")
            .withIndex("by_conversationId_and_receivedAt", (q) =>
              q.eq("conversationId", pm.conversationId),
            )
            .order("desc")
            .take(10);
          if (
            !related.some(
              (x) =>
                x.direction === "inbound" &&
                x.from.address === m.from.address &&
                x.text?.trim() === m.text?.trim() &&
                x.attachmentCount === m.attachmentCount &&
                Math.abs(x.receivedAt - m.receivedAt) < 86400000,
            )
          )
            return false;
          note = "Demande identique déjà traitée dans le fil principal. Envoi Gmail vérifié.";
        }
      }
    }
    await ctx.db.patch(receiptId, {
      humanReview: { ...h, status: "resolved", requiresTeamAction: undefined, updatedAt: now },
    });
    await ctx.db.patch(c._id, { status: "closed", updatedAt: now });
    await recordTicketActivity(ctx, r, "status_changed", aiActor, note);
    return true;
  },
});

import { family, ticket, untouched } from "./lib/caseDesk";
import { sha256 } from "./lib/commerceSecrets";
import { systemActor } from "./lib/ticketActivity";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";

export const stockNotice = internalMutation({
  args: {
    shop: v.id("shops"),
    order: v.id("shopifyOrders"),
    line: v.string(),
    sku: v.string(),
    variant: v.string(),
    supplierVariant: v.string(),
    clear: v.boolean(),
  },
  returns: v.boolean(),
  handler: async (ctx, { shop, clear, ...notice }) => {
    const s = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", shop))
      .unique();
    const o = await ctx.db.get(notice.order);
    if (
      !s?.caseActionsAt ||
      o?.shopId !== shop ||
      (!clear &&
        !o.items.some(
          (x) => x.id === notice.line && x.variant === notice.variant && x.sku === notice.sku,
        ))
    )
      return false;
    const list = (s.stockNotices ?? []).filter(
      (n) => n.order !== notice.order || n.line !== notice.line,
    );
    if (!clear) list.push(notice);
    if (list.length > 100) return false;
    await ctx.db.patch(s._id, { stockNotices: list });
    return true;
  },
});

// An operator can acknowledge that an older topic is covered by the primary.
// Keep messages and attachments available through the order, never delete evidence.
export const groupReviewed = internalMutation({
  args: {
    primary: v.id("emailReceipts"),
    copy: v.id("emailReceipts"),
    note: v.string(),
    confirm: v.optional(v.string()),
  },
  returns: v.object({ state: v.string(), key: v.optional(v.string()) }),
  handler: async (ctx, { primary, copy, note, confirm }) => {
    const t = await ticket(ctx, primary);
    const blocked = { state: "protected" };
    if (
      !t?.order ||
      !t.email ||
      !note.trim() ||
      note.length > 400 ||
      t.r.relatedRequest ||
      !t.r.humanReview ||
      t.r.humanReview.job ||
      t.r.humanReview.updatedBy ||
      t.r.humanReview.draftUpdatedBy ||
      t.r.humanReview.editedDraft !== undefined ||
      t.r.humanReview.status === "resolved"
    )
      return blocked;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", t.r.shopId))
      .unique();
    if (!settings?.caseActionsAt || !effectiveReplyPolicy(settings).enabled) return blocked;
    const { list, limited } = await family(ctx, t);
    const other = list.find((x) => x.r._id === copy);
    if (
      limited ||
      !other ||
      copy === primary ||
      !untouched(other.r) ||
      !other.r.humanReview ||
      other.r.closure ||
      other.r.receivedAt > Date.now() - 900000
    )
      return blocked;
    const proof = [];
    for (const a of [t, other]) {
      const last = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", a.c._id))
        .order("desc")
        .first();
      const replies = await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", a.r._id))
        .take(10);
      if (
        last?._id !== a.m._id ||
        replies.length === 10 ||
        replies.some(
          (z) =>
            z.acceptanceUncertain ||
            z.approvedBy ||
            !(
              (z.status === "cancelled" && !z.attempts && !z.providerId) ||
              (a === t && z.status === "sent" && z.providerId && z.payload?.to[0] === t.email)
            ),
        )
      )
        return blocked;
      const answered = replies.some((z) => z.status === "sent");
      if (
        a === t &&
        !answered &&
        (t.r.receivedAt < other.r.receivedAt || a.r.humanReview?.status !== "open")
      )
        return blocked;
      proof.push([
        a.r._id,
        a.r.humanReview?.updatedAt,
        a.m._id,
        a.m.attachmentCount,
        replies.map((x) => [x._id, x.status]),
      ]);
    }
    for (const table of [
      "refundCases",
      "productClaims",
      "returnParcels",
      "orderInquiries",
    ] as const) {
      const jobs = await ctx.db
        .query(table)
        .withIndex("by_conversationId", (q) => q.eq("conversationId", other.c._id))
        .take(10);
      if (
        jobs.length >= 10 ||
        jobs.some(
          (x) => !["closed", "done", "dismissed"].includes("state" in x ? x.state : x.stage),
        )
      )
        return { state: "specialist" };
    }
    const key = await sha256(
      JSON.stringify([proof, note, t.order._id, t.order.sourceUpdatedAt, list.map((x) => x.r._id)]),
    );
    if (!confirm) return { state: "preview", key };
    if (key !== confirm) return { state: "changed" };
    const now = Date.now();
    await ctx.db.patch(copy, {
      relatedRequest: primary,
      automationBlock: "duplicate_request",
      caseNote: note,
      humanReview: {
        ...other.r.humanReview,
        updatedAt: now,
        status: "resolved",
        requiresTeamAction: undefined,
      },
    });
    await ctx.db.patch(other.c._id, { status: "closed", updatedAt: now });
    await ctx.db.patch(primary, { caseNote: note });
    for (const a of [t, other])
      await recordTicketActivity(ctx, a.r, "ticket_updated", systemActor, note);
    return { state: "linked" };
  },
});

import { pitch, shortThanks, pendingDeliveryCheck } from "./lib/caseDesk";
import { TRIAGE_VERSION } from "./lib/emailTriagePolicy";
import { requiresSavApproval } from "./lib/savGate";

// Read-only preview is bound to the exact ticket, conversation and outstanding work.
export const routeCase = internalMutation({
  args: {
    receiptId: v.id("emailReceipts"),
    note: v.optional(v.string()),
    continueWatch: v.optional(v.boolean()),
    urgent: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
    automatic: v.optional(v.boolean()),
  },
  returns: v.object({ state: v.string(), key: v.optional(v.string()) }),
  handler: async (ctx, { receiptId, note, urgent, confirm, automatic, continueWatch }) => {
    const t = await ticket(ctx, receiptId),
      now = Date.now(),
      hold = { state: "protected" };
    if (
      !t ||
      !untouched(t.r) ||
      !t.r.humanReview ||
      requiresSavApproval() ||
      // An internal note on an already flagged case neither sends nor resolves it.
      (t.r.receivedAt + 900000 > now && (!note || !t.r.humanReview.requiresTeamAction || urgent)) ||
      (continueWatch && (!note || automatic || urgent)) ||
      t.r.expiresAt <= now ||
      (note && note.length > 460)
    )
      return hold;
    const { r, c, m, order } = t,
      h = t.r.humanReview;
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (
      !settings?.caseActionsAt ||
      !effectiveReplyPolicy(settings).enabled ||
      (automatic && (note || urgent || r.receivedAt < settings.caseActionsAt))
    )
      return hold;
    const last = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .first();
    if (last?._id !== m._id) return hold;
    const attempts = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(20);
    if (
      attempts.length === 20 ||
      attempts.some(
        (x) => x.acceptanceUncertain || !["cancelled", "failed", "sent"].includes(x.status),
      )
    )
      return hold;
    const watch = order
      ? await ctx.db
          .query("flowWatches")
          .withIndex("by_orderId_and_started", (q) => q.eq("orderId", order._id))
          .order("desc")
          .first()
      : null;
    if (
      urgent &&
      (!watch ||
        watch.receiptId !== receiptId ||
        watch.reminders ||
        watch.reserved ||
        watch.lease ||
        !watch.nextCheck ||
        watch.uncertain)
    )
      return hold;
    // A customer follow-up changes the active receipt. Only transfer the
    // pending logistics check after operator review of the new message.
    if (continueWatch) {
      if (
        !watch?.receiptId ||
        !order ||
        !t.email ||
        !h.requiresTeamAction ||
        !pendingDeliveryCheck(watch, r.receivedAt, now) ||
        order.cancelled ||
        order.financialStatus !== "PAID" ||
        Number(order.refunded) ||
        m.attachmentCount ||
        m.cc.length ||
        !["other", "delivery_issue", "order_status", "tracking_issue"].includes(
          r.classification?.category ?? "",
        ) ||
        attempts[0]?.receiptId !== watch.receiptId ||
        attempts[0]?.status !== "sent" ||
        !["case_followup", "auto_case_tracking", "auto_case_deadline"].includes(
          attempts[0]?.plan?.intent ?? "",
        ) ||
        attempts[0]?.sendProvider !== "gmail" ||
        !attempts[0]?.providerId ||
        attempts[0]?.payload?.to[0] !== t.email ||
        !attempts[0]?.sentAt ||
        attempts[0].sentAt >= r.receivedAt
      )
        return hold;
      const old = await ctx.db.get(watch.receiptId);
      if (
        !old ||
        old.ticketVisible ||
        old.shopId !== r.shopId ||
        old.organizationId !== r.organizationId ||
        !old.caseNote ||
        !untouched(old)
      )
        return hold;
    }
    let mode = "decision";
    if (!note) {
      if (
        !t.email ||
        !m.text ||
        m.attachmentCount ||
        m.cc.length ||
        r.classification?.source !== "ai" ||
        r.classification.needsReview ||
        r.caseNote ||
        attempts.some((x) => x.receiptId === r._id || (x.sentAt && x.sentAt >= r.receivedAt))
      )
        return hold;
      for (const table of [
        "refundCases",
        "productClaims",
        "returnParcels",
        "orderInquiries",
      ] as const) {
        const jobs = await ctx.db
          .query(table)
          .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
          .take(8);
        if (
          jobs.length >= 8 ||
          jobs.some(
            (x) => !["closed", "done", "dismissed"].includes("state" in x ? x.state : x.stage),
          )
        )
          return hold;
      }
      if (
        r.classification.category === "other" &&
        !t.cache?.selected &&
        !t.cache?.candidates.length &&
        pitch(m.text) &&
        (!automatic ||
          (attempts.length === 0 &&
            !m.inReplyTo &&
            !m.references.length &&
            (r.classification.confidence ?? 0) >= 0.98 &&
            !h.requiresTeamAction))
      )
        mode = "commercial";
      else if (
        r.classification.category === "closure" &&
        shortThanks(m.text) &&
        r.closure?.state === "review" &&
        !r.closure.supplier &&
        (r.classification.confidence ?? 0) >= 0.98 &&
        h.proposal?.source === "ai" &&
        (h.proposal.confidence ?? 0) >= 0.98 &&
        h.proposal.recommendation?.action === "resolve" &&
        !h.requiresTeamAction &&
        order &&
        !order.cancelled &&
        !Number(order.refunded) &&
        !watch?.nextCheck &&
        !settings.stockNotices?.some((x) => x.order === order._id)
      ) {
        const { list, limited } = await family(ctx, t);
        const active = t.cache?.shipments.filter((x) => x.active) ?? [];
        if (
          limited ||
          list.some((x) => x.r._id !== receiptId && x.r.humanReview?.status !== "resolved") ||
          active.length !== 1 ||
          active[0].status !== "Delivered" ||
          active[0].error
        )
          return hold;
        const suppliers = await ctx.db
          .query("supplierCases")
          .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", r.shopId).eq("gid", order.gid))
          .take(8);
        if (suppliers.length >= 8 || suppliers.some((x) => x.nextCheck || x.state !== "closed"))
          return hold;
        const prev = attempts[0];
        if (
          !prev?.sentAt ||
          prev.status !== "sent" ||
          prev.sendProvider !== "gmail" ||
          !prev.providerId ||
          prev.payload?.to[0] !== t.email ||
          prev.ticketStatusAfterReply !== "waiting_customer" ||
          prev.refund ||
          prev.returnStep ||
          prev.change ||
          prev.claim ||
          prev.reassessment?.teamNote
        )
          return hold;
        mode = "thanks";
      } else return hold;
    }
    const key = await sha256(
      JSON.stringify([
        receiptId,
        m._id,
        m.updatedAt,
        h.updatedAt,
        mode,
        note,
        urgent,
        continueWatch,
        watch?.receiptId,
        watch?.reminders,
        watch?._id,
        watch?.observed,
        order?.sourceUpdatedAt,
        attempts.map((a) => [a._id, a.status]),
      ]),
    );
    if (!automatic && !confirm) return { state: mode, key };
    if (!automatic && confirm !== key) return { state: "changed" };
    if (urgent && watch) await ctx.db.patch(watch._id, { urgentOnce: true });
    if (continueWatch && watch) {
      // Preserve the clock, hash, reminder count and pause. A new read must
      // agree with the prior snapshot, after the inbound message delay.
      await ctx.db.patch(watch._id, { receiptId, nextCheck: Math.max(now, r.receivedAt + 900000) });
    }
    const label =
      note ??
      (mode === "commercial"
        ? "Proposition commerciale hors SAV. Conservée dans Autres."
        : "Remerciement sans demande restante. Clôture silencieuse après vérification de la livraison.");
    if (mode === "decision") {
      await ctx.db.patch(r._id, {
        caseNote: label,
        humanReview: { ...h, updatedAt: now, requiresTeamAction: true },
      });
    } else {
      await ctx.db.patch(r._id, {
        caseNote: label,
        humanReview: { ...h, updatedAt: now, status: "resolved", requiresTeamAction: undefined },
        ...(mode === "commercial"
          ? {
              ticketVisible: false,
              triage: {
                bucket: "other" as const,
                reason: "commercial",
                version: TRIAGE_VERSION,
                source: "rules" as const,
              },
              triageUpdatedAt: now,
            }
          : { closure: r.closure && { ...r.closure, state: "done" as const, key: undefined } }),
      });
      await ctx.db.patch(c._id, {
        status: "closed",
        updatedAt: now,
        ...(mode === "commercial" ? { ticketReceiptId: undefined } : {}),
      });
    }
    await recordTicketActivity(ctx, r, "ticket_updated", systemActor, label);
    return { state: mode };
  },
});
