import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { ensureHumanReview } from "../humanReviews";
import { cachedOrderContext } from "../orderContext";
import { AUTO_REPLY_WINDOW } from "./automaticReplyPolicy";
import { escalation, type State } from "./claimPolicy";
import { currentClassification } from "./emailReceiptValidators";
import { forReceipt, policy, refundContext } from "./refundDesk";
import { incidentRisk } from "./savIncidents";
import { PROCESS_VERSION } from "./savProcess";
export type Claim = Doc<"productClaims">;
export function claimFor(ctx: QueryCtx, id: Id<"emailReceipts">) {
  return ctx.db
    .query("productClaims")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .unique();
}
export async function claimStop(
  ctx: MutationCtx,
  id: Claim["_id"],
  note = "Envoi suspendu. Vérifier le fil et Flowpallet avant de reprendre.",
  refund = false,
) {
  const c = await ctx.db.get(id);
  if (!c || c.state === "done") return null;
  const now = Date.now();
  await ctx.db.patch(id, {
    state: "review",
    note,
    updatedAt: now,
    nextCheck: undefined,
    token: undefined,
  });
  if (refund && !(await forReceipt(ctx, c.receiptId))) {
    const {
      organizationId,
      shopId,
      receiptId,
      conversationId,
      category,
      orderId,
      generation,
      revision,
      cents,
      lang,
    } = c;
    const watch = !!(
      c.parent &&
      c.choice === "refund" &&
      c.orderId &&
      c.cents &&
      c.cents > 0 &&
      c.lang &&
      c.analysis &&
      !c.analysis.mixed
    );
    const refundId = await ctx.db.insert("refundCases", {
      organizationId,
      shopId,
      receiptId,
      conversationId,
      category,
      orderId,
      generation,
      revision,
      cents,
      lang,
      createdAt: now,
      updatedAt: now,
      state: watch ? "watch" : "review",
      kind: watch ? "status" : "manual",
      parent: watch ? c.parent : undefined,
      nextCheck: watch ? now + 300000 : undefined,
      until: watch ? now + 14 * 86400000 : undefined,
      eligible: false,
      note: `Réclamation produit · ${c.item ?? "Montant à vérifier"} · ${note}`.slice(0, 550),
    });
    if (watch) await ctx.scheduler.runAfter(0, internal.refundProcessing.process, { id: refundId });
  }
  await ensureHumanReview(ctx, c.receiptId);
  return null;
}
export async function registerClaim(ctx: MutationCtx, r: Doc<"emailReceipts">) {
  const cl = currentClassification(r.classification);
  if (!cl || !r.autoReplyEligibility || r.classificationJob || !(await policy(ctx, r, true)))
    return false;
  if (await claimFor(ctx, r._id)) return true;
  const msg = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
  if (!msg?.conversationId || msg.shopId !== r.shopId) return false;
  const conversationId = msg.conversationId;
  const prev = await ctx.db
    .query("productClaims")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .first();
  const danger = escalation(`${msg.subject ?? ""} ${(msg.text ?? "").split(/\n>|-----/)[0]}`);
  const follow =
    prev &&
    prev.shopId === r.shopId &&
    (["photos", "offered"].includes(prev.state) ||
      (prev.state === "review" && prev.choice === "description" && !prev.handledBy));
  if (
    cl.category !== "product_issue" &&
    !follow &&
    !(danger && ["return_exchange", "refund", "other", "product_question"].includes(cl.category))
  )
    return false;
  const cache = await cachedOrderContext(ctx, r, msg);
  const o = cache?.mode === "automatic" && cache.identityMatches ? cache.selected : null;
  const now = Date.now();
  const prior = follow && prev.replyId ? await ctx.db.get(prev.replyId) : null;
  const old = follow ? await ctx.db.get(prev.receiptId) : null;
  const history = follow
    ? await ctx.db
        .query("supportMessages")
        .withIndex("by_conversationId_and_receivedAt", (q) =>
          q.eq("conversationId", conversationId),
        )
        .order("desc")
        .take(4)
    : [];
  const sent =
    history[1]?.direction === "outbound" && history[1].receiptId
      ? await ctx.db.get(history[1].receiptId)
      : null;
  const copyOk =
    !!sent?.gmail?.sent &&
    prior?.providerId &&
    sent.key === `gmail:${r.shopId}:${prior.payload?.from}:${prior.providerId}`;
  const continuing =
    follow &&
    history[0]?._id === msg._id &&
    history[copyOk ? 2 : 1]?.receiptId === prev.receiptId &&
    prior?.status === "sent" &&
    prior.sentAt &&
    prior.sentAt <= r.receivedAt &&
    !prior.approvedBy &&
    prior.claim?.id === prev._id &&
    prev.orderId === o?._id &&
    prev.generation === o?.generation &&
    old &&
    !old.humanReview?.updatedBy &&
    old.humanReview?.status !== "resolved";
  const p = continuing && prev.state === "offered" ? prev : null;
  const id = await ctx.db.insert("productClaims", {
    organizationId: r.organizationId,
    shopId: r.shopId,
    receiptId: r._id,
    conversationId,
    category: cl.category,
    revision: r.autoReplyEligibility.revision,
    orderId: o?._id,
    generation: o?.generation,
    createdAt: now,
    updatedAt: now,
    state: "new",
    kind: danger ? "danger" : "manual",
    note: "Vérification en cours",
    nextCheck: now,
    previous: continuing ? prev._id : undefined,
    spec: p?.spec,
    original: p?.original,
    fingerprint: p?.fingerprint,
    ticketId: p?.ticketId,
    openedAt: p?.openedAt,
    reminders: p?.reminders ?? 0,
    photoCount: p?.photoCount ?? 0,
    item: p?.item,
    cents: p?.cents,
    updatedOrder: o?.sourceUpdatedAt,
  });
  if (continuing)
    await ctx.db.patch(prev._id, {
      state: "done",
      nextCheck: undefined,
      token: undefined,
      updatedAt: now,
    });
  if (danger || (prev && !continuing) || now > r.receivedAt + AUTO_REPLY_WINDOW) {
    await claimStop(
      ctx,
      id,
      danger
        ? "Urgent · Sécurité ou litige. Relire le message et le brouillon avant toute réponse."
        : "Historique ou délai à vérifier.",
    );
  } else await ctx.scheduler.runAfter(0, internal.claimProcessing.process, { id });
  return true;
}
// An unrelated tracking question does not make the first product report a repeat claim.
// Only accept a short, fully visible history of routine tracking for this buyer.
async function followsTracking(
  ctx: QueryCtx,
  c: Claim,
  order: Doc<"shopifyOrders">,
  address: string,
) {
  const messages = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", c.conversationId))
    .order("desc")
    .take(9);
  if (messages.length < 2 || messages.length === 9 || messages[0].receiptId !== c.receiptId)
    return false;
  let inbound = 0;
  for (const m of messages.slice(1)) {
    if (
      !m.receiptId ||
      m.shopId !== c.shopId ||
      m.attachmentCount ||
      !m.expiresAt ||
      m.expiresAt <= Date.now()
    )
      return false;
    const r = await ctx.db.get(m.receiptId);
    if (
      !r ||
      r.shopId !== c.shopId ||
      r.humanReview?.requiresTeamAction ||
      r.humanReview?.editedDraft !== undefined
    )
      return false;
    if (m.direction === "outbound") {
      // Only allow confirmed template replies. Free-form promises stay with the team.
      const prior = await ctx.db
        .query("automaticReplies")
        .withIndex("by_conversationId_and_status", (q) =>
          q.eq("conversationId", c.conversationId).eq("status", "sent"),
        )
        .order("desc")
        .take(8);
      if (
        !prior.some(
          (a) =>
            a.shopId === c.shopId &&
            !a.approvedBy &&
            a.plan?.intent === "status" &&
            a.providerId &&
            a.payload?.to[0] === address &&
            r.key === ["gmail", c.shopId, a.payload.from, a.providerId].join(":"),
        )
      )
        return false;
    } else {
      if (
        m.from.address.toLowerCase() !== address ||
        r.classification?.category !== "order_status" ||
        r.classification.needsReview ||
        r.classification.source !== "ai" ||
        incidentRisk(m.text ?? m.snippet ?? "")
      )
        return false;
      const previous = await cachedOrderContext(ctx, r, m);
      if (
        !previous?.identityMatches ||
        previous.mode !== "automatic" ||
        previous.selected?._id !== order._id
      )
        return false;
      inbound++;
    }
  }
  return inbound > 0;
}
export async function checked(ctx: QueryCtx, c: Claim, row?: Doc<"automaticReplies">) {
  const x = await refundContext(ctx, c, row);
  if (
    !x?.safe ||
    (c.orderId && (!x.verified || x.order?.sourceUpdatedAt !== c.updatedOrder)) ||
    escalation(x.body) ||
    (!c.parent && !c.authorizedAt && Date.now() > x.r.receivedAt + AUTO_REPLY_WINDOW)
  )
    return null;
  if (c.previous) {
    const prev = await ctx.db.get(c.previous);
    if (
      !prev?.replyId ||
      prev.orderId !== c.orderId ||
      prev.conversationId !== c.conversationId ||
      (!c.parent && x.prev?._id !== prev.replyId)
    )
      return null;
    const prior = await ctx.db.get(prev.replyId);
    if (prior?.payload?.to[0] !== x.target.to || prior.claim?.id !== prev._id) return null;
  } else if (
    !c.parent &&
    !x.firstContact &&
    (!x.order ||
      !x.verified ||
      incidentRisk(x.body) ||
      (x.prev && (x.prev.approvedBy || x.prev.plan?.intent !== "status")) ||
      !(await followsTracking(ctx, c, x.order, x.target.to)))
  )
    return null;
  return x;
}
export async function validClaimSend(ctx: QueryCtx, row: Doc<"automaticReplies">) {
  if (!row.claim || !row.payload || row.processVersion !== PROCESS_VERSION) return false;
  const c = await ctx.db.get(row.claim.id);
  if (
    c?.state !== "ready" ||
    c.replyId !== row._id ||
    c.receiptId !== row.receiptId ||
    !c.checkedAt ||
    Date.now() - c.checkedAt > 60000 ||
    row.payload.text !== c.preview
  )
    return false;
  const x = await checked(ctx, c, row);
  return !!x && x.target.to === row.payload.to[0] && x.target.from === row.payload.from;
}
export async function claimSent(ctx: MutationCtx, row: Doc<"automaticReplies">) {
  if (!row.claim) return;
  const c = await ctx.db.get(row.claim.id);
  if (c?.state !== "ready" || c.replyId !== row._id) return;
  const now = Date.now();
  const state: State =
    c.choice === "opened"
      ? "open"
      : c.choice === "offer"
        ? "offered"
        : c.choice === "booked"
          ? "tracking"
          : c.choice === "wear" || c.choice === "refund" || c.choice === "description"
            ? "review"
            : c.choice && ["ask", "label", "missing"].includes(c.choice)
              ? "photos"
              : "done";
  await ctx.db.patch(c._id, {
    state,
    parent: row._id,
    updatedAt: now,
    nextCheck: state === "open" || state === "tracking" ? now + 300000 : undefined,
  });
  if (c.choice === "refund") await claimStop(ctx, c._id, c.note, true);
}
