import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCtx, internalAction } from "./_generated/server";
import { type Product, readProduct, searchProducts } from "./lib/productCatalog";

async function flow(
  ctx: ActionCtx,
  shopId: Id<"shops">,
  domain: string,
  p: Product,
): Promise<{ matched: boolean; connected: string[]; blocked: string[] } | null> {
  return ctx.runAction(internal.flowpallet.productStatus, {
    shopId,
    domain,
    title: p.title,
    product: p.id,
    variants: p.variants.map((s) => s.id),
  });
}
export const checkCatalog = internalAction({
  args: {
    shops: v.array(v.object({ domain: v.string(), shopId: v.id("shops"), handle: v.string() })),
  },
  returns: v.array(
    v.object({
      domain: v.string(),
      shopify: v.boolean(),
      search: v.boolean(),
      flow: v.string(),
      connected: v.number(),
    }),
  ),
  handler: async (ctx, { shops }) =>
    Promise.all(
      shops.slice(0, 9).map(async (s) => {
        const out = {
          domain: s.domain,
          shopify: false,
          search: false,
          flow: "unavailable",
          connected: 0,
        };
        try {
          const p = await readProduct(s.domain, s.handle);
          out.shopify = true;
          const status = await flow(ctx, s.shopId, s.domain, p);
          out.flow = !status ? "unavailable" : status.matched ? "matched" : "read";
          out.connected = status?.connected.length ?? 0;
          out.search = (await searchProducts(s.domain, p.title)).some((x) => x.handle === s.handle);
        } catch {
          return out;
        }
        return out;
      }),
    ),
});

import { planProduct } from "./lib/productPlanner";
// Fixed synthetic questions, read-only. No receipt, drafts, ticket or send path.
export const checkAdvice = internalAction({
  args: { shopId: v.id("shops"), cases: v.array(v.number()) },
  returns: v.array(v.object({ index: v.number(), result: v.string(), body: v.string() })),
  handler: async (ctx, { shopId, cases }) => {
    const url = "https://la-combi-bebe.fr/products/gigoteuse-pour-poussette-double-flanelle";
    const questions = [
      `Bonjour, quelles sont les dimensions intérieures de cette gigoteuse ? ${url}`,
      `Bonjour, quelle taille choisir pour mon bébé de 5 mois ? ${url}`,
      "Bonjour, le coussin cale-tête est-il inclus dans la Gigoteuse Pour Poussette Doublé Flanelle ?",
      "Hola, ¿de qué material es este modelo?",
      `Guten Tag, kann ich diese Variante aktuell bestellen? ${url}?variant=56778642456900`,
      `Bonjour, est-il possible de connaître le poids exact de ce modèle en grammes ? ${url}`,
      `Bonjour, auriez-vous une photo de ce modèle ? ${url}?variant=56778642456900`,
      `Bonjour, est-ce fabriqué en Chine ? ${url}`,
      `Bonjour, quelle est la différence de matière entre ces deux modèles ? ${url} et https://la-combi-bebe.fr/products/gigoteuse-garcon-en-gaze-de-coton-a-manches-amovibles`,
      `Est-ce certifié et sans danger pour dormir ? ${url}`,
    ];
    return Promise.all(
      [...new Set(cases)].slice(0, 4).map(async (index) => {
        try {
          const result = await planProduct({
            ctx,
            shopId,
            domain: "8vvazz-uj.myshopify.com",
            prompt: questions[index],
            receiptId: `test-products-${index}`,
          });
          return {
            index,
            result: result.product.step.kind,
            body: result.product.step.question ?? result.product.body.slice(0, 330),
          };
        } catch (e) {
          return {
            index,
            result: "manual",
            body:
              e instanceof Error && /^[a-zA-Z]{2,30}$/.test(e.message) ? e.message : "unavailable",
          };
        }
      }),
    );
  },
});
