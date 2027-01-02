import { z } from "zod";
import { trackingUpdateShop } from "./storefrontTrackingShops";

const handlePattern = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,254}$/u;
const id = z.number().int().positive().safe().transform(String);
const listing = z.object({ handle: z.string(), title: z.string().min(1).max(300) });
const product = listing.extend({
  id,
  description: z.string().nullish(),
  images: z.array(z.string()),
  variants: z
    .array(
      z.object({
        id,
        title: z.string().max(250),
        available: z.boolean(),
        price: z.number().int().nonnegative().optional(),
        featured_image: z.object({ src: z.string() }).nullish(),
      }),
    )
    .min(1)
    .max(500),
});

export function store(domain: string) {
  const shop = trackingUpdateShop(domain);
  if (!shop) throw Error("Store");
  return shop;
}
export function productLinks(domain: string, text: string) {
  const shop = store(domain);
  const found = new Map<string, string>();
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>"']+/giu)) {
    const url = new URL(raw.replace(/[.,;:!?)}\]]+$/, ""));
    if (!url.pathname.includes("/products/")) continue;
    const handle = decodeURIComponent(url.pathname.split("/products/").at(-1) ?? "").replace(
      /\/$/,
      "",
    );
    const variant = url.searchParams.get("variant") ?? "";
    if (
      !shop.origins.some((o) => o === url.origin) ||
      !handlePattern.test(handle) ||
      url.username ||
      url.password ||
      (variant && !/^\d+$/.test(variant)) ||
      (found.has(handle) && found.get(handle) !== variant)
    )
      throw Error("AmbiguousLink");
    found.set(handle, variant);
  }
  if (found.size > 2) throw Error("Mixed");
  return found;
}
async function read(url: string) {
  const res = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json" },
  });
  if (!res.ok || Number(res.headers.get("content-length")) > 3_000_000)
    throw Error("StoreUnavailable");
  const text = await res.text();
  if (text.length > 3_000_000) throw Error("Oversize");
  return JSON.parse(text) as unknown;
}
export async function searchProducts(domain: string, q: string) {
  if (!q || q.length > 120 || /[@:/]|\d{7}/.test(q)) return [];
  const params = new URLSearchParams({
    q,
    "resources[type]": "product",
    "resources[limit]": "10",
    "resources[options][unavailable_products]": "last",
  });
  const data = await read(`${store(domain).origins[0]}/search/suggest.json?${params}`);
  return z
    .object({ resources: z.object({ results: z.object({ products: z.array(listing).max(10) }) }) })
    .parse(data).resources.results.products;
}
export function cleanDescription(html: string) {
  return html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 12000);
}
export async function digestProduct(value: unknown) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
export async function readProduct(domain: string, handle: string, includePrice = false) {
  const origin = store(domain).origins[0];
  handle = decodeURIComponent(handle);
  if (!handlePattern.test(handle)) throw Error("Handle");
  const url = `${origin}/products/${encodeURIComponent(handle)}`;
  const p = product.parse(await read(`${url}.js`));
  if (decodeURIComponent(p.handle) !== handle) throw Error("ProductMismatch");
  function image(raw?: string) {
    if (!raw) return "";
    const u = new URL(raw, origin);
    return u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      ((u.hostname === "cdn.shopify.com" && u.pathname.startsWith("/s/files/")) ||
        (u.origin === origin && u.pathname.startsWith("/cdn/shop/")))
      ? u.href
      : "";
  }
  const item = {
    url,
    handle,
    id: p.id,
    title: p.title,
    description: cleanDescription(p.description ?? ""),
    variants: p.variants.map((v) => ({
      id: v.id,
      title: v.title,
      available: v.available,
      ...(includePrice && v.price !== undefined ? { price: v.price } : {}),
      photo: image(v.featured_image?.src ?? (p.variants.length === 1 ? p.images[0] : undefined)),
    })),
  };
  return { ...item, hash: await digestProduct(item) };
}
export type Product = Awaited<ReturnType<typeof readProduct>>;
