import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { reviewFacts, watchReason } from "./answeredCase";
import { trustedBuyer } from "./changePolicy";
import { emailOrderReferences, orderName } from "./commerceModel";
import { shopifyContactAddress } from "./shopifyContact";
import { trackingUpdateShop } from "./storefrontTrackingShops";

type R = Doc<"emailReceipts">;
type M = Doc<"supportMessages">;
export function buyer(m: M) {
  const auth =
    m.headers.find((x) => x.name.toLowerCase() === "authentication-results")?.value.trim() ?? "";
  const form = shopifyContactAddress(m),
    from = m.from.address.toLowerCase();
  if (form)
    return /^(?:mx\.google\.com|amazonses\.com);/i.test(auth) &&
      /\bdkim=pass\b[^;]*header\.i=@(?:[\w-]+\.)*shopify\.com(?=[;\s]|$)/i.test(auth)
      ? form
      : null;
  return from !== "mailer@shopify.com" && trustedBuyer(auth, from) ? from : null;
}
export async function ticket(ctx: QueryCtx, id: Id<"emailReceipts">) {
  return readTicket(ctx, id, false);
}
// Read a past inbound only with evidence that the audited path actually sent it.
export async function pastCase(ctx: QueryCtx, a: Doc<"automaticReplies">) {
  if (
    !a.reassessment?.caseKey ||
    a.status !== "sent" ||
    a.sendProvider !== "gmail" ||
    !a.providerId
  )
    return null;
  const t = await readTicket(ctx, a.receiptId, true);
  return t &&
    t.c._id === a.conversationId &&
    t.r.shopId === a.shopId &&
    t.email === a.payload?.to[0]
    ? t
    : null;
}
async function readTicket(ctx: QueryCtx, id: Id<"emailReceipts">, history: boolean) {
  const r = await ctx.db.get(id);
  if (
    !r ||
    (!history && !r.ticketVisible) ||
    r.expiresAt <= Date.now() ||
    r.triage?.bucket !== "sav" ||
    r.status !== "processed" ||
    r.source ||
    r.proactiveNoticeId
  )
    return null;
  const m = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .unique();
  if (
    !m?.conversationId ||
    m.direction !== "inbound" ||
    m.shopId !== r.shopId ||
    m.organizationId !== r.organizationId
  )
    return null;
  const c = await ctx.db.get(m.conversationId);
  if (
    !c ||
    (!history && c.ticketReceiptId !== id) ||
    c.shopId !== r.shopId ||
    c.organizationId !== r.organizationId
  )
    return null;
  const email = buyer(m);
  const cache = await cachedOrderContext(ctx, r, m);
  const o = cache?.selected,
    refs = emailOrderReferences(m);
  const order =
    cache?.mode === "automatic" &&
    cache.identityMatches &&
    !cache.limited &&
    o &&
    o.email === email &&
    o.organizationId === r.organizationId &&
    o.shopId === r.shopId &&
    o.placedAt <= r.receivedAt &&
    refs.every((x) => orderName(x) === orderName(o.name))
      ? o
      : null;
  return { r, m, c, email, cache, order };
}
type Ticket = NonNullable<Awaited<ReturnType<typeof ticket>>>;
export async function family(ctx: QueryCtx, t: Ticket) {
  const { r, email, order } = t;
  const list = [t];
  if (!order || !email) return { list, limited: false };
  const peers = await ctx.db
    .query("supportConversations")
    .withIndex("by_shopId_and_customerEmail", (q) =>
      q.eq("shopId", r.shopId).eq("customerEmail", email),
    )
    .take(12);
  if (peers.length === 12) return { list, limited: true };
  for (const c of peers) {
    if (
      !c.ticketReceiptId ||
      c._id === t.c._id ||
      c.lastMessageAt < order.placedAt ||
      c.organizationId !== r.organizationId
    )
      continue;
    const x = await ticket(ctx, c.ticketReceiptId);
    if (x?.order?._id === order._id && x.email === email) list.push(x);
    else if (c.lastMessageAt >= r.receivedAt) return { list, limited: true };
  }
  return { list: list.sort((a, b) => b.r.receivedAt - a.r.receivedAt), limited: false };
}
export function untouched(r: R) {
  const h = r.humanReview;
  return (
    h?.status === "open" &&
    !h.job &&
    !h.updatedBy &&
    !h.draftUpdatedBy &&
    h.editedDraft === undefined &&
    !r.triageUpdatedBy &&
    !r.classificationJob &&
    !r.classificationUpdatedBy &&
    !r.automaticReplySuppressed &&
    !r.relatedRequest &&
    r.automationBlock !== "human_takeover" &&
    !r.gmail?.sent
  );
}
export async function caseInfo(ctx: QueryCtx, r: R) {
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  if (!settings?.caseActionsAt) return null;
  const t = await ticket(ctx, r._id);
  if (!t?.cache || !trackingUpdateShop(t.cache.domain)) return null;
  const { list, limited } = await family(ctx, t);
  const w = t.order
    ? await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", t.order!._id))
        .order("desc")
        .first()
    : null;
  const h = r.humanReview;
  const stock = t.order && settings.stockNotices?.some((x) => x.order === t.order?._id);
  const overdue = !!w?.nextCheck && Date.now() - w.started >= 72 * 3600000;
  const waiting =
    w?.nextCheck &&
    !w.escalated &&
    !overdue &&
    !w.uncertain &&
    !w.decision &&
    (!w.paused || r.recovery?.waiting === "supplier");
  const pendingFacts =
    settings.backlogAt && t.order && h?.status === "open" && h.requiresTeamAction
      ? await reviewFacts(ctx, r, t.order, t.c._id)
      : "";
  const tip =
    r.recovery?.waiting === "variant"
      ? "Attente de la variante demandée."
      : r.recovery?.waiting === "offer"
        ? "Attente de la réponse à l’offre."
        : undefined;
  const pending =
    h?.status === "waiting_customer" && !h.updatedBy && !h.requiresTeamAction
      ? r.casePending
      : undefined;
  const status =
    h?.status === "resolved"
      ? "Résolu"
      : stock ||
          w?.escalated ||
          overdue ||
          w?.decision ||
          w?.uncertain ||
          limited ||
          h?.requiresTeamAction
        ? "Décision équipe"
        : waiting && !["refund", "cancellation"].includes(r.classification?.category ?? "")
          ? "Attente fournisseur"
          : pending && pending.topic !== "confirmation"
            ? "Suivi automatique"
            : h?.status === "waiting_customer"
              ? "Attente client"
              : "À répondre";
  return {
    shop: r.shopId,
    status,
    due:
      pending && status === "Suivi automatique"
        ? pending.due
        : status === "Attente fournisseur"
          ? w?.nextCheck
          : status === "À répondre"
            ? r.reassessment?.retryAt
            : h?.status === "waiting_customer"
              ? r.recovery?.wake
              : undefined,
    reason: stock
      ? "Rupture signalée. Vérifier la variante et le stock avant toute offre."
      : limited
        ? "Rapprochement à vérifier."
        : [
            w && (w.nextCheck || w.escalated || w.uncertain)
              ? watchReason(w, Date.now())
              : undefined,
            tip,
            pending?.label,
            r.caseNote,
            pendingFacts,
          ]
            .filter(Boolean)
            .join(" "),
    links: list
      .filter((x) => x.r._id !== r._id)
      .map((x) => ({
        id: x.r._id,
        at: x.r.receivedAt,
        files: x.m.attachmentCount,
        topic: x.r.humanReview?.proposal?.summary?.slice(0, 115) ?? "Fil associé",
        state: x.r.humanReview?.status ?? "open",
      })),
  };
}

// A narrow acknowledgment can be classified without interpreting quoted mail.
export function shortThanks(input: string) {
  const text = input
    .split(
      /\n(?:Enviado desde Outlook para Android<https:\/\/aka\.ms\/AAb9ysg>|_{5,}|-----Original Message-----|>)/i,
    )[0]
    .trim();
  return /^(?:(?:recibido|entendido|d.accord|bien reçu|ok|verstanden|got it)[\s!,.]*)?(?:merci(?: beaucoup)?(?: pour votre réponse)?|(?:muchas )?gracias(?: por (?:su|tu) (?:atención|respuesta))?|vielen dank|danke|thank you|thanks)[\s!,.]*(?:felices fiestas[\s!,.]*)?(?:saludos|cordialement|grüße)?[\s!,.]*$/iu.test(
    text,
  );
}
export function pitch(input: string) {
  const body = input.split(/\n(?:On .+ wrote:|>|_{5,})/i)[0];
  return (
    /\bcollaboration\b/i.test(body) &&
    /\brevenue\b/i.test(body) &&
    /\b(?:compensate|commission)\b/i.test(body) &&
    !/order|refund|delivery|return|support|parcel|purchas|complaint|cancel|chargeback/i.test(body)
  );
}

export function pendingDeliveryCheck(watch: Doc<"flowWatches">, receivedAt: number, now: number) {
  return (
    watch.stage === "Shipped" &&
    !!watch.nextCheck &&
    !!watch.observed &&
    watch.paused &&
    !watch.lease &&
    !watch.reserved &&
    !watch.uncertain &&
    !watch.failures &&
    !watch.decision &&
    !watch.supplierHuman &&
    !watch.escalated &&
    !watch.claim &&
    !watch.verifiedPhone &&
    !watch.followup &&
    !watch.evidence &&
    !watch.reminders &&
    now - watch.started < 72 * 3600000 &&
    watch.started < receivedAt &&
    receivedAt <= now
  );
}
