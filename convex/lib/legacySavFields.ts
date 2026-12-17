import { v } from "convex/values";
import { trackingNoticeMode } from "./trackingScenario";

// Storage compatibility only. Historical data is not a source of reply instructions.
export const savProfileValidator = v.object({
  voice: v.string(),
  brandFacts: v.string(),
  shipping: v.string(),
  discounts: v.string(),
  stalledDays: v.number(),
  returnedAddress: v.string(),
  fulfillmentHandoff: v.optional(v.string()),
  declarationUrl: v.string(),
  wrongItemOffer: v.string(),
  returnPolicy: v.string(),
  returnAddress: v.string(),
  returnOptions: v.string(),
  returnFlow: v.union(v.literal("direct"), v.literal("alternatives"), v.literal("sequential")),
});

export const savStepOverride = v.object({
  id: v.string(),
  instructions: v.string(),
  template: v.string(),
});
export const savProcedureOverride = v.object({
  id: v.string(),
  enabled: v.boolean(),
  steps: v.array(savStepOverride),
  notificationMode: v.optional(trackingNoticeMode),
  notificationActivatedAt: v.optional(v.number()),
});
export const savWorkflow = v.object({
  procedureId: v.string(),
  stepId: v.string(),
  receiptId: v.optional(v.id("emailReceipts")),
  confirmed: v.boolean(),
  updatedAt: v.number(),
  updatedBy: v.id("profiles"),
  revision: v.number(),
});
