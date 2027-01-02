import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { cachedOrderContext } from "../orderContext";
import { parcelCopy } from "./parcelCopy";
import {
  address,
  alerts,
  day,
  nextPoll,
  type Parcel,
  sentDestination,
  usableScan,
  validNumber,
} from "./parcelPolicy";
import { type Context, type Decision, decide, type Result } from "./refundDecision";
import type { Case } from "./refundDesk";
import { savLanguage } from "./savCopy";
import { regionalDepot, returnRisk } from "./savReturns";

type Key = Pick<
  Case,
  "orderId" | "conversationId" | "shopId" | "organizationId" | "receiptId" | "generation"
>;
export async function currentParcel(ctx: QueryCtx, c: Key) {
  const byChat = await ctx.db
    .query("returnParcels")
    .withIndex("by_conversationId", (q) => q.eq("conversationId", c.conversationId))
    .order("desc")
    .first();
  const byOrder = c.orderId
    ? await ctx.db
        .query("returnParcels")
        .withIndex("by_orderId", (q) => q.eq("orderId", c.orderId))
        .order("desc")
        .first()
    : null;
  return byOrder ?? byChat;
}
export function matches(p: Parcel, c: Key) {
  return (
    p.shopId === c.shopId &&
    p.organizationId === c.organizationId &&
    p.conversationId === c.conversationId &&
    (!p.orderId || (c.orderId === p.orderId && p.generation === c.generation))
  );
}
export async function unclaimed(ctx: QueryCtx, number: string, p?: Parcel | null) {
  if (!validNumber(number)) return false;
  const outbound = await ctx.db
    .query("orderShipments")
    .withIndex("by_number", (q) => q.eq("number", number))
    .first();
  const other = await ctx.db
    .query("returnParcels")
    .withIndex("by_number", (q) => q.eq("number", number))
    .take(2);
  return !outbound && other.every((x) => x._id === p?._id);
}
export async function saveParcel(
  ctx: MutationCtx,
  c: Key,
  p: Parcel | null,
  stage: Parcel["stage"],
  note: string,
  patch: Partial<
    Pick<
      Parcel,
      | "proof"
      | "posted"
      | "destination"
      | "number"
      | "carrier"
      | "registered"
      | "requested"
      | "movement"
      | "delivered"
      | "cents"
    >
  > = {},
) {
  const now = Date.now();
  if (p && (!matches(p, c) || p.stage === "done" || p.approvedBy)) return;
  const changes = {
    receiptId: c.receiptId,
    orderId: c.orderId,
    generation: c.generation,
    updatedAt: Math.max(now, (p?.updatedAt ?? 0) + 1),
    stage,
    note,
    ...patch,
    lease: undefined,
  };
  const merged = { ...p, ...changes };
  const update = { ...changes, alert: alerts(merged, now), next: nextPoll(merged, now) };
  if (p) await ctx.db.patch(p._id, update);
  else
    await ctx.db.insert("returnParcels", {
      shopId: c.shopId,
      conversationId: c.conversationId,
      organizationId: c.organizationId,
      ...update,
    });
  return update.updatedAt;
}
// Only a previously issued address, with no evidence of any shipment or operator action.
export function unpostedChina(p: Parcel | null) {
  return (
    !!p &&
    p.stage === "waiting" &&
    p.destination === "CN" &&
    !p.requested &&
    !p.proof &&
    !p.number &&
    !p.posted &&
    !p.movement &&
    !p.registered &&
    !p.delivered &&
    !p.lease &&
    !p.paymentHold &&
    !p.approvedBy &&
    !p.checkedBy &&
    !p.closedBy
  );
}
// Seed a return only after real instructions went out. A proposed alternative alone is not consent.
export async function instructionsSent(
  ctx: MutationCtx,
  r: Doc<"emailReceipts">,
  row: Doc<"automaticReplies">,
) {
  const step = row.returnStep;
  if (!row.payload) return;
  const destination = sentDestination(row.payload.text);
  const manual = !!(
    (row.approvedBy ||
      (row.reassessment?.reviewed &&
        row.plan?.intent === "reviewed_followup" &&
        r.classification?.category === "return_exchange" &&
        row.sendProvider === "gmail" &&
        destination === "CN")) &&
    ["return_exchange", "refund"].includes(r.classification?.category ?? "")
  );
  if (
    !destination ||
    (!manual && (step?.action !== "instructions" || destination !== step.destination))
  )
    return;
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  if (!s?.parcelsActivatedAt || r.receivedAt < s.parcelsActivatedAt) return;
  let o = step ? await ctx.db.get(step.orderId) : null;
  if (manual) {
    const msg = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", r._id))
      .first();
    const cache = msg && (await cachedOrderContext(ctx, r, msg));
    if (
      !cache?.identityMatches ||
      cache.mode !== "automatic" ||
      cache.limited ||
      cache.unmatchedReference ||
      cache.selected?.email !== row.payload.to[0]
    )
      return;
    o = cache.selected;
  }
  if (!o || o.shopId !== r.shopId) return;
  const key = {
    orderId: o._id,
    shopId: r.shopId,
    organizationId: r.organizationId,
    conversationId: row.conversationId,
    receiptId: r._id,
    generation: o.generation,
  };
  const prior = await currentParcel(ctx, key);
  if (
    !prior ||
    (step?.instructionsPolicy === "exception" && destination !== "CN" && unpostedChina(prior)) ||
    (manual && ["waiting", "review"].includes(prior.stage) && !prior.number)
  )
    await saveParcel(ctx, key, prior, "waiting", "Instructions envoyées. En attente du dépôt.", {
      destination,
    });
}
export async function manualParcel(ctx: MutationCtx, c: Case, note: string) {
  const p = await currentParcel(ctx, c);
  if (!p || p.stage === "waiting" || p.stage === "review")
    await saveParcel(ctx, c, p, "review", note);
  else if (matches(p, c) && p.stage !== "done" && p.receiptId !== c.receiptId)
    await ctx.db.patch(p._id, {
      receiptId: c.receiptId,
      note,
      updatedAt: Date.now(),
      lease: undefined,
    });
}
export async function parcelDecision(
  ctx: MutationCtx,
  c: Case,
  x: Context,
  a: Result,
): Promise<Decision> {
  const p = await currentParcel(ctx, c),
    b = a.assessment,
    o = x.order,
    e = a.payment,
    now = Date.now(),
    m = x.target.message;
  const lang = savLanguage(a.locale);
  const review = async (
    note = "Vérifier la demande, le justificatif et la commande avant de répondre.",
  ): Promise<Decision> => {
    if (c.state !== "ready") await manualParcel(ctx, c, note);
    return { mode: "review", note };
  };
  if (
    !lang ||
    !b ||
    !x.safe ||
    !x.verified ||
    !m.gmailThreadId ||
    b.unsafe ||
    b.kind === "manual" ||
    !(b.confidence >= 0.97 && b.confidence <= 1) ||
    returnRisk(x.body) ||
    x.cache.limited ||
    x.cache.unmatchedReference ||
    (p && (!matches(p, c) || p.closedBy)) ||
    (c.state === "ready" && (!p || p.updatedAt !== c.parcelUpdated || p.receiptId !== c.receiptId))
  )
    return review();
  const sent = x.prev?.payload?.text ?? "";
  const authorized =
    (x.prev?.returnStep?.orderId === o?._id && x.prev?.returnStep) ||
    (x.prev?.approvedBy &&
      x.prev?.providerId &&
      x.prev.sentAt &&
      x.prev.sentAt <= x.r.receivedAt &&
      x.prev.payload?.to[0] === x.target.to)
      ? sentDestination(sent)
      : undefined;
  const destination = p?.destination ?? authorized;
  if (
    (authorized && p?.destination && authorized !== p.destination) ||
    (destination && b.destination && destination !== b.destination) ||
    (destination && destination !== "CN" && destination !== regionalDepot(o?.destination?.country))
  )
    return review("Destination à vérifier.");
  const send = async (
    i: number,
    stage: Parcel["stage"],
    note: string,
    patch: Parameters<typeof saveParcel>[5] = {},
    at?: number,
  ): Promise<Decision> => {
    if (
      p &&
      ((p.stage === "refund" && stage !== "refund") ||
        (p.stage === "delivered" && !["delivered", "refund"].includes(stage)) ||
        (p.stage === "transit" && stage === "waiting"))
    )
      return review();
    if ((i === 6 || i === 5 || i === -1 || i === 1) && p?.requested && p.receiptId !== c.receiptId)
      return review("Complément déjà demandé. Vérifier le fil.");
    if (c.state !== "ready") {
      const version = await saveParcel(ctx, c, p, stage, note, { destination, ...patch });
      if (!version) return review();
      await ctx.db.patch(c._id, { parcelUpdated: version });
    }
    return {
      mode: "send",
      note,
      body: parcelCopy(
        lang,
        i,
        x.calendar.timezone,
        at,
        i === 0 ? address(destination) : undefined,
      ),
      intent: `parcel_${i}`,
    };
  };
  if ((p?.stage === "done" || p?.approvedBy) && e?.state !== "full")
    return review("Vérifier la transaction manuellement.");
  if (!o) {
    if (b.kind === "incomplete" && b.missing === "order" && !b.order && !x.cache.candidates.length)
      return send(-1, "waiting", "Numéro de commande demandé.", { requested: true });
    return review();
  }
  if (
    !e ||
    !o.email ||
    o.cancelled ||
    e.cancelled ||
    e.total !== Math.round(Number(o.total) * 100) ||
    o.currency !== "EUR" ||
    (b.order && b.order.replace(/^#/, "").toLowerCase() !== o.name.replace(/^#/, "").toLowerCase())
  )
    return review();
  if (e.state === "full" && ["arrival", "refund", "posted", "proof"].includes(b.kind)) {
    const d = decide(c, x, { ...a, kind: "returned" });
    if (d.tx && d.mode === "send") {
      if (c.state !== "ready" && p && (p.stage === "done" || p.approvedBy)) {
        if (p.closedBy || p.cents !== e.cents) return review();
        const version = Math.max(now, p.updatedAt + 1);
        await ctx.db.patch(p._id, { receiptId: c.receiptId, updatedAt: version, lease: undefined });
        await ctx.db.patch(c._id, { parcelUpdated: version });
      } else if (c.state !== "ready") {
        const version = await saveParcel(
          ctx,
          c,
          p,
          "refund",
          "Transaction Shopify confirmée. Réponse en préparation.",
          { cents: e.cents },
        );
        await ctx.db.patch(c._id, { parcelUpdated: version });
      }
      return d;
    }
    return review();
  }
  if (
    e.state !== "paid" ||
    Number(o.refunded) !== 0 ||
    !x.delivered ||
    x.delivered > x.r.receivedAt ||
    x.prev?.returnStep?.action === "accepted" ||
    x.prev?.returnStep?.action === "credit"
  )
    return review();
  if (b.kind === "incomplete" && b.missing === "item" && o.items.length > 1)
    return send(1, "waiting", "Article à préciser.", { requested: true });
  if (o.items.length !== 1 || o.items[0].quantity !== 1 || o.detailsTruncated)
    return review("Vérifier les articles retournés et le montant.");
  if (b.kind === "form" || b.kind === "incomplete") {
    if (p?.stage === "review" || p?.stage === "refund" || (!p && !x.prev?.returnStep?.notifiedAt))
      return review();
    if (
      !m.attachmentCount ||
      !b.clear ||
      !destination ||
      !address(destination) ||
      p?.number ||
      b.priorProof ||
      !b.ordinary ||
      (!p && !x.prev?.returnStep)
    )
      return review("Formulaire reçu. Valider la destination et les conditions du retour.");
    return send(0, "waiting", "Adresse validée. En attente de l’expédition.");
  }
  if (b.kind === "label") {
    if (
      !b.ordinary ||
      !destination ||
      destination !== "CN" ||
      !x.prev?.returnStep ||
      !sent.includes(address("CN") ?? "---") ||
      p?.number ||
      b.priorProof
    )
      return review("Vérifier qui prend en charge les frais.");
    return send(2, "waiting", "Retour par convenance. En attente de l’expédition.");
  }
  const number = b.number.toUpperCase() || p?.number;
  const claimed = p?.number && b.number && p.number !== number;
  if (
    claimed ||
    (number &&
      (!(await unclaimed(ctx, number, p)) ||
        x.cache.shipments.some((s) => s.number.toUpperCase() === number)))
  )
    return review("Numéro de retour incohérent ou déjà utilisé.");
  if (b.kind === "unclear") {
    if (b.priorProof || p?.number || p?.proof || !m.attachmentCount) return review();
    return send(6, "waiting", "Justificatif plus lisible demandé.", { requested: true });
  }
  if (!destination) return review("Vérifier l’adresse de retour qui a été autorisée.");
  const posted = b.posted ? Date.parse(`${b.posted}T00:00:00Z`) : undefined;
  if (
    b.posted &&
    (!posted ||
      posted > now ||
      posted + day < x.delivered ||
      new Date(posted).toISOString().slice(0, 10) !== b.posted)
  )
    return review("Date de dépôt à vérifier.");
  const clearReceipt =
    b.kind === "proof" &&
    m.attachmentCount > 0 &&
    b.clear &&
    !!posted &&
    destination === b.destination;
  if (b.kind === "proof" && m.attachmentCount && !clearReceipt)
    return review("Vérifier le justificatif, la date et la destination.");
  if (!number && clearReceipt && !p?.number && !p?.proof && !b.priorProof && b.order) {
    return send(
      3,
      "refund",
      "Justificatif sans numéro de suivi. Vérifier la preuve de dépôt et le montant avant validation.",
      {
        proof: c.receiptId,
        posted,
        cents: e.total,
      },
    );
  }
  if (!number) {
    if (
      !b.priorProof &&
      !p?.proof &&
      !m.attachmentCount &&
      ["posted", "refund", "arrival"].includes(b.kind) &&
      !b.number
    )
      return send(5, "waiting", "Justificatif ou numéro de suivi demandé.", { requested: true });
    return review();
  }
  const scan = a.scan,
    observed =
      usableScan(scan, x.delivered, now) && scan?.movement && scan.movement >= (p?.movement ?? 0)
        ? scan
        : undefined;
  const time = observed?.movement;
  const delivered = observed?.status === "Delivered" ? time : p?.delivered;
  const patch = {
    number,
    posted: posted ?? p?.posted ?? x.r.receivedAt,
    proof: clearReceipt ? c.receiptId : p?.proof,
    registered: scan?.registered ?? p?.registered,
    carrier: scan?.carrier ?? p?.carrier,
    movement: time ?? p?.movement,
    delivered,
    cents: e.total,
  };
  if (b.kind === "proof") {
    if (!b.number || (!m.attachmentCount && p?.proof && p.receiptId !== c.receiptId))
      return review();
    if (!m.attachmentCount && !x.body.toUpperCase().includes(number)) return review();
    if (!m.attachmentCount) {
      if (
        !m.attachmentCount &&
        destination !== "CN" &&
        observed &&
        p?.registered &&
        p.receiptId !== c.receiptId
      )
        return send(
          delivered ? 8 : 7,
          delivered ? "delivered" : "transit",
          "Suivi transporteur à contrôler.",
          patch,
          time,
        );
      return send(
        10,
        destination === "CN" ? "refund" : delivered ? "delivered" : "transit",
        "Vérifier la preuve de dépôt et la destination avant toute décision.",
        patch,
      );
    }
    return send(
      3,
      "refund",
      "Justificatif de dépôt reçu. Vérifier la preuve et valider le montant sans attendre la livraison.",
      patch,
    );
  }
  if (p?.proof && b.kind === "refund")
    return send(
      10,
      "refund",
      "Relance client. Vérifier la preuve et traiter le remboursement.",
      patch,
    );
  if (!observed || !time || (!p?.number && !x.body.toUpperCase().includes(number)))
    return review("Vérifier manuellement le suivi et le remboursement.");
  const stage = destination === "CN" ? "refund" : delivered ? "delivered" : "transit";
  if (delivered)
    return send(8, stage, "Livraison signalée. Vérification humaine nécessaire.", patch, delivered);
  if (now - time >= 7 * day)
    return send(9, stage, "Enquête à mener sur le retour bloqué.", patch, time);
  if (observed.status !== "InTransit" || b.kind === "delay") return review();
  return send(7, stage, "Retour en transit.", patch, time);
}
