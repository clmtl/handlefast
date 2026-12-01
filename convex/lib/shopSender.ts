import type { Doc } from "../_generated/dataModel";
import { env } from "../_generated/server";
import { type EmailSendProvider, validMailbox } from "./automaticReplyPolicy";
import { getInboundEmailDomain } from "./inboundEmailRoutes";

import { sesCredentials, sesShopDomain } from "./sesEmail";

export function shopEmailProvider(address: string): EmailSendProvider {
  return sesShopDomain(address.slice(address.lastIndexOf("@") + 1).toLowerCase())
    ? "ses"
    : "resend";
}

export function shopResendKey(address: string) {
  if (!validMailbox(address) || !env.RESEND_SHOP_API_KEYS) return null;
  try {
    const keys: unknown = JSON.parse(env.RESEND_SHOP_API_KEYS);
    const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
    if (!keys || typeof keys !== "object" || !Object.hasOwn(keys, domain)) return null;
    const key = (keys as Record<string, unknown>)[domain];
    return typeof key === "string" && key.startsWith("re_") ? key : null;
  } catch {
    return null;
  }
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
  const credentials =
    shopEmailProvider(address) === "ses" ? sesCredentials("shop") : shopResendKey(address);
  return credentials ? address : null;
}
