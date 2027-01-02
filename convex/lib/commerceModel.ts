import { ConvexError, v } from "convex/values";
import { emailBodyText } from "./emailTranslationPolicy";

export const SHOPIFY_API_VERSION = "2026-10";
export const connectionFields = {
  shopId: v.id("shops"),
  organizationId: v.id("organizations"),
  domain: v.string(),
  shopifyShopId: v.string(),
  clientId: v.string(),
  secret: v.string(),
  token: v.string(),
  tokenExpiresAt: v.number(),
  scopes: v.array(v.string()),
  discountRequest: v.optional(
    v.object({
      contactWrite: v.optional(v.boolean()),
      hash: v.string(),
      profile: v.id("profiles"),
      generation: v.string(),
      expires: v.number(),
    }),
  ),
  generation: v.string(),
  status: v.union(v.literal("active"), v.literal("disconnected")),
  nextSyncAt: v.number(),
  syncStartedAt: v.optional(v.number()),
  syncLease: v.optional(v.string()),
  syncedAt: v.optional(v.number()),
  primaryLocale: v.optional(v.string()),
  error: v.optional(v.string()),
  createdAt: v.number(),
  lookupAt: v.optional(v.number()),
  webhooksConfiguredAt: v.optional(v.number()),
};
export const orderFields = {
  shopId: v.id("shops"),
  organizationId: v.id("organizations"),
  connectionId: v.id("shopifyConnections"),
  generation: v.string(),
  gid: v.string(),
  name: v.string(),
  email: v.optional(v.string()),
  recipientName: v.optional(v.string()),
  customerLocale: v.optional(v.string()),
  customerStatusUrl: v.optional(v.string()),
  placedAt: v.number(),
  sourceUpdatedAt: v.number(),
  syncedAt: v.number(),
  financialStatus: v.string(),
  fulfillmentStatus: v.string(),
  cancelled: v.boolean(),
  total: v.string(),
  refunded: v.string(),
  currency: v.string(),
  destination: v.optional(v.object({ city: v.string(), country: v.string(), zip: v.string() })),
  items: v.array(
    v.object({
      id: v.string(),
      title: v.string(),
      quantity: v.number(),
      sku: v.string(),
      variant: v.string(),
    }),
  ),
  detailsTruncated: v.boolean(),
};
export const orderData = v.object({
  gid: orderFields.gid,
  name: orderFields.name,
  email: orderFields.email,
  recipientName: orderFields.recipientName,
  customerLocale: orderFields.customerLocale,
  customerStatusUrl: orderFields.customerStatusUrl,
  placedAt: orderFields.placedAt,
  sourceUpdatedAt: orderFields.sourceUpdatedAt,
  financialStatus: orderFields.financialStatus,
  fulfillmentStatus: orderFields.fulfillmentStatus,
  cancelled: orderFields.cancelled,
  total: orderFields.total,
  refunded: orderFields.refunded,
  currency: orderFields.currency,
  destination: orderFields.destination,
  items: orderFields.items,
  detailsTruncated: orderFields.detailsTruncated,
  tracking: v.array(
    v.object({ number: v.string(), company: v.string(), fulfillmentId: v.string() }),
  ),
});
export const trackingEvent = v.object({
  time: v.union(v.number(), v.null()),
  description: v.string(),
  location: v.string(),
});
const trackingMilestones = v.object({
  prepared: v.optional(v.number()),
  transit: v.optional(v.number()),
  localCourier: v.optional(v.number()),
  pickup: v.optional(v.number()),
  outForDelivery: v.optional(v.number()),
  delivered: v.optional(v.number()),
});
export const standaloneParcelSnapshot = v.object({
  status: v.string(),
  lastEventAt: v.number(),
  milestones: v.optional(trackingMilestones),
});
export const shipmentFields = {
  shopId: v.id("shops"),
  organizationId: v.id("organizations"),
  orderId: v.id("shopifyOrders"),
  connectionId: v.id("shopifyConnections"),
  generation: v.string(),
  number: v.string(),
  company: v.string(),
  fulfillmentId: v.string(),
  carrier: v.optional(v.number()),
  registered: v.boolean(),
  manualRefreshUntil: v.optional(v.number()),
  storefrontRefreshUntil: v.optional(v.number()),
  storefrontTrackingRequestedAt: v.optional(v.number()),
  deliveryTrackingUntil: v.optional(v.number()),
  autoTrackAt: v.optional(v.number()),
  nextAttemptAt: v.number(),
  status: v.string(),
  events: v.array(trackingEvent),
  milestones: v.optional(trackingMilestones),
  eventAt: v.optional(v.number()),
  syncedAt: v.optional(v.number()),
  error: v.optional(v.string()),
  active: v.boolean(),
};
export const trackingUpdate = v.object({
  number: v.string(),
  carrier: v.number(),
  status: v.string(),
  events: v.array(trackingEvent),
  milestones: v.optional(trackingMilestones),
  eventAt: v.optional(v.number()),
});
export function shopDomain(input: string) {
  let value = input.trim().toLowerCase();
  try {
    if (value.startsWith("https://")) {
      const url = new URL(value);
      if (url.username || url.password || url.port || url.search || url.hash) throw new Error();
      if (url.hostname === "admin.shopify.com" && /^\/store\/[a-z0-9-]+\/?$/.test(url.pathname))
        value = `${url.pathname.split("/")[2]}.myshopify.com`;
      else {
        if (url.pathname !== "/") throw new Error();
        value = url.hostname;
      }
    } else if (!value.includes(".")) value += ".myshopify.com";
    if (!/^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/.test(value)) throw new Error();
    return value;
  } catch {
    throw new ConvexError("InvalidShopDomain");
  }
}
export function normalizedEmail(input: string | undefined | null) {
  return input?.trim().toLowerCase() || undefined;
}
export function normalizedRecipientName(input?: string | null) {
  const name = input
    ?.normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
  return name &&
    name.length <= 120 &&
    /^\p{L}+(?:['’-]\p{L}+)*(?: \p{L}+(?:['’-]\p{L}+)*)+$/u.test(name)
    ? name
    : undefined;
}

export function orderReferences(text: string) {
  return [
    ...new Set([
      ...Array.from(text.slice(0, 30_000).matchAll(/(?:^|[\s:#(])(M&C\d{3,15})(?![\w&-])/gi), (m) =>
        m[1].toUpperCase(),
      ),
      ...Array.from(
        text
          .slice(0, 30_000)
          .matchAll(
            /(?:#|(?:commande|order|pedido|bestellung)\s*(?:(?:n[°ºo.]|no\.|nummer|number|nr\.?)\s*)?[:#-]?\s*)([A-Z0-9][A-Z0-9-]{2,30})/gi,
          ),
        (m) => (/\d/.test(m[1]) ? m[1].toUpperCase() : ""),
      ).filter(Boolean),
    ]),
  ].slice(0, 10);
}
export function orderName(value: string) {
  return value.replace(/^#/, "").toUpperCase();
}

export function emailOrderReferences(message: {
  subject?: string;
  text?: string;
  snippet?: string;
  html?: string;
}) {
  const subject = message.subject?.trim() ?? "";
  const numberOnly = /^(?:(?:re|fwd|tr|aw):\s*)*#?(\d{3,20})$/i.exec(subject)?.[1];
  return [
    ...new Set([
      ...(numberOnly ? [numberOnly] : []),
      ...orderReferences(
        `${subject}\n${emailBodyText(message.text, message.html) || message.snippet || ""}`,
      ),
    ]),
  ];
}
