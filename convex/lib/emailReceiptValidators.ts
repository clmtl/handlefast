import { v } from "convex/values";
import {
  type Classification,
  classificationFallback,
  classificationValidator,
} from "./emailClassificationPolicy";
import { triageDecision } from "./emailTriagePolicy";
import { humanReviewValidator } from "./humanReviewPolicy";

// Transitional storage only. V1 documents may exist while the category migration runs.
const legacyClassification = v.object({
  ...classificationValidator.fields,
  category: v.string(),
  priority: v.union(v.literal("low"), v.literal("normal"), v.literal("high"), v.literal("urgent")),
});
const storedClassification = v.union(classificationValidator, legacyClassification);
export function currentClassification(
  value: typeof storedClassification.type | undefined,
): Classification | undefined {
  return value && "priority" in value
    ? classificationFallback("Catégorie à vérifier après migration.")
    : value;
}

export const receiptStatus = v.union(
  v.literal("uploading"),
  v.literal("queued"),
  v.literal("processing"),
  v.literal("failed"),
  v.literal("processed"),
  v.literal("paused"),
);
export const receiptFields = {
  continuationChecked: v.optional(v.number()),
  deskChecked: v.optional(v.number()),
  caseNote: v.optional(v.string()),
  recovery: v.optional(
    v.object({
      at: v.number(),
      tries: v.number(),
      key: v.optional(v.string()),
      reviewed: v.optional(v.boolean()),
      withdrawal: v.optional(v.id("automaticReplies")),
      wake: v.optional(v.number()),
      waiting: v.optional(v.union(v.literal("variant"), v.literal("offer"), v.literal("supplier"))),
    }),
  ),
  casePending: v.optional(
    v.object({
      reply: v.id("automaticReplies"),
      topic: v.string(),
      order: v.optional(v.id("shopifyOrders")),
      due: v.number(),
      inquiry: v.optional(v.string()),
      milestone: v.optional(v.string()),
      label: v.string(),
    }),
  ),
  caseChecked: v.optional(v.number()),
  caseFollowupChecked: v.optional(v.number()),
  organizationId: v.id("organizations"),
  shopId: v.id("shops"),
  routeId: v.id("inboundEmailRoutes"),
  key: v.string(),
  envelopeFrom: v.string(),
  envelopeTo: v.string(),
  sha256: v.string(),
  rawSize: v.number(),
  rawStorageId: v.optional(v.id("_storage")),
  source: v.optional(v.union(v.literal("takeout"), v.literal("gmail"))),
  status: receiptStatus,
  receivedAt: v.number(),
  expiresAt: v.number(),
  attempts: v.number(),
  nextAttemptAt: v.number(),
  error: v.optional(v.string()),
  updatedAt: v.number(),
  triage: v.optional(triageDecision),
  automaticTriage: v.optional(triageDecision),
  triageUpdatedAt: v.optional(v.number()),
  triageUpdatedBy: v.optional(v.id("profiles")),
  classification: v.optional(storedClassification),
  automaticClassification: v.optional(storedClassification),
  classificationUpdatedAt: v.optional(v.number()),
  classificationUpdatedBy: v.optional(v.id("profiles")),
  humanReview: v.optional(humanReviewValidator),
  ticketVisible: v.optional(v.boolean()),
  proactiveNoticeId: v.optional(v.id("delayNotices")),
  autoReplyEligibility: v.optional(v.object({ eligible: v.boolean(), revision: v.number() })),
  relatedRequest: v.optional(v.id("emailReceipts")),
  automationBlock: v.optional(v.string()),
  reassessment: v.optional(
    v.object({
      at: v.number(),
      reason: v.string(),
      retryAt: v.optional(v.number()),
      attempts: v.number(),
    }),
  ),
  automaticReplySuppressed: v.optional(v.boolean()),
  gmail: v.optional(v.object({ threadId: v.string(), sent: v.boolean() })),
  gmailCopy: v.optional(
    v.object({
      status: v.union(
        v.literal("queued"),
        v.literal("sending"),
        v.literal("sent"),
        v.literal("failed"),
        v.literal("uncertain"),
      ),
      attempts: v.number(),
      sentMessageId: v.optional(v.string()),
    }),
  ),
  closure: v.optional(
    v.object({
      state: v.union(
        v.literal("scheduled"),
        v.literal("checking"),
        v.literal("notifying"),
        v.literal("review"),
        v.literal("ready"),
        v.literal("done"),
        v.literal("waiting"),
        v.literal("pending"),
      ),
      token: v.string(),
      due: v.number(),
      key: v.optional(v.string()),
      supplier: v.optional(v.id("supplierCases")),
      checkedAt: v.optional(v.number()),
    }),
  ),
  classificationJob: v.optional(
    v.object({
      token: v.string(),
      requestedAt: v.number(),
      classifyOnly: v.optional(v.boolean()),
      reviewOnly: v.optional(v.boolean()),
      startedAt: v.optional(v.number()),
    }),
  ),
};
export const receiptDoc = v.object({
  _id: v.id("emailReceipts"),
  _creationTime: v.number(),
  ...receiptFields,
});
