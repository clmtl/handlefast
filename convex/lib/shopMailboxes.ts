import type { Doc } from "../_generated/dataModel";
import { env } from "../_generated/server";
import { validMailbox } from "./automaticReplyPolicy";

export function gmailShopMailbox(shopId: Doc<"shops">["_id"]) {
  if (!env.GMAIL_SHOP_MAILBOXES) return undefined;
  try {
    const configured: unknown = JSON.parse(env.GMAIL_SHOP_MAILBOXES);
    if (!configured || typeof configured !== "object" || !Object.hasOwn(configured, shopId))
      return undefined;
    const address = (configured as Record<string, unknown>)[shopId];
    if (typeof address !== "string") return undefined;
    const normalized = address.trim().toLowerCase();
    if (validMailbox(normalized) && normalized.endsWith("@gmail.com")) return normalized;
  } catch {
    return undefined;
  }
}

export function shopMailAddresses(shop: Doc<"shops">) {
  return [shop.supportEmail, gmailShopMailbox(shop._id)].filter((address): address is string =>
    Boolean(address),
  );
}

export function gmailInboundSyncMailbox(shopId: Doc<"shops">["_id"]) {
  if (env.GMAIL_INBOUND_SYNC_SHOP_ID !== shopId && !additionalInboundSyncShop(shopId))
    return undefined;
  const mailbox = gmailShopMailbox(shopId);
  return mailbox?.replace(/(?:\+[^@]*)?@gmail\.com$/i, "+handlefast@gmail.com");
}

function additionalInboundSyncShop(shopId: Doc<"shops">["_id"]) {
  try {
    const shopIds: unknown = JSON.parse(env.GMAIL_INBOUND_SYNC_SHOP_IDS ?? "[]");
    return Array.isArray(shopIds) && shopIds.includes(shopId);
  } catch {
    return false;
  }
}
