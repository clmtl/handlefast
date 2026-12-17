import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { shopifyGraphql } from "./lib/commerceProviders";
import { readTracking } from "./lib/parcelTracking";
import type { Result } from "./lib/refundDecision";
import { planRefund } from "./lib/refundPlanner";
import { discountQuery, evidence, promotion, refundQuery } from "./lib/refundShopify";
import { fetchReturnQuote } from "./lib/savReturnOrder";
import { accessToken } from "./shopifySync";

export const process = internalAction({
  args: { id: v.id("refundCases") },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const job = await ctx.runMutation(internal.refundCases.claim, { id });
    if (!job) return null;
    const { token, domain, shopId, order } = job;
    try {
      const p = job.parcel;
      const b = p
        ? (p.assessment ??
          (await ctx.runAction(internal.parcelEvidence.read, {
            prompt: job.prompt,
            raw: p.raw,
            count: p.count,
          })))
        : undefined;
      const a: Result = b
        ? {
            kind: "returned",
            locale: b.locale,
            confidence: b.confidence,
            assessment: b,
            codeText: "",
            missingProof: false,
            missingError: false,
            alreadyChased: false,
          }
        : (job.saved ?? (await planRefund(ctx, job.prompt, id)));
      if (
        a.codeText &&
        (!/^[a-zA-Z0-9_-]{3,48}$/.test(a.codeText) || !job.body.includes(a.codeText))
      )
        throw Error("UnconfirmedCode");
      if (!["code", "forgot"].includes(a.kind)) a.codeText = "";
      if (a.kind !== "dispute" && a.kind !== "manual" && (order || a.codeText)) {
        const conn = await ctx.runQuery(internal.shopifyConnection.byDomain, { domain });
        if (
          !conn ||
          conn.shopId !== shopId ||
          (order && (conn.generation !== order.generation || conn._id !== order.connectionId))
        )
          throw Error("ConnectionChanged");
        const access = await accessToken(ctx, conn);
        if (order && a.kind !== "code") {
          a.payment = evidence(
            await shopifyGraphql(domain, access, refundQuery, { id: order.gid }),
            order.gid,
            order.email,
          );
          if (
            order.itemId &&
            ["accept", "original"].includes(a.kind) &&
            a.payment.state === "paid" &&
            !job.watching
          )
            a.quote = await fetchReturnQuote(ctx, { ...order, shopId });
        }
        if (a.codeText) {
          try {
            a.promo = promotion(
              await shopifyGraphql(domain, access, discountQuery, { code: a.codeText }),
              a.payment,
            );
          } catch {
            a.promo = { reason: "review", amount: 0 };
          }
        }
      }
      if (
        p &&
        b &&
        order &&
        p.number &&
        (!b.number || p.number === b.number.toUpperCase()) &&
        !b.unsafe &&
        a.payment?.state === "paid"
      ) {
        a.scan = await readTracking(p.number, p.registered, p.carrier);
      }
      await ctx.runMutation(internal.refundCases.finish, { id, token, a });
    } catch {
      await ctx.runMutation(internal.refundCases.finish, { id, token });
    }
    return null;
  },
});

// Synthetic classification only. No receipt access, outbox, Shopify data or transport.
export const checkProcess = internalAction({
  args: {},
  returns: v.array(v.object({ kind: v.string(), locale: v.string(), confident: v.boolean() })),
  handler: async (ctx) =>
    Promise.all(
      [
        "Où en est le remboursement de ma commande ?",
        "Mi banco ya me ha confirmado que no hay ningún abono. ¿Dónde está mi reembolso?",
        "Ich habe meine Bestellung schon zurückgeschickt. Wann bekomme ich mein Geld zurück?",
        "Bonjour, j’ai oublié mon code ESSAI20 lors du paiement de ma commande hier.",
        "I cannot use my promo code at checkout. Can you help?",
        "Je souhaite une remise ou sinon annulez et remboursez-moi, j’ai été débité deux fois.",
      ].map(async (body, i) => {
        const p = await planRefund(
          ctx,
          JSON.stringify({
            email: { body, subject: "", previous: "" },
            history: [],
            classification: { category: "refund", needsReview: false },
          }),
          `sav07-test-${i}`,
        );
        return { kind: p.kind, locale: p.locale, confident: p.confidence >= 0.95 };
      }),
    ),
});
