import { type Infer, v } from "convex/values";
import { env } from "../_generated/server";
import { deliveryDeadline } from "./deliveryPolicy";
import { assessment, scanResult } from "./parcelPolicy";
import { refundBody } from "./refundCopy";
import type { Case, refundContext } from "./refundDesk";
import { exactPayment, reason } from "./refundPolicy";
import { savLanguage } from "./savCopy";
import { renderReturn } from "./savReturnCopy";
import { decideReturn, type ReturnStep, returnQuote } from "./savReturns";

export function late(at: number, timezone: string, holidays: string[], now = Date.now()) {
  return now > deliveryDeadline(at, { calendar: "business", maxDays: 10, timezone, holidays });
}

export const result = v.object({
  kind: reason,
  locale: v.string(),
  confidence: v.number(),
  codeText: v.string(),
  missingError: v.boolean(),
  missingProof: v.boolean(),
  alreadyChased: v.boolean(),
  assessment: v.optional(assessment),
  scan: v.optional(scanResult),
  payment: v.optional(
    v.object({
      state: v.union(
        v.literal("paid"),
        v.literal("partial"),
        v.literal("full"),
        v.literal("pending"),
        v.literal("review"),
      ),
      total: v.number(),
      subtotal: v.number(),
      discounted: v.boolean(),
      cancelled: v.boolean(),
      at: v.number(),
      cents: v.number(),
      tx: v.string(),
      card: v.boolean(),
      placed: v.number(),
    }),
  ),
  promo: v.optional(v.object({ reason: v.string(), amount: v.number() })),
  quote: v.optional(returnQuote),
});
export type Result = Infer<typeof result>;
export type Context = NonNullable<Awaited<ReturnType<typeof refundContext>>>;
export type Decision = {
  mode: "review" | "watch" | "send";
  note: string;
  body?: string;
  close?: boolean;
  wait?: boolean;
  tx?: string;
  cents?: number;
  step?: ReturnStep;
  eligible?: boolean;
  intent?: string;
};
export function decide(c: Case, x: Context, a: Result): Decision {
  const lang = savLanguage(a.locale),
    e = a.payment,
    k = a.kind,
    o = x.order;
  const review = (note: string, body?: string, cents?: number): Decision => ({
    mode: "review",
    note,
    body,
    cents,
  });
  const watch = (note: string, cents?: number, eligible = false): Decision => ({
    mode: "watch",
    note,
    cents,
    eligible,
  });
  const manual = review("Vérifier la demande et les opérations dans Shopify avant de répondre.");
  if (k === "dispute")
    return review(
      "Litige ou montant contesté. Comparer les transactions, le paiement initial, les frais et les remboursements. Préparer une réponse sans engagement.",
    );
  if (
    !lang ||
    a.confidence < 0.95 ||
    a.confidence > 1 ||
    !Number.isFinite(a.confidence) ||
    !x.safe ||
    a.alreadyChased ||
    (x.parent && !c.parent) ||
    (c.orderId && !x.verified)
  )
    return manual;
  const send = (intent: string, body: string, extra: Partial<Decision> = {}): Decision => ({
    mode: "send",
    note: "Réponse prévue",
    intent,
    body,
    ...extra,
  });
  if (k === "code") {
    if (a.promo?.reason === "expired" || a.promo?.reason === "early")
      return send("period", refundBody(lang, [a.promo.reason === "expired" ? 10 : 11]));
    const missing = [...(!a.codeText ? [8] : []), ...(a.missingError ? [9] : [])];
    return missing.length && !x.prev?.refund
      ? send("code", refundBody(lang, missing))
      : review("Vérifier les conditions du code et le message d’erreur dans Shopify.");
  }
  if (
    !e ||
    !o ||
    !x.verified ||
    e.total !== Math.round(Number(o.total) * 100) ||
    o.currency !== "EUR" ||
    e.state === "review"
  )
    return manual;
  const cancelled = k === "cancelled";
  if (cancelled && !e.cancelled)
    return c.parent && e.state === "paid"
      ? watch("Annulation à confirmer dans Shopify. Ne pas rembourser.")
      : manual;
  if (
    ["status", "cancelled", "returned"].includes(k) ||
    c.state === "watch" ||
    c.intent === "confirmed"
  ) {
    if (
      cancelled &&
      x.parent?.change?.kind === "cancel" &&
      e.state === "full" &&
      !c.supplierConfirmed
    )
      return watch(
        "Remboursement détecté. Attendre la confirmation de l’annulation par Flowpallet. Ne pas rembourser de nouveau.",
        c.cents,
      );
    if (x.parent?.claim && (!c.cents || (!c.approvedBy && e.state !== "paid")))
      return review(
        "Paiement détecté sans validation préalable dans HandleFast. Vérifier la transaction avant de répondre.",
      );
    if (exactPayment(e, c.cents, c.parent || c.approvedAt ? x.r.receivedAt : undefined)) {
      if (((cancelled || k === "returned") && e.state !== "full") || (k === "accept" && !c.cents))
        return manual;
      const overdue = late(e.at, x.calendar.timezone, x.calendar.holidays);
      if (x.prev?.refund?.tx === e.tx && (overdue || x.prev.refund.close === false))
        return review("Le remboursement a déjà été signalé au client. Vérifier la trace bancaire.");
      const body = refundBody(
        lang,
        [0, ...(k === "accept" ? [4] : []), overdue ? 3 : e.card ? 1 : 2],
        { ...e, timezone: x.calendar.timezone },
      );
      return send("confirmed", body, {
        tx: e.tx,
        cents: e.cents,
        close: !overdue && (e.state === "full" || k === "accept" || !!c.approvedAt),
      });
    }
    if (e.state === "pending" && (c.state === "watch" || cancelled || k === "status"))
      return watch("Transaction en attente. Ne pas rembourser de nouveau.", c.cents);
    if (e.state !== "paid" || c.intent === "confirmed") return manual;
    if (cancelled) {
      if (c.parent)
        return watch("Annulation vérifiée. Valider le remboursement intégral.", e.total, true);
      return send("cancel", refundBody(lang, [6]), { cents: e.total, wait: true, eligible: true });
    }
    if (c.state === "watch") {
      if (k === "accept" && e.cancelled) return manual;
      return watch("Remboursement à vérifier et effectuer dans Shopify.", c.cents, !!c.cents);
    }
    if (k === "returned") {
      if (a.missingProof && !x.prev?.refund && !/\b[A-Z0-9-]{9,}\b/.test(x.body))
        return send("proof", refundBody(lang, [5]));
      return review(
        "Contrôler le retour. Chine sur preuve d’envoi, France ou Espagne à réception et après vérification. Validation humaine obligatoire.",
      );
    }
    return review("Aucun remboursement confirmé. Vérifier la demande avant toute opération.");
  }
  if (e.state !== "paid" || e.cancelled) return manual;
  if (k === "gesture")
    return review(
      "Proposition de 20 % à valider avant tout envoi.",
      refundBody(lang, [12]),
      Math.round(e.total * 0.2),
    );
  if (k === "forgot")
    return a.promo?.reason === "estimate" && a.promo.amount > 0 && a.promo.amount <= e.total
      ? review(
          "Estimation à valider. Vérifier les conditions à la date d’achat et le cumul.",
          refundBody(lang, [13]),
          a.promo.amount,
        )
      : review(
          "Vérifier le code à la date d’achat, le panier et le cumul. Aucun montant confirmé.",
        );
  if ((k === "original" || k === "accept") && a.quote && x.delivered) {
    if (
      !x.returnHistory ||
      o.fulfillmentStatus !== "FULFILLED" ||
      o.financialStatus !== "PAID" ||
      o.cancelled ||
      Number(o.refunded) !== 0
    )
      return manual;
    const previous = x.prev?.returnStep;
    if (
      (x.prev && (!previous || x.prev.approvedBy || !x.target.message.inReplyTo)) ||
      (!x.prev && !x.firstContact) ||
      (k === "accept" &&
        (!previous?.offer || ![20, 40, 60].includes(previous.offer) || /[€$£]/.test(x.body)))
    )
      return manual;
    const d = decideReturn({
      intent: k === "accept" ? "return_accept" : "return_request",
      at: x.r.receivedAt,
      now: Date.now(),
      delivered: x.delivered,
      domain: x.cache.domain,
      ...x.calendar,
      previous,
      order: o,
      quote: a.quote,
      body: x.body,
    });
    if (!d || d.step.action === "credit") return manual;
    const body = renderReturn(lang, d, env.SAV_RETURN_CHINA);
    if (!body) return manual;
    if (k === "original") {
      const parts = body.split("\n\n");
      parts.splice(1, 0, refundBody(lang, [7]).split("\n\n").at(-2) ?? "");
      return send("original", parts.join("\n\n"), { step: d.step });
    }
    return send("accept", body, {
      step: d.step,
      cents: Math.round((d.step.cents * (d.step.offer ?? 0)) / 100),
      wait: true,
      eligible: true,
    });
  }
  return manual;
}
