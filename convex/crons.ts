import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval(
  "refresh requested storefront parcels",
  { minutes: 1 },
  internal.orderTracking.refreshStorefront,
  {},
);
crons.interval(
  "expire Shopify browser authorizations",
  { minutes: 5 },
  internal.shopifyGuided.expireDue,
);
crons.interval(
  "recover and synchronize Shopify orders",
  { minutes: 5 },
  internal.shopifySync.recover,
);
crons.interval(
  "expire commerce connections and order cache",
  { hours: 1 },
  internal.commerceMaintenance.expire,
);
crons.interval(
  "recover interrupted email processing",
  { minutes: 5 },
  internal.emailReceipts.recover,
);
crons.interval(
  "reconcile interrupted email uploads",
  { minutes: 5 },
  internal.emailRetention.reconcileUploads,
);
crons.interval("expire emails after twelve months", { hours: 1 }, internal.emailRetention.sweep);
crons.interval(
  "recover automatic support replies",
  { minutes: 1 },
  internal.automaticReplies.recover,
);
crons.interval(
  "monitor delivery promises and recover notifications",
  { minutes: 1 },
  internal.deliveryMonitoring.recover,
);
crons.interval(
  "classify historical support emails",
  { minutes: 1 },
  internal.emailClassification.backfill,
);
crons.interval("sync direct Gmail mailboxes", { minutes: 1 }, internal.gmailConnections.poll);
crons.interval("check logistics investigations", { minutes: 5 }, internal.supplierInquiries.scan);
crons.interval("check Shopify refunds", { minutes: 1 }, internal.refundCases.scan);
crons.interval("product complaints", { minutes: 1 }, internal.claimCases.scan);
crons.interval("recover order identification", { minutes: 1 }, internal.orderInquiries.scan);
crons.interval("follow customer returns", { minutes: 5 }, internal.returnParcels.scan);
crons.interval("recheck unanswered conversations", { minutes: 2 }, internal.reassessment.sweep, {});
crons.interval(
  "follow verified Flowpallet conversations",
  { minutes: 2 },
  internal.flowWatch.scan,
  {},
);
crons.interval(
  "retry eligible unanswered cases after the initial window",
  { minutes: 30 },
  internal.backlog.scan,
  {},
);
crons.interval("refresh enabled decision boards", { minutes: 10 }, internal.decisionDesk.scan, {});
export default crons;
