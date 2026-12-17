import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { requireShopMembership } from "./lib/authorization";
import { factLifetime, type ProductRef, safeFact, sensitiveProduct } from "./lib/productPolicy";

function record(ctx: QueryCtx, shopId: Id<"shops">, product: string, variant: string) {
  return ctx.db
    .query("productKnowledge")
    .withIndex("by_product", (q) =>
      q.eq("shopId", shopId).eq("product", product).eq("variant", variant),
    )
    .unique();
}
export async function knowledge(
  ctx: QueryCtx,
  shopId: Id<"shops">,
  product: string,
  variant: string,
  hash: string,
) {
  const row = await record(ctx, shopId, product, variant);
  if (!row || row.hash !== hash) return { note: "", noteAt: 0, evidence: [] };
  const fresh = row.note && row.noteAt && row.noteAt > Date.now() - factLifetime;
  return {
    note: fresh ? (row.note ?? "") : "",
    noteAt: fresh ? (row.noteAt ?? 0) : 0,
    evidence: row.evidence,
  };
}
export const lookup = internalQuery({
  args: { shopId: v.id("shops"), product: v.string(), variant: v.string(), hash: v.string() },
  returns: v.object({ note: v.string(), noteAt: v.number(), evidence: v.array(v.string()) }),
  handler: (ctx, a) => knowledge(ctx, a.shopId, a.product, a.variant, a.hash),
});
export async function remember(ctx: MutationCtx, shopId: Id<"shops">, ref: ProductRef) {
  const row = await record(ctx, shopId, ref.product, ref.variant);
  const same = row?.hash === ref.hash;
  const fields = {
    shopId,
    product: ref.product,
    variant: ref.variant,
    url: ref.url,
    title: ref.title,
    label: ref.label,
    hash: ref.hash,
    verifiedAt: Date.now(),
    evidence: [...new Set([...ref.evidence, ...(same ? row.evidence : [])])].slice(0, 12),
  };
  if (!row) await ctx.db.insert("productKnowledge", fields);
  else if (same) await ctx.db.patch(row._id, fields);
  else await ctx.db.replace(row._id, fields);
}
async function ticket(ctx: QueryCtx, receiptId: Id<"emailReceipts">) {
  const receipt = await ctx.db.get(receiptId);
  if (!receipt || receipt.expiresAt <= Date.now()) return null;
  const { membership, profile } = await requireShopMembership(ctx, receipt.shopId);
  const rows = await ctx.db
    .query("automaticReplies")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .order("desc")
    .take(5);
  const row = rows.find((x) => x.product?.refs.length && x.shopId === receipt.shopId);
  if (!row?.product) return null;
  return { row, step: row.product, receipt, profile, edit: membership.role !== "viewer" };
}
const fields = v.object({
  id: v.id("productKnowledge"),
  title: v.string(),
  url: v.string(),
  label: v.string(),
  note: v.string(),
  noteAt: v.number(),
  evidence: v.array(v.string()),
  verifiedAt: v.number(),
});
export const panel = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      edit: v.boolean(),
      items: v.array(fields),
      question: v.string(),
      askedAt: v.number(),
      reminded: v.boolean(),
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const t = await ticket(ctx, receiptId);
    if (!t) return null;
    const items = [];
    for (const ref of t.step.refs) {
      const row = await record(ctx, t.row.shopId, ref.product, ref.variant);
      if (row?.hash === ref.hash)
        items.push({
          id: row._id,
          title: row.title,
          url: row.url,
          label: row.label,
          note: row.note ?? "",
          noteAt: row.noteAt ?? 0,
          evidence: row.evidence,
          verifiedAt: row.verifiedAt,
        });
    }
    return {
      items,
      edit: t.edit,
      question: t.step.answeredAt ? "" : (t.step.question ?? ""),
      askedAt: t.step.askedAt ?? 0,
      reminded: !!t.step.remindedAt,
    };
  },
});
export const confirm = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    id: v.id("productKnowledge"),
    note: v.string(),
    expected: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { receiptId, id, note, expected }) => {
    const t = await ticket(ctx, receiptId);
    const item = await ctx.db.get(id);
    if (
      !t?.edit ||
      !item ||
      t.row.shopId !== item.shopId ||
      !t.step.refs.some(
        (r) => r.product === item.product && r.variant === item.variant && r.hash === item.hash,
      ) ||
      (item.noteAt ?? 0) !== expected
    )
      throw new ConvexError("Unavailable");
    const value = note.trim();
    if (value.length > 800 || !safeFact(value) || sensitiveProduct(value))
      throw new ConvexError("InvalidFact");
    await ctx.db.patch(id, { note: value || undefined, noteAt: Date.now(), author: t.profile._id });
    if (value && t.step.question)
      await ctx.db.patch(t.row._id, { product: { ...t.step, answeredAt: Date.now() } });
    return null;
  },
});
export const contacted = mutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { receiptId }) => {
    const t = await ticket(ctx, receiptId);
    if (
      !t?.edit ||
      !t.step.question ||
      t.step.answeredAt ||
      t.step.askedAt ||
      t.receipt.humanReview?.status === "resolved"
    )
      throw new ConvexError("Unavailable");
    await ctx.db.patch(t.row._id, { product: { ...t.step, askedAt: Date.now() } });
    await ctx.scheduler.runAfter(6 * 3600000, internal.productKnowledge.remind, { id: t.row._id });
    return null;
  },
});
export const remind = internalMutation({
  args: { id: v.id("automaticReplies") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id),
      step = row?.product;
    if (
      !row ||
      !step?.askedAt ||
      step.answeredAt ||
      step.remindedAt ||
      step.askedAt + 6 * 3600000 > Date.now()
    )
      return null;
    const receipt = await ctx.db.get(row.receiptId),
      review = receipt?.humanReview;
    if (
      !receipt ||
      !review ||
      receipt.expiresAt <= Date.now() ||
      review.status === "resolved" ||
      review.status === "waiting_customer"
    )
      return null;
    const latest = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) =>
        q.eq("conversationId", row.conversationId),
      )
      .order("desc")
      .first();
    if (latest?.receiptId !== receipt._id) return null;
    await ctx.db.patch(id, { product: { ...step, remindedAt: Date.now() } });
    await ctx.db.patch(receipt._id, {
      humanReview: {
        ...review,
        status: "open",
        requiresTeamAction: true,
        updatedAt: Date.now(),
        proposal: review.proposal
          ? {
              ...review.proposal,
              summary:
                "Réponse produit attendue depuis 6 h. Vérifier la conversation et relancer une fois si nécessaire.",
            }
          : undefined,
      },
    });
    return null;
  },
});
