import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { lookup } from "./identificationProvider";
import { terms } from "./lib/identificationDecision";
import { planIdentification } from "./lib/identificationPlanner";

export const process = internalAction({
  args: { id: v.id("orderInquiries") },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const j = await ctx.runMutation(internal.orderInquiries.lock, { id });
    if (!j) return null;
    const { token } = j;
    try {
      const a = j.saved ?? (await planIdentification(j.prompt));
      const live = await lookup(
        ctx,
        j.shopId,
        j.domain,
        j.generation,
        terms(a, j.source, j.sender, j.reference),
      );
      await ctx.runMutation(internal.orderInquiries.finish, { id, token, a, live });
    } catch {
      await ctx.runMutation(internal.orderInquiries.finish, { id, token });
    }
    return null;
  },
});
export const checkProcess = internalAction({
  args: {},
  returns: v.array(v.object({ intent: v.string(), confident: v.boolean() })),
  handler: async () =>
    Promise.all(
      [
        "Bonjour, je n’ai reçu aucune confirmation de commande, pouvez-vous vérifier si vous avez reçu ma commande ?",
        "¿Pueden reenviarme la confirmación de mi pedido?",
        "Ich habe mich bei meiner E-Mail-Adresse vertippt, können Sie diese bitte ändern?",
        "I was charged twice and I want a refund.",
      ].map(async (latest) => {
        const a = await planIdentification(JSON.stringify({ latest }));
        return { intent: a.intent, confident: a.confidence >= 0.95 && !a.unsafe };
      }),
    ),
});
