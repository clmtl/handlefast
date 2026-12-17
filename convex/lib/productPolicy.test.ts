import { afterEach, expect, test, vi } from "vitest";
import { cleanDescription, type Product, productLinks, readProduct } from "./productCatalog";
import { productCopy } from "./productCopy";
import { checkAnswer, supplierFallback } from "./productPlanner";
import { sensitiveProduct } from "./productPolicy";

const domain = "8vvazz-uj.myshopify.com";
const url = "https://la-combi-bebe.fr/products/test";
const p: Product = {
  id: "888",
  url,
  handle: "test",
  title: "Test",
  hash: "v1",
  description: "Intérieur de 48 cm. Doublure coton. Fabriqué en Chine.",
  variants: [
    { id: "123", title: "S", photo: "https://cdn.shopify.com/s/files/photo.jpg", available: true },
    { id: "456", title: "L", photo: "", available: false },
  ],
};
const item = { p, variant: "123", note: "", blocked: [] as string[] };
const req = {
  kind: "dimensions",
  locale: "fr",
  confidence: 0.99,
  search: [],
  measurement: "none",
} as const;
const a = {
  action: "answer" as const,
  body: "L’intérieur mesure 48 cm.",
  question: "",
  sources: [{ variant: "123", quotes: ["Intérieur de 48 cm."] }],
};
const r = { ...req, search: [] };
afterEach(() => vi.unstubAllGlobals());
test("06 accepts only storefront links for this shop and numeric variants", () => {
  expect(productLinks(domain, `${url}?variant=123&utm_source=x.`).get("test")).toBe("123");
  for (const bad of [
    "https://example.com/products/test",
    `${url}?variant=x`,
    `${url}/abc`,
    `${url}?variant=123 ${url}?variant=456`,
    url.replace("test", "%2fother"),
  ])
    expect(() => productLinks(domain, bad)).toThrow();
});
test("06 strips unsafe HTML and invalidates a product snapshot when availability changes", async () => {
  expect(cleanDescription("<script>bad()</script><p>A&nbsp;B</p>")).toBe("A B");
  const get = vi
    .fn()
    .mockImplementationOnce(async () =>
      Response.json({
        title: "Test",
        id: 12,
        handle: "test",
        images: ["https://evil.example/1"],
        variants: [{ id: 12, title: "S", available: true }],
      }),
    )
    .mockImplementationOnce(async () =>
      Response.json({
        title: "Test",
        id: 12,
        handle: "test",
        images: [],
        variants: [{ id: 12, title: "S", available: false }],
      }),
    );
  vi.stubGlobal("fetch", get);
  const first = await readProduct(domain, "test");
  expect(first.variants[0].photo).toBe("");
  expect((await readProduct(domain, "test")).hash).not.toBe(first.hash);
});
test("06 exact evidence, number, safety, variant, link and origin constraints", () => {
  expect(checkAnswer(r, a, "dimensions?", [item])).toEqual([]);
  for (const body of [
    "52 cm",
    "En Chine",
    "Consultez https://example.com",
    "Ce produit est certifié",
    "Remise de 20%",
  ])
    expect(() => checkAnswer(r, { ...a, body }, "dimensions?", [item])).toThrow();
  for (const sources of [
    [{ variant: "456", quotes: ["coton"] }],
    [{ variant: "123", quotes: ["cuir"] }],
    [],
  ])
    expect(() => checkAnswer(r, { ...a, sources }, "dimensions?", [item])).toThrow();
  expect(
    checkAnswer(
      { ...r, kind: "origin" },
      {
        ...a,
        body: "Il est fabriqué en Chine.",
        sources: [{ variant: "123", quotes: ["Fabriqué en Chine."] }],
      },
      "Chine ?",
      [item],
    ),
  ).toEqual([]);
});
test("06 no stock claim against provider and photos bound to exact variant", () => {
  expect(() =>
    checkAnswer({ ...r, kind: "stock" }, { ...a, body: "Disponible" }, "", [
      { ...item, blocked: ["123"] },
    ]),
  ).toThrow();
  expect(checkAnswer({ ...r, kind: "photo" }, a, "", [item])).toEqual([p.variants[0].photo]);
  expect(() =>
    checkAnswer({ ...r, kind: "photo" }, { ...a, sources: [{ variant: "456", quotes: [] }] }, "", [
      { ...item, variant: "456" },
    ]),
  ).toThrow();
});
test("06 accepts grounded comparisons only and avoids size advice with missing data", () => {
  expect(() => checkAnswer({ ...r, kind: "compare" }, a, "", [item, item])).toThrow();
  expect(() => checkAnswer({ ...r, kind: "size", measurement: "height" }, a, "", [item])).toThrow();
  expect(productCopy("fr", "height")).toContain("centimètres");
  expect(productCopy("de", "waist")).toContain("Taillenumfang");
  expect(productCopy("es", "foot")).toContain("pie");
});
test.each([
  "CE 1234",
  "seguridad",
  "sécurité bébé",
  "220 V",
  "electrical",
  "Sicherheit",
  "certificazione",
  "allergies",
])("06 sensitive %s", (text) => expect(sensitiveProduct(text)).toBe(true));

test("06 internal supplier question respects mass vs dimensions", () => {
  expect(supplierFallback("dimensions", "Quel est le poids en grammes ?")).toContain("weight");
  expect(supplierFallback("dimensions", "Dimensions intérieures ?")).toContain("internal");
  expect(supplierFallback("origin", "made in China?")).toContain("manufacture");
});
