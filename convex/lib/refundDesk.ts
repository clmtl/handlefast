import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { AUTO_REPLY_WINDOW, effectiveReplyPolicy, validMessageId } from "./automaticReplyPolicy";
import { trustedBuyer } from "./changePolicy";
import { classificationReasons } from "./emailClassificationPolicy";
import { currentClassification } from "./emailReceiptValidators";
import { humanReviewContext } from "./humanReviewContext";
import { manualReplyTarget } from "./manualReply";
import { currentParcel, matches } from "./parcelDesk";
import { day, risky } from "./refundPolicy";
import { containsPrivateOrderLink, hasDirectTrackingLink } from "./savDelivery";
import { requiresSavApproval } from "./savGate";
import { PROCESS_VERSION } from "./savProcess";
import { shopifyContactAddress } from "./shopifyContact";
import { gmailConnection } from "./shopSender";
import { trackingUpdateShop } from "./storefrontTrackingShops";

export type Case = Doc<"refundCases">;
export function forReceipt(ctx: QueryCtx, id: Id<"emailReceipts">) {
  return ctx.db
    .query("refundCases")
    .withIndex("by_receipt", (q) => q.eq("receiptId", id))
    .unique();
}
export async function policy(
  ctx: QueryCtx,
  r: Doc<"emailReceipts">,
  claims = false,
  identification = false,
) {
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const p = effectiveReplyPolicy(s);
  return !!(
    (!identification ||
      (s?.identificationActivatedAt && r.receivedAt >= s.identificationActivatedAt)) &&
    (!claims || (s?.claimsActivatedAt && r.receivedAt >= s.claimsActivatedAt)) &&
    s?.refundsActivatedAt &&
    s.productsActivatedAt &&
    p.enabled &&
    !requiresSavApproval() &&
    r.receivedAt >= Math.max(s.refundsActivatedAt, s.autoReplyActivatedAt ?? Infinity) &&
    r.autoReplyEligibility?.eligible &&
    r.autoReplyEligibility.revision === p.revision &&
    r.status === "processed" &&
    r.source === undefined &&
    !r.proactiveNoticeId &&
    r.triage?.bucket === "sav" &&
    r.expiresAt > Date.now() &&
    r.ticketVisible !== false
  );
}
export async function registerRefund(
  ctx: MutationCtx,
  r: Doc<"emailReceipts">,
  parent?: Doc<"automaticReplies">,
) {
  const category = currentClassification(r.classification)?.category;
  if (!parent && category !== "refund" && category !== "return_exchange") return false;
  if (
    !(await policy(ctx, r)) ||
    r.classificationJob ||
    !r.autoReplyEligibility ||
    (r.receivedAt + AUTO_REPLY_WINDOW < Date.now() && !parent)
  )
    return false;
  if (await forReceipt(ctx, r._id)) return true;
  const msg = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
  if (!msg?.conversationId || msg.shopId !== r.shopId) return false;
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const enabled = !!(
    !parent &&
    settings?.parcelsActivatedAt &&
    r.receivedAt >= settings.parcelsActivatedAt &&
    settings.closuresActivatedAt
  );
  const conversationId = msg.conversationId;
  const parcel = enabled
    ? await ctx.db
        .query("returnParcels")
        .withIndex("by_conversationId", (q) => q.eq("conversationId", conversationId))
        .order("desc")
        .first()
    : null;
  const parcelJob =
    enabled &&
    (r.classification?.reason === classificationReasons.return_in_progress ||
      (parcel && parcel.stage !== "done") ||
      (category === "return_exchange" && msg.attachmentCount > 0) ||
      /preuve (?:de |d.)?(?:dépôt|envoi|expédition)|formulaire (?:rempli|complété)|justificante de (?:envío|devolución)|renvoyé (?:le|mon|la|ma)|colis retour|retour (?:est|a été) arrivé|étiquette de retour|rücksendeschein|einlieferungsbeleg|return label|sent (?:it|the parcel) back/i.test(
        (msg.text ?? "").split(/\n>|On .+ wrote:|Le .+ écrit\s?:/i)[0],
      ));
  if (!parent && category !== "refund" && !parcelJob) return false;
  const now = Date.now();
  const accepted = parent?.returnStep?.action === "accepted" ? parent.returnStep : null;
  const cancel = parent?.change?.kind === "cancel";
  if (parent && ((!accepted && !cancel) || parent.approvedBy || parent.receiptId !== r._id))
    return false;
  const cached = await cachedOrderContext(ctx, r, msg);
  const o = cached?.identityMatches && cached.mode === "automatic" ? cached.selected : null;
  const bound = !!(
    o && (accepted ? accepted.orderId === o._id : cancel && parent?.change?.input?.gid === o.gid)
  );
  const cents = accepted?.offer ? Math.round((accepted.cents * accepted.offer) / 100) : undefined;
  const watch = !!(bound && parent?.providerId && parent.sentAt);
  const id = await ctx.db.insert("refundCases", {
    receiptId: r._id,
    shopId: r.shopId,
    organizationId: r.organizationId,
    conversationId: msg.conversationId,
    category,
    parcelJob: parcelJob || undefined,
    kind: parcelJob ? "returned" : accepted ? "accept" : cancel ? "cancelled" : "manual",
    revision: r.autoReplyEligibility.revision,
    createdAt: now,
    updatedAt: now,
    orderId: o?._id,
    generation: o?.generation,
    lang: parent?.plan?.customerLocale ?? undefined,
    offer: accepted?.offer,
    cents,
    parent: parent?._id,
    state: watch ? "watch" : parent ? "review" : "new",
    note: accepted
      ? "Accord client reçu. Valider et effectuer le remboursement dans Shopify."
      : cancel
        ? "Attendre la confirmation de l’annulation avant tout remboursement."
        : "Vérification en cours",
    nextCheck: watch ? now + 300000 : parent ? undefined : now + 120000,
    until: now + 14 * day,
    token: undefined,
    eligible: watch,
  });
  if (!parent) await ctx.scheduler.runAfter(0, internal.refundProcessing.process, { id });
  return true;
}
export async function refundContext(
  ctx: QueryCtx,
  c: Case | Doc<"productClaims"> | Doc<"orderInquiries">,
  reply?: Doc<"automaticReplies">,
) {
  const r = await ctx.db.get(c.receiptId);
  const parcelJob = "parcelJob" in c && c.parcelJob;
  if (parcelJob) {
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
      .unique();
    if (
      !settings?.parcelsActivatedAt ||
      !settings.closuresActivatedAt ||
      (r?.receivedAt ?? 0) < settings.parcelsActivatedAt
    )
      return null;
  }
  const identification = "lookupVersion" in c;
  const claim = "photoCount" in c;
  if (
    !r ||
    c.organizationId !== r.organizationId ||
    c.shopId !== r.shopId ||
    !(await policy(ctx, r, claim || identification, identification)) ||
    r.classificationJob ||
    c.revision !== r.autoReplyEligibility?.revision ||
    r.humanReview?.updatedBy ||
    r.humanReview?.editedDraft !== undefined ||
    (r.humanReview && r.humanReview.status !== "open")
  )
    return null;
  const cl = currentClassification(r.classification);
  if (!cl || cl.category !== c.category) return null;
  const shop = await ctx.db.get(r.shopId);
  const chat = await ctx.db.get(c.conversationId);
  const gmail = await gmailConnection(ctx, r.shopId);
  if (
    !shop ||
    !chat ||
    chat.shopId !== r.shopId ||
    chat.status === "closed" ||
    (chat.ticketReceiptId && chat.ticketReceiptId !== r._id) ||
    !gmail ||
    gmail.sendProblem ||
    gmail.scanSince ||
    !gmail.mailbox.endsWith("@gmail.com")
  )
    return null;
  const last = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .order("desc")
    .first();
  if (last?._id !== (reply?._id ?? c.parent)) return null;
  const parent = c.parent ? await ctx.db.get(c.parent) : null;
  if (
    c.parent &&
    (!parent?.providerId ||
      parent.status !== "sent" ||
      parent.approvedBy ||
      parent.processVersion !== PROCESS_VERSION ||
      parent.receiptId !== r._id ||
      parent.gmailConnectionId !== gmail._id ||
      parent.ticketStatusAfterReply !== "open")
  )
    return null;
  const earlier =
    claim && parent
      ? (
          await ctx.db
            .query("automaticReplies")
            .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
            .order("desc")
            .take(5)
        )
          .filter(
            (z) =>
              z.claim?.id === c._id &&
              z.status === "sent" &&
              !z.approvedBy &&
              z.gmailConnectionId === gmail._id &&
              !!z.providerId,
          )
          .map((z) => z.providerId as string)
      : [];
  const target = await manualReplyTarget(
    ctx,
    r,
    parent?.providerId ? { id: parent.providerId, earlier, mailbox: gmail.mailbox } : undefined,
  );
  if (
    !target ||
    target.conversationId !== c.conversationId ||
    target.from !== gmail.mailbox ||
    (parent && parent.payload?.to[0] !== target.to)
  )
    return null;
  const m = target.message;
  if (
    m.shopId !== r.shopId ||
    !validMessageId(m.messageId) ||
    (!m.text && !(parcelJob && m.attachmentCount)) ||
    (m.text?.length ?? 0) > 30000 ||
    hasDirectTrackingLink(m.subject ?? "") ||
    containsPrivateOrderLink(m.subject ?? "")
  )
    return null;
  const auth = m.headers.find((h) => h.name === "authentication-results")?.value.trim() ?? "";
  const contact = shopifyContactAddress(m);
  const verified = !contact && trustedBuyer(auth, target.to);
  const form =
    contact &&
    /^(?:mx\.google\.com|amazonses\.com);/i.test(auth) &&
    /\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(auth);
  const text = (m.text ?? "")
    .split(
      /(?:\n>|-----|On .+ wrote:|Le .+ écrit\s?:|El .+ escribió:|Am .+ schrieb|Op .+ schreef|Il .+ ha scritto|Em .+ escreveu)/i,
    )[0]
    .trim();
  const safe = !!(
    (verified || form) &&
    cl.source === "ai" &&
    !cl.needsReview &&
    (cl.confidence ?? 0) >= 0.95 &&
    (cl.confidence ?? 2) <= 1 &&
    (text.length > 0 || !!(parcelJob && m.attachmentCount)) &&
    text.length < 5000 &&
    !r.automaticReplySuppressed &&
    (!r.humanReview?.requiresTeamAction ||
      !!parent ||
      (identification && c.correction && c.approvedBy)) &&
    !r.humanReview?.job &&
    (!m.attachmentCount ||
      ((parcelJob || claim || (parent?.claim && c.category === "product_issue")) &&
        m.attachmentCount <= 3)) &&
    (claim
      ? !/ignore (all|les)|system prompt|instructions?|iban|cvv|[0-9]{12,}|paypal|klarna|arnaque|menace|fraud/i.test(
          `${text} ${m.subject}`,
        )
      : identification ||
        (parcelJob
          ? !risky([text, m.subject].join(" ").replace(/\b(?=[A-Z0-9]*\d{4})[A-Z0-9]{8,32}\b/g, ""))
          : !risky(`${text} ${m.subject}`)))
  );
  const cache = await cachedOrderContext(ctx, r, m);
  if (
    !cache ||
    !trackingUpdateShop(cache.domain) ||
    !cache.lastSuccessfulSync ||
    cache.lastSuccessfulSync < Date.now() - day
  )
    return null;
  const o = cache.mode === "automatic" && cache.identityMatches ? cache.selected : null;
  if (
    c.orderId &&
    (!o || o.generation !== c.generation || o._id !== c.orderId || o.email !== target.to)
  )
    return null;
  const cal = await ctx.db
    .query("deliveryPolicies")
    .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
    .unique();
  const prior = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId_and_status", (q) =>
      q.eq("conversationId", c.conversationId).eq("status", "sent"),
    )
    .order("desc")
    .first();
  const prev =
    prior && prior.shopId === r.shopId && prior.payload?.to[0] === target.to ? prior : null;
  const lastReturn = o
    ? await ctx.db
        .query("automaticReplies")
        .withIndex("by_returnStep_orderId", (q) => q.eq("returnStep.orderId", o._id))
        .order("desc")
        .take(2)
    : [];
  const priorStep = lastReturn.find((row) => row.receiptId !== c.receiptId);
  let returnHistory = !priorStep && !prev;
  if (
    priorStep &&
    priorStep._id === prev?._id &&
    priorStep.sentAt &&
    priorStep.sentAt <= r.receivedAt &&
    priorStep.revision === c.revision
  ) {
    const priorReceipt = await ctx.db.get(priorStep.receiptId);
    const messages = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
        q.eq("conversationId", c.conversationId).eq("direction", "inbound"),
      )
      .order("desc")
      .take(2);
    returnHistory =
      messages[1]?.receiptId === priorStep.receiptId &&
      priorReceipt?.humanReview?.status === "waiting_customer" &&
      !priorReceipt.humanReview.updatedBy;
  }
  const delivered = cache.shipments.filter((s) => s.active);
  return {
    r,
    shop,
    target,
    earlier,
    gmail,
    parent,
    prev,
    returnHistory,
    firstContact: !prev && (await humanReviewContext(ctx, r)).firstContact,
    lang: c.lang,
    cache,
    calendar: { timezone: cal?.timezone ?? "Europe/Paris", holidays: cal?.holidays ?? [] },
    order: c.orderId ? o : null,
    body: text,
    safe,
    verified,
    delivered:
      delivered.length === 1 && delivered[0].status === "Delivered" && !delivered[0].error
        ? delivered[0].milestones?.delivered || delivered[0].eventAt
        : undefined,
  };
}
export async function validRefundSend(ctx: MutationCtx, row: Doc<"automaticReplies">) {
  if (!row.refund || !row.payload || row.processVersion !== PROCESS_VERSION) return false;
  const c = await ctx.db.get(row.refund.id);
  if (
    c?.state !== "ready" ||
    c.replyId !== row._id ||
    c.receiptId !== row.receiptId ||
    !c.checkedAt ||
    Date.now() - c.checkedAt > 60000
  )
    return false;
  if (c.parcelJob) {
    const p = await currentParcel(ctx, c);
    if (
      !p ||
      !matches(p, c) ||
      p.updatedAt !== c.parcelUpdated ||
      p.receiptId !== c.receiptId ||
      p.closedBy ||
      ((p.stage === "done" || p.approvedBy) && !row.refund.tx)
    )
      return false;
  }
  const x = await refundContext(ctx, c, row);
  return !!(
    x?.safe &&
    (!row.returnStep || x.returnHistory) &&
    x.target.to === row.payload.to[0] &&
    x.target.from === row.payload.from &&
    row.payload.to.length === 1 &&
    (!c.orderId || x.verified)
  );
}
export async function refundStop(
  ctx: MutationCtx,
  id: Id<"refundCases">,
  note = "Envoi suspendu. Vérifier la commande et la conversation.",
) {
  const c = await ctx.db.get(id);
  if (c && !["done", "dismissed"].includes(c.state))
    await ctx.db.patch(id, {
      state: "review",
      note,
      nextCheck: undefined,
      token: undefined,
      eligible: false,
      preview: undefined,
      updatedAt: Date.now(),
    });
}
export async function refundSent(ctx: MutationCtx, row: Doc<"automaticReplies">) {
  const f = row.refund;
  if (!f) return;
  const c = await ctx.db.get(f.id);
  if (c?.replyId !== row._id) return;
  if (c.parcelJob && f.tx) {
    const p = await currentParcel(ctx, c);
    if (p && matches(p, c) && p.receiptId === c.receiptId)
      await ctx.db.patch(p._id, {
        stage: "done",
        note: "Remboursement confirmé par Shopify.",
        alert: undefined,
        next: undefined,
        lease: undefined,
        updatedAt: Date.now(),
      });
  }
  await ctx.db.patch(c._id, {
    state: f.wait ? "watch" : "done",
    note: f.wait ? "En attente du remboursement dans Shopify." : "Réponse envoyée",
    nextCheck: f.wait ? Date.now() + 300000 : undefined,
    updatedAt: Date.now(),
    parent: f.wait ? row._id : c.parent,
    preview: undefined,
    replyId: f.wait ? undefined : row._id,
  });
}
