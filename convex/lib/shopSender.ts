import type { Doc } from "../_generated/dataModel";
import { env, type QueryCtx } from "../_generated/server";
import { validMailbox } from "./automaticReplyPolicy";
import { getInboundEmailDomain } from "./inboundEmailRoutes";
import { sesCredentials, sesShopAddressAllowed } from "./sesEmail";
import { gmailShopMailbox } from "./shopMailboxes";

export function gmailConnection(ctx: QueryCtx, shopId: Doc<"shops">["_id"]) {
  return ctx.db
    .query("gmailConnections")
    .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
    .unique();
}

export async function shopSender(ctx: QueryCtx, shop: Doc<"shops"> | null) {
  if (!shop) return null;
  const direct = await gmailConnection(ctx, shop._id);
  if (!direct) return verifiedShopSender(shop);
  // A disconnected or stale Gmail mailbox must never silently fall back to SES.
  if (
    direct.sender !== shop.supportEmail?.toLowerCase() ||
    direct.mailbox !== (gmailShopMailbox(shop._id) ?? direct.sender) ||
    direct.problem ||
    !direct.lastSync ||
    Date.now() - direct.lastSync > 5 * 60_000
  )
    return null;
  return direct.mailbox;
}

export function verifiedShopSender(shop: Doc<"shops"> | null) {
  const address = shop?.supportEmail?.toLowerCase();
  if (
    !shop ||
    !address ||
    !validMailbox(address) ||
    address.endsWith(`@${getInboundEmailDomain()}`) ||
    !env.VERIFIED_SHOP_SENDERS
  )
    return null;
  let senders: unknown;
  try {
    senders = JSON.parse(env.VERIFIED_SHOP_SENDERS);
  } catch {
    return null;
  }
  // Only deployment operators can authorize a specific address for a specific shop.
  if (
    !senders ||
    typeof senders !== "object" ||
    Array.isArray(senders) ||
    !Object.hasOwn(senders, shop._id) ||
    (senders as Record<string, unknown>)[shop._id] !== address
  )
    return null;
  return sesShopAddressAllowed(address) && sesCredentials("shop") ? address : null;
}
