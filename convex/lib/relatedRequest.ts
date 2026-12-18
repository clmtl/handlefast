import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { emailOrderReferences } from "./commerceModel";
import { readableText } from "./mailSignals";
import { incidentRisk } from "./savIncidents";
import { shopifyContactAddress } from "./shopifyContact";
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
