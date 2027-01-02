import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { automaticReplyFields, replyRule } from "./lib/automaticReplyPolicy";
import { claimFields } from "./lib/claimPolicy";
import {
  connectionFields,
  orderFields,
  shipmentFields,
  standaloneParcelSnapshot,
} from "./lib/commerceModel";
import { assessment as deskAssessment } from "./lib/decisionPolicy";
import { noticeFields, policyFields, versionFields } from "./lib/deliveryPolicy";
import { receiptFields } from "./lib/emailReceiptValidators";
import { translation } from "./lib/emailTranslationPolicy";
import { flowInput } from "./lib/flowLogistics";
import { inquiryFields } from "./lib/identificationPolicy";
import { supplierCaseFields } from "./lib/incidentModel";
import { savProcedureOverride, savProfileValidator, savWorkflow } from "./lib/legacySavFields";
import { knowledgeFields } from "./lib/productPolicy";
import { refundFields } from "./lib/refundPolicy";
import { guidedFields } from "./lib/shopifyGuidedModel";
import { activityAction, activityActor } from "./lib/ticketActivityPolicy";
import { trackingNoticeMode, trackingScenario } from "./lib/trackingScenario";

export const roleValidator = v.union(
  v.literal("owner"),
  v.literal("admin"),
  v.literal("agent"),
  v.literal("viewer"),
);

export const inboundEmailRouteStatusValidator = v.union(
  v.literal("active"),
  v.literal("disabled"),
  v.literal("rotated"),
);

export const inboundEmailDeliveryStatusValidator = v.union(
  v.literal("received"),
  v.literal("duplicate"),
  v.literal("unmatched"),
  v.literal("failed"),
);

export const supportConversationStatusValidator = v.union(
  v.literal("open"),
  v.literal("pending"),
  v.literal("closed"),
);

export const supportMessageDirectionValidator = v.union(
  v.literal("inbound"),
  v.literal("outbound"),
);

const emailIdentityValidator = v.object({
  address: v.string(),
  name: v.optional(v.string()),
});

const inboundEmailHeaderValidator = v.object({
  name: v.string(),
  value: v.string(),
});

export default defineSchema({
  deliveryPolicies: defineTable(policyFields)
    .index("by_shopId", ["shopId"])
    .index("by_mode_and_nextRunAt", ["mode", "nextRunAt"]),
  deliveryPolicyVersions: defineTable(versionFields).index("by_shopId_and_effectiveAt", [
    "shopId",
    "effectiveAt",
  ]),
  delayNotices: defineTable(noticeFields)
    .index("by_shopId_and_gmailThreadId", ["shopId", "gmailThreadId"])
    .index("by_conversationId", ["conversationId"])
    .index("by_shopId_and_orderGid", ["shopId", "orderGid"])
    .index("by_shopId_and_orderGid_and_trackingScenario_and_deliveryStage", [
      "shopId",
      "orderGid",
      "trackingScenario",
      "deliveryStage",
    ])
    .index("by_shopId_and_trackingScenario_and_updatedAt", [
      "shopId",
      "trackingScenario",
      "updatedAt",
    ])
    .index("by_shipmentId_and_trackingScenario", ["shipmentId", "trackingScenario"])
    .index("by_shopId_and_attention_and_trackingScenario_and_updatedAt", [
      "shopId",
      "attention",
      "trackingScenario",
      "updatedAt",
    ])
    .index("by_shopId_and_wasOverdue_and_trackingScenario_and_updatedAt", [
      "shopId",
      "wasOverdue",
      "trackingScenario",
      "updatedAt",
    ])
    .index("by_status_and_nextAttemptAt", ["status", "nextAttemptAt"])
    .index("by_replyToken", ["replyToken"])
    .index("by_expiresAt", ["expiresAt"]),
  shopifyGuidedSessions: defineTable(guidedFields)
    .index("by_shopId", ["shopId"])
    .index("by_profileId", ["profileId"])
    .index("by_oauthHash", ["oauthHash"])
    .index("by_expiresAt", ["expiresAt"]),
  shopifyGuidedOperations: defineTable({
    shopId: v.id("shops"),
    domain: v.string(),
    shopifyOrganizationId: v.string(),
    appName: v.string(),
    creationAttempted: v.boolean(),
    clientId: v.optional(v.string()),
    sessionId: v.id("shopifyGuidedSessions"),
    lease: v.string(),
    leaseUntil: v.number(),
  }).index("by_domain", ["domain"]),
  shopifyConnections: defineTable(connectionFields)
    .index("by_shopId", ["shopId"])
    .index("by_domain", ["domain"])
    .index("by_clientId", ["clientId"])
    .index("by_status_and_nextSyncAt", ["status", "nextSyncAt"]),
  shopifyPairings: defineTable({
    shopId: v.id("shops"),
    organizationId: v.id("organizations"),
    profileId: v.id("profiles"),
    domain: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_shopId", ["shopId"])
    .index("by_expiresAt", ["expiresAt"]),
  shopifyOrders: defineTable(orderFields)
    .index("by_shopId_and_gid", ["shopId", "gid"])
    .index("by_shopId_and_email", ["shopId", "email"])
    .index("by_shopId_and_generation_and_email", ["shopId", "generation", "email"])
    .index("by_shopId_and_generation_and_name", ["shopId", "generation", "name"])
    .index("by_shopId_and_generation_and_recipient", ["shopId", "generation", "recipientName"])
    .index("by_connectionId", ["connectionId"])
    .index("by_shopId_and_placedAt", ["shopId", "placedAt"])
    .index("by_placedAt", ["placedAt"]),
  orderLinks: defineTable({
    receiptId: v.id("emailReceipts"),
    shopId: v.id("shops"),
    orderId: v.union(v.id("shopifyOrders"), v.null()),
    profileId: v.id("profiles"),
    updatedAt: v.number(),
  })
    .index("by_receiptId", ["receiptId"])
    .index("by_orderId", ["orderId"]),
  storefrontDeliveryPoints: defineTable({
    key: v.string(),
    longitude: v.number(),
    latitude: v.number(),
  }).index("by_key", ["key"]),
  storefrontTrackingLimits: defineTable({
    shopId: v.id("shops"),
    startedAt: v.number(),
    count: v.number(),
  }).index("by_shopId", ["shopId"]),
  storefrontStandaloneParcels: defineTable({
    shopId: v.id("shops"),
    domain: v.string(),
    number: v.string(),
    carrier: v.number(),
    nextRefreshAt: v.number(),
    snapshot: v.optional(standaloneParcelSnapshot),
  }).index("by_shopId_and_domain_and_number", ["shopId", "domain", "number"]),
  orderShipments: defineTable(shipmentFields)
    .index("by_connectionId_and_number", ["connectionId", "number"])
    .index("by_connectionId_and_active_and_autoTrackAt", ["connectionId", "active", "autoTrackAt"])
    .index("by_orderId", ["orderId"])
    .index("by_number", ["number"])
    .index("by_connectionId", ["connectionId"])
    .index("by_active_and_nextAttemptAt", ["active", "nextAttemptAt"]),
  flowDraftRuns: defineTable({
    watch: v.id("flowWatches"),
    ticket: v.string(),
    card: v.string(),
    kind: v.union(v.literal("onHold"), v.literal("changeAddr")),
    state: v.union(v.literal("reserved"), v.literal("review"), v.literal("submitted")),
    at: v.number(),
  }).index("by_ticket", ["ticket"]),
  flowWatches: defineTable({
    urgentOnce: v.optional(v.boolean()),
    supplierExcerpt: v.optional(v.string()),
    supplierHuman: v.optional(v.boolean()),
    usefulAt: v.optional(v.number()),
    decision: v.optional(v.string()),
    lastReview: v.optional(v.number()),
    evidence: v.optional(v.string()),
    evidenceAt: v.optional(v.number()),
    followup: v.optional(v.string()),
    followupAt: v.optional(v.number()),
    escalated: v.optional(v.number()),
    lastReminder: v.optional(v.number()),
    uncertain: v.optional(v.boolean()),
    supplierSeen: v.optional(v.string()),
    verifiedPhone: v.optional(v.boolean()),
    input: flowInput,
    ticket: v.string(),
    anchor: v.string(),
    started: v.number(),
    claim: v.boolean(),
    receiptId: v.optional(v.id("emailReceipts")),
    orderId: v.id("shopifyOrders"),
    revision: v.number(),
    nextCheck: v.optional(v.number()),
    checked: v.optional(v.number()),
    lease: v.optional(v.string()),
    reminders: v.number(),
    reserved: v.optional(v.number()),
    paused: v.boolean(),
    failures: v.number(),
    note: v.string(),
    observed: v.optional(v.string()),
    stage: v.string(),
    lastEvent: v.optional(v.number()),
  })
    .index("by_ticket", ["ticket"])
    .index("by_shop_started", ["input.shopId", "started"])
    .index("by_nextCheck", ["nextCheck"])
    .index("by_orderId_and_started", ["orderId", "started"]),
  supplierCases: defineTable(supplierCaseFields)
    .index("by_replyId", ["replyId"])
    .index("by_shopId_and_gid", ["shopId", "gid"])
    .index("by_nextCheck", ["nextCheck"]),
  orderInquiries: defineTable(inquiryFields)
    .index("by_receiptId", ["receiptId"])
    .index("by_conversationId", ["conversationId"])
    .index("by_nextCheck", ["nextCheck"])
    .index("by_organizationId_and_state_and_updatedAt", ["organizationId", "state", "updatedAt"]),
  productClaims: defineTable(claimFields)
    .index("by_receiptId", ["receiptId"])
    .index("by_orderId", ["orderId"])
    .index("by_conversationId", ["conversationId"])
    .index("by_nextCheck", ["nextCheck"])
    .index("by_organizationId_and_state_and_updatedAt", ["organizationId", "state", "updatedAt"]),
  claimPhotos: defineTable({
    claimId: v.union(v.id("productClaims"), v.id("flowWatches")),
    storageId: v.id("_storage"),
    hash: v.string(),
    expires: v.number(),
  })
    .index("by_hash", ["hash"])
    .index("by_expires", ["expires"])
    .index("by_claimId", ["claimId"]),
  returnParcels: defineTable({
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    conversationId: v.id("supportConversations"),
    receiptId: v.id("emailReceipts"),
    proof: v.optional(v.id("emailReceipts")),
    orderId: v.optional(v.id("shopifyOrders")),
    generation: v.optional(v.string()),
    destination: v.optional(v.union(v.literal("CN"), v.literal("FR"), v.literal("ES"))),
    stage: v.union(
      v.literal("waiting"),
      v.literal("transit"),
      v.literal("review"),
      v.literal("delivered"),
      v.literal("refund"),
      v.literal("done"),
    ),
    note: v.string(),
    updatedAt: v.number(),
    number: v.optional(v.string()),
    carrier: v.optional(v.number()),
    registered: v.optional(v.boolean()),
    movement: v.optional(v.number()),
    delivered: v.optional(v.number()),
    posted: v.optional(v.number()),
    requested: v.optional(v.boolean()),
    next: v.optional(v.number()),
    lease: v.optional(v.string()),
    failures: v.optional(v.number()),
    alert: v.optional(v.string()),
    cents: v.optional(v.number()),
    paymentHold: v.optional(v.boolean()),
    checkedBy: v.optional(v.id("profiles")),
    approvedBy: v.optional(v.id("profiles")),
    approvedAt: v.optional(v.number()),
    closedBy: v.optional(v.id("profiles")),
  })
    .index("by_orderId", ["orderId"])
    .index("by_conversationId", ["conversationId"])
    .index("by_organizationId_and_stage_and_updatedAt", ["organizationId", "stage", "updatedAt"])
    .index("by_next", ["next"])
    .index("by_receiptId", ["receiptId"])
    .index("by_number", ["number"]),
  refundCases: defineTable(refundFields)
    .index("by_conversationId", ["conversationId"])
    .index("by_receipt", ["receiptId"])
    .index("by_order", ["orderId", "state"])
    .index("by_org", ["organizationId", "state", "createdAt"])
    .index("by_next", ["nextCheck"]),
  productKnowledge: defineTable(knowledgeFields).index("by_product", [
    "shopId",
    "product",
    "variant",
  ]),
  automaticReplies: defineTable(automaticReplyFields)
    .index("by_contactOrder", ["contactOrder"])
    .index("by_returnStep_orderId", ["returnStep.orderId"])
    .index("by_shopId_and_gmailThreadId", ["shopId", "gmailThreadId"])
    .index("by_conversationId", ["conversationId"])
    .index("by_conversationId_and_status", ["conversationId", "status"])
    .index("by_replyToken", ["replyToken"])
    .index("by_receiptId", ["receiptId"])
    .index("by_status_and_nextAttemptAt", ["status", "nextAttemptAt"]),
  emailReceipts: defineTable(receiptFields)
    .index("by_relatedRequest", ["relatedRequest"])
    .index("by_ticketVisible_and_receivedAt", ["ticketVisible", "receivedAt"])
    .index("by_key", ["key"])
    .index("by_shopId_and_gmailCopy_sentMessageId", ["shopId", "gmailCopy.sentMessageId"])
    .index("by_sha256_and_status", ["sha256", "status"])
    .index("by_rawStorageId", ["rawStorageId"])
    .index("by_status_and_nextAttemptAt", ["status", "nextAttemptAt"])
    .index("by_shopId_and_receivedAt", ["shopId", "receivedAt"])
    .index("by_shopId_and_status_and_receivedAt", ["shopId", "status", "receivedAt"])
    .index("by_bucket_status_classification_job_expiry", [
      "triage.bucket",
      "status",
      "classification.source",
      "classificationJob.requestedAt",
      "expiresAt",
    ])
    .index("by_shop_ticket_date", ["shopId", "ticketVisible", "receivedAt"])
    .index("by_shop_ticket_status_date", [
      "shopId",
      "ticketVisible",
      "humanReview.status",
      "receivedAt",
    ])
    .index("by_shop_ticket_category_date", [
      "shopId",
      "ticketVisible",
      "classification.category",
      "receivedAt",
    ])
    .index("by_org_ticket_date", ["organizationId", "ticketVisible", "receivedAt"])
    .index("by_org_ticket_status_date", [
      "organizationId",
      "ticketVisible",
      "humanReview.status",
      "receivedAt",
    ])
    .index("by_org_ticket_category_date", [
      "organizationId",
      "ticketVisible",
      "classification.category",
      "receivedAt",
    ])
    .index("by_organizationId_and_triage_bucket_and_receivedAt", [
      "organizationId",
      "triage.bucket",
      "receivedAt",
    ])
    .index("by_shopId_and_triage_bucket_and_receivedAt", ["shopId", "triage.bucket", "receivedAt"])
    .index("by_shop_bucket_reviewStatus_receivedAt", [
      "shopId",
      "triage.bucket",
      "humanReview.status",
      "receivedAt",
    ])
    .index("by_shop_bucket_category_receivedAt", [
      "shopId",
      "triage.bucket",
      "classification.category",
      "receivedAt",
    ])
    .index("by_expiresAt", ["expiresAt"]),
  ticketActivity: defineTable({
    receiptId: v.id("emailReceipts"),
    action: activityAction,
    actor: activityActor,
    detail: v.optional(v.string()),
    referenceId: v.optional(v.string()),
    at: v.number(),
  }).index("by_receiptId", ["receiptId"]),
  emailMaintenance: defineTable({ key: v.string(), cursor: v.union(v.string(), v.null()) }).index(
    "by_key",
    ["key"],
  ),
  emailConnectionTests: defineTable({
    shopId: v.id("shops"),
    routeId: v.id("inboundEmailRoutes"),
    supportEmail: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),
    verifiedAt: v.optional(v.number()),
  })
    .index("by_routeId", ["routeId"])
    .index("by_expiresAt", ["expiresAt"]),
  launchPreferences: defineTable({
    email: v.string(),
    source: v.string(),
    createdAt: v.number(),
  })
    .index("by_email", ["email"])
    .index("by_createdAt", ["createdAt"]),

  profiles: defineTable({
    authUserId: v.string(),
    authTokenIdentifier: v.string(),
    activeOrganizationId: v.optional(v.id("organizations")),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_authUserId", ["authUserId"])
    .index("by_authTokenIdentifier", ["authTokenIdentifier"])
    .index("by_email", ["email"]),

  organizations: defineTable({
    name: v.string(),
    slug: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_slug", ["slug"])
    .index("by_createdAt", ["createdAt"]),

  memberships: defineTable({
    organizationId: v.id("organizations"),
    profileId: v.id("profiles"),
    role: roleValidator,
    restrictedShopIds: v.optional(v.array(v.id("shops"))),
    displayName: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_profileId", ["profileId"])
    .index("by_organizationId", ["organizationId"])
    .index("by_organizationId_and_profileId", ["organizationId", "profileId"])
    .index("by_profileId_and_organizationId", ["profileId", "organizationId"])
    .index("by_organizationId_and_role", ["organizationId", "role"]),

  teamInvitations: defineTable({
    organizationId: v.id("organizations"),
    email: v.string(),
    displayName: v.string(),
    state: v.union(v.literal("pending"), v.literal("accepted"), v.literal("revoked")),
    invitedBy: v.id("profiles"),
    acceptedBy: v.optional(v.id("profiles")),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_organizationId_and_email", ["organizationId", "email"])
    .index("by_organizationId_and_state", ["organizationId", "state"])
    .index("by_email_and_state_and_expiresAt", ["email", "state", "expiresAt"]),

  gmailConnections: defineTable({
    shopId: v.id("shops"),
    mailbox: v.string(), // Verified Google identity used for From and Reply-To.
    sender: v.string(), // Legacy name for the shop support address pinned at connection.
    encryptedRefresh: v.string(),
    historyId: v.string(),
    scanSince: v.optional(v.number()),
    page: v.optional(v.string()),
    lastSync: v.optional(v.number()),
    nextSync: v.number(),
    lease: v.optional(v.string()),
    problem: v.optional(v.string()),
    lastSkipped: v.optional(v.number()),
    sendProblem: v.optional(v.string()),
  })
    .index("by_shopId", ["shopId"])
    .index("by_mailbox", ["mailbox"])
    .index("by_nextSync", ["nextSync"]),
  shops: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    slug: v.string(),
    platform: v.union(v.literal("manual"), v.literal("shopify")),
    status: v.union(v.literal("setup"), v.literal("active"), v.literal("disabled")),
    supportEmail: v.optional(v.string()),
    supportSignatureName: v.optional(v.string()),
    shopifyImportDomain: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_organizationId", ["organizationId"])
    .index("by_organizationId_and_slug", ["organizationId", "slug"])
    .index("by_organizationId_and_shopifyImportDomain", ["organizationId", "shopifyImportDomain"])
    .index("by_organizationId_and_status", ["organizationId", "status"])
    .index("by_createdAt", ["createdAt"]),

  decisionCards: defineTable({
    receiptId: v.id("emailReceipts"),
    shopId: v.id("shops"),
    organizationId: v.id("organizations"),
    key: v.string(),
    checked: v.number(),
    next: v.number(),
    expires: v.number(),
    name: v.string(),
    escalated: v.boolean(),
    answered: v.boolean(),
    monitored: v.boolean(),
    links: v.array(v.id("emailReceipts")),
    files: v.array(v.id("emailReceipts")),
    plan: deskAssessment,
    reviewer: v.optional(v.id("profiles")),
    reviewedAt: v.optional(v.number()),
  })
    .index("by_receiptId", ["receiptId"])
    .index("by_expires", ["expires"]),
  shopSettings: defineTable({
    decisionDeskAt: v.optional(v.number()),
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    locale: v.string(),
    timezone: v.string(),
    autoReplyEnabled: v.boolean(),
    autoReplyProcessVersion: v.optional(v.number()),
    autoReplyRules: v.optional(v.array(replyRule)),
    autoReplyRevision: v.optional(v.number()),
    autoReplyActivatedAt: v.optional(v.number()),
    reassessmentSince: v.optional(v.number()),
    caseActionsAt: v.optional(v.number()),
    caseFollowupsAt: v.optional(v.number()),
    backlogAt: v.optional(v.number()),
    stockNotices: v.optional(
      v.array(
        v.object({
          order: v.id("shopifyOrders"),
          line: v.string(),
          sku: v.string(),
          variant: v.string(),
          supplierVariant: v.string(),
        }),
      ),
    ),
    parcelsActivatedAt: v.optional(v.number()),
    closuresActivatedAt: v.optional(v.number()),
    identificationActivatedAt: v.optional(v.number()),
    claimsActivatedAt: v.optional(v.number()),
    refundsActivatedAt: v.optional(v.number()),
    productsActivatedAt: v.optional(v.number()),
    deadlinesActivatedAt: v.optional(v.number()),
    changesActivatedAt: v.optional(v.number()),
    incidentsActivatedAt: v.optional(v.number()),
    returnsActivatedAt: v.optional(v.number()),
    autoReplyUpdatedBy: v.optional(v.id("profiles")),
    escalationEmail: v.optional(v.string()),
    trackingNotifications: v.optional(
      v.array(
        v.object({
          id: trackingScenario,
          notificationMode: trackingNoticeMode,
          notificationActivatedAt: v.number(),
          template: v.string(),
        }),
      ),
    ),
    // Retained to read old settings. Never used as live rules or templates.
    savProfile: v.optional(savProfileValidator),
    savRevision: v.optional(v.number()),
    savProcedures: v.optional(v.array(savProcedureOverride)),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_decisionDeskAt", ["decisionDeskAt"])
    .index("by_shopId", ["shopId"])
    .index("by_organizationId", ["organizationId"])
    .index("by_organizationId_and_shopId", ["organizationId", "shopId"]),

  inboundEmailRoutes: defineTable({
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    address: v.string(),
    localPart: v.string(),
    lastReceivedAt: v.optional(v.number()),
    verifiedAt: v.optional(v.number()),
    verifiedSupportEmail: v.optional(v.string()),
    domain: v.string(),
    status: inboundEmailRouteStatusValidator,
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_address", ["address"])
    .index("by_shopId", ["shopId"])
    .index("by_shopId_and_status", ["shopId", "status"])
    .index("by_organizationId", ["organizationId"])
    .index("by_organizationId_and_status", ["organizationId", "status"]),

  inboundEmailDeliveries: defineTable({
    organizationId: v.optional(v.id("organizations")),
    shopId: v.optional(v.id("shops")),
    routeId: v.optional(v.id("inboundEmailRoutes")),
    provider: v.union(
      v.literal("cloudflare_email_routing"),
      v.literal("google_takeout"),
      v.literal("gmail_api"),
    ),
    deliveryKey: v.string(),
    envelopeFrom: v.string(),
    envelopeTo: v.string(),
    messageId: v.optional(v.string()),
    receivedAt: v.number(),
    rawSize: v.number(),
    receiptId: v.optional(v.id("emailReceipts")),
    status: inboundEmailDeliveryStatusValidator,
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_deliveryKey", ["deliveryKey"])
    .index("by_organizationId_and_receivedAt", ["organizationId", "receivedAt"])
    .index("by_shopId_and_receivedAt", ["shopId", "receivedAt"])
    .index("by_status_and_createdAt", ["status", "createdAt"]),

  supportConversations: defineTable({
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    routeId: v.id("inboundEmailRoutes"),
    customerEmail: v.string(),
    orderGid: v.optional(v.string()),
    autoReplyReservedAt: v.optional(v.number()),
    ticketReceiptId: v.optional(v.id("emailReceipts")),
    savWorkflow: v.optional(savWorkflow),
    subject: v.optional(v.string()),
    status: supportConversationStatusValidator,
    lastMessageAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_organizationId_and_lastMessageAt", ["organizationId", "lastMessageAt"])
    .index("by_shopId_and_status_and_lastMessageAt", ["shopId", "status", "lastMessageAt"])
    .index("by_org_customer_last", ["organizationId", "customerEmail", "lastMessageAt"])
    .index("by_shopId_and_customerEmail", ["shopId", "customerEmail"])
    .index("by_shopId_and_orderGid", ["shopId", "orderGid"]),

  supportMessages: defineTable({
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    conversationId: v.optional(v.id("supportConversations")),
    routeId: v.id("inboundEmailRoutes"),
    deliveryId: v.id("inboundEmailDeliveries"),
    receiptId: v.optional(v.id("emailReceipts")),
    expiresAt: v.optional(v.number()),
    direction: supportMessageDirectionValidator,
    from: emailIdentityValidator,
    to: v.array(emailIdentityValidator),
    cc: v.array(emailIdentityValidator),
    replyTo: v.array(emailIdentityValidator),
    subject: v.optional(v.string()),
    text: v.optional(v.string()),
    html: v.optional(v.string()),
    snippet: v.optional(v.string()),
    headers: v.array(inboundEmailHeaderValidator),
    translation: v.optional(translation),
    gmailThreadId: v.optional(v.string()),
    messageId: v.optional(v.string()),
    inReplyTo: v.optional(v.string()),
    references: v.array(v.string()),
    receivedAt: v.number(),
    sentAt: v.optional(v.number()),
    rawSize: v.number(),
    attachmentCount: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_conversationId_and_direction_and_receivedAt", [
      "conversationId",
      "direction",
      "receivedAt",
    ])
    .index("by_conversationId_and_createdAt", ["conversationId", "createdAt"])
    .index("by_conversationId_and_receivedAt", ["conversationId", "receivedAt"])
    .index("by_shopId_and_createdAt", ["shopId", "createdAt"])
    .index("by_shopId_and_direction_and_receivedAt", ["shopId", "direction", "receivedAt"])
    .index("by_shopId_and_from_address_and_receivedAt", ["shopId", "from.address", "receivedAt"])
    .index("by_shopId_and_gmailThreadId", ["shopId", "gmailThreadId"])
    .index("by_deliveryId", ["deliveryId"])
    .index("by_receiptId", ["receiptId"])
    .index("by_expiresAt", ["expiresAt"])
    .index("by_messageId", ["messageId"])
    .index("by_shopId_and_messageId", ["shopId", "messageId"]),

  emailAttachments: defineTable({
    organizationId: v.id("organizations"),
    shopId: v.id("shops"),
    messageId: v.id("supportMessages"),
    filename: v.optional(v.string()),
    contentType: v.string(),
    size: v.number(),
    disposition: v.optional(v.union(v.literal("attachment"), v.literal("inline"))),
    contentId: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    createdAt: v.number(),
  })
    .index("by_messageId", ["messageId"])
    .index("by_shopId", ["shopId"])
    .index("by_organizationId", ["organizationId"]),
});
