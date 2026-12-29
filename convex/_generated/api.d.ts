/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as automaticReplies from "../automaticReplies.js";
import type * as automaticReplyProcessing from "../automaticReplyProcessing.js";
import type * as automaticReplySettings from "../automaticReplySettings.js";
import type * as automationMetrics from "../automationMetrics.js";
import type * as casePreview from "../casePreview.js";
import type * as caseReading from "../caseReading.js";
import type * as claimCases from "../claimCases.js";
import type * as claimChecks from "../claimChecks.js";
import type * as claimProcessing from "../claimProcessing.js";
import type * as claimProvider from "../claimProvider.js";
import type * as closureProcessing from "../closureProcessing.js";
import type * as closures from "../closures.js";
import type * as commerceAcceptance from "../commerceAcceptance.js";
import type * as commerceHttp from "../commerceHttp.js";
import type * as commerceMaintenance from "../commerceMaintenance.js";
import type * as crons from "../crons.js";
import type * as deliveryMonitoring from "../deliveryMonitoring.js";
import type * as deliveryNotificationProcessing from "../deliveryNotificationProcessing.js";
import type * as domainCheck from "../domainCheck.js";
import type * as emailClassification from "../emailClassification.js";
import type * as emailClassificationProcessing from "../emailClassificationProcessing.js";
import type * as emailConversations from "../emailConversations.js";
import type * as emailInbox from "../emailInbox.js";
import type * as emailProcessing from "../emailProcessing.js";
import type * as emailReceipts from "../emailReceipts.js";
import type * as emailRetention from "../emailRetention.js";
import type * as emailTranslation from "../emailTranslation.js";
import type * as emailTriage from "../emailTriage.js";
import type * as flowWatch from "../flowWatch.js";
import type * as flowpallet from "../flowpallet.js";
import type * as gmailConnections from "../gmailConnections.js";
import type * as gmailReconciliation from "../gmailReconciliation.js";
import type * as gmailReplyCopies from "../gmailReplyCopies.js";
import type * as gmailReplyCopyProcessing from "../gmailReplyCopyProcessing.js";
import type * as gmailSync from "../gmailSync.js";
import type * as historyMaintenance from "../historyMaintenance.js";
import type * as http from "../http.js";
import type * as humanReviewProcessing from "../humanReviewProcessing.js";
import type * as humanReviews from "../humanReviews.js";
import type * as identificationProcessing from "../identificationProcessing.js";
import type * as identificationProvider from "../identificationProvider.js";
import type * as inboundEmailRoutes from "../inboundEmailRoutes.js";
import type * as inboundEmails from "../inboundEmails.js";
import type * as launchPreferences from "../launchPreferences.js";
import type * as lib_appOrigins from "../lib/appOrigins.js";
import type * as lib_authEmail from "../lib/authEmail.js";
import type * as lib_authorization from "../lib/authorization.js";
import type * as lib_automaticReplyModel from "../lib/automaticReplyModel.js";
import type * as lib_automaticReplyPolicy from "../lib/automaticReplyPolicy.js";
import type * as lib_caseDesk from "../lib/caseDesk.js";
import type * as lib_caseInputs from "../lib/caseInputs.js";
import type * as lib_casePlan from "../lib/casePlan.js";
import type * as lib_caseReply from "../lib/caseReply.js";
import type * as lib_changePolicy from "../lib/changePolicy.js";
import type * as lib_changeSupplier from "../lib/changeSupplier.js";
import type * as lib_claimCopy from "../lib/claimCopy.js";
import type * as lib_claimDesk from "../lib/claimDesk.js";
import type * as lib_claimEvidence from "../lib/claimEvidence.js";
import type * as lib_claimOrder from "../lib/claimOrder.js";
import type * as lib_claimPolicy from "../lib/claimPolicy.js";
import type * as lib_claimSupplier from "../lib/claimSupplier.js";
import type * as lib_closureDesk from "../lib/closureDesk.js";
import type * as lib_closurePolicy from "../lib/closurePolicy.js";
import type * as lib_commerceModel from "../lib/commerceModel.js";
import type * as lib_commerceProviders from "../lib/commerceProviders.js";
import type * as lib_commerceSecrets from "../lib/commerceSecrets.js";
import type * as lib_compactJpeg from "../lib/compactJpeg.js";
import type * as lib_deadlineCopy from "../lib/deadlineCopy.js";
import type * as lib_deadlinePolicy from "../lib/deadlinePolicy.js";
import type * as lib_deliveryContext from "../lib/deliveryContext.js";
import type * as lib_deliveryPolicy from "../lib/deliveryPolicy.js";
import type * as lib_deliveryUpdateEmail from "../lib/deliveryUpdateEmail.js";
import type * as lib_deskReplies from "../lib/deskReplies.js";
import type * as lib_emailClassificationModel from "../lib/emailClassificationModel.js";
import type * as lib_emailClassificationPolicy from "../lib/emailClassificationPolicy.js";
import type * as lib_emailPolicy from "../lib/emailPolicy.js";
import type * as lib_emailReceiptValidators from "../lib/emailReceiptValidators.js";
import type * as lib_emailTranslationPolicy from "../lib/emailTranslationPolicy.js";
import type * as lib_emailTransport from "../lib/emailTransport.js";
import type * as lib_emailTriageModel from "../lib/emailTriageModel.js";
import type * as lib_emailTriagePolicy from "../lib/emailTriagePolicy.js";
import type * as lib_flowDraft from "../lib/flowDraft.js";
import type * as lib_flowLogistics from "../lib/flowLogistics.js";
import type * as lib_flowReader from "../lib/flowReader.js";
import type * as lib_gmailApi from "../lib/gmailApi.js";
import type * as lib_humanReviewContext from "../lib/humanReviewContext.js";
import type * as lib_humanReviewModel from "../lib/humanReviewModel.js";
import type * as lib_humanReviewPolicy from "../lib/humanReviewPolicy.js";
import type * as lib_identificationCopy from "../lib/identificationCopy.js";
import type * as lib_identificationDecision from "../lib/identificationDecision.js";
import type * as lib_identificationDesk from "../lib/identificationDesk.js";
import type * as lib_identificationPlanner from "../lib/identificationPlanner.js";
import type * as lib_identificationPolicy from "../lib/identificationPolicy.js";
import type * as lib_identificationShopify from "../lib/identificationShopify.js";
import type * as lib_inboundEmailRoutes from "../lib/inboundEmailRoutes.js";
import type * as lib_incidentModel from "../lib/incidentModel.js";
import type * as lib_legacySavFields from "../lib/legacySavFields.js";
import type * as lib_localTesting from "../lib/localTesting.js";
import type * as lib_mailSignals from "../lib/mailSignals.js";
import type * as lib_manualReply from "../lib/manualReply.js";
import type * as lib_missingEmail from "../lib/missingEmail.js";
import type * as lib_parcelCopy from "../lib/parcelCopy.js";
import type * as lib_parcelDesk from "../lib/parcelDesk.js";
import type * as lib_parcelPolicy from "../lib/parcelPolicy.js";
import type * as lib_parcelTracking from "../lib/parcelTracking.js";
import type * as lib_phoneChange from "../lib/phoneChange.js";
import type * as lib_productCatalog from "../lib/productCatalog.js";
import type * as lib_productCopy from "../lib/productCopy.js";
import type * as lib_productPlanner from "../lib/productPlanner.js";
import type * as lib_productPolicy from "../lib/productPolicy.js";
import type * as lib_proof from "../lib/proof.js";
import type * as lib_reassessment from "../lib/reassessment.js";
import type * as lib_reassessmentCopy from "../lib/reassessmentCopy.js";
import type * as lib_refundCopy from "../lib/refundCopy.js";
import type * as lib_refundDecision from "../lib/refundDecision.js";
import type * as lib_refundDesk from "../lib/refundDesk.js";
import type * as lib_refundPlanner from "../lib/refundPlanner.js";
import type * as lib_refundPolicy from "../lib/refundPolicy.js";
import type * as lib_refundShopify from "../lib/refundShopify.js";
import type * as lib_relatedRequest from "../lib/relatedRequest.js";
import type * as lib_savClarifications from "../lib/savClarifications.js";
import type * as lib_savCopy from "../lib/savCopy.js";
import type * as lib_savDelivery from "../lib/savDelivery.js";
import type * as lib_savGate from "../lib/savGate.js";
import type * as lib_savIncidents from "../lib/savIncidents.js";
import type * as lib_savProcess from "../lib/savProcess.js";
import type * as lib_savReturnCopy from "../lib/savReturnCopy.js";
import type * as lib_savReturnOrder from "../lib/savReturnOrder.js";
import type * as lib_savReturns from "../lib/savReturns.js";
import type * as lib_sesEmail from "../lib/sesEmail.js";
import type * as lib_shopLanguage from "../lib/shopLanguage.js";
import type * as lib_shopMailboxes from "../lib/shopMailboxes.js";
import type * as lib_shopSender from "../lib/shopSender.js";
import type * as lib_shopifyContact from "../lib/shopifyContact.js";
import type * as lib_shopifyGuidedClient from "../lib/shopifyGuidedClient.js";
import type * as lib_shopifyGuidedModel from "../lib/shopifyGuidedModel.js";
import type * as lib_shopifyOAuth from "../lib/shopifyOAuth.js";
import type * as lib_shopifyWebhooks from "../lib/shopifyWebhooks.js";
import type * as lib_slugs from "../lib/slugs.js";
import type * as lib_standaloneParcel from "../lib/standaloneParcel.js";
import type * as lib_storefrontDeliveryMap from "../lib/storefrontDeliveryMap.js";
import type * as lib_storefrontTrackingLanguage from "../lib/storefrontTrackingLanguage.js";
import type * as lib_storefrontTrackingPage from "../lib/storefrontTrackingPage.js";
import type * as lib_storefrontTrackingShops from "../lib/storefrontTrackingShops.js";
import type * as lib_supplierMemory from "../lib/supplierMemory.js";
import type * as lib_supplierReview from "../lib/supplierReview.js";
import type * as lib_supplierUpdates from "../lib/supplierUpdates.js";
import type * as lib_ticketActivity from "../lib/ticketActivity.js";
import type * as lib_ticketActivityPolicy from "../lib/ticketActivityPolicy.js";
import type * as lib_trackingNotice from "../lib/trackingNotice.js";
import type * as lib_trackingScenario from "../lib/trackingScenario.js";
import type * as lib_transitUpdate from "../lib/transitUpdate.js";
import type * as lib_webhookSignatures from "../lib/webhookSignatures.js";
import type * as onboarding from "../onboarding.js";
import type * as orderContact from "../orderContact.js";
import type * as orderContext from "../orderContext.js";
import type * as orderInquiries from "../orderInquiries.js";
import type * as orderTracking from "../orderTracking.js";
import type * as organizations from "../organizations.js";
import type * as parcelEvidence from "../parcelEvidence.js";
import type * as parcelMonitor from "../parcelMonitor.js";
import type * as productAdvice from "../productAdvice.js";
import type * as productKnowledge from "../productKnowledge.js";
import type * as reassessment from "../reassessment.js";
import type * as refundCases from "../refundCases.js";
import type * as refundChecks from "../refundChecks.js";
import type * as refundProcessing from "../refundProcessing.js";
import type * as returnParcels from "../returnParcels.js";
import type * as savTickets from "../savTickets.js";
import type * as shopifyConnection from "../shopifyConnection.js";
import type * as shopifyGuided from "../shopifyGuided.js";
import type * as shopifyGuidedActions from "../shopifyGuidedActions.js";
import type * as shopifySync from "../shopifySync.js";
import type * as shops from "../shops.js";
import type * as standaloneTracking from "../standaloneTracking.js";
import type * as storefrontTracking from "../storefrontTracking.js";
import type * as supplierInquiries from "../supplierInquiries.js";
import type * as takeoutHttp from "../takeoutHttp.js";
import type * as takeoutImport from "../takeoutImport.js";
import type * as team from "../team.js";
import type * as ticketActivity from "../ticketActivity.js";
import type * as trackingNotices from "../trackingNotices.js";
import type * as viewer from "../viewer.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  automaticReplies: typeof automaticReplies;
  automaticReplyProcessing: typeof automaticReplyProcessing;
  automaticReplySettings: typeof automaticReplySettings;
  automationMetrics: typeof automationMetrics;
  casePreview: typeof casePreview;
  caseReading: typeof caseReading;
  claimCases: typeof claimCases;
  claimChecks: typeof claimChecks;
  claimProcessing: typeof claimProcessing;
  claimProvider: typeof claimProvider;
  closureProcessing: typeof closureProcessing;
  closures: typeof closures;
  commerceAcceptance: typeof commerceAcceptance;
  commerceHttp: typeof commerceHttp;
  commerceMaintenance: typeof commerceMaintenance;
  crons: typeof crons;
  deliveryMonitoring: typeof deliveryMonitoring;
  deliveryNotificationProcessing: typeof deliveryNotificationProcessing;
  domainCheck: typeof domainCheck;
  emailClassification: typeof emailClassification;
  emailClassificationProcessing: typeof emailClassificationProcessing;
  emailConversations: typeof emailConversations;
  emailInbox: typeof emailInbox;
  emailProcessing: typeof emailProcessing;
  emailReceipts: typeof emailReceipts;
  emailRetention: typeof emailRetention;
  emailTranslation: typeof emailTranslation;
  emailTriage: typeof emailTriage;
  flowWatch: typeof flowWatch;
  flowpallet: typeof flowpallet;
  gmailConnections: typeof gmailConnections;
  gmailReconciliation: typeof gmailReconciliation;
  gmailReplyCopies: typeof gmailReplyCopies;
  gmailReplyCopyProcessing: typeof gmailReplyCopyProcessing;
  gmailSync: typeof gmailSync;
  historyMaintenance: typeof historyMaintenance;
  http: typeof http;
  humanReviewProcessing: typeof humanReviewProcessing;
  humanReviews: typeof humanReviews;
  identificationProcessing: typeof identificationProcessing;
  identificationProvider: typeof identificationProvider;
  inboundEmailRoutes: typeof inboundEmailRoutes;
  inboundEmails: typeof inboundEmails;
  launchPreferences: typeof launchPreferences;
  "lib/appOrigins": typeof lib_appOrigins;
  "lib/authEmail": typeof lib_authEmail;
  "lib/authorization": typeof lib_authorization;
  "lib/automaticReplyModel": typeof lib_automaticReplyModel;
  "lib/automaticReplyPolicy": typeof lib_automaticReplyPolicy;
  "lib/caseDesk": typeof lib_caseDesk;
  "lib/caseInputs": typeof lib_caseInputs;
  "lib/casePlan": typeof lib_casePlan;
  "lib/caseReply": typeof lib_caseReply;
  "lib/changePolicy": typeof lib_changePolicy;
  "lib/changeSupplier": typeof lib_changeSupplier;
  "lib/claimCopy": typeof lib_claimCopy;
  "lib/claimDesk": typeof lib_claimDesk;
  "lib/claimEvidence": typeof lib_claimEvidence;
  "lib/claimOrder": typeof lib_claimOrder;
  "lib/claimPolicy": typeof lib_claimPolicy;
  "lib/claimSupplier": typeof lib_claimSupplier;
  "lib/closureDesk": typeof lib_closureDesk;
  "lib/closurePolicy": typeof lib_closurePolicy;
  "lib/commerceModel": typeof lib_commerceModel;
  "lib/commerceProviders": typeof lib_commerceProviders;
  "lib/commerceSecrets": typeof lib_commerceSecrets;
  "lib/compactJpeg": typeof lib_compactJpeg;
  "lib/deadlineCopy": typeof lib_deadlineCopy;
  "lib/deadlinePolicy": typeof lib_deadlinePolicy;
  "lib/deliveryContext": typeof lib_deliveryContext;
  "lib/deliveryPolicy": typeof lib_deliveryPolicy;
  "lib/deliveryUpdateEmail": typeof lib_deliveryUpdateEmail;
  "lib/deskReplies": typeof lib_deskReplies;
  "lib/emailClassificationModel": typeof lib_emailClassificationModel;
  "lib/emailClassificationPolicy": typeof lib_emailClassificationPolicy;
  "lib/emailPolicy": typeof lib_emailPolicy;
  "lib/emailReceiptValidators": typeof lib_emailReceiptValidators;
  "lib/emailTranslationPolicy": typeof lib_emailTranslationPolicy;
  "lib/emailTransport": typeof lib_emailTransport;
  "lib/emailTriageModel": typeof lib_emailTriageModel;
  "lib/emailTriagePolicy": typeof lib_emailTriagePolicy;
  "lib/flowDraft": typeof lib_flowDraft;
  "lib/flowLogistics": typeof lib_flowLogistics;
  "lib/flowReader": typeof lib_flowReader;
  "lib/gmailApi": typeof lib_gmailApi;
  "lib/humanReviewContext": typeof lib_humanReviewContext;
  "lib/humanReviewModel": typeof lib_humanReviewModel;
  "lib/humanReviewPolicy": typeof lib_humanReviewPolicy;
  "lib/identificationCopy": typeof lib_identificationCopy;
  "lib/identificationDecision": typeof lib_identificationDecision;
  "lib/identificationDesk": typeof lib_identificationDesk;
  "lib/identificationPlanner": typeof lib_identificationPlanner;
  "lib/identificationPolicy": typeof lib_identificationPolicy;
  "lib/identificationShopify": typeof lib_identificationShopify;
  "lib/inboundEmailRoutes": typeof lib_inboundEmailRoutes;
  "lib/incidentModel": typeof lib_incidentModel;
  "lib/legacySavFields": typeof lib_legacySavFields;
  "lib/localTesting": typeof lib_localTesting;
  "lib/mailSignals": typeof lib_mailSignals;
  "lib/manualReply": typeof lib_manualReply;
  "lib/missingEmail": typeof lib_missingEmail;
  "lib/parcelCopy": typeof lib_parcelCopy;
  "lib/parcelDesk": typeof lib_parcelDesk;
  "lib/parcelPolicy": typeof lib_parcelPolicy;
  "lib/parcelTracking": typeof lib_parcelTracking;
  "lib/phoneChange": typeof lib_phoneChange;
  "lib/productCatalog": typeof lib_productCatalog;
  "lib/productCopy": typeof lib_productCopy;
  "lib/productPlanner": typeof lib_productPlanner;
  "lib/productPolicy": typeof lib_productPolicy;
  "lib/proof": typeof lib_proof;
  "lib/reassessment": typeof lib_reassessment;
  "lib/reassessmentCopy": typeof lib_reassessmentCopy;
  "lib/refundCopy": typeof lib_refundCopy;
  "lib/refundDecision": typeof lib_refundDecision;
  "lib/refundDesk": typeof lib_refundDesk;
  "lib/refundPlanner": typeof lib_refundPlanner;
  "lib/refundPolicy": typeof lib_refundPolicy;
  "lib/refundShopify": typeof lib_refundShopify;
  "lib/relatedRequest": typeof lib_relatedRequest;
  "lib/savClarifications": typeof lib_savClarifications;
  "lib/savCopy": typeof lib_savCopy;
  "lib/savDelivery": typeof lib_savDelivery;
  "lib/savGate": typeof lib_savGate;
  "lib/savIncidents": typeof lib_savIncidents;
  "lib/savProcess": typeof lib_savProcess;
  "lib/savReturnCopy": typeof lib_savReturnCopy;
  "lib/savReturnOrder": typeof lib_savReturnOrder;
  "lib/savReturns": typeof lib_savReturns;
  "lib/sesEmail": typeof lib_sesEmail;
  "lib/shopLanguage": typeof lib_shopLanguage;
  "lib/shopMailboxes": typeof lib_shopMailboxes;
  "lib/shopSender": typeof lib_shopSender;
  "lib/shopifyContact": typeof lib_shopifyContact;
  "lib/shopifyGuidedClient": typeof lib_shopifyGuidedClient;
  "lib/shopifyGuidedModel": typeof lib_shopifyGuidedModel;
  "lib/shopifyOAuth": typeof lib_shopifyOAuth;
  "lib/shopifyWebhooks": typeof lib_shopifyWebhooks;
  "lib/slugs": typeof lib_slugs;
  "lib/standaloneParcel": typeof lib_standaloneParcel;
  "lib/storefrontDeliveryMap": typeof lib_storefrontDeliveryMap;
  "lib/storefrontTrackingLanguage": typeof lib_storefrontTrackingLanguage;
  "lib/storefrontTrackingPage": typeof lib_storefrontTrackingPage;
  "lib/storefrontTrackingShops": typeof lib_storefrontTrackingShops;
  "lib/supplierMemory": typeof lib_supplierMemory;
  "lib/supplierReview": typeof lib_supplierReview;
  "lib/supplierUpdates": typeof lib_supplierUpdates;
  "lib/ticketActivity": typeof lib_ticketActivity;
  "lib/ticketActivityPolicy": typeof lib_ticketActivityPolicy;
  "lib/trackingNotice": typeof lib_trackingNotice;
  "lib/trackingScenario": typeof lib_trackingScenario;
  "lib/transitUpdate": typeof lib_transitUpdate;
  "lib/webhookSignatures": typeof lib_webhookSignatures;
  onboarding: typeof onboarding;
  orderContact: typeof orderContact;
  orderContext: typeof orderContext;
  orderInquiries: typeof orderInquiries;
  orderTracking: typeof orderTracking;
  organizations: typeof organizations;
  parcelEvidence: typeof parcelEvidence;
  parcelMonitor: typeof parcelMonitor;
  productAdvice: typeof productAdvice;
  productKnowledge: typeof productKnowledge;
  reassessment: typeof reassessment;
  refundCases: typeof refundCases;
  refundChecks: typeof refundChecks;
  refundProcessing: typeof refundProcessing;
  returnParcels: typeof returnParcels;
  savTickets: typeof savTickets;
  shopifyConnection: typeof shopifyConnection;
  shopifyGuided: typeof shopifyGuided;
  shopifyGuidedActions: typeof shopifyGuidedActions;
  shopifySync: typeof shopifySync;
  shops: typeof shops;
  standaloneTracking: typeof standaloneTracking;
  storefrontTracking: typeof storefrontTracking;
  supplierInquiries: typeof supplierInquiries;
  takeoutHttp: typeof takeoutHttp;
  takeoutImport: typeof takeoutImport;
  team: typeof team;
  ticketActivity: typeof ticketActivity;
  trackingNotices: typeof trackingNotices;
  viewer: typeof viewer;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;
  agent: import("@convex-dev/agent/_generated/component.js").ComponentApi<"agent">;
};
