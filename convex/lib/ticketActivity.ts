import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMembership } from "./authorization";

export const activityActions = {
  triage: "Orientation du message",
  classification: "Catégorie et importance",
  generation_requested: "Demande de génération",
  draft_generated: "Proposition SAV préparée",
  draft_edited: "Brouillon enregistré",
  status_changed: "Statut du ticket",
  ticket_updated: "Intervention sur le ticket",
  workflow_changed: "Étape du process SAV",
  order_linked: "Association de la commande",
  reply_cancelled: "Réponse automatique arrêtée",
  reply_approved: "Envoi de la réponse validé",
  reply_sent: "Réponse envoyée",
  translation: "Traduction du message",
  notification_generated: "Notification préparée",
  notification_sent: "Notification de suivi envoyée",
} as const;

export const activityAction = v.union(
  ...Object.keys(activityActions).map((key) => v.literal(key as keyof typeof activityActions)),
);
export const activityActor = v.union(
  v.object({ type: v.literal("human"), profileId: v.id("profiles") }),
  v.object({ type: v.literal("ai") }),
  v.object({ type: v.literal("system") }),
);
export type ActivityActor = typeof activityActor.type;

export const attribution = v.union(
  v.object({ type: v.literal("human"), name: v.union(v.string(), v.null()) }),
  v.object({ type: v.literal("ai") }),
  v.object({ type: v.literal("system") }),
);
export type Attribution = typeof attribution.type;

export const aiActor = { type: "ai" } as const;
export const systemActor = { type: "system" } as const;
export const humanActor = (profileId: Id<"profiles">) => ({ type: "human" as const, profileId });
export function replyActor(
  reply: Pick<Doc<"automaticReplies">, "approvedBy" | "plan">,
): ActivityActor {
  return reply.approvedBy ? humanActor(reply.approvedBy) : reply.plan ? aiActor : systemActor;
}

export const triageLabels = {
  sav: "SAV",
  review: "À vérifier",
  other: "Autre",
  setup: "Configuration",
};

export async function attribute(
  ctx: QueryCtx,
  organizationId: Id<"organizations">,
  actor: ActivityActor,
): Promise<Attribution> {
  if (actor.type !== "human") return actor;
  const [profile, membership] = await Promise.all([
    ctx.db.get(actor.profileId),
    getMembership(ctx, organizationId, actor.profileId),
  ]);
  return { type: "human", name: membership?.displayName || profile?.name || null };
}

export async function recordTicketActivity(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  action: typeof activityAction.type,
  actor: ActivityActor,
  detail?: string,
  referenceId?: string,
) {
  if (receipt.expiresAt <= Date.now()) return;
  await ctx.db.insert("ticketActivity", {
    receiptId: receipt._id,
    action,
    actor,
    detail,
    referenceId,
    at: Date.now(),
  });
}
