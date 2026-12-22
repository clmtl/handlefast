import { normalizedRecipientName } from "./commerceModel";
import { shopifyGraphql } from "./commerceProviders";

export function phoneEvidence(body: string, name: string, before: string, after: string) {
  if (!name || before === after || ![before, after].every((x) => /^\+[1-9]\d{7,14}$/.test(x)))
    return false;
  const noLabels = body.replace(/(?:First Name|Last Name|Prénom|Nom de famille|Nom)\s*:/gi, " ");
  const clean = noLabels
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!` ${clean} `.includes(` ${name} `)) return false;
  const digits = body.replace(/[\s().-]/g, "");
  return [before, after].every((x) => {
    const values = [x.slice(1)];
    for (const country of ["33", "34", "49"])
      if (x.startsWith(`+${country}`)) values.push((country === "34" ? "" : "0") + x.slice(3));
    return values.some((v) => new RegExp(`(^|\\D)${v}(?!\\d)`).test(digits));
  });
}

export const readPhoneQuery = `query ReadContact($id:ID!) { order(id:$id){ id name phone test cancelledAt displayFinancialStatus shippingAddress { name } } }`;
export const updatePhoneMutation = `mutation UpdateContact($input: OrderInput!) { orderUpdate(input:$input){order{id phone} userErrors {field message} } }`;

export async function changePhone(
  domain: string,
  token: string,
  order: { gid: string; name: string; recipientName?: string },
  before: string,
  after: string,
) {
  const read = async () =>
    (
      (await shopifyGraphql(domain, token, readPhoneQuery, { id: order.gid })) as {
        order: null | {
          id: string;
          name: string;
          phone: string | null;
          test: boolean;
          cancelledAt: string | null;
          displayFinancialStatus: string;
          shippingAddress: { name: string } | null;
        };
      }
    ).order;
  const live = await read();
  if (
    !live ||
    live.id !== order.gid ||
    live.name !== order.name ||
    live.test !== false ||
    live.cancelledAt !== null ||
    live.displayFinancialStatus !== "PAID" ||
    !order.recipientName ||
    normalizedRecipientName(live.shippingAddress?.name) !== order.recipientName ||
    live.phone !== before
  )
    return false;
  try {
    const result = (await shopifyGraphql(domain, token, updatePhoneMutation, {
      input: { id: order.gid, phone: after },
    })) as { orderUpdate: { userErrors: unknown[] } };
    if (result.orderUpdate.userErrors.length) return false;
  } catch {
    /* Read after an uncertain response. Never retry a write here. */
  }
  const updated = await read();
  return updated?.id === order.gid && updated.phone === after;
}
