import { v } from "convex/values";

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
