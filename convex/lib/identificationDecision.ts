import type { MutationCtx } from "../_generated/server";
import { normalizedRecipientName } from "./commerceModel";
import { deliveryDeadline } from "./deliveryPolicy";
import type { Field } from "./identificationCopy";
import type { Context, Inquiry } from "./identificationDesk";
import type { Action, Assessment } from "./identificationPolicy";
import type { Matches, Search } from "./identificationShopify";
import { day } from "./refundPolicy";
import { shipmentTrackingUrl } from "./storefrontTrackingShops";
export function terms(a: Assessment, source: string, sender: string, reference?: string): Search {
  if (
    !Number.isFinite(a.confidence) ||
    a.confidence < 0.95 ||
    a.confidence > 1 ||
    a.unsafe ||
    a.intent === "manual"
  )
    throw Error("Manual");
  for (const v of [a.zip, a.date, a.reference, a.phone, a.alternate, a.name]) {
    if (v && (v.length > 150 || !source.toLowerCase().includes(v.toLowerCase())))
      throw Error("NotInMessage");
  }
  const ref = a.reference.replace(/^#/, "").toUpperCase();
  if (reference && ref && ref !== reference.toUpperCase()) throw Error("Conflict");
  if (a.phone && !/^\+?[\d ()-]{8,26}$/.test(a.phone)) throw Error("Phone");
  return {
    sender,
    reference: reference || ref || undefined,
    phone: a.phone || undefined,
    other: a.alternate.toLowerCase() || undefined,
  };
}
type Decision = {
  correction?: boolean;
  action: Action;
  note: string;
  missing?: Field[];
  candidate?: string;
  details?: { name: string; placedAt: number; zone: string; status: string; link?: string };
};
const check = (note: string, candidate?: string): Decision => ({
  action: "manual",
  note,
  candidate,
});
export function missingFields(a: Assessment, change: boolean) {
  const fields: Field[] = [];
  if (!a.name && !a.noName) fields.push("name");
  if (!change && !a.date && !a.noDate) fields.push("date");
  if (!change && !a.phone && !a.alternate && !a.knowsContact && !a.noEmail) fields.push("contact");
  if (!a.zip && !a.noZip) fields.push("zip");
  if (change && !a.alternate && !a.knowsContact) fields.push("desired");
  return fields;
}
export async function decide(
  ctx: MutationCtx,
  c: Inquiry,
  x: Context,
  a: Assessment,
  m: Matches,
): Promise<Decision> {
  const s = terms(a, x.source, x.target.to, x.reference);
  const now = Date.now(),
    cutoff = now - 90 * day;
  const name = normalizedRecipientName(a.name);
  const cache = x.cache;
  if (m.truncated || cache.limited)
    return check("Plusieurs commandes possibles. Vérifier la référence.");
  const local = cache.candidates.filter((o) => o.placedAt >= cutoff);
  const byName = name
    ? await ctx.db
        .query("shopifyOrders")
        .withIndex("by_shopId_and_generation_and_recipient", (q) =>
          q.eq("shopId", c.shopId).eq("generation", c.generation).eq("recipientName", name),
        )
        .order("desc")
        .take(12)
    : [];
  const named = byName.filter(
    (o) => o.placedAt >= cutoff && (!a.zip || o.destination?.zip === a.zip),
  );
  const candidates = new Set([...local, ...named].map((o) => o.gid));
  if (cache.selected && cache.selected.placedAt < cutoff)
    return check("Achat ancien. Vérifier la commande dans Shopify.", cache.selected.gid);
  if (cache.selected) candidates.add(cache.selected.gid);
  for (const l of m.rows) candidates.add(l.gid);
  const direct = s.reference ? m.rows.filter((r) => r.ref) : m.rows;
  const hit = direct.length === 1 ? direct[0] : undefined;
  const candidate = hit?.gid ?? (candidates.size === 1 ? [...candidates][0] : undefined);
  if (direct.length > 1 || (candidates.size > 1 && (!s.reference || !hit)) || named.length >= 12)
    return check("Plusieurs commandes possibles. Identifier le bon achat.");
  if (a.proof) return check("Justificatif déjà fourni. Vérifier le paiement.", candidate);
  if (c.approvedBy && a.intent === "otherShop") return check("Boutique à vérifier.");
  if (a.intent === "otherShop") {
    return !candidates.size && !c.previous && !a.debited
      ? { action: "shop", note: "Vérification du site marchand demandée." }
      : check("Vérifier la boutique et la preuve d’achat.", candidate);
  }
  if (
    c.approvedBy &&
    (!c.correction ||
      !c.approvedAt ||
      !c.candidate ||
      hit?.gid !== c.candidate ||
      !hit.same ||
      !x.verified ||
      x.order?.gid !== c.candidate ||
      (s.other && s.other !== s.sender))
  )
    return check(
      "Adresse non confirmée pour cette commande dans Shopify. Vérifier manuellement.",
      c.candidate,
    );
  if (candidate && !hit && !a.noEmail && !a.mismatch && a.intent !== "change" && !s.other)
    return check(
      "Commande non confirmée en direct. Vérifier la période et la référence dans Shopify.",
      candidate,
    );
  const mismatch = !!(
    (s.other && s.other !== s.sender) ||
    a.mismatch ||
    a.noEmail ||
    a.intent === "change" ||
    (candidate && (!hit?.same || !cache.identityMatches))
  );
  if (mismatch && !c.approvedBy) {
    const note =
      a.noEmail || hit?.absent || (cache.selected && !cache.selected.email)
        ? "Adresse absente. Vérifier l’identité avant tout ajout dans Shopify."
        : "Adresse à vérifier. Valider l’identité avant toute correction dans Shopify.";
    const missing = missingFields(a, true);
    if (
      c.previous ||
      !missing.length ||
      hit?.absent ||
      a.noEmail ||
      (candidate && !hit) ||
      (a.intent === "change" && a.alternate && a.name && a.zip)
    )
      return { ...check(note, candidate), correction: !!candidate };
    return { action: "change", missing, note, candidate, correction: !!candidate };
  }
  if (!candidates.size) {
    if (c.previous && !a.debited)
      return check("Commande toujours introuvable. Vérifier les éléments déjà reçus.");
    const missing = missingFields(a, false);
    if (missing.length && !c.previous)
      return { action: "ask", missing, note: "Informations client attendues." };
    if (!missing.length && a.debited && a.name && a.date && a.zip)
      return { action: "proof", note: "Paiement à vérifier. Justificatif masqué demandé." };
    return check("Commande introuvable. Vérifier les coordonnées et le paiement.");
  }
  const o = x.order;
  if (
    !x.verified ||
    !hit?.same ||
    !o ||
    o.email !== x.target.to ||
    hit.gid !== o.gid ||
    o.sourceUpdatedAt !== hit.updated ||
    (s.reference && !hit.ref) ||
    o.generation !== c.generation ||
    o.shopId !== c.shopId ||
    o.placedAt < cutoff ||
    o.placedAt > now ||
    !hit.paid ||
    o.financialStatus !== "PAID" ||
    o.cancelled ||
    Number(o.refunded) !== 0 ||
    o.fulfillmentStatus !== hit.status ||
    o.detailsTruncated ||
    (a.zip && a.zip !== o.destination?.zip) ||
    (name && o.recipientName && name !== o.recipientName)
  )
    return check(
      "Confirmer l’identité, la référence et le paiement avant toute communication.",
      candidate,
    );
  if (
    now >
    deliveryDeadline(o.placedAt, {
      calendar: "business",
      maxDays: hit.status === "UNFULFILLED" ? 3 : 15,
      ...x.calendar,
    })
  )
    return check("Délai dépassé. Examiner la livraison selon le process 03.", candidate);
  const active = cache.shipments.filter((v) => v.active);
  const info = { name: o.name, placedAt: o.placedAt, zone: x.calendar.timezone };
  const action = c.approvedBy
    ? "corrected"
    : a.intent === "resend"
      ? "recap"
      : a.intent === "account"
        ? "account"
        : hit.status === "UNFULFILLED"
          ? "prepare"
          : "shipped";
  const note =
    action === "corrected"
      ? "Adresse vérifiée dans Shopify après validation humaine."
      : action === "recap"
        ? "Récapitulatif vérifié par Gmail."
        : action === "account"
          ? "Achat retrouvé malgré son absence dans le compte."
          : action === "prepare"
            ? "Commande payée et en préparation."
            : "Commande payée et expédiée.";
  if (hit.status === "UNFULFILLED" && !active.length && !hit.number)
    return { action, note, candidate, details: { ...info, status: hit.status } };
  const p = active[0];
  const url = hit.number && shipmentTrackingUrl(cache.domain, hit.number);
  if (
    hit.status !== "FULFILLED" ||
    !url ||
    active.length !== 1 ||
    p.number !== hit.number ||
    p.error ||
    !p.syncedAt ||
    p.syncedAt < now - 12 * 3600000 ||
    !p.eventAt ||
    p.eventAt > now ||
    p.eventAt < o.placedAt ||
    p.eventAt < now - 5 * day ||
    !["InTransit", "OutForDelivery"].includes(p.status)
  )
    return check(
      "Suivi à vérifier selon les process 01 et 03. Ne pas annoncer d’expédition.",
      candidate,
    );
  return { action, note, candidate, details: { ...info, status: p.status, link: url } };
}
