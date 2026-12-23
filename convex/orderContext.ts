import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { action, internalMutation, mutation, query } from "./_generated/server";
import { recheckTransitReturn } from "./automaticReplies";
import { requireShopMembership } from "./lib/authorization";
import {
  connectionFields,
  emailOrderReferences,
  normalizedEmail,
  normalizedRecipientName,
  orderData,
  orderFields,
  orderName,
  shipmentFields,
} from "./lib/commerceModel";
import { ORDERS_QUERY, parseOrders, shopifyGraphql } from "./lib/commerceProviders";
import { reportedTrackingNumber } from "./lib/savDelivery";
import { humanActor, recordTicketActivity } from "./lib/ticketActivity";
import { accessToken, persistOrder } from "./shopifySync";

const { customerStatusUrl: _privateStatusUrl, ...orderViewFields } = orderFields;
const orderDoc = v.object({
  _id: v.id("shopifyOrders"),
  _creationTime: v.number(),
  ...orderViewFields,
});
function orderView({ customerStatusUrl: _privateStatusUrl, ...order }: Doc<"shopifyOrders">) {
  return order;
}

const shipmentDoc = v.object({
  _id: v.id("orderShipments"),
  _creationTime: v.number(),
  ...shipmentFields,
});
async function emailContext(ctx: QueryCtx | MutationCtx, receiptId: Doc<"emailReceipts">["_id"]) {
  const receipt = await ctx.db.get(receiptId);
  if (!receipt || receipt.expiresAt <= Date.now()) throw new ConvexError("EmailUnavailable");
  const auth = await requireShopMembership(ctx, receipt.shopId);
  const message = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  if (!message?.conversationId) throw new ConvexError("SupportEmailRequired");
  return { ...auth, receipt, message };
}

import { shopifyContactAddress } from "./lib/shopifyContact";

export const forEmail = query({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      domain: v.string(),
      canEdit: v.boolean(),
      selected: v.union(orderDoc, v.null()),
      candidates: v.array(orderDoc),
      limited: v.boolean(),
      mode: v.union(v.literal("manual"), v.literal("automatic"), v.literal("none")),
      identityMatches: v.boolean(),
      unmatchedReference: v.union(v.string(), v.null()),
      matchedBy: v.union(
        v.literal("reference"),
        v.literal("tracking"),
        v.literal("email"),
        v.literal("name"),
        v.null(),
      ),
      shipments: v.array(shipmentDoc),
    }),
  ),
  handler: async (ctx, { receiptId }) => {
    const receipt = await ctx.db.get(receiptId);
    if (!receipt || receipt.expiresAt <= Date.now()) return null;
    const { membership } = await requireShopMembership(ctx, receipt.shopId);
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (!message?.conversationId) return null;
    const cached = await cachedOrderContext(ctx, receipt, message);
    return cached
      ? {
          domain: cached.domain,
          mode: cached.mode,
          matchedBy: cached.matchedBy,
          identityMatches: cached.identityMatches,
          unmatchedReference: cached.unmatchedReference,
          limited: cached.limited,
          shipments: cached.shipments,
          selected: cached.selected ? orderView(cached.selected) : null,
          candidates: cached.candidates.map(orderView),
          canEdit: membership.role !== "viewer",
        }
      : null;
  },
});
export const link = mutation({
  args: {
    receiptId: v.id("emailReceipts"),
    orderId: v.union(v.id("shopifyOrders"), v.null()),
    reset: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { receipt, profile, membership } = await emailContext(ctx, args.receiptId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    if (args.orderId) {
      const order = await ctx.db.get(args.orderId);
      const connection = order ? await ctx.db.get(order.connectionId) : null;
      if (
        !order ||
        order.shopId !== receipt.shopId ||
        connection?.status !== "active" ||
        connection.generation !== order.generation
      )
        throw new ConvexError("OrderUnavailable");
    }
    const current = await ctx.db
      .query("orderLinks")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", args.receiptId))
      .unique();
    if (args.reset) {
      if (current) {
        await ctx.db.delete(current._id);
        await recordTicketActivity(
          ctx,
          receipt,
          "order_linked",
          humanActor(profile._id),
          "Association automatique rétablie",
        );
      }
      return null;
    }
    const value = {
      receiptId: receipt._id,
      shopId: receipt.shopId,
      orderId: args.orderId,
      profileId: profile._id,
      updatedAt: Date.now(),
    };
    if (current) await ctx.db.replace(current._id, value);
    else await ctx.db.insert("orderLinks", value);
    await recordTicketActivity(
      ctx,
      receipt,
      "order_linked",
      humanActor(profile._id),
      args.orderId ? "Commande associée manuellement" : "Commande dissociée",
    );
    if (args.orderId) await recheckTransitReturn(ctx, receipt);
    return null;
  },
});
export const authorizeLookup = internalMutation({
  args: { receiptId: v.id("emailReceipts") },
  returns: v.object({
    connection: v.object({
      _id: v.id("shopifyConnections"),
      _creationTime: v.number(),
      ...connectionFields,
    }),
    email: v.string(),
  }),
  handler: async (ctx, args) => {
    const { shop, membership, message } = await emailContext(ctx, args.receiptId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    if (shop.status === "disabled") throw new ConvexError("ShopDisabled");
    const row = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", shop._id))
      .unique();
    if (row?.status !== "active") throw new ConvexError("ShopifyDisconnected");
    if ((row.lookupAt ?? 0) > Date.now() - 3000)
      throw new ConvexError("PleaseWaitBeforeRefreshing");
    await ctx.db.patch(row._id, { lookupAt: Date.now() });
    return {
      connection: row,
      email: normalizedEmail(shopifyContactAddress(message) ?? message.from.address) ?? "",
    };
  },
});
export const lookup = action({
  args: { receiptId: v.id("emailReceipts"), name: v.optional(v.string()) },
  returns: v.object({ orders: v.array(orderDoc), hasMore: v.boolean() }),
  handler: async (
    ctx,
    args,
  ): Promise<{ orders: ReturnType<typeof orderView>[]; hasMore: boolean }> => {
    const name = args.name?.trim().replace(/^#/, "");
    if (name && !/^[a-z0-9-]{1,40}$/i.test(name)) throw new ConvexError("InvalidOrderNumber");
    const { connection, email } = await ctx.runMutation(internal.orderContext.authorizeLookup, {
      receiptId: args.receiptId,
    });
    if (!name && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new ConvexError("InvalidCustomerEmail");
    try {
      const token = await accessToken(ctx, connection);
      const result = parseOrders(
        await shopifyGraphql(connection.domain, token, ORDERS_QUERY, {
          query: name ? `name:${JSON.stringify(name)}` : `email:${JSON.stringify(email)}`,
          after: null,
        }),
      );
      // Shopify search can be broad; filter the returned records before presenting them.
      const orders = result.orders.filter((o) =>
        name ? orderName(o.name) === orderName(name) : o.email === email,
      );
      return {
        orders: await ctx.runMutation(internal.orderContext.saveLookup, {
          receiptId: args.receiptId,
          connectionId: connection._id,
          generation: connection.generation,
          orders,
        }),
        hasMore: result.hasNextPage,
      };
    } catch {
      throw new ConvexError("OrderLookupUnavailable");
    }
  },
});
export const saveLookup = internalMutation({
  args: {
    receiptId: v.optional(v.id("emailReceipts")),
    connectionId: v.id("shopifyConnections"),
    generation: v.string(),
    orders: v.array(orderData),
  },
  returns: v.array(orderDoc),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.connectionId);
    if (row?.status !== "active" || row.generation !== args.generation) return [];
    if (args.receiptId) {
      const auth = await emailContext(ctx, args.receiptId);
      if (auth.receipt.shopId !== row.shopId || auth.membership.role === "viewer")
        throw new ConvexError("Forbidden");
    }
    const result: ReturnType<typeof orderView>[] = [];
    for (const order of args.orders) {
      if (order.placedAt < Date.now() - 365 * 86_400_000) continue;
      const id = await persistOrder(ctx, row, order);
      const shipments = await ctx.db
        .query("orderShipments")
        .withIndex("by_orderId", (q) => q.eq("orderId", id))
        .take(100);
      for (const shipment of shipments)
        if (shipment.active) await ctx.db.patch(shipment._id, { nextAttemptAt: Date.now() });
      const saved = await ctx.db.get(id);
      if (saved) result.push(orderView(saved));
    }
    return result;
  },
});

async function orderByTrackingNumber(
  ctx: QueryCtx | MutationCtx,
  connection: Doc<"shopifyConnections">,
  number: string,
  email: string,
  cutoff: number,
) {
  const batches = await Promise.all(
    [...new Set([number, number.toLowerCase()])].map((value) =>
      ctx.db
        .query("orderShipments")
        .withIndex("by_connectionId_and_number", (q) =>
          q.eq("connectionId", connection._id).eq("number", value),
        )
        .take(20),
    ),
  );
  if (batches.some((batch) => batch.length === 20)) return null;
  const orderIds = new Set(
    batches
      .flat()
      .filter(
        (shipment) =>
          shipment.active &&
          shipment.generation === connection.generation &&
          shipment.shopId === connection.shopId,
      )
      .map((shipment) => shipment.orderId),
  );
  if (orderIds.size !== 1) return null;
  const [orderId] = orderIds;
  const order = await ctx.db.get(orderId);
  return order?.shopId === connection.shopId &&
    order.connectionId === connection._id &&
    order.generation === connection.generation &&
    order.placedAt > cutoff &&
    normalizedEmail(order.email) === email
    ? order
    : null;
}

// Cache-only selection shared with the human-review assistant. Never calls a provider.
export async function cachedOrderContext(
  ctx: QueryCtx | MutationCtx,
  receipt: Doc<"emailReceipts">,
  message: Doc<"supportMessages">,
) {
  const connection = await ctx.db
    .query("shopifyConnections")
    .withIndex("by_shopId", (q) => q.eq("shopId", receipt.shopId))
    .unique();
  if (connection?.status !== "active") return null;
  const email = normalizedEmail(shopifyContactAddress(message) ?? message.from.address);
  const orders = await ctx.db
    .query("shopifyOrders")
    .withIndex("by_shopId_and_generation_and_email", (q) =>
      q.eq("shopId", receipt.shopId).eq("generation", connection.generation).eq("email", email),
    )
    .order("desc")
    .take(26);
  const link = await ctx.db
    .query("orderLinks")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receipt._id))
    .unique();
  const proactive = receipt.proactiveNoticeId ? await ctx.db.get(receipt.proactiveNoticeId) : null;
  let selected = link?.orderId
    ? await ctx.db.get(link.orderId)
    : !link && proactive?.shopId === receipt.shopId
      ? await ctx.db.get(proactive.orderId)
      : null;
  if (
    selected &&
    (selected.shopId !== receipt.shopId ||
      selected.generation !== connection.generation ||
      selected.placedAt <= Date.now() - 365 * 86_400_000)
  )
    selected = null;
  const references = emailOrderReferences(message);
  const trackingNumber = reportedTrackingNumber(message);
  const cutoff = Date.now() - 365 * 86_400_000;
  let matchedBy: "reference" | "tracking" | "email" | "name" | null = null;
  if (!link && !proactive) {
    if (references.length === 1) {
      const reference = references[0];
      const names = [
        ...new Set([reference, reference.toLowerCase()].flatMap((value) => [value, `#${value}`])),
      ];
      const matches = (
        await Promise.all(
          names.map((name) =>
            ctx.db
              .query("shopifyOrders")
              .withIndex("by_shopId_and_generation_and_name", (q) =>
                q
                  .eq("shopId", receipt.shopId)
                  .eq("generation", connection.generation)
                  .eq("name", name),
              )
              .take(2),
          ),
        )
      )
        .flat()
        .filter((order) => order.placedAt > cutoff);
      if (matches.length === 1) {
        selected = matches[0];
        matchedBy = "reference";
      } else if (
        !matches.length &&
        email &&
        /^YT\d{16}$/.test(reference) &&
        (!trackingNumber || trackingNumber === reference)
      ) {
        // “Referencia del pedido: YT…” is a carrier number. Never match on it alone.
        selected = await orderByTrackingNumber(ctx, connection, reference, email, cutoff);
        if (selected) matchedBy = "tracking";
      }
    } else if (!references.length && trackingNumber) {
      selected = email
        ? await orderByTrackingNumber(ctx, connection, trackingNumber, email, cutoff)
        : null;
      if (selected) matchedBy = "tracking";
    } else if (!references.length) {
      const recent = email ? orders.filter((order) => order.placedAt > cutoff) : [];
      if (recent.length === 1) {
        selected = recent[0];
        matchedBy = "email";
      } else if (!recent.length) {
        const contact = shopifyContactAddress(message)
          ? normalizedRecipientName(message.replyTo[0]?.name)
          : normalizedRecipientName(message.from.name);
        if (contact) {
          const matches = await ctx.db
            .query("shopifyOrders")
            .withIndex("by_shopId_and_generation_and_recipient", (q) =>
              q
                .eq("shopId", receipt.shopId)
                .eq("generation", connection.generation)
                .eq("recipientName", contact),
            )
            .take(2);
          if (matches.length === 1 && matches[0].placedAt > cutoff) {
            selected = matches[0];
            matchedBy = "name";
          }
        }
      }
    }
  }
  const automatic = Boolean(!link && selected && (matchedBy || proactive));
  const shipments = selected
    ? await ctx.db
        .query("orderShipments")
        .withIndex("by_orderId", (q) => q.eq("orderId", selected._id))
        .take(100)
    : [];
  return {
    domain: connection.domain,
    lastSuccessfulSync: connection.error ? undefined : connection.syncedAt,
    selected,
    matchedBy,
    unmatchedReference: !link && !selected && references.length === 1 ? references[0] : null,
    candidates: orders.slice(0, 25),
    limited: orders.length > 25,
    mode: automatic ? ("automatic" as const) : link ? ("manual" as const) : ("none" as const),
    identityMatches: Boolean(selected?.email && selected.email === email),
    shipments: shipments
      .filter((s) => s.generation === connection.generation)
      .map((s) => ({ ...s, events: s.events.slice(0, 10) })),
  };
}

import { emailBodyText } from "./lib/emailTranslationPolicy";
import type { FlowResult } from "./lib/flowLogistics";
import { changePhone, phoneEvidence } from "./lib/phoneChange";
import { shipmentTrackingUrl, trackingUpdateShop } from "./lib/storefrontTrackingShops";

const phoneArgs = {
  receiptId: v.id("emailReceipts"),
  orderId: v.id("shopifyOrders"),
  before: v.string(),
  after: v.string(),
};
export const authorizePhone = internalMutation({
  args: phoneArgs,
  handler: async (ctx, { receiptId, orderId, before, after }) => {
    const { membership, profile, receipt, message, shop } = await emailContext(ctx, receiptId);
    if (
      membership.role === "viewer" ||
      shop.status === "disabled" ||
      receipt.humanReview?.status !== "open" ||
      message.direction !== "inbound" ||
      message.shopId !== shop._id
    )
      return null;
    const latest = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_receivedAt", (q) =>
        q.eq("conversationId", message.conversationId),
      )
      .order("desc")
      .first();
    if (latest?._id !== message._id) return null;
    const cache = await cachedOrderContext(ctx, receipt, message),
      order = cache?.selected;
    const refs = emailOrderReferences(message);
    if (
      !order ||
      order._id !== orderId ||
      order.shopId !== shop._id ||
      order.cancelled ||
      order.financialStatus !== "PAID" ||
      Number(order.refunded) !== 0 ||
      !order.recipientName ||
      refs.length !== 1 ||
      refs[0] !== orderName(order.name) ||
      !phoneEvidence(emailBodyText(message.text, message.html), order.recipientName, before, after)
    )
      return null;
    const connection = await ctx.db.get(order.connectionId);
    if (
      !connection ||
      connection.shopId !== shop._id ||
      !trackingUpdateShop(connection.domain) ||
      connection.status !== "active" ||
      connection.generation !== order.generation ||
      !connection.scopes.includes("write_orders") ||
      (connection.lookupAt ?? 0) > Date.now() - 10000
    )
      return null;
    await ctx.db.patch(connection._id, { lookupAt: Date.now() });
    await recordTicketActivity(
      ctx,
      receipt,
      "ticket_updated",
      humanActor(profile._id),
      "Vérification et demande de modification du téléphone de la commande",
    );
    return { connection, order };
  },
});

const phoneResult = v.object({
  shopify: v.boolean(),
  ticket: v.optional(v.string()),
  watching: v.optional(v.boolean()),
  tracking: v.optional(v.string()),
  status: v.optional(v.string()),
});
type PhoneResult = {
  shopify: boolean;
  ticket?: string;
  watching?: boolean;
  tracking?: string;
  status?: string;
};
export const updatePhone = action({
  args: phoneArgs,
  returns: phoneResult,
  handler: async (ctx, args): Promise<PhoneResult> => {
    const target = await ctx.runMutation(internal.orderContext.authorizePhone, args);
    if (!target) return { shopify: false };
    const { connection: c, order } = target;
    const input = { shopId: order.shopId, domain: c.domain, gid: order.gid, name: order.name };
    const flow: FlowResult | null = await ctx.runAction(internal.flowpallet.forOrder, { input });
    if (
      !flow ||
      flow.stage === "Cancel" ||
      flow.parcels.some((p) => ["Delivered", "Returned"].includes(p.status))
    )
      return { shopify: false };
    const ok = await changePhone(
      c.domain,
      await accessToken(ctx, c),
      order,
      args.before,
      args.after,
    );
    if (!ok) return { shopify: false };
    const result: PhoneResult = { shopify: true };
    const parcel = flow.parcels.length === 1 ? flow.parcels[0] : null;
    if (parcel && !parcel.degraded && !flow.trackingUnavailable) {
      result.tracking = shipmentTrackingUrl(c.domain, parcel.number) ?? undefined;
      result.status = parcel.status;
    }
    if (flow.ticketUnavailable || flow.ticket) return result;
    try {
      const request = {
        input,
        receiptId: args.receiptId,
        reason: 10 as const,
        verifiedPhone: true,
        text:
          "Please update the delivery contact phone for this order to " +
          args.after +
          " and ask the carrier to use it for delivery notifications. Please confirm whether the carrier accepted this change. Do not change the delivery address." +
          (order.destination?.city ? " Current city: " + order.destination.city : ""),
      };
      const preview = await ctx.runAction(internal.flowpallet.reviewedQuestion, request);
      if (preview?.key && !preview.existing) {
        const posted = await ctx.runAction(internal.flowpallet.reviewedQuestion, {
          ...request,
          confirm: preview.key,
        });
        result.ticket = posted?.ticket;
        result.watching = posted?.watching;
      }
    } catch {
      /* Shopify is confirmed. Leave an uncertain supplier result for human review. */
    }
    return result;
  },
});
