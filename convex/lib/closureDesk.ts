import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { AUTO_REPLY_WINDOW, type EmailPayload, validMessageId } from "./automaticReplyPolicy";
import { trustedBuyer } from "./changePolicy";
import { family, ticket } from "./caseDesk";
import { riskHistory } from "./closurePolicy";
import { currentClassification } from "./emailReceiptValidators";
import { manualReplyTarget } from "./manualReply";
import { policy } from "./refundDesk";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./savProcess";
import { shopifyContactAddress } from "./shopifyContact";
import { gmailConnection } from "./shopSender";
import { aiActor, recordTicketActivity } from "./ticketActivity";

type Receipt = Doc<"emailReceipts">;
export const running = (r: Receipt) =>
  !!r.closure && ["scheduled", "checking", "notifying"].includes(r.closure.state);
async function enabled(ctx: QueryCtx, r: Receipt) {
  const c = currentClassification(r.classification),
    h = r.humanReview;
  if (
    c?.category !== "closure" ||
    c.source !== "ai" ||
    c.needsReview ||
    !Number.isFinite(c.confidence) ||
    (c.confidence ?? 0) < 0.98 ||
    (c.confidence ?? 2) > 1 ||
    r.classificationJob ||
    r.triageUpdatedBy ||
    r.classificationUpdatedBy ||
    r.automaticReplySuppressed ||
    (r.receivedAt + AUTO_REPLY_WINDOW < Date.now() &&
      !(
        r.closure &&
        r.closure.due > r.receivedAt + AUTO_REPLY_WINDOW &&
        r.closure.due <= Date.now() &&
        Date.now() - r.closure.due < 180000 &&
        Date.now() - r.receivedAt < 7 * 86400000
      )) ||
    h?.updatedBy ||
    h?.draftUpdatedBy ||
    h?.editedDraft !== undefined ||
    h?.job ||
    (h && h.status !== "open") ||
    !(await policy(ctx, r, true, true))
  )
    return false;
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  return !!s?.closuresActivatedAt && r.receivedAt >= s.closuresActivatedAt;
}
export async function scheduleClosure(ctx: MutationCtx, r: Receipt) {
  if (r.closure) return running(r);
  if (!(await enabled(ctx, r))) return false;
  const due = r.receivedAt + AUTO_REPLY_DELAY,
    token = crypto.randomUUID();
  await ctx.db.patch(r._id, { closure: { state: "scheduled", due, token } });
  const args = { receiptId: r._id, token };
  await ctx.scheduler.runAt(Math.max(due, Date.now()), internal.closureProcessing.process, args);
  await ctx.scheduler.runAt(Math.max(due, Date.now()) + 180000, internal.closures.expire, args);
  return true;
}
export async function stopClosure(ctx: MutationCtx, r: Receipt) {
  if (r.closure && (running(r) || r.closure.state === "ready")) {
    await ctx.db.patch(r._id, { closure: { ...r.closure, state: "review", key: undefined } });
    await recordTicketActivity(
      ctx,
      r,
      "workflow_changed",
      aiActor,
      "Process 10 · Vérification par l’équipe requise.",
    );
  }
}
const clean = (s: string) =>
  s
    .split(
      /(?:\n>|-----Original Message-----|\nOn .+ wrote:|\nLe .+ écrit\s?:|\nEl .+ escribió:|\nAm .+ schrieb|\nOp .+ schreef|\nIl .+ ha scritto|\nEm .+ escreveu)/i,
    )[0]
    .trim();
export async function context(ctx: QueryCtx, r: Receipt, outgoing?: Doc<"automaticReplies">) {
  if (!r.closure || !(await enabled(ctx, r))) return null;
  const t = await manualReplyTarget(ctx, r);
  if (!t) return null;
  const { message: m, conversationId, from, to } = t;
  const chat = await ctx.db.get(conversationId),
    shop = await ctx.db.get(r.shopId),
    g = await gmailConnection(ctx, r.shopId);
  const auth =
    m.headers.find((h) => h.name.toLowerCase() === "authentication-results")?.value.trim() ?? "";
  if (
    !chat ||
    chat.shopId !== r.shopId ||
    chat.status === "closed" ||
    chat.ticketReceiptId !== r._id ||
    !shop ||
    !g ||
    g.sendProblem ||
    g.scanSince ||
    g.mailbox !== from ||
    !from.endsWith("@gmail.com") ||
    !m.text ||
    m.shopId !== r.shopId ||
    !validMessageId(m.messageId) ||
    m.attachmentCount ||
    m.cc.length ||
    m.to.length !== 1 ||
    m.from.address.toLowerCase() !== to ||
    !trustedBuyer(auth, to) ||
    shopifyContactAddress(m) ||
    chat.customerEmail !== to ||
    m.receivedAt !== r.receivedAt ||
    r.gmail?.sent
  )
    return null;
  const body = clean(m.text);
  if (!body || body.length > 1500 || riskHistory(`${body} ${m.subject}`)) return null;
  const msgs = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .take(33);
  const rows = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .take(33);
  if (msgs.length > 32 || rows.length > 32 || msgs[0]._id !== m._id) return null;
  const history: { at: number; role: string; text: string }[] = [];
  const sent = rows
    .filter((z) => z._id !== outgoing?._id && z.status === "sent")
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
  if (
    rows.some(
      (z) =>
        z.shopId !== r.shopId ||
        (z._id !== outgoing?._id && !["sent", "cancelled", "failed"].includes(z.status)),
    )
  )
    return null;
  for (const z of sent) {
    if (
      !z.sentAt ||
      z.sentAt >= m.receivedAt ||
      !z.payload ||
      z.payload.to.length !== 1 ||
      z.payload.to[0] !== to
    )
      return null;
    history.push({ role: "shop", at: z.sentAt, text: z.payload.text });
  }
  for (const entry of msgs.slice(1)) {
    if (entry.receivedAt >= m.receivedAt || entry.shopId !== r.shopId) return null;
    if (entry.direction === "inbound") {
      if ((shopifyContactAddress(entry) ?? entry.from.address.toLowerCase()) !== to || !entry.text)
        return null;
    } else if (entry.direction === "outbound") {
      if (entry.to.length !== 1 || entry.to[0].address.toLowerCase() !== to || !entry.text)
        return null;
      const copy = entry.receiptId && (await ctx.db.get(entry.receiptId));
      if (
        copy &&
        sent.some((z) => z.providerId && copy.key === `gmail:${r.shopId}:${from}:${z.providerId}`)
      )
        continue;
    } else return null;
    history.push({
      role: entry.direction === "inbound" ? "customer" : "shop",
      at: entry.receivedAt,
      text: clean(entry.text),
    });
  }
  history.sort((a, b) => a.at - b.at);
  const prev = history.at(-1);
  if (
    history.some((x) => riskHistory(x.text)) ||
    history.reduce((s, x) => s + x.text.length, 0) > 26000
  )
    return null;
  const cache = await cachedOrderContext(ctx, r, m);
  if (
    !cache ||
    cache.mode === "manual" ||
    cache.limited ||
    cache.unmatchedReference ||
    !cache.lastSuccessfulSync ||
    Date.now() - cache.lastSuccessfulSync > 86400000 ||
    (!cache.selected && cache.candidates.length) ||
    (cache.selected && !cache.identityMatches)
  )
    return null;
  const o = cache.selected;
  if (o && o.shopId !== r.shopId) return null;
  const refunds = await ctx.db
    .query("refundCases")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .take(15);
  const claims = await ctx.db
    .query("productClaims")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .take(15);
  const lookups = await ctx.db
    .query("orderInquiries")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .take(15);
  const byOrder = o
    ? await ctx.db
        .query("refundCases")
        .withIndex("by_order", (q) => q.eq("orderId", o._id))
        .take(15)
    : [];
  const products = o
    ? await ctx.db
        .query("productClaims")
        .withIndex("by_orderId", (q) => q.eq("orderId", o._id))
        .take(15)
    : [];
  const cases = o
    ? await ctx.db
        .query("supplierCases")
        .withIndex("by_shopId_and_gid", (q) => q.eq("shopId", r.shopId).eq("gid", o.gid))
        .take(12)
    : [];
  if (
    [refunds, claims, lookups, byOrder, products].some((x) => x.length === 15) ||
    cases.length === 12
  )
    return null;
  const payments = [...refunds, ...byOrder];
  const parcel = await ctx.db
    .query("returnParcels")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .first();
  const blocked =
    !!(parcel && parcel.stage !== "done") ||
    payments.some((c) => !["done", "dismissed"].includes(c.state) || c.kind === "dispute") ||
    [...claims, ...products].some(
      (c) =>
        c.state !== "done" ||
        c.kind === "danger" ||
        ["booked", "tracking"].includes(c.choice ?? ""),
    ) ||
    lookups.some((c) => c.state !== "done");
  const last = sent[0];
  const active = cases.filter((x) => x.state !== "closed" || x.nextCheck);
  const c = active[0];
  const supplier =
    active.length === 1 &&
    c.ticketId &&
    ["open", "reminded"].includes(c.state) &&
    !c.change &&
    !c.urgent &&
    [3, 5, 7, 8].includes(c.reason) &&
    c.input.shopId === r.shopId &&
    c.input.gid === o?.gid &&
    c.input.domain === cache.domain &&
    c.input.name === o?.name &&
    c.replyId === last?._id &&
    last?.incident?.reason === c.reason &&
    last.payload?.from === from &&
    last.gmailConnectionId === g._id
      ? c
      : null;
  const prior = last ? await ctx.db.get(last.receiptId) : null;
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  let unresolved = false;
  if (settings?.caseActionsAt) {
    const t = await ticket(ctx, r._id);
    if (!t) return null;
    const siblings = await family(ctx, t);
    unresolved =
      siblings.limited ||
      siblings.list.some((x) => x.r._id !== r._id && x.r.humanReview?.status !== "resolved");
    if (t.order) {
      const watch = await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", t.order!._id))
        .order("desc")
        .first();
      unresolved ||=
        !!watch?.nextCheck || !!settings.stockNotices?.some((x) => x.order === t.order?._id);
    }
  }
  const conflict =
    unresolved ||
    !!(active.length && !supplier) ||
    !!(
      last?.incident?.reason &&
      !supplier &&
      !outgoing &&
      last.ticketStatusAfterReply === "open"
    ) ||
    !!(last?.change && last.ticketStatusAfterReply === "open") ||
    !!last?.returnStep ||
    !!(last?.ticketStatusAfterReply === "open" && !supplier && !outgoing) ||
    !!(last?.claim?.wait || last?.refund?.wait) ||
    !!(r.humanReview?.requiresTeamAction && !supplier && !(outgoing && r.closure.supplier)) ||
    !!(
      supplier &&
      (!prior?.humanReview?.requiresTeamAction ||
        prior.humanReview.updatedBy ||
        prior.humanReview.editedDraft !== undefined)
    );
  const key = JSON.stringify([
    g._id,
    from,
    to,
    m._id,
    m.updatedAt,
    r.classificationUpdatedAt,
    chat.orderGid,
    msgs.map((v) => [v._id, v.updatedAt]),
    rows.filter((v) => v._id !== outgoing?._id).map((v) => [v._id, v.status]),
    o?._id,
    o?.sourceUpdatedAt,
    o?.total,
    o?.cancelled,
    o?.currency,
    o?.fulfillmentStatus,
    cache.domain,
    cache.candidates.map((c) => c._id),
    o?.generation,
    o?.refunded,
    o?.financialStatus,
    cache.shipments.map((s) => [s.number, s.active, s.status, s.eventAt, s.error]),
    ...payments.map((v) => [v._id, v.state, v.updatedAt]),
    ...[...claims, ...products].map((v) => [v._id, v.state, v.updatedAt]),
    ...lookups.map((v) => [v._id, v.state, v.updatedAt]),
    ...cases.map((v) => [v._id, v.state, v.ticketId]),
  ]);
  const payload: EmailPayload = {
    from,
    to: [to],
    reply_to: from,
    text: "",
    subject: `Re: ${(m.subject ?? "")
      .replace(/[\r\n]/g, " ")
      .replace(/^re:\s*/i, "")
      .slice(0, 450)}`,
    headers: {
      "In-Reply-To": m.messageId,
      References: [...m.references, m.messageId].filter(validMessageId).slice(-20).join(" "),
      "Auto-Submitted": "auto-replied",
      "X-HandleFast-Auto-Reply": "yes",
    },
  };
  const order = o
    ? {
        domain: cache.domain,
        gid: o.gid,
        generation: o.generation,
        name: o.name,
        shopId: r.shopId,
        email: to,
        placed: o.placedAt,
        refunded: Math.round(Number(o.refunded) * 100),
        status: o.financialStatus,
        total: Math.round(Number(o.total) * 100),
        currency: o.currency,
        cancelled: o.cancelled,
      }
    : undefined;
  const shipment = cache.shipments.filter((s) => s.active);
  return {
    r,
    shop,
    g,
    t,
    body,
    history,
    prev,
    last,
    order,
    o,
    shipment,
    supplier,
    blocked,
    conflict,
    key,
    payload,
    conversationId,
    payments,
  };
}
export async function validClosureSend(ctx: QueryCtx, row: Doc<"automaticReplies">) {
  const r = await ctx.db.get(row.receiptId);
  if (
    r?.closure?.state !== "ready" ||
    !r.closure.checkedAt ||
    Date.now() - r.closure.checkedAt > 60000 ||
    row.processVersion !== PROCESS_VERSION ||
    !row.payload ||
    row.attempts ||
    row.approvedBy
  )
    return false;
  const x = await context(ctx, r, row);
  return (
    !!x &&
    !x.blocked &&
    !x.conflict &&
    !x.supplier &&
    x.key === r.closure.key &&
    row.conversationId === x.conversationId &&
    x.t.to === row.payload.to[0] &&
    row.payload.to.length === 1 &&
    x.t.from === row.payload.from
  );
}

// A new inbound replaces ticketVisible. Preserve outstanding tasks and link them to
// the current conversation, without transferring any authority to act on an older email.
export async function visibleTask(
  ctx: QueryCtx,
  c: Pick<Doc<"refundCases">, "conversationId" | "shopId" | "receiptId">,
) {
  const original = await ctx.db.get(c.receiptId);
  if (
    !original ||
    original.shopId !== c.shopId ||
    original.expiresAt <= Date.now() ||
    original.triage?.bucket !== "sav"
  )
    return null;
  if (original.ticketVisible !== false) return original;
  const chat = await ctx.db.get(c.conversationId);
  if (chat?.shopId !== c.shopId || !chat.ticketReceiptId || chat.status === "closed") return null;
  const latest = await ctx.db.get(chat.ticketReceiptId);
  if (
    latest?.shopId !== c.shopId ||
    latest.classification?.category !== "closure" ||
    latest.receivedAt <= original.receivedAt ||
    !latest.ticketVisible
  )
    return null;
  return latest;
}
