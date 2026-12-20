import { type Infer, v } from "convex/values";
import { z } from "zod";
import { normalizedEmail } from "./commerceModel";
import { shopifyGraphql } from "./commerceProviders";

const QUERY = `query IdentifyPurchase($query: String!) {
 currentAppInstallation { accessScopes { handle } }
 orders(first: 6, query: $query, sortKey: CREATED_AT, reverse: true) {
  pageInfo { hasNextPage }
  nodes {
   id name confirmationNumber email phone createdAt updatedAt test cancelledAt
   displayFinancialStatus displayFulfillmentStatus
   shippingAddress { phone }
   fulfillments(first: 3) { status trackingInfo(first: 3) { number } }
  }
 }
}`;

const shape = z.object({
  currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }),
  orders: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean() }),
    nodes: z
      .array(
        z.object({
          id: z.string().regex(/^gid:\/\/shopify\/Order\/\d+$/),
          name: z.string(),
          confirmationNumber: z.string().nullish(),
          email: z.string().nullable(),
          phone: z.string().nullable(),
          shippingAddress: z.object({ phone: z.string().nullable() }).nullable(),
          createdAt: z.string(),
          updatedAt: z.string(),
          test: z.boolean(),
          cancelledAt: z.string().nullable(),
          displayFinancialStatus: z.string().nullable(),
          displayFulfillmentStatus: z.string(),
          fulfillments: z.array(
            z.object({
              status: z.string(),
              trackingInfo: z.array(z.object({ number: z.string().nullable() })),
            }),
          ),
        }),
      )
      .max(6),
  }),
});
export const matches = v.object({
  truncated: v.boolean(),
  history: v.boolean(),
  rows: v.array(
    v.object({
      gid: v.string(),
      same: v.boolean(),
      absent: v.boolean(),
      ref: v.boolean(),
      paid: v.boolean(),
      status: v.string(),
      updated: v.number(),
      number: v.optional(v.string()),
    }),
  ),
});
export type Matches = Infer<typeof matches>;
const digits = (t?: string | null) => t?.replace(/\D/g, "") ?? "";
export type Search = { sender: string; reference?: string; phone?: string; other?: string };
export function searchTerms(s: Search) {
  const email = (t: string) => {
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(t) || t.length > 254)
      throw Error("Invalid");
    return `email:"${t}"`;
  };
  const q = [email(s.sender)];
  if (s.other && s.other !== s.sender) q.push(email(s.other));
  if (s.reference) {
    if (!/^[a-z0-9-]{3,30}$/i.test(s.reference)) throw Error("Invalid");
    q.push(`name:"${s.reference}"`, `confirmation_number:"${s.reference}"`);
  }
  if (s.phone && /^\d{8,15}$/.test(digits(s.phone))) q.push(`"${digits(s.phone)}"`);
  return `(${q.join(" OR ")}) AND created_at:>='${new Date(Date.now() - 90 * 86400000).toISOString()}'`;
}
export function identifyResults(raw: unknown, s: Search): Matches {
  const data = shape.parse(raw),
    scopes = data.currentAppInstallation.accessScopes.map((x) => x.handle);
  if (!scopes.includes("read_orders") && !scopes.includes("write_orders")) throw Error("NoOrders");
  const rows: Matches["rows"] = [];
  for (const o of data.orders.nodes) {
    const address = normalizedEmail(o.email);
    const same = !!address && address === normalizedEmail(s.sender);
    const ref =
      !!s.reference &&
      [o.name.replace(/^#/, ""), o.confirmationNumber].some(
        (t) => t?.toUpperCase() === s.reference?.toUpperCase(),
      );
    const byPhone =
      !!s.phone &&
      /^\d{8,15}$/.test(digits(s.phone)) &&
      [o.phone, o.shippingAddress?.phone].some((p) => digits(p) === digits(s.phone));
    if (!same && !ref && !byPhone && !(address && address === normalizedEmail(s.other))) continue;
    const updated = Date.parse(o.updatedAt),
      placed = Date.parse(o.createdAt);
    if (
      !Number.isFinite(updated) ||
      !Number.isFinite(placed) ||
      placed < Date.now() - 90 * 86400000
    )
      throw Error("Age");
    const f = o.fulfillments;
    const number =
      f.length === 1 && f[0].status === "SUCCESS" && f[0].trackingInfo.length === 1
        ? f[0].trackingInfo[0].number
        : undefined;
    rows.push({
      gid: o.id,
      same,
      ref,
      absent: !address,
      paid: !o.test && !o.cancelledAt && o.displayFinancialStatus === "PAID",
      updated,
      status: o.displayFulfillmentStatus,
      number: number ?? undefined,
    });
  }
  return {
    rows,
    history: scopes.includes("read_all_orders"),
    truncated: data.orders.pageInfo.hasNextPage,
  };
}
export async function searchOrders(domain: string, token: string, s: Search) {
  return identifyResults(await shopifyGraphql(domain, token, QUERY, { query: searchTerms(s) }), s);
}
