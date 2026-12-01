import type { EmailPayload } from "./automaticReplyPolicy";
import { type EmailDelivery, sendWithSes, sesShopAddressAllowed } from "./sesEmail";

// Both automatic replies and proactive notices freeze their envelope before calling this transport.
export async function deliverEmail(
  payload: EmailPayload,
  deliveryKey: string,
): Promise<EmailDelivery> {
  if (!sesShopAddressAllowed(payload.from)) return { retryable: false, definite: true };
  return sendWithSes("shop", {
    ...payload,
    replyTo: payload.reply_to,
    deliveryKey,
  });
}
