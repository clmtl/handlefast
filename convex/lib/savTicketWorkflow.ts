import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { humanActor, recordTicketActivity } from "./ticketActivity";

export async function writeSavStep(
  ctx: MutationCtx,
  receipt: Doc<"emailReceipts">,
  conversationId: Id<"supportConversations">,
  workflow: Omit<
    NonNullable<Doc<"supportConversations">["savWorkflow"]>,
    "receiptId" | "updatedAt"
  >,
  label: string,
) {
  await ctx.db.patch(conversationId, {
    savWorkflow: { ...workflow, receiptId: receipt._id, updatedAt: Date.now() },
  });
  await recordTicketActivity(
    ctx,
    receipt,
    "workflow_changed",
    humanActor(workflow.updatedBy),
    workflow.confirmed ? `${label} · Action confirmée` : label,
  );
}
