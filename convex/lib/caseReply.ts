import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { effectiveReplyPolicy } from "./automaticReplyPolicy";
import { family, ticket, untouched } from "./caseDesk";
import { riskHistory } from "./closurePolicy";
import { sha256 } from "./commerceSecrets";
import { humanReviewContext } from "./humanReviewContext";
import { copy, savLanguage } from "./savCopy";
import { requiresSavApproval } from "./savGate";
import { AUTO_REPLY_DELAY } from "./savProcess";
import { returnRisk } from "./savReturns";
import { trackingUpdateShop } from "./storefrontTrackingShops";

const hour = 3600000;
const transit = {
  fr: "Nous avons bien reçu votre demande. Nous vous invitons à patienter jusqu’à la livraison. Si vous ne souhaitez pas conserver votre article, répondez à ce message à réception pour obtenir les instructions de retour.",
  es: "Hemos recibido tu solicitud. Te pedimos que esperes a la entrega. Si no deseas conservar el artículo, responde a este mensaje cuando lo recibas para que te indiquemos cómo devolverlo.",
  de: "Wir haben Ihre Nachricht erhalten. Bitte warten Sie die Zustellung ab. Falls Sie den Artikel nicht behalten möchten, antworten Sie nach Erhalt auf diese E-Mail, damit wir Ihnen die Rücksendeanleitung zusenden können.",
  en: "We have received your request. Please wait for delivery. If you do not wish to keep the item, reply to this email once it arrives for return instructions.",
};
export function topic(category: string, body: string, delivered: boolean) {
  const b = body.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const address =
    /cambiar la direccion|changer l.adresse|change (?:my|the) address|lieferadresse andern/;
  const riskText = category === "order_change" ? b.replace(address, "") : b;
  if (
    !b ||
    b.length > 1200 ||
    riskHistory(b) ||
    returnRisk(riskText) ||
    /https?:|@|[€$%]|prompt|ignore|system|adresse|address|direccion|anschrift|anwal|jamais arrive|non recu alors|marcado como entregado|marque livre|dej[a] renvoy|ya (?:envie|devolvi)|already sent|zuruckgeschickt|colis perdu|lost parcel|frais|retour effectue|remboursement effectue|paiement|zahlung/.test(
      riskText,
    )
  )
    return null;
  const money = /rembours|reembols|refund|erstatt|widerruf|retractation|cancel|annul|stornier/.test(
    b,
  );
  if (
    !delivered &&
    money &&
    [
      "order_status",
      "delivery_issue",
      "tracking_issue",
      "delivery_deadline",
      "refund",
      "cancellation",
      "return_exchange",
    ].includes(category) &&
    /suivi|transit|livraison|pas recu|seguimiento|entrega|no he recibido|tracking|not received|lieferung|nicht erhalten|sendung/.test(
      b,
    )
  )
    return "mixed";
  if (
    delivered &&
    ["return_exchange", "refund"].includes(category) &&
    /je (?:souhaite|veux|voudrais) (?:le )?(?:renvoyer|retourner)|faire un retour|quiero devolver|como (?:puedo )?devolver|rucksendung|zurucksenden|i (?:want|would like) to return/.test(
      b,
    ) &&
    !/jamais|no (?:lo )?he recibido|pas recu|not received|nicht erhalten|refus|rechazo|ne veux pas|nicht mehr|decline/.test(
      b,
    )
  )
    return "return";
  if (
    !delivered &&
    category === "order_change" &&
    !money &&
    /cambiar la direccion|changer l.adresse|change (?:my|the) address|lieferadresse andern/.test(b)
  )
    return "address";
  return null;
}
export function mixedCopy(lang: keyof typeof transit, url: string, at: number) {
  const c = copy[lang];
  const date = new Intl.DateTimeFormat(lang, {
    timeZone: "Europe/Paris",
    dateStyle: "long",
  }).format(at);
  const status = {
    fr: "Le suivi indique un colis en transit. Dernière mise à jour le ",
    es: "El seguimiento indica que el paquete está en tránsito. Última actualización del ",
    de: "Ihr Paket ist unterwegs. Letzter Eintrag vom ",
    en: "Your parcel is in transit. Last update on ",
  };
  return [
    c.hello + ",",
    c.thanks,
    status[lang] + date + ".",
    c.track + "\n" + url,
    c.delay + " " + c.where,
    transit[lang],
    c.bye,
  ].join("\n\n");
}
export async function inspectCase(
  ctx: QueryCtx,
  id: Id<"emailReceipts">,
  skip?: Id<"automaticReplies">,
) {
  const t = await ticket(ctx, id);
  if (!t?.cache || !t.email || !untouched(t.r) || requiresSavApproval()) return null;
  const { r, m, c, cache, order } = t;
  const settings = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  const policy = effectiveReplyPolicy(settings);
  const now = Date.now();
  if (
    !settings?.caseActionsAt ||
    !policy.enabled ||
    !trackingUpdateShop(cache.domain) ||
    !r.autoReplyEligibility?.eligible ||
    policy.revision !== r.autoReplyEligibility.revision ||
    r.classification?.source !== "ai" ||
    r.receivedAt + AUTO_REPLY_DELAY > now ||
    now - r.receivedAt > 14 * 24 * hour ||
    r.closure ||
    m.cc.length ||
    m.replyTo.some((a) => a.address.toLowerCase() !== t.email) ||
    cache.mode === "manual" ||
    settings.stockNotices?.some((x) => x.order === cache.selected?._id)
  )
    return null;
  const { list, limited } = await family(ctx, t);
  if (
    limited ||
    list.some(
      (x) =>
        x.r._id !== id && x.r.receivedAt >= r.receivedAt && x.r.humanReview?.status !== "resolved",
    )
  )
    return null;
  const history = await ctx.db
    .query("automaticReplies")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
    .order("desc")
    .take(25);
  const others = history.filter((x) => x._id !== skip);
  if (
    history.length === 25 ||
    others.some(
      (x) =>
        x.acceptanceUncertain ||
        x.shopId !== r.shopId ||
        !["cancelled", "sent"].includes(x.status) ||
        (x.status === "cancelled" && x.attempts) ||
        (x.sentAt && x.sentAt >= r.receivedAt),
    )
  )
    return null;
  const context = await humanReviewContext(ctx, r);
  const lang = savLanguage(r.humanReview?.proposal?.customerLocale ?? context.customerLocale);
  if (
    !lang ||
    !(lang === "fr" || lang === "es" || lang === "de" || lang === "en") ||
    context.noReply ||
    context.tooLarge ||
    context.empty ||
    context.warnings.includes("truncated_input")
  )
    return null;
  const body = (m.text ?? "")
    .split(
      /\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----|-- Original|Gesendet mit)/i,
    )[0]
    .trim();
  const active = cache.shipments.filter((x) => x.active);
  const p = active.length === 1 ? active[0] : undefined;
  const safeOrder = !!(
    order &&
    order.shopId === r.shopId &&
    order.financialStatus === "PAID" &&
    !order.cancelled &&
    !Number(order.refunded) &&
    !order.detailsTruncated &&
    cache.lastSuccessfulSync &&
    now - cache.lastSuccessfulSync < 24 * hour &&
    p &&
    p.shopId === r.shopId &&
    p.orderId === order._id &&
    p.connectionId === order.connectionId &&
    p.generation === order.generation &&
    !p.error &&
    p.eventAt &&
    p.eventAt <= now &&
    p.eventAt >= order.placedAt &&
    p.syncedAt &&
    (p.status === "Delivered" || now - p.syncedAt < 12 * hour) &&
    (!context.reportedNumber || context.reportedNumber === p.number.toUpperCase())
  );
  const watch = order
    ? await ctx.db
        .query("flowWatches")
        .withIndex("by_orderId_and_started", (q) => q.eq("orderId", order._id))
        .order("desc")
        .first()
    : null;
  const work = [];
  for (const table of [
    "refundCases",
    "productClaims",
    "returnParcels",
    "orderInquiries",
  ] as const) {
    const jobs = await ctx.db
      .query(table)
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(5);
    for (const x of jobs)
      if (!["closed", "done", "dismissed"].includes("state" in x ? x.state : x.stage))
        work.push([x._id, "state" in x ? x.state : x.stage]);
  }
  const prior = order
    ? await ctx.db
        .query("automaticReplies")
        .withIndex("by_returnStep_orderId", (q) => q.eq("returnStep.orderId", order._id))
        .take(8)
    : [];
  const offerExists = prior.some((a) => a._id !== skip && (a.status !== "cancelled" || a.attempts));
  const auto = !!(
    safeOrder &&
    !r.classification.needsReview &&
    (r.classification.confidence ?? 0) >= 0.9 &&
    context.firstContact &&
    !m.attachmentCount &&
    !work.length &&
    !watch &&
    !offerExists &&
    list.length === 1 &&
    !others.some((x) => x.status === "sent") &&
    !riskHistory(m.subject ?? "") &&
    r.receivedAt >= settings.caseActionsAt
  );
  const kind = topic(r.classification.category, body, p?.status === "Delivered");
  const key = await sha256(
    JSON.stringify([
      id,
      policy.revision,
      settings.caseActionsAt,
      settings.caseFollowupsAt,
      r.classification.category,
      r.classificationUpdatedAt,
      r.rawStorageId,
      watch?._id,
      watch?.started,
      !!watch?.nextCheck,
      watch?.uncertain,
      watch?.decision,
      body,
      m._id,
      m.attachmentCount,
      t.email,
      lang,
      r.humanReview?.updatedAt,
      JSON.parse(context.contextKey).order,
      JSON.parse(context.contextKey).shipments,
      safeOrder,
      context.deadlineExceeded,
      watch?.observed,
      watch?.escalated,
      work,
      offerExists,
      list.map((x) => [
        x.c._id,
        x.c.lastMessageAt,
        x.r._id,
        x.r.humanReview?.updatedAt,
        x.r.humanReview?.status,
      ]),
      others.map((x) => [x._id, x.status]),
    ]),
  );
  return {
    key,
    lang,
    auto,
    kind,
    order,
    body,
    safeOrder,
    p,
    watch,
    work,
    offerExists,
    late: context.deadlineExceeded,
    url: context.trackingUrls[0],
    calendar: { timezone: context.timezone, holidays: context.holidays },
    domain: cache.domain,
    receivedAt: r.receivedAt,
    shopId: r.shopId,
    email: t.email,
    category: r.classification.category,
    files: m.attachmentCount,
    prior: others.filter((x) => x.status === "sent").map((x) => x.payload?.text ?? ""),
    family: list.map((x) => x.r._id),
  };
}
