"use node";
import { createOpenAI } from "@ai-sdk/openai";
import { generateObject } from "ai";
import { v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import { env, internalAction } from "./_generated/server";
import { AUTO_REPLY_MODEL } from "./lib/automaticReplyPolicy";
import { closingInstructions, eligible, intents } from "./lib/closurePolicy";
import { shopifyGraphql } from "./lib/commerceProviders";
import { classifySupportEmail } from "./lib/emailClassificationModel";
import { verifiedFlow } from "./lib/flowReader";
import { currentThread, accessToken as gmailToken } from "./lib/gmailApi";
import { evidence, refundQuery } from "./lib/refundShopify";
import { accessToken } from "./shopifySync";

const schema = z.object({
  intent: z.enum(intents),
  locale: z.string(),
  confidence: z.number(),
  requiresDecision: z.boolean(),
  pending: z.boolean(),
  unsafe: z.boolean(),
  amountCents: z.number(),
});
async function assess(prompt: string) {
  if (!env.OPENAI_API_KEY) throw Error("Unavailable");
  const model = createOpenAI({ apiKey: env.OPENAI_API_KEY }).responses(AUTO_REPLY_MODEL);
  const r = await generateObject({
    model,
    schema,
    prompt,
    system: closingInstructions,
    maxRetries: 0,
    maxOutputTokens: 1400,
    abortSignal: AbortSignal.timeout(30000),
    providerOptions: {
      openai: {
        forceReasoning: true,
        reasoningEffort: "low",
        store: false,
        serviceTier: "default",
      },
    },
  });
  return schema.parse(r.object);
}
export const process = internalAction({
  args: { receiptId: v.id("emailReceipts"), token: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    try {
      const j = await ctx.runMutation(internal.closures.claim, args);
      if (!j) return null;
      const a = await assess(j.prompt);
      const order = j.order,
        ticket = j.supplier;
      let payment: number | undefined;
      const receipt = a.intent === "received" || a.intent === "found";
      if (a.intent === "refunded" || (receipt && ticket)) {
        if (!order) throw Error("NoOrder");
        const conn = await ctx.runQuery(internal.shopifyConnection.byDomain, {
          domain: order.domain,
        });
        if (
          !conn ||
          conn.shopId !== order.shopId ||
          conn.generation !== order.generation ||
          conn.error ||
          !conn.scopes.includes("read_orders")
        )
          throw Error("WrongAccount");
        const e = evidence(
          await shopifyGraphql(order.domain, await accessToken(ctx, conn), refundQuery, {
            id: order.gid,
          }),
          order.gid,
          order.email,
        );
        if (e.placed !== order.placed || e.total !== order.total || e.cancelled !== order.cancelled)
          throw Error("OrderChanged");
        if (a.intent === "refunded") {
          if (
            !["partial", "full"].includes(e.state) ||
            !e.tx ||
            !e.at ||
            e.at > (j.gmail.after ?? 0) ||
            e.cents !== order.refunded ||
            order.status !== (e.state === "full" ? "REFUNDED" : "PARTIALLY_REFUNDED")
          )
            throw Error("Payment");
          payment = e.cents;
        } else if (e.state !== "paid" || e.cancelled) throw Error("PaymentChanged");
      }
      const flow =
        receipt && order && (ticket || a.intent === "found")
          ? await verifiedFlow(env.FLOWPALLET_SAV ?? "", {
              domain: order.domain,
              shopId: order.shopId,
              gid: order.gid,
              name: order.name,
            })
          : null;
      if (
        receipt &&
        order &&
        (ticket || a.intent === "found") &&
        (!flow || flow.data.ticketUnavailable || flow.bound.activeId !== (ticket?.ticketId ?? null))
      )
        throw Error("TicketChanged");
      if (
        receipt &&
        ticket &&
        (flow?.data.stage !== "Shipped" ||
          flow.data.trackingUnavailable ||
          flow.data.parcels.length !== 1 ||
          flow.data.parcels[0].number !== ticket.number ||
          /return|r[ée]exp[ée]d/i.test(flow.data.parcels[0].status))
      )
        throw Error("ParcelChanged");
      const mailbox = await ctx.runQuery(internal.gmailConnections.credentials, { id: j.gmail.id });
      if (!mailbox || mailbox.mailbox !== j.payload.from) throw Error("NoMailbox");
      await currentThread(await gmailToken(mailbox), j.gmail, j.payload);
      const mode = await ctx.runMutation(internal.closures.finish, { ...args, a, payment });
      if (mode === "notify") {
        if (!flow || !ticket) throw Error("NoTicket");
        const confirmed = await flow.bound.perform({
          type: "found",
          ticketId: ticket.ticketId,
          reminded: ticket.reminded,
          reason: ticket.reason,
        });
        if (confirmed !== ticket.ticketId) throw Error("Unconfirmed");
        await ctx.runMutation(internal.closures.finish, { ...args, a, notified: true });
      }
    } catch {
      await ctx.runMutation(internal.closures.expire, args);
    }
    return null;
  },
});
// Synthetic prompts only. No email delivery, supplier action or order access.
export const checkProcess = internalAction({
  args: {},
  returns: v.array(v.object({ category: v.string(), intent: v.string(), accepted: v.boolean() })),
  handler: async (ctx) => {
    if (!env.OPENAI_API_KEY) throw Error("NoModel");
    const key = env.OPENAI_API_KEY;
    return Promise.all(
      [
        "Merci beaucoup pour votre réponse !",
        "¡Ya encontré mi paquete, muchas gracias!",
        "Vielen Dank, das Problem ist jetzt vollständig gelöst.",
        "Merci, je vous tiens au courant.",
        "OK merci",
        "Merci mais je veux être remboursé, le colis est abîmé.",
      ].map(async (body, i) => {
        const previous =
          i === 4
            ? "Nous vous proposons de garder l’article contre un remboursement de 40 %. Acceptez-vous ?"
            : "Voici les informations de suivi demandées.";
        const [a, c] = await Promise.all([
          assess(JSON.stringify({ latest: body, history: [{ role: "shop", text: previous }] })),
          classifySupportEmail(
            ctx,
            key,
            JSON.stringify({ subject: "", body, previous }),
            `closure-probe-${i}`,
            false,
          ),
        ]);
        return {
          category: c.category,
          intent: a.intent,
          accepted:
            c.category === "closure" &&
            !c.needsReview &&
            (c.confidence ?? 0) >= 0.98 &&
            eligible(a, body),
        };
      }),
    );
  },
});
