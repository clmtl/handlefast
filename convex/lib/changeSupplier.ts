"use node";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ChangeKind, ChangeMeta, ChangeTarget } from "./changePolicy";
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const followChange =
  "Please confirm the outcome of our earlier order request as soon as possible. Do not duplicate the action, issue any refund or reship.";
const id = z
  .union([z.number().int().safe().positive(), z.string().regex(/^\d+$/)])
  .transform(String);
const line = z.object({
  id: id.optional(),
  thirdOrderLineId: id,
  thirdProductId: id,
  thirdSkuId: id,
  quantity: z.number().int().positive(),
  name: z.string(),
  cancelledByFba: z.boolean().nullish(),
  refundQuantity: z.number().nullish(),
});
const address = z.object({
  country: z.string(),
  city: z.string(),
  postcode: z.string(),
  address1: z.string(),
  address2: z.string().nullish(),
  consignee: z.string(),
});
const detail = z.object({ orderLines: z.array(line).min(1), shipping: address });
const norm = (s: string) => s.toLowerCase().trim().replace(/\s+/g, " ");
const addrHash = (a: z.infer<typeof address>) =>
  digest(
    [a.consignee, a.country, a.city, a.postcode, a.address1, a.address2 || ""].map(norm).join("|"),
  );
export const stateHash = (raw: unknown) => {
  const d = detail.parse(raw);
  return digest(
    JSON.stringify([
      addrHash(d.shipping),
      d.orderLines.map((l) => [
        l.thirdOrderLineId,
        l.thirdProductId,
        l.thirdSkuId,
        l.quantity,
        l.refundQuantity ?? 0,
        !!l.cancelledByFba,
      ]),
    ]),
  );
};
export type CatalogRoute = "product/list" | `product/${string}` | "inventory/list";
type Lookup = (route: CatalogRoute, args?: Record<string, string>) => Promise<unknown>;
const sku = z.object({
  id,
  thirdSkuId: id,
  title: z.string(),
  regularPrice: z.coerce.number().positive().nullish(),
  salePrice: z.coerce.number().positive().nullish(),
  statusName: z.string(),
});
async function replacement(
  get: Lookup,
  domain: string,
  storeId: string,
  l: z.infer<typeof line>,
  variant: string,
) {
  const args = { pageNum: "1", pageSize: "50", storeUrl: domain };
  // Order labels can include the variant. Use a short search then enforce exact store and product IDs.
  const productName = l.name.trim().split(/\s+/).slice(0, 2).join(" ");
  const products = z
    .object({ list: z.array(z.object({ id, storeId: id, thirdProductId: id })) })
    .parse(await get("product/list", { ...args, productName }));
  const matches = products.list.filter(
    (x) => x.storeId === storeId && x.thirdProductId === l.thirdProductId,
  );
  if (matches.length !== 1) throw Error("ProductMismatch");
  const product = z
    .object({ storeId: id, thirdProductId: id, skuList: z.array(sku) })
    .parse(await get(`product/${matches[0].id}`));
  if (product.storeId !== storeId || product.thirdProductId !== l.thirdProductId)
    throw Error("ProductMismatch");
  const current = product.skuList.find((s) => s.thirdSkuId === l.thirdSkuId);
  if (!current) throw Error("UnknownVariant");
  const options = norm(current.title).split(/\s*\/\s*/);
  const target = product.skuList.filter((s) => {
    const parts = norm(s.title).split(/\s*\/\s*/);
    const diff = parts.filter((p, i) => p !== options[i]);
    return (
      s.thirdSkuId !== l.thirdSkuId &&
      options.length === parts.length &&
      diff.length === 1 &&
      (diff[0] === norm(variant) || norm(s.title) === norm(variant))
    );
  });
  if (target.length !== 1) throw Error("AmbiguousVariant");
  const item = target[0];
  if (
    !(item.salePrice || item.regularPrice) ||
    item.regularPrice !== current.regularPrice ||
    (item.salePrice || item.regularPrice) !== (current.salePrice || current.regularPrice) ||
    norm(item.statusName) !== "connected"
  )
    throw Error("PriceOrStatus");
  const inventory = z
    .object({ list: z.array(z.object({ skuId: id, storeUrl: z.string(), qty: z.number().int() })) })
    .parse(await get("inventory/list", { ...args, productName, qtyGe: "1" }));
  if (
    !inventory.list.some((i) => i.skuId === item.id && i.storeUrl === domain && i.qty >= l.quantity)
  )
    throw Error("StockUnverified");
  return item;
}
export type ChangeSpec = {
  kind: ChangeKind;
  target: ChangeTarget;
  country: string;
  items: { id: string; quantity: number }[];
};
export async function supplierInstruction(
  raw: unknown,
  spec: ChangeSpec,
  get: Lookup,
  storeId: string,
  domain: string,
) {
  const d = detail.parse(raw),
    l = d.orderLines[0],
    { kind, target } = spec;
  if (
    d.orderLines.length !== spec.items.length ||
    new Set(d.orderLines.map((x) => x.thirdOrderLineId)).size !== spec.items.length ||
    d.orderLines.some(
      (x) =>
        x.cancelledByFba ||
        x.refundQuantity ||
        !spec.items.some(
          (i) =>
            i.id === `gid://shopify/LineItem/${x.thirdOrderLineId}` && i.quantity === x.quantity,
        ),
    )
  )
    throw Error("LinesChanged");
  const meta: ChangeMeta = { kind, digest: "", before: stateHash(raw) };
  let instruction: string;
  if (kind === "cancel")
    instruction =
      "Please cancel this entire order immediately if it has not physically left yet. If it has left, please report that instead.";
  else if (kind === "address") {
    const names: Record<string, string> = {
      FR: "FRANCE",
      ES: "SPAIN",
      DE: "GERMANY",
      AT: "AUSTRIA",
      BE: "BELGIUM",
      IT: "ITALY",
      PT: "PORTUGAL",
      NL: "NETHERLANDS",
    };
    if (
      ![spec.country, names[spec.country]].includes(d.shipping.country.trim().toUpperCase()) ||
      !spec.country ||
      !d.shipping.consignee ||
      !target.street ||
      !target.zip ||
      !target.city
    )
      throw Error("AddressMismatch");
    const next = {
      ...d.shipping,
      address1: target.street,
      address2: target.extra,
      city: target.city,
      postcode: target.zip,
    };
    meta.target = stateHash({ ...d, shipping: next });
    if (meta.target === meta.before) throw Error("AlreadyApplied");
    instruction =
      "Please update only the shipping address before dispatch. Keep the existing recipient, contact details and country. Verify deliverability and stop if there is any ambiguity. New delivery address: " +
      JSON.stringify({
        street: target.street,
        unit: target.extra,
        postcode: target.zip,
        city: target.city,
        country: spec.country,
      });
  } else if (kind === "reduce" && d.orderLines.length === 1 && l.quantity === 2 && l.id) {
    instruction =
      "Please cancel only ONE of the two identical units before dispatch. Keep and ship exactly ONE unit of the original item.";
  } else if (kind === "variant" && d.orderLines.length === 1 && l.quantity === 1) {
    const next = await replacement(get, domain, storeId, l, target.variant);
    instruction = `Before dispatch please change the single unit of Shopify product ${l.thirdProductId} from variant ${l.thirdSkuId} to variant ${next.thirdSkuId} only. Proceed only if in stock at the same price.`;
    meta.target = stateHash({ ...d, orderLines: [{ ...l, thirdSkuId: next.thirdSkuId }] });
  } else throw Error("InvalidChange");
  const text =
    "Urgent customer request. " +
    instruction +
    " Please confirm the outcome. No additional charges, refunds, substitutions or reshipments. If already dispatched, do not change the order.";
  meta.digest = digest(text);
  return {
    text,
    meta,
    refundLines: kind === "reduce" ? [{ orderLineId: l.id, refundQuantity: 1 }] : undefined,
    reason: kind === "cancel" ? 11 : kind === "address" ? 9 : 10,
  };
}
