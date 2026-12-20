import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { emailOrderReferences } from "./commerceModel";
import { readableText } from "./mailSignals";
import { incidentRisk } from "./savIncidents";
import { shopifyContactAddress } from "./shopifyContact";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";
import { recordTicketActivity, systemActor } from "./ticketActivity";

type R = Doc<"emailReceipts">;
type M = Doc<"supportMessages">;
const period = 48 * 3600000;
const tracking = (r: R) =>
  ["order_status", "delivery_issue", "tracking_issue", "delivery_deadline"].includes(
    r.classification?.category ?? "",
  );
const customer = (m: M) => shopifyContactAddress(m) ?? m.from.address.toLowerCase();
function plain(m: M) {
  const body = m.text || m.html?.replace(/<[^>]*>/g, " ") || "";
  return readableText(body.split(/\n>|-----Original/)[0])
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Shopify confirmations can list the payment method on its own line. Only
// ignore that exact line inside a quoted confirmation of the same order.
// Any dispute mentioned by the buyer or elsewhere in the quote still blocks.
function copyRisk(m: M) {
  if (!incidentRisk(plain(m))) return false;
  const text = m.text ?? "";
  const refs = emailOrderReferences(m);
  const marker = /\n-{5,}\s*Ursprüngliche Nachricht\s*-{5,}\s*Von:/iu.exec(text);
  if (
    !marker ||
    refs.length !== 1 ||
    !dispatchChaser(text.slice(0, marker.index)) ||
    !/^RE:\s*Bestellung #?[A-Z0-9-]+ bestätigt$/iu.test(m.subject ?? "")
  )
    return true;
  const quote = text.slice(marker.index);
  if (!quote.toUpperCase().includes("BESTELLUNG #" + refs[0])) return true;
  return incidentRisk(
    readableText(text.slice(0, marker.index) + quote.replace(/^[ \t]*paypal[ \t]*\r?$/gim, "")),
  );
}

// Short shipping-speed chasers can arrive in separate threads a day apart.
// Match only a single request; exclusions and the actual order are rechecked
// before resolving the copy.
export function dispatchChaser(text: string) {
  const t = readableText(text.split(/\n>|-----/)[0])
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return (
    !incidentRisk(t) &&
    !/wenn|falls|nicht |adresse|geld|garant|express|bis (?:zum|am)|\d|https?:|und /i.test(t) &&
    /^(?:könnt(?:et)? ihr (?:das |die |den |mein(?:e|en)? )?[\p{L} -]{0,40}so schnell wie möglich versenden|ich bitte um schnelle versendung(?: des artikels)?)(?:,? wegen weihnachten)?[?!. ]*(?:mit freundlichen grüßen [\p{L} '-]{2,64})?$/iu.test(
      t,
    )
  );
}
function dispatchPair(a: R, b: R, m: M, n: M) {
  return (
    a.shopId === b.shopId &&
    tracking(a) &&
    tracking(b) &&
    !m.attachmentCount &&
    !n.attachmentCount &&
    !m.cc.length &&
    !n.cc.length &&
    dispatchChaser(m.text ?? "") &&
    dispatchChaser(n.text ?? "")
  );
}
export function sameRequest(a: R, b: R, m: M, n: M) {
  if (
    a.organizationId !== b.organizationId ||
    a.shopId !== m.shopId ||
    b.shopId !== n.shopId ||
    m.conversationId === n.conversationId ||
    m.direction !== "inbound" ||
    n.direction !== "inbound" ||
    customer(m) !== customer(n) ||
    customer(m) === "mailer@shopify.com" ||
    Math.abs(a.receivedAt - b.receivedAt) > period
  )
    return false;
  const x = plain(m),
    y = plain(n);
  if (!x || !y) return false;
  const refs = emailOrderReferences(m),
    other = emailOrderReferences(n);
  if (refs.join("|") !== other.join("|")) return false;
  if (refs.length === 1 && dispatchPair(a, b, m, n)) return true;
  if (
    x === y &&
    x.length >= 32 &&
    m.attachmentCount === n.attachmentCount &&
    m.subject?.trim().toLowerCase() === n.subject?.trim().toLowerCase()
  )
    return true;
  if (
    a.shopId !== b.shopId ||
    !tracking(a) ||
    !tracking(b) ||
    refs.length !== 1 ||
    m.attachmentCount ||
    n.attachmentCount ||
    Math.abs(a.receivedAt - b.receivedAt) > 20 * 60000 ||
    incidentRisk(x) ||
    incidentRisk(y)
  )
    return false;
  // A Shopify contact form and a direct email can phrase the same question differently.
  const words = (s: string) =>
    new Set(
      s
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .match(/[\p{L}]{4,}/gu),
    );
  const first = words(x),
    second = words(y);
  const overlap = [...first].filter((t) => second.has(t)).length;
  return overlap >= 6 && overlap >= Math.min(first.size, second.size) * 0.45;
}

async function message(ctx: MutationCtx, r: R) {
  return ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .first();
}
async function verified(ctx: MutationCtx, r: R, m: M) {
  const order = await cachedOrderContext(ctx, r, m);
  return !!(order?.identityMatches && order.mode === "automatic" && order.selected);
}

// Keep both histories. No content or customer data is copied between stores.
export async function holdRelated(ctx: MutationCtx, r: R) {
  if (r.relatedRequest || r.automationBlock === "duplicate_request") return true;
  const m = await message(ctx, r);
  if (!m?.conversationId || r.source || r.automaticReplySuppressed || m.direction !== "inbound")
    return false;
  const siblings = await ctx.db
    .query("supportConversations")
    .withIndex("by_org_customer_last", (q) =>
      q
        .eq("organizationId", r.organizationId)
        .eq("customerEmail", customer(m))
        .gte("lastMessageAt", r.receivedAt - period),
    )
    .order("desc")
    .take(25);
  for (const other of siblings) {
    if (!other.ticketReceiptId || other._id === m.conversationId) continue;
    const b = await ctx.db.get(other.ticketReceiptId);
    if (
      !b ||
      b.relatedRequest ||
      b.triage?.bucket !== "sav" ||
      b.source ||
      b.expiresAt <= Date.now() ||
      b.automaticReplySuppressed
    )
      continue;
    const n = await message(ctx, b);
    if (!n || !sameRequest(r, b, m, n)) continue;
    const cross = r.shopId !== b.shopId;
    const aOrder = cross && (await verified(ctx, r, m)),
      bOrder = cross && (await verified(ctx, b, n));
    const first =
      r._creationTime < b._creationTime || (r._creationTime === b._creationTime && r._id < b._id);
    const ambiguous = cross && aOrder === bOrder;
    if (!ambiguous && (cross ? aOrder : first)) {
      // An earlier answer takes precedence over any new match.
      const prior = await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", b._id))
        .order("desc")
        .take(5);
      if (
        b.humanReview?.status !== "waiting_customer" &&
        b.humanReview?.status !== "resolved" &&
        !prior.some((z) => z.attempts || z.approvedBy || z.status === "sent")
      )
        continue;
    }
    // Never infer which store to answer from when both (or neither) match an order.
    const detail = ambiguous
      ? "Même demande dans plusieurs boutiques. Vérifier la boutique avant toute réponse."
      : cross
        ? "Demande également reçue dans une autre boutique. Vérifier le fil principal."
        : "Doublon probable dans cette boutique. Répondre une seule fois dans le fil principal.";
    await ctx.db.patch(r._id, { relatedRequest: b._id, automationBlock: "duplicate_request" });
    await recordTicketActivity(ctx, r, "ticket_updated", systemActor, detail);
    if (ambiguous && first) {
      // Keep the older item as the head of the pair even when the newer message was indexed first.
      await ctx.db.patch(r._id, { relatedRequest: undefined });
      await ctx.db.patch(b._id, { relatedRequest: r._id, automationBlock: "duplicate_request" });
      await recordTicketActivity(ctx, b, "ticket_updated", systemActor, detail);
    } else if (ambiguous && b.automationBlock !== "duplicate_request") {
      await ctx.db.patch(b._id, { automationBlock: "duplicate_request" });
      await recordTicketActivity(ctx, b, "ticket_updated", systemActor, detail);
    }
    return true;
  }
  return false;
}

// Retain the entire copy. Only a confirmed answer sent AFTER both messages
// can resolve the secondary thread. Never transfer status across shops.
export async function resolveAnsweredCopy(ctx: MutationCtx, r: R, preview = false) {
  const h = r.humanReview;
  if (
    !r.relatedRequest ||
    !r.ticketVisible ||
    r.automationBlock !== "duplicate_request" ||
    r.status !== "processed" ||
    r.triage?.bucket !== "sav" ||
    r.expiresAt <= Date.now() ||
    r.automaticReplySuppressed ||
    !tracking(r) ||
    r.classificationUpdatedBy ||
    r.triageUpdatedBy ||
    r.classificationJob ||
    h?.status !== "open" ||
    h.updatedBy ||
    h.draftUpdatedBy ||
    h.editedDraft !== undefined ||
    h.job
  )
    return false;
  const primary = await ctx.db.get(r.relatedRequest);
  if (
    !primary ||
    primary.shopId !== r.shopId ||
    primary.organizationId !== r.organizationId ||
    !tracking(primary) ||
    primary.relatedRequest ||
    primary.expiresAt <= Date.now() ||
    !["waiting_customer", "resolved"].includes(primary.humanReview?.status ?? "") ||
    Math.abs(primary.receivedAt - r.receivedAt) > period
  )
    return false;
  const [m, n] = await Promise.all([message(ctx, r), message(ctx, primary)]);
  if (
    !m?.conversationId ||
    !n?.conversationId ||
    m.attachmentCount ||
    n.attachmentCount ||
    !sameRequest(r, primary, m, n) ||
    (Math.abs(primary.receivedAt - r.receivedAt) > 20 * 60000 && !dispatchPair(r, primary, m, n)) ||
    copyRisk(m) ||
    copyRisk(n) ||
    m.cc.length ||
    n.cc.length ||
    m.organizationId !== r.organizationId ||
    n.organizationId !== r.organizationId
  )
    return false;
  const conversation = await ctx.db.get(m.conversationId);
  if (conversation?.ticketReceiptId !== r._id || conversation.shopId !== r.shopId) return false;
  const copies = await ctx.db
    .query("supportMessages")
    .withIndex("by_conversationId_and_receivedAt", (q) => q.eq("conversationId", conversation._id))
    .take(2);
  if (copies.length !== 1 || copies[0]._id !== m._id) return false;
  const attempts = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
    .take(2);
  if (
    attempts.length &&
    !(
      attempts.length === 1 &&
      dispatchPair(r, primary, m, n) &&
      attempts[0].status === "cancelled" &&
      attempts[0].reason === "tracking_unavailable" &&
      !attempts[0].approvedBy &&
      !attempts[0].attempts &&
      !attempts[0].providerId &&
      !attempts[0].acceptanceUncertain
    )
  )
    return false;
  const refs = emailOrderReferences(m);
  if (refs.length !== 1) return false;
  const x = await cachedOrderContext(ctx, r, m),
    y = await cachedOrderContext(ctx, primary, n);
  if (
    !x?.identityMatches ||
    !y?.identityMatches ||
    x.mode !== "automatic" ||
    y.mode !== "automatic" ||
    !x.selected ||
    x.selected._id !== y.selected?._id ||
    x.selected.cancelled ||
    x.selected.name.replace(/^#/, "").toUpperCase() !== refs[0].toUpperCase()
  )
    return false;
  const parcels = x.shipments.filter((p) => p.active);
  if (parcels.length !== 1) return false;
  const url = shipmentTrackingUrl(x.domain, parcels[0].number);
  if (!url) return false;
  const replies = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", primary._id))
    .order("desc")
    .take(10);
  const answer = replies.find(
    (a) =>
      a.status === "sent" &&
      a.providerId &&
      a.sendProvider === "gmail" &&
      !a.acceptanceUncertain &&
      a.sentAt &&
      a.sentAt >= Math.max(r.receivedAt, primary.receivedAt) &&
      a.shopId === r.shopId &&
      a.conversationId === n.conversationId &&
      a.payload?.to.length === 1 &&
      a.payload.to[0] === customer(m) &&
      a.payload.text.includes(url),
  );
  if (!answer) return false;
  if (preview) return true;
  const now = Date.now();
  await ctx.db.patch(r._id, {
    humanReview: { ...h, status: "resolved", requiresTeamAction: undefined, updatedAt: now },
  });
  await ctx.db.patch(conversation._id, { status: "closed", updatedAt: now });
  await recordTicketActivity(
    ctx,
    r,
    "status_changed",
    systemActor,
    "Doublon traité. Gmail a confirmé une réponse avec le suivi de la même commande dans le fil principal. Aucun nouvel envoi.",
    primary._id,
  );
  return true;
}
