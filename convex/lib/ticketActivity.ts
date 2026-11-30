import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMembership } from "./authorization";

import type { ActivityActor, Attribution, activityAction } from "./ticketActivityPolicy";

export type { ActivityActor, Attribution } from "./ticketActivityPolicy";
export { activityAction, attribution } from "./ticketActivityPolicy";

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
