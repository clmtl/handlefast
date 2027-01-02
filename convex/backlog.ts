import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { waitingReason } from "./lib/answeredCase";
import { AUTO_REPLY_WINDOW, effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { family, ticket, untouched } from "./lib/caseDesk";
import { caseInputs } from "./lib/caseInputs";
import { riskHistory } from "./lib/closurePolicy";
import { sha256 } from "./lib/commerceSecrets";
import { requiresSavApproval } from "./lib/savGate";
import { recordTicketActivity, systemActor } from "./lib/ticketActivity";

const hour = 3600000;
export const enable = internalMutation({
  args: { shops: v.array(v.id("shops")), org: v.id("organizations"), enabled: v.boolean() },
  handler: async (ctx, { shops, org, enabled }) => {
    for (const id of new Set(shops)) {
      const s = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", id))
        .unique();
      if (
        !s ||
        s.organizationId !== org ||
        (enabled &&
          (!s.caseActionsAt ||
            !s.caseFollowupsAt ||
            !effectiveReplyPolicy(s).enabled ||
            requiresSavApproval()))
      )
        throw Error("Inactive shop");
      await ctx.db.patch(s._id, { backlogAt: enabled ? (s.backlogAt ?? Date.now()) : undefined });
    }
    return new Set(shops).size;
  },
});

// Stable boundaries across pages. Only opted-in shops can re-enter the regular
// classifier. No direct sends, overrides of failed sends, or resetting of jobs.
export const scan = internalMutation({
  args: { cursor: v.optional(v.string()), at: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { cursor, at }) => {
    if (requiresSavApproval()) return null;
    const now = at ?? Date.now();
    const page = await ctx.db
      .query("emailReceipts")
      .withIndex("by_ticketVisible_and_receivedAt", (q) =>
        q
          .eq("ticketVisible", true)
          .gte("receivedAt", now - 14 * 24 * hour)
          .lte("receivedAt", now - AUTO_REPLY_WINDOW),
      )
      .paginate({ cursor: cursor ?? null, numItems: 60, maximumBytesRead: 1000000 });
    for (const r of page.page) {
      if (
        !untouched(r) ||
        r.casePending ||
        r.closure ||
        (r.caseNote && !r.humanReview?.requiresTeamAction) ||
        !r.autoReplyEligibility?.eligible ||
        r.recovery?.reviewed ||
        (r.recovery && (r.recovery.tries >= 4 || now - r.recovery.at < 6 * hour))
      )
        continue;
      const s = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
        .unique();
      if (s?.backlogAt && s.caseActionsAt && s.caseFollowupsAt && effectiveReplyPolicy(s).enabled) {
        if (r.caseNote)
          await ctx.scheduler.runAfter(0, internal.backlog.reconsider, {
            id: r._id,
            preview: false,
          });
        else await ctx.scheduler.runAfter(0, internal.backlog.retry, { id: r._id });
      }
    }
    if (!page.isDone)
      await ctx.scheduler.runAfter(1000, internal.backlog.scan, {
        at: now,
        cursor: page.continueCursor,
      });
    return null;
  },
});
export const retry = internalMutation({
  args: { id: v.id("emailReceipts") },
  returns: v.string(),
  handler: async (ctx, { id }) => {
    const t = await ticket(ctx, id),
      now = Date.now();
    if (
      !t ||
      !t.email ||
      !untouched(t.r) ||
      t.r.caseNote ||
      t.r.casePending ||
      t.r.closure ||
      requiresSavApproval()
    )
      return "protected";
    const { r } = t,
      old = r.recovery;
    const s = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (
      !s?.backlogAt ||
      !s.caseFollowupsAt ||
      !s.caseActionsAt ||
      !effectiveReplyPolicy(s).enabled ||
      s.organizationId !== r.organizationId ||
      old?.reviewed ||
      now - r.receivedAt < AUTO_REPLY_WINDOW ||
      now - r.receivedAt > 14 * 24 * hour ||
      (old && (old.tries >= 4 || now - old.at < 6 * hour))
    )
      return "protected";
    const peers = await family(ctx, t);
    if (peers.limited || peers.list.length !== 1) return "related";
    const latest = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", t.c._id))
      .order("desc")
      .first();
    if (latest?._id !== t.m._id) return "changed";
    const attempts = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .take(10);
    if (
      attempts.length === 10 ||
      attempts.some(
        (x) =>
          x.acceptanceUncertain ||
          x.status !== "cancelled" ||
          x.attempts ||
          x.providerId ||
          x.sentAt,
      )
    )
      return "answered";
    const mark = { at: now, tries: (old?.tries ?? 0) + 1, key: old?.key };
    await ctx.db.patch(id, { recovery: mark });
    const input = await caseInputs(ctx, id, false);
    if (!input?.key) return "review";
    if (old?.key === input.key && old.tries !== 2) return "unchanged"; // One bounded retry after transient model failure.
    await ctx.db.patch(id, { recovery: { ...mark, key: input.key } });
    await ctx.scheduler.runAfter(0, internal.caseReading.follow, { id });
    return "scheduled";
  },
});

// Operator-reviewed disposition. A preview is invalid after any change of
// thread, agent, provider evidence or specialist job. No mail is sent here.
export const route = internalMutation({
  args: {
    id: v.id("emailReceipts"),
    primary: v.optional(v.id("emailReceipts")),
    mode: v.union(
      v.literal("link"),
      v.literal("review"),
      v.literal("done"),
      v.literal("wait"),
      v.literal("external"),
      v.literal("withdrawal"),
    ),
    note: v.string(),
    wake: v.optional(v.number()),
    confirm: v.optional(v.string()),
  },
  returns: v.object({ state: v.string(), key: v.optional(v.string()) }),
  handler: async (ctx, { id, primary, mode, note, wake, confirm }) => {
    const t = await ticket(ctx, id),
      h = t?.r.humanReview,
      now = Date.now();
    if (
      !t ||
      !h ||
      requiresSavApproval() ||
      !note.trim() ||
      note.length > 450 ||
      h.status === "resolved" ||
      t.r.casePending ||
      t.r.relatedRequest ||
      t.r.receivedAt > now - 900000 ||
      !!primary !== (mode === "link") ||
      (wake && (mode !== "wait" || wake <= now || wake > now + 72 * hour))
    )
      return { state: "protected" };
    const s = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", t.r.shopId))
      .unique();
    if (
      !s?.caseActionsAt ||
      s.organizationId !== t.r.organizationId ||
      !effectiveReplyPolicy(s).enabled
    )
      return { state: "inactive" };
    const other = primary ? await ticket(ctx, primary) : null;
    if (
      primary &&
      (!other ||
        other.r.shopId !== t.r.shopId ||
        other.r.organizationId !== t.r.organizationId ||
        !t.email ||
        t.email !== other.email ||
        primary === id ||
        other.r.relatedRequest ||
        other.r.humanReview?.status !== "open" ||
        (t.order && other.order && t.order._id !== other.order._id))
    )
      return { state: "identity" };
    const proof: unknown[] = [];
    for (const a of other ? [t, other] : [t]) {
      const { r, c, m } = a,
        review = r.humanReview;
      if (
        !review ||
        review.updatedBy ||
        review.draftUpdatedBy ||
        review.editedDraft !== undefined ||
        review.job ||
        r.triageUpdatedBy ||
        r.classificationJob ||
        r.classificationUpdatedBy ||
        r.gmail?.sent
      )
        return { state: "edited" };
      const last = await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c._id))
        .order("desc")
        .first();
      if (last?._id !== m._id) return { state: "changed" };
      const replies = await ctx.db
        .query("automaticReplies")
        .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
        .order("desc")
        .take(25);
      if (
        replies.length === 25 ||
        replies.some(
          (z) =>
            z.acceptanceUncertain ||
            !(
              (z.status === "sent" && z.sentAt && z.providerId) ||
              (["cancelled", "failed"].includes(z.status) &&
                !z.attempts &&
                !z.sentAt &&
                !z.providerId) ||
              (z.status === "failed" && z.reason === "provider_rejected" && !z.providerId)
            ),
        )
      )
        return { state: "sending" };
      proof.push([
        r,
        c.updatedAt,
        m._id,
        a.email,
        a.order?._id,
        a.order?.sourceUpdatedAt,
        replies.map((z) => [z._id, z.status, z.providerId]),
      ]);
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
            (j) =>
              !["closed", "done", "review", "dismissed"].includes(
                "state" in j ? j.state : j.stage,
              ) ||
              ("nextCheck" in j && !!j.nextCheck) ||
              ("next" in j && !!j.next),
          )
        )
          return { state: "active" };
        proof.push(jobs);
      }
      if (
        a === t &&
        mode === "wait" &&
        !replies.some((z) => z.status === "sent" && z.payload?.to[0] === a.email)
      ) {
        const w =
          a.order &&
          (await ctx.db
            .query("flowWatches")
            .withIndex("by_orderId_and_started", (q) => q.eq("orderId", a.order!._id))
            .order("desc")
            .first());
        if (
          !wake ||
          !w?.nextCheck ||
          w.receiptId !== id ||
          w.escalated ||
          w.uncertain ||
          w.decision ||
          wake > w.started + 72 * hour
        )
          return { state: "no_reply" };
        proof.push([w._id, w.started]);
      }
    }
    const sent = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .take(10);
    const prior = sent.filter((z) => z.status === "sent");
    const withdrawal = mode === "withdrawal" ? prior[0]?._id : undefined;
    if (
      mode === "withdrawal" &&
      (!withdrawal ||
        prior.length !== 1 ||
        !t.order ||
        prior[0].plan?.intent !== "case_followup" ||
        !prior[0].reassessment?.caseKey ||
        !prior[0].sentAt ||
        !t.cache?.shipments.some(
          (p) =>
            p.active &&
            p.status === "Delivered" &&
            p.milestones?.delivered &&
            p.milestones.delivered > prior[0].sentAt!,
        ) ||
        !untouched(t.r))
    )
      return { state: "ineligible" };
    const key = await sha256(
      JSON.stringify([proof, mode, note, primary, wake, s.autoReplyRevision]),
    );
    if (!confirm) return { state: "preview", key };
    if (confirm !== key) return { state: "changed" };
    const status =
      mode === "review"
        ? "open"
        : mode === "done" || mode === "link"
          ? "resolved"
          : "waiting_customer";
    const due = now + 1000;
    await ctx.db.patch(id, {
      humanReview: {
        ...h,
        status,
        updatedAt: now,
        requiresTeamAction: status === "open" ? true : undefined,
      },
      caseNote: note,
      recovery: { at: now, tries: 0, reviewed: true, withdrawal, wake },
      ...(primary
        ? { relatedRequest: primary, automationBlock: "duplicate_request" as const }
        : {}),
      ...(withdrawal
        ? {
            casePending: {
              reply: withdrawal,
              due,
              topic: "withdrawal",
              order: t.order?._id,
              label: note,
            },
          }
        : {}),
    });
    await ctx.db.patch(t.c._id, {
      status: status === "resolved" ? "closed" : status === "open" ? "open" : "pending",
      updatedAt: now,
    });
    await recordTicketActivity(ctx, t.r, "status_changed", systemActor, note);
    if (other) await recordTicketActivity(ctx, other.r, "ticket_updated", systemActor, note);
    if (withdrawal)
      await ctx.scheduler.runAt(due, internal.automaticReplies.checkPending, { id, due });
    if (wake) await ctx.scheduler.runAt(wake, internal.backlog.wake, { id, wake });
    return { state: status };
  },
});
export const wake = internalMutation({
  args: { id: v.id("emailReceipts"), wake: v.number() },
  returns: v.null(),
  handler: async (ctx, { id, wake }) => {
    const t = await ticket(ctx, id),
      h = t?.r.humanReview;
    if (
      !t ||
      !h ||
      t.r.recovery?.wake !== wake ||
      Date.now() < wake ||
      h.status !== "waiting_customer" ||
      h.updatedBy ||
      h.draftUpdatedBy ||
      h.job ||
      h.editedDraft !== undefined ||
      t.r.casePending ||
      t.r.relatedRequest
    )
      return null;
    const note = "Échéance de vérification atteinte. " + (t.r.caseNote ?? "");
    await ctx.db.patch(id, {
      caseNote: note,
      recovery: { ...t.r.recovery, wake: undefined, waiting: undefined },
      humanReview: { ...h, status: "open", requiresTeamAction: true, updatedAt: Date.now() },
    });
    await ctx.db.patch(t.c._id, { status: "open", updatedAt: Date.now() });
    await recordTicketActivity(ctx, t.r, "status_changed", systemActor, note);
    return null;
  },
});

// A confirmed, supervised response may ask the customer for a choice or
// report a live supplier investigation. Never send a second message here.
export const reconsider = internalMutation({
  args: { id: v.id("emailReceipts"), preview: v.boolean() },
  returns: v.string(),
  handler: async (ctx, { id, preview }) => {
    const t = await ticket(ctx, id),
      now = Date.now();
    if (
      !t?.email ||
      !untouched(t.r) ||
      !t.r.caseNote ||
      !t.r.humanReview?.requiresTeamAction ||
      t.r.casePending ||
      t.r.recovery?.reviewed ||
      t.r.closure ||
      requiresSavApproval()
    )
      return "protected";
    const { r, c, m, order } = t,
      h = t.r.humanReview;
    const s = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (
      !s?.backlogAt ||
      !s.caseActionsAt ||
      !s.caseFollowupsAt ||
      !effectiveReplyPolicy(s).enabled ||
      s.organizationId !== r.organizationId ||
      r.receivedAt < now - 14 * 24 * hour ||
      m.cc.length ||
      m.replyTo.some((a) => a.address.toLowerCase() !== t.email)
    )
      return "protected";
    const latest = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .first();
    const replies = await ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
      .order("desc")
      .take(10);
    const a = replies[0];
    if (
      latest?._id !== m._id ||
      !a ||
      a.status !== "sent" ||
      !a.sentAt ||
      a.sentAt < r.receivedAt ||
      a.sendProvider !== "gmail" ||
      !a.providerId ||
      a.approvedBy ||
      a.shopId !== r.shopId ||
      a.conversationId !== c._id ||
      a.revision !== effectiveReplyPolicy(s).revision ||
      !a.reassessment?.caseKey ||
      a.reassessment.teamNote !== r.caseNote ||
      a.plan?.intent !== "case_followup" ||
      !a.payload ||
      a.payload.to.length !== 1 ||
      a.payload.to[0] !== t.email ||
      a.returnStep ||
      a.claim ||
      a.refund ||
      a.change ||
      a.acceptanceUncertain ||
      replies.length >= 10 ||
      replies
        .slice(1)
        .some(
          (z) =>
            z.status !== "cancelled" ||
            z.attempts ||
            z.sentAt ||
            z.providerId ||
            z.acceptanceUncertain,
        )
    )
      return "not_applicable";
    const category = r.classification?.category ?? "";
    const body = (m.text ?? "")
      .split(/\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----)/i)[0]
      .trim();
    if (
      !body ||
      riskHistory(body + " " + (m.subject ?? "")) ||
      r.classification?.needsReview ||
      !r.autoReplyEligibility?.eligible ||
      r.classification?.source !== "ai" ||
      !order ||
      order.cancelled ||
      order.financialStatus !== "PAID" ||
      Number(order.refunded) ||
      s.stockNotices?.some((x) => x.order === order._id)
    )
      return "review";
    const peers = await family(ctx, t);
    if (
      peers.limited ||
      peers.list.some((p) => p.r._id !== id && p.r.humanReview?.status !== "resolved")
    )
      return "related";
    const w = await ctx.db
      .query("flowWatches")
      .withIndex("by_orderId_and_started", (q) => q.eq("orderId", order._id))
      .order("desc")
      .first();
    if (
      w &&
      (w.decision ||
        w.escalated ||
        w.started + 72 * hour <= now ||
        w.uncertain ||
        w.reserved ||
        w.failures >= 3 ||
        w.stage === "Cancel")
    )
      return "escalated";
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
          (j) => !["closed", "done", "dismissed"].includes("state" in j ? j.state : j.stage),
        )
      )
        return "specialist";
    }
    const customer = waitingReason(category, body, a.payload.text);
    const supplier =
      w?.nextCheck &&
      w.receiptId === id &&
      !w.supplierHuman &&
      !w.claim &&
      ["order_status", "delivery_issue", "tracking_issue"].includes(category) &&
      !m.attachmentCount &&
      !/rembours|reembols|refund|erstatt|adresse|direcci[oó]n|address|anschrift|urgent|express|délai|deadline/i.test(
        body + " " + r.caseNote,
      );
    if (!customer && !supplier) return "review";
    const due = Math.min(a.sentAt + 72 * hour, w?.nextCheck ? w.started + 72 * hour : Infinity);
    if (due <= now) return "escalated";
    const kind = customer ?? "supplier";
    if (preview) return kind;
    await ctx.db.patch(id, {
      recovery: { reviewed: true, tries: 0, at: now, wake: due, waiting: kind },
      humanReview: {
        ...h,
        status: "waiting_customer",
        requiresTeamAction: undefined,
        updatedAt: now,
      },
    });
    await ctx.db.patch(c._id, { status: "pending", updatedAt: now });
    await ctx.scheduler.runAt(due, internal.backlog.wake, { id, wake: due });
    await recordTicketActivity(
      ctx,
      r,
      "status_changed",
      systemActor,
      customer
        ? "Réponse confirmée. Attente du choix du client."
        : "Réponse confirmée. Suivi fournisseur en cours.",
    );
    return kind;
  },
});
