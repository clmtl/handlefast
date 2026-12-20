import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { ensureHumanReview } from "../humanReviews";
import { cachedOrderContext } from "../orderContext";
import { requestParcel } from "../storefrontTracking";
import { AUTO_REPLY_WINDOW } from "./automaticReplyPolicy";
import { trustedBuyer } from "./changePolicy";
import { emailOrderReferences } from "./commerceModel";
import { currentClassification } from "./emailReceiptValidators";
import { highRisk } from "./identificationPolicy";
import { manualReplyTarget } from "./manualReply";
import { missingContact } from "./missingEmail";
import { policy, refundContext } from "./refundDesk";
import { PROCESS_VERSION } from "./savProcess";
import { shopifyContactAddress } from "./shopifyContact";
export type Inquiry = Doc<"orderInquiries">;
export function inquiryFor(ctx: QueryCtx, id: Id<"emailReceipts">) {
  return ctx.db
    .query("orderInquiries")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .unique();
}
export async function stopInquiry(
  ctx: MutationCtx,
  id: Inquiry["_id"],
  note = "Vérifier la commande et le fil avant de répondre.",
) {
  const c = await ctx.db.get(id);
  if (!c || c.state === "done") return null;
  await ctx.db.patch(id, {
    state: "review",
    note,
    token: undefined,
    nextCheck: undefined,
    updatedAt: Date.now(),
    preview: undefined,
    assessment: undefined,
  });
  await ensureHumanReview(ctx, c.receiptId);
  return null;
}
export async function registerInquiry(ctx: MutationCtx, r: Doc<"emailReceipts">) {
  const cl = currentClassification(r.classification);
  if (!cl || !r.autoReplyEligibility || r.classificationJob || !(await policy(ctx, r, true, true)))
    return false;
  if (await inquiryFor(ctx, r._id)) return true;
  const m = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
  if (!m?.conversationId || m.direction !== "inbound" || m.shopId !== r.shopId) return false;
  const conversationId = m.conversationId;
  const prev = await ctx.db
    .query("orderInquiries")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
    .order("desc")
    .first();
  const follow = prev?.state === "waiting" && prev.shopId === r.shopId;
  if (
    !follow &&
    cl.category !== "order_confirmation" &&
    !(
      cl.category === "order_change" &&
      /(?:adresse (?:e-?mail|mail|électronique)|correo electr[oó]nico|e-?mail[- ]?(?:adresse|address)|indirizzo (?:e-?)?mail|e-mailadres)/i.test(
        m.text ?? "",
      )
    )
  )
    return false;
  const conn = await ctx.db
    .query("shopifyConnections")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  if (!conn) return false;
  const cache = await cachedOrderContext(ctx, r, m);
  // Reserve this precise exception for the second pass at +15 minutes.
  // Leave the ticket visible if live verification does not succeed.
  if (
    !prev &&
    cl.category === "order_confirmation" &&
    !cl.needsReview &&
    cache?.mode === "automatic" &&
    cache.matchedBy === "name" &&
    !cache.candidates.length &&
    cache.selected &&
    missingContact(m, cache.selected, cache.domain)
  ) {
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
      .unique();
    if (settings?.reassessmentSince && r.receivedAt >= settings.reassessmentSince) {
      // Warm the same shop tracker the buyer will open during the 15 minute delay.
      // No response is authorized by this request. The send gate checks both providers.
      const active = cache.shipments.filter((p) => p.active);
      const target = await manualReplyTarget(ctx, r);
      const auth = m.headers.find((h) => h.name === "authentication-results")?.value.trim() ?? "";
      if (
        active.length === 1 &&
        active[0].shopId === r.shopId &&
        target?.to === m.from.address.toLowerCase() &&
        !m.cc.length &&
        !shopifyContactAddress(m) &&
        trustedBuyer(auth, target.to)
      ) {
        await requestParcel(ctx, active[0], Date.now());
      }
      await ensureHumanReview(ctx, r._id);
      return true;
    }
  }
  const o = cache?.mode === "automatic" && cache.identityMatches ? cache.selected : null;
  const now = Date.now();
  const id = await ctx.db.insert("orderInquiries", {
    lookupVersion: 1,
    organizationId: r.organizationId,
    shopId: r.shopId,
    conversationId,
    receiptId: r._id,
    revision: r.autoReplyEligibility.revision,
    category: cl.category,
    generation: conn.generation,
    orderId: o?._id,
    previous: follow ? prev._id : undefined,
    correction: !!(
      follow &&
      prev.action === "change" &&
      prev.correction &&
      prev.generation === conn.generation &&
      !m.attachmentCount
    ),
    lang: follow ? prev.lang : undefined,
    candidate:
      follow && prev.generation === conn.generation ? prev.candidate : cache?.selected?.gid,
    createdAt: now,
    updatedAt: now,
    state: "new",
    nextCheck: now,
    note: "Recherche en cours",
  });
  if (follow) await ctx.db.patch(prev._id, { state: "done", updatedAt: now });
  if (
    (prev && !follow) ||
    (follow && prev.action !== "ask") ||
    m.attachmentCount ||
    now > r.receivedAt + AUTO_REPLY_WINDOW ||
    cache?.mode === "manual"
  ) {
    await stopInquiry(
      ctx,
      id,
      m.attachmentCount || prev?.action === "proof"
        ? "Justificatif ou paiement à vérifier. Ne demander aucune autre donnée bancaire."
        : prev?.action === "change"
          ? "Validation humaine des coordonnées requise."
          : "Historique ou demande à vérifier.",
    );
  } else await ctx.scheduler.runAfter(0, internal.identificationProcessing.process, { id });
  return true;
}
export async function lookupContext(ctx: QueryCtx, c: Inquiry, row?: Doc<"automaticReplies">) {
  const x = await refundContext(ctx, c, row);
  if (
    !x?.safe ||
    x.cache.mode === "manual" ||
    (c.approvedAt ?? x.r.receivedAt) + AUTO_REPLY_WINDOW < Date.now() ||
    highRisk(`${x.body} ${x.target.message.subject ?? ""}`)
  )
    return null;
  const conn = await ctx.db
    .query("shopifyConnections")
    .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
    .unique();
  if (
    !conn ||
    conn.generation !== c.generation ||
    conn.domain !== x.cache.domain ||
    !conn.scopes.includes("read_orders") ||
    conn.error
  )
    return null;
  let earlier = "";
  if (c.previous) {
    const p = await ctx.db.get(c.previous);
    if (
      !p ||
      (p.action !== "ask" &&
        !(p.action === "change" && c.approvedBy && p.candidate === c.candidate)) ||
      !p.replyId ||
      p.shopId !== c.shopId ||
      p.conversationId !== c.conversationId ||
      p.previous ||
      x.prev?._id !== p.replyId ||
      x.prev.approvedBy ||
      x.prev.identification?.id !== p._id ||
      !x.prev.sentAt ||
      x.prev.sentAt > x.r.receivedAt
    )
      return null;
    const pr = await ctx.db.get(p.receiptId);
    if (pr?.humanReview?.updatedBy || pr?.humanReview?.status !== "waiting_customer") return null;
    const chain = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) =>
        q.eq("conversationId", c.conversationId),
      )
      .order("desc")
      .take(3);
    const second = chain[1];
    const copy =
      second?.direction === "outbound" && second.receiptId
        ? await ctx.db.get(second.receiptId)
        : null;
    if (
      copy &&
      (!copy.gmail?.sent ||
        copy.key !== `gmail:${c.shopId}:${x.gmail.mailbox}:${x.prev.providerId}`)
    )
      return null;
    const msg = chain[copy ? 2 : 1];
    if (
      !msg ||
      msg.receiptId !== p.receiptId ||
      msg.direction !== "inbound" ||
      (shopifyContactAddress(msg) ?? msg.from.address.toLowerCase()) !== x.target.to
    )
      return null;
    earlier = msg.text?.slice(0, 4500) ?? "";
  } else if (!x.firstContact) return null;
  const references = emailOrderReferences(x.target.message);
  if (references.length > 1) return null;
  return {
    ...x,
    earlierBody: earlier,
    reference: references[0],
    source: [earlier, x.target.message.subject, x.body].join("\n"),
  };
}
export async function validInquirySend(ctx: QueryCtx, row: Doc<"automaticReplies">) {
  if (!row.identification || !row.payload || row.processVersion !== PROCESS_VERSION) return false;
  const c = await ctx.db.get(row.identification.id);
  if (
    c?.state !== "ready" ||
    c.replyId !== row._id ||
    c.receiptId !== row.receiptId ||
    !c.checkedAt ||
    Date.now() - c.checkedAt > 60000 ||
    row.payload.text !== c.preview ||
    row.payload.to.length !== 1
  )
    return false;
  const x = await lookupContext(ctx, c, row);
  if (
    !x ||
    x.target.to !== row.payload.to[0] ||
    x.target.from !== row.payload.from ||
    x.gmail._id !== c.boundGmail
  )
    return false;
  return (
    c.snapshot === snapshot(x) &&
    (!row.identification.close || !!(x.order && x.verified && x.order.email === x.target.to))
  );
}
export type Context = NonNullable<Awaited<ReturnType<typeof lookupContext>>>;
export function snapshot(x: Context) {
  return JSON.stringify([
    x.target.message._id,
    x.target.message.updatedAt,
    x.target.from,
    x.target.to,
    x.cache.domain,
    x.cache.selected?._id,
    x.cache.selected?.sourceUpdatedAt,
    x.cache.candidates.map((o) => o._id),
    x.cache.shipments.map((s) => [s.number, s.status, s.eventAt, s.error, s.active]),
  ]);
}
export async function inquirySent(ctx: MutationCtx, row: Doc<"automaticReplies">) {
  if (!row.identification) return;
  const c = await ctx.db.get(row.identification.id);
  if (c?.replyId !== row._id || c.state !== "ready") return;
  await ctx.db.patch(c._id, {
    state: row.identification.close ? "done" : "waiting",
    updatedAt: Date.now(),
  });
}
