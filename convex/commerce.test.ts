/// <reference types="vite/client" />
import betterAuthTest from "@convex-dev/better-auth/test";
import type { UserIdentity } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import { decrypt, encrypt, sha256 } from "./lib/commerceSecrets";
import { TRIAGE_VERSION } from "./lib/emailTriagePolicy";
import { storefrontTrackingShops } from "./lib/storefrontTrackingShops";
import schema from "./schema";
import { storeConnection } from "./shopifyConnection";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
function backend() {
  const t = convexTest({ schema, modules });
  betterAuthTest.register(t);
  return t;
}
async function workspace(t: ReturnType<typeof backend>, seed: string) {
  const now = Date.now();
  const user = (await t.mutation(components.betterAuth.adapter.create, {
    input: {
      model: "user",
      data: {
        name: seed,
        email: `${seed}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    },
  })) as { _id: string };
  const session = (await t.mutation(components.betterAuth.adapter.create, {
    input: {
      model: "session",
      data: {
        token: seed,
        userId: user._id,
        expiresAt: now + 3600_000,
        createdAt: now,
        updatedAt: now,
      },
    },
  })) as { _id: string };
  const identity = {
    issuer: "https://test.convex.site",
    subject: user._id,
    tokenIdentifier: `https://test.convex.site|${user._id}`,
    sessionId: session._id,
  } as Partial<UserIdentity>;
  const client = t.withIdentity(identity);
  const result = await client.mutation(api.onboarding.bootstrap, {
    organizationName: seed,
    shopName: seed,
  });
  if (!result.shopId) throw new Error("Missing shop");
  return { ...result, client, shopId: result.shopId };
}
async function connect(
  t: ReturnType<typeof backend>,
  w: Awaited<ReturnType<typeof workspace>>,
  domain = "test.myshopify.com",
  clientId = "a".repeat(32),
) {
  await t.run(async (ctx) =>
    storeConnection(ctx, {
      shopId: w.shopId,
      organizationId: w.organizationId,
      domain,
      shopifyShopId: "gid://shopify/Shop/1",
      clientId,
      secret: await encrypt("secret-secret-secret", `shopify:${w.shopId}`),
      token: await encrypt("test-access-token", `shopify:${w.shopId}`),
      tokenExpiresAt: Date.now() + 3600_000,
      scopes: ["read_orders"],
    }),
  );
  const row = await t.run((ctx) =>
    ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", w.shopId))
      .unique(),
  );
  if (!row) throw new Error("Missing connection");
  await t.run((ctx) => ctx.db.patch(row._id, { webhooksConfiguredAt: Date.now() }));
  return { row };
}
function order(gid = "gid://shopify/Order/1234", email = "customer@example.com") {
  return {
    gid,
    name: "#1234",
    email,
    placedAt: Date.now(),
    sourceUpdatedAt: Date.now(),
    financialStatus: "PAID",
    fulfillmentStatus: "FULFILLED",
    cancelled: false,
    total: "42.00",
    refunded: "0.00",
    currency: "EUR",
    items: [{ id: "line1", title: "T-shirt", quantity: 2, variant: "Blue", sku: "TEE" }],
    detailsTruncated: false,
    tracking: [
      { number: "TRACK1234", company: "Carrier", fulfillmentId: "f1" },
      { number: "TRACK5678", company: "Carrier", fulfillmentId: "f2" },
    ],
  };
}
async function email(
  t: ReturnType<typeof backend>,
  w: Awaited<ReturnType<typeof workspace>>,
  subject = "Commande #1234",
  from = "customer@example.com",
  senderName?: string,
) {
  const route = await w.client.query(api.inboundEmailRoutes.getForShop, { shopId: w.shopId });
  if (!route) throw new Error("Missing route");
  const receiptId = await t.run((ctx) =>
    ctx.db.insert("emailReceipts", {
      organizationId: w.organizationId,
      shopId: w.shopId,
      routeId: route._id,
      key: `${subject}:${from}`,
      envelopeFrom: from,
      envelopeTo: route.address,
      sha256: "hash",
      rawSize: 100,
      receivedAt: Date.now(),
      expiresAt: Date.now() + 86400_000,
      status: "processing",
      attempts: 1,
      nextAttemptAt: Date.now() + 300_000,
      updatedAt: Date.now(),
    }),
  );
  await t.mutation(internal.inboundEmails.ingestFromWorker, {
    receiptId,
    processingAttempt: 1,
    provider: "cloudflare_email_routing",
    deliveryKey: `${subject}:${from}`,
    envelopeFrom: from,
    envelopeTo: route.address,
    from: { address: from, name: senderName },
    to: [{ address: route.address }],
    cc: [],
    replyTo: [],
    subject,
    text: "Mon colis est-il en route ?",
    headers: [],
    references: [],
    attachments: [],
    receivedAt: Date.now(),
    rawSize: 100,
    triage: { bucket: "sav", reason: "unclear", source: "ai", version: TRIAGE_VERSION },
  });
  return receiptId;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("COMMERCE_ENCRYPTION_KEY", btoa("k".repeat(32)));
  vi.stubEnv("SITE_URL", "http://localhost:3000");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("shopify connection and tenant isolation", () => {
  test("pairs to the originating organization, conceals credentials, rejects replay and cross-tenant claims", async () => {
    const t = backend(),
      owner = await workspace(t, "owner"),
      outsider = await workspace(t, "outsider");
    const { row } = await connect(t, owner);
    expect(row.organizationId).toBe(owner.organizationId);
    const status = await owner.client.query(api.shopifyConnection.status, { shopId: owner.shopId });
    expect(status.connected).toBe(true);
    expect(status).not.toHaveProperty("secret");
    expect(status).not.toHaveProperty("token");
    await expect(
      outsider.client.query(api.shopifyConnection.status, { shopId: owner.shopId }),
    ).rejects.toThrow("Forbidden");
    await expect(
      outsider.client.mutation(internal.shopifyGuided.reserve, {
        shopId: outsider.shopId,
        domain: row.domain,
      }),
    ).rejects.toThrow("ShopAlreadyConnected");
    await owner.client.mutation(api.shopifyConnection.disconnect, { shopId: owner.shopId });
    expect(
      await t.query(internal.shopifyConnection.credentials, { connectionId: row._id }),
    ).toBeNull();
    const removed = await t.run((ctx) => ctx.db.get(row._id));
    expect(removed?.secret).toBe("");
    expect(removed?.token).toBe("");
  });
  test("accepts a signed Shopify uninstall and rejects a forged uninstall", async () => {
    const t = backend(),
      w = await workspace(t, "uninstall"),
      { row } = await connect(t, w);
    const body = JSON.stringify({ id: 1 });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("secret-secret-secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = btoa(
      String.fromCharCode(
        ...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))),
      ),
    );
    const headers = {
      "x-shopify-shop-domain": row.domain,
      "x-shopify-topic": "app/uninstalled",
      "x-shopify-hmac-sha256": "invalid",
    };
    expect((await t.fetch("/webhooks/shopify", { method: "POST", body, headers })).status).toBe(
      401,
    );
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.status).toBe("active");
    headers["x-shopify-hmac-sha256"] = signature;
    expect((await t.fetch("/webhooks/shopify", { method: "POST", body, headers })).status).toBe(
      200,
    );
    expect((await t.run((ctx) => ctx.db.get(row._id)))?.token).toBe("");
  });
});
describe("support order context", () => {
  test("links by a unique reference even with a different sender, and respects manual suppression", async () => {
    const t = backend(),
      w = await workspace(t, "matching"),
      { row } = await connect(t, w);
    const [stored] = await t.mutation(internal.orderContext.saveLookup, {
      connectionId: row._id,
      generation: row.generation,
      orders: [{ ...order(), recipientName: "elodie dupont" }],
    });
    await t.run((ctx) => ctx.db.patch(row._id, { syncedAt: Date.now() }));
    const receiptId = await email(t, w);
    const context = await w.client.query(api.orderContext.forEmail, { receiptId });
    expect(context).not.toHaveProperty("lastSuccessfulSync");
    expect(context?.mode).toBe("automatic");
    expect(context?.selected?._id).toBe(stored._id);
    expect(context?.shipments).toHaveLength(2);
    const wrongSender = await email(t, w, "Commande #1234", "someone@example.com");
    expect(
      await w.client.query(api.orderContext.forEmail, { receiptId: wrongSender }),
    ).toMatchObject({
      selected: { _id: stored._id },
      matchedBy: "reference",
      identityMatches: false,
    });
    const noNumber = await email(t, w, "Où est mon colis ?");
    expect(await w.client.query(api.orderContext.forEmail, { receiptId: noNumber })).toMatchObject({
      selected: { _id: stored._id },
      matchedBy: "email",
      identityMatches: true,
    });
    const nameOnly = await email(
      t,
      w,
      "Où est mon colis ?",
      "someone@example.com",
      "Élodie Dupont",
    );
    expect(await w.client.query(api.orderContext.forEmail, { receiptId: nameOnly })).toMatchObject({
      selected: { _id: stored._id },
      matchedBy: "name",
      identityMatches: false,
    });
    const ambiguous = await email(t, w, "Commandes #1234 et #5678", "someone@example.com");
    expect(
      (await w.client.query(api.orderContext.forEmail, { receiptId: ambiguous }))?.selected,
    ).toBeNull();
    await w.client.mutation(api.orderContext.link, { receiptId, orderId: null });
    expect((await w.client.query(api.orderContext.forEmail, { receiptId }))?.selected).toBeNull();
    await w.client.mutation(api.orderContext.link, { receiptId, orderId: null, reset: true });
    expect((await w.client.query(api.orderContext.forEmail, { receiptId }))?.mode).toBe(
      "automatic",
    );
  });
  test("a carrier number presented as an order reference still requires the buyer mailbox", async () => {
    const t = backend(),
      w = await workspace(t, "carrier-as-reference"),
      { row } = await connect(t, w);
    const number = "YT1234567890123456";
    const [stored] = await t.mutation(internal.orderContext.saveLookup, {
      connectionId: row._id,
      generation: row.generation,
      orders: [{ ...order(), tracking: [{ number, company: "Carrier", fulfillmentId: "f1" }] }],
    });
    for (const sender of ["customer@example.com", "another@example.com"]) {
      const receiptId = await email(t, w, "Referencia del pedido: " + number, sender);
      const result = await w.client.query(api.orderContext.forEmail, { receiptId });
      if (sender === "customer@example.com")
        expect(result).toMatchObject({
          selected: { _id: stored._id },
          identityMatches: true,
          matchedBy: "tracking",
        });
      else expect(result?.selected).toBeNull();
    }
  });
  test("cannot link orders from another shop; stale jobs cannot write after disconnect", async () => {
    const t = backend(),
      a = await workspace(t, "a"),
      b = await workspace(t, "b");
    const { row } = await connect(t, a),
      second = await connect(t, b, "second.myshopify.com", "b".repeat(32));
    const [otherOrder] = await t.mutation(internal.orderContext.saveLookup, {
      connectionId: second.row._id,
      generation: second.row.generation,
      orders: [order()],
    });
    const receiptId = await email(t, a);
    await expect(
      a.client.mutation(api.orderContext.link, { receiptId, orderId: otherOrder._id }),
    ).rejects.toThrow("OrderUnavailable");
    await expect(b.client.query(api.orderContext.forEmail, { receiptId })).rejects.toThrow(
      "Forbidden",
    );
    await a.client.mutation(api.shopifyConnection.disconnect, { shopId: a.shopId });
    expect(
      await t.mutation(internal.orderContext.saveLookup, {
        connectionId: row._id,
        generation: row.generation,
        orders: [order()],
      }),
    ).toEqual([]);
  });
  test("viewer can read cached context but cannot link, lookup or trigger synchronization", async () => {
    const t = backend(),
      w = await workspace(t, "viewer"),
      { row } = await connect(t, w);
    const [stored] = await t.mutation(internal.orderContext.saveLookup, {
      connectionId: row._id,
      generation: row.generation,
      orders: [order()],
    });
    const receiptId = await email(t, w);
    await t.run(async (ctx) => {
      const m = await ctx.db
        .query("memberships")
        .withIndex("by_organizationId", (q) => q.eq("organizationId", w.organizationId))
        .first();
      if (m) await ctx.db.patch(m._id, { role: "viewer" });
    });
    expect((await w.client.query(api.orderContext.forEmail, { receiptId }))?.canEdit).toBe(false);
    await expect(
      w.client.mutation(api.orderContext.link, { receiptId, orderId: stored._id }),
    ).rejects.toThrow("Forbidden");
    await expect(w.client.action(api.orderContext.lookup, { receiptId })).rejects.toThrow(
      "Forbidden",
    );
    await expect(w.client.mutation(api.shopifySync.request, { shopId: w.shopId })).rejects.toThrow(
      "Forbidden",
    );
  });
});
test("storefront tracking verifies checkout email, scopes parcels, and renders localized milestones", async () => {
  const t = backend();
  const path = "/storefront/tracking-pilot";
  const search = (fields: Record<string, string>, language = "fr") =>
    t.fetch(`${path}?lang=${language}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  expect((await t.fetch(path)).status).toBe(404);
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", "8vvazz-uj.myshopify.com");
  expect(await (await t.fetch(path)).text()).not.toContain("Code d’accès");

  const pilot = await workspace(t, "tracking-pilot");
  const other = await workspace(t, "other-tracking-shop");
  const { row } = await connect(t, pilot, "8vvazz-uj.myshopify.com");
  const { row: otherRow } = await connect(t, other, "other.myshopify.com", "b".repeat(32));
  const pilotOrder = { ...order(), destination: { city: "Paris", country: "FR", zip: "75012" } };
  const otherOrder = {
    ...order(),
    name: "#4321",
    tracking: [{ number: "OUTSIDE1234", company: "Carrier", fulfillmentId: "f1" }],
  };
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: row._id,
    generation: row.generation,
    orders: [pilotOrder],
  });
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: otherRow._id,
    generation: otherRow.generation,
    orders: [otherOrder],
  });
  await t.run(async (ctx) => {
    const shipment = await ctx.db
      .query("orderShipments")
      .withIndex("by_connectionId_and_number", (q) =>
        q.eq("connectionId", row._id).eq("number", "TRACK1234"),
      )
      .unique();
    if (!shipment) throw new Error("Missing pilot parcel");
    await ctx.db.patch("orderShipments", shipment._id, {
      status: "Delivered",
      milestones: { delivered: Date.now() },
      events: [
        { time: Date.now(), description: "<script>Livraison</script>", location: "Private" },
      ],
    });
  });

  const outside = await search({ mode: "tracking", number: "OUTSIDE1234" });
  expect(outside.status).toBe(404);
  const missingHtml = await outside.text();
  expect(missingHtml).toContain("Aucun colis de cette boutique trouvé avec ce numéro de suivi.");
  expect(missingHtml).toContain('data-number=""');
  expect(missingHtml).not.toContain("17track.net");
  expect(missingHtml).not.toContain("OUTSIDE1234");
  expect(missingHtml).not.toContain("#4321");
  expect(missingHtml).not.toContain(otherOrder.email);
  expect(missingHtml).not.toContain("openstreetmap.org/export");
  expect(outside.headers.get("content-security-policy")).toContain(
    "frame-src https://www.openstreetmap.org;",
  );
  expect((await search({ mode: "order", number: "4321", email: otherOrder.email })).status).toBe(
    404,
  );
  const denied = await search({ mode: "order", number: "#1234", email: "wrong@example.com" });
  expect(denied.status).toBe(404);
  expect(await denied.text()).not.toContain("extcall.17track.net");

  const geocode = vi.fn(async (_url: URL) =>
    Response.json([
      { nom: "Paris", codesPostaux: ["75012"], centre: { coordinates: [2.352, 48.857] } },
    ]),
  );
  vi.stubGlobal("fetch", geocode);
  const tracked = await search({ mode: "tracking", number: "track1234" });
  expect(tracked.status).toBe(200);
  expect(tracked.headers.get("cache-control")).toBe("no-store");
  const publicHtml = await tracked.text();
  const shareNonce = publicHtml.match(/<script nonce="([^"]+)" data-number="TRACK1234">/)?.[1];
  expect(shareNonce).toBeTruthy();
  expect(tracked.headers.get("content-security-policy")).toContain(
    `script-src 'nonce-${shareNonce}'`,
  );
  expect(tracked.headers.get("content-security-policy")).not.toContain("extcall.17track.net");
  expect(publicHtml).toContain("handlefast:tracking:result");
  expect(publicHtml).toContain("Livré");
  expect(publicHtml).toContain("Dernière mise à jour");
  expect(publicHtml).toContain("Chez le livreur");
  expect(publicHtml).toContain('<p class="method-separator">ou</p>');
  expect(publicHtml).toContain("openstreetmap.org/export");
  expect(publicHtml).toContain("Paris");
  expect(publicHtml).not.toContain("75012");
  expect(publicHtml).not.toContain(pilotOrder.email);
  const [geocoder] = geocode.mock.calls[0];
  expect(geocoder.hostname).toBe("geo.api.gouv.fr");
  expect(geocoder.searchParams.get("nom")).toBe("Paris");
  expect(geocoder.search).not.toContain("75012");

  const direct = await t.fetch(`${path}?lang=fr&nums=TRACK1234`);
  expect(direct.status).toBe(200);
  expect(await direct.text()).toContain("openstreetmap.org/export");
  expect((await t.fetch(`${path}?nums=%3Cscript%3E`)).status).toBe(400);
  expect(publicHtml).toContain('aria-current="step"');
  expect(publicHtml).toContain("<time datetime=");
  expect(publicHtml).not.toContain("TRACK5678");
  expect(publicHtml).not.toContain("&lt;script&gt;");

  const matched = await search({ mode: "order", number: "1234", email: "CUSTOMER@EXAMPLE.COM" });
  expect(matched.status).toBe(200);
  const orderHtml = await matched.text();
  expect(orderHtml).toContain('data-number="TRACK1234"');
  expect(orderHtml).toContain("Vos colis");
  expect(orderHtml).toContain("TRACK5678");
  expect(orderHtml).not.toContain("Livraison&lt;");
  expect(orderHtml).not.toContain("Private");
  expect(orderHtml).not.toContain(pilotOrder.email);

  const spanish = await search({ mode: "tracking", number: "TRACK1234" }, "es-MX");
  expect(spanish.status).toBe(200);
  const spanishHtml = await spanish.text();
  expect(spanishHtml).toContain('<html lang="es">');
  expect(spanishHtml).toContain("Entregado");
  expect(spanishHtml).toContain("lang=es");
  expect(await (await t.fetch(`${path}?lang=xx`)).text()).toContain('<html lang="en">');

  await t.run(async (ctx) => {
    const limit = await ctx.db
      .query("storefrontTrackingLimits")
      .withIndex("by_shopId", (q) => q.eq("shopId", pilot.shopId))
      .unique();
    if (!limit) throw new Error("Missing lookup limit");
    await ctx.db.patch("storefrontTrackingLimits", limit._id, { count: 60 });
  });
  expect((await search({ mode: "tracking", number: "TRACK1234" })).status).toBe(429);
});

test("Mundo Joyero keeps searches in Spanish and isolated from the French storefront", async () => {
  const t = backend();
  const frenchDomain = "8vvazz-uj.myshopify.com";
  const spanishDomain = "1k6cdz-v0.myshopify.com";
  const frenchPath = "/storefront/tracking-pilot";
  const spanishPath = "/storefront/tracking/mundo-joyero";
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", frenchDomain);
  expect((await t.fetch(spanishPath)).status).toBe(404);
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", `${frenchDomain}, ${spanishDomain}`);
  const frenchShop = await workspace(t, "french-storefront");
  const spanishShop = await workspace(t, "spanish-storefront");
  const { row: france } = await connect(t, frenchShop, frenchDomain);
  const { row: spain } = await connect(t, spanishShop, spanishDomain, "b".repeat(32));
  const spanishOrder = {
    ...order(),
    destination: { city: "Madrid", country: "ES", zip: "28012" },
    tracking: [{ number: "ESPARCEL123", company: "Carrier", fulfillmentId: "f1" }],
  };

  for (const [connection, value] of [
    [france, order()],
    [spain, spanishOrder],
  ] as const) {
    await t.mutation(internal.orderContext.saveLookup, {
      connectionId: connection._id,
      generation: connection.generation,
      orders: [value],
    });
    const shipment = await t.run((ctx) =>
      ctx.db
        .query("orderShipments")
        .withIndex("by_connectionId", (q) => q.eq("connectionId", connection._id))
        .first(),
    );
    expect(shipment?.autoTrackAt).toBeUndefined();
  }

  const municipality = { id: "28079", type: "Municipio", muni: "Madrid", provinceCode: "28" };
  const geocode = vi.fn(async (url: URL) =>
    Response.json(
      url.pathname.endsWith("/find")
        ? { ...municipality, lng: -3.696, lat: 40.466 }
        : [municipality, { ...municipality, id: "99999", provinceCode: "99" }],
    ),
  );
  vi.stubGlobal("fetch", geocode);
  expect(await (await t.fetch(`${frenchPath}?nums=ESPARCEL123`)).text()).not.toContain("Madrid");
  expect(await (await t.fetch(`${spanishPath}?nums=TRACK1234`)).text()).not.toContain("Paris");
  const direct = await t.fetch(`${spanishPath}?nums=ESPARCEL123`);
  expect(direct.status).toBe(200);
  const html = await direct.text();
  expect(html).toContain('<html lang="es">');
  expect(html).toContain("Seguimiento de pedidos");
  expect(html).toContain("Con el repartidor local");
  expect(html).toContain("Zona de entrega");
  expect(html).toContain('action="/storefront/tracking/mundo-joyero?lang=es"');
  expect(html).toContain("openstreetmap.org/export");
  expect(html).not.toContain("28012");
  expect(direct.headers.get("content-security-policy")).toContain("https://mundo-joyero.com");
  expect(direct.headers.get("content-security-policy")).not.toContain("la-combi-bebe.fr");
  expect(geocode.mock.calls.map(([url]) => url.search)).toEqual([
    "?q=Madrid&limit=20",
    "?id=28079&type=Municipio",
  ]);

  const lookup = await t.fetch(spanishPath, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      mode: "order",
      number: "#1234",
      email: spanishOrder.email,
    }).toString(),
  });
  expect(lookup.status).toBe(200);
  const orderHtml = await lookup.text();
  expect(orderHtml).toContain('data-number="ESPARCEL123"');
  expect(orderHtml).toContain("ESPARCEL123");
  expect(orderHtml).not.toContain("TRACK1234");
  expect(orderHtml).not.toContain(spanishOrder.email);
  expect(geocode).toHaveBeenCalledTimes(2);
  const invalid = await t.fetch(`${spanishPath}?nums=ABC%26fc%3D17`);
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).not.toContain("extcall.17track.net");
});

test("NLCL pages use their store language and keep German map lookups local", async () => {
  const t = backend();
  const spanishPath = "/storefront/tracking/paso-noble";
  const germanPath = "/storefront/tracking/pluschwelt";
  const germanDomain = "dp2iki-0b.myshopify.com";
  vi.stubEnv(
    "STOREFRONT_TRACKING_PILOT",
    `r6nfea-iv.myshopify.com,${germanDomain},yniis5-yb.myshopify.com`,
  );
  expect(await (await t.fetch(spanishPath)).text()).toContain('<html lang="es">');
  const german = await t.fetch(germanPath);
  expect(german.headers.get("content-security-policy")).toContain("https://pluschwelt.com");
  expect(german.headers.get("content-security-policy")).not.toContain("https://paso-noble.es");
  expect(await german.text()).toContain('<html lang="de">');
  expect((await t.fetch("/storefront/tracking/luscencia")).status).toBe(404);

  const w = await workspace(t, "plueschwelt-tracking");
  const { row } = await connect(t, w, germanDomain);
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: row._id,
    generation: row.generation,
    orders: [{ ...order(), destination: { city: "Berlin", country: "DE", zip: "10115" } }],
  });
  const externalLookup = vi.fn();
  vi.stubGlobal("fetch", externalLookup);
  const result = await t.fetch(`${germanPath}?nums=TRACK1234`);
  expect(result.status).toBe(200);
  const html = await result.text();
  expect(html).toContain("Sendungsverfolgung");
  expect(html).toContain("Liefergebiet");
  expect(html).toContain("openstreetmap.org/export");
  expect(html).toContain("www.geonames.org");
  expect(html).not.toContain("10115");
  expect(externalLookup).not.toHaveBeenCalled();
  expect(await (await t.fetch(`${spanishPath}?nums=TRACK1234`)).text()).not.toContain("Berlin");
});

test("every storefront shows a localized message for an unmatched shared tracking number", async () => {
  const t = backend();
  vi.stubEnv(
    "STOREFRONT_TRACKING_PILOT",
    storefrontTrackingShops.map(({ domain }) => domain).join(","),
  );
  const messages = {
    fr: "Aucun colis de cette boutique trouvé avec ce numéro de suivi.",
    es: "No encontramos ningún paquete de esta tienda con ese número de seguimiento.",
    de: "Kein Paket dieses Shops mit dieser Sendungsnummer gefunden.",
  };
  for (const { path, locale } of storefrontTrackingShops) {
    const response = await t.fetch(`${path}?nums=1055`);
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(messages[locale]);
    expect(html).toContain('data-number=""');
    expect(html).not.toMatch(/17track|<iframe/i);
    expect(response.headers.get("content-security-policy")).not.toContain("17track");
  }
});

test("the storefront renders a registered supplier parcel without a Shopify order", async () => {
  const t = backend();
  const [french, spanish] = storefrontTrackingShops;
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", `${french.domain},${spanish.domain}`);
  vi.stubEnv("TRACK17_API_KEY", "test-tracking-key");
  const owner = await workspace(t, "supplier-parcel");
  const other = await workspace(t, "other-storefront");
  await connect(t, owner, french.domain);
  await connect(t, other, spanish.domain, "b".repeat(32));

  const number = "YT0000000000000000";
  const carrier = 190008;
  const provider = vi.fn<typeof fetch>(async (input, init) => {
    expect(JSON.parse(String(init?.body))).toEqual([{ number, carrier }]);
    const item = { number, carrier };
    const accepted = String(input).endsWith("/register")
      ? [item]
      : [
          {
            ...item,
            track_info: {
              latest_status: { status: "InTransit" },
              latest_event: {
                time_utc: "2026-12-07T12:00:00Z",
                stage: "Departure",
                description: "Private details from the carrier",
              },
            },
          },
        ];
    return Response.json({ code: 0, data: { accepted, rejected: [] } });
  });

  vi.stubGlobal("fetch", provider);
  expect((await t.fetch(`${french.path}?nums=${number}`)).status).toBe(404);
  expect(provider).not.toHaveBeenCalled();
  const args = { domain: french.domain, number: number.toLowerCase(), carrier };
  const id = await t.action(internal.standaloneTracking.register, args);
  expect(await t.action(internal.standaloneTracking.register, args)).toBe(id);
  expect(provider).toHaveBeenCalledTimes(1);
  expect((await t.fetch(`${spanish.path}?nums=${number}`)).status).toBe(404);
  const post = (body: URLSearchParams) => t.fetch(french.path, { method: "POST", body });
  expect(
    (
      await post(
        new URLSearchParams({
          mode: "order",
          number,
          email: "customer@example.com",
        }),
      )
    ).status,
  ).toBe(404);
  expect(provider).toHaveBeenCalledTimes(1);

  const response = await post(new URLSearchParams({ mode: "tracking", number: args.number }));
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("En transit");
  expect(html).toContain(`data-number="${number}"`);
  expect(html).toContain("Dernière mise à jour");
  expect(html).not.toMatch(/Commande confirmée|Zone de livraison|Private details|<iframe/i);
  const cached = await t.fetch(`${french.path}?nums=${number}`);
  expect(await cached.text()).toContain("En transit");
  expect(provider).toHaveBeenCalledTimes(2);
});

test("supplier tracking preserves the last carrier result and limits retries during failures", async () => {
  const t = backend();
  const [{ domain, path }] = storefrontTrackingShops;
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", domain);
  vi.stubEnv("TRACK17_API_KEY", "test-tracking-key");
  const owner = await workspace(t, "supplier-retries");
  await connect(t, owner, domain);
  const number = "YT0000000000000001";
  const provider = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      code: 0,
      data: { accepted: [], rejected: [{ number, error: { code: -18019901 } }] },
    }),
  );
  vi.stubGlobal("fetch", provider);
  const id = await t.action(internal.standaloneTracking.register, {
    domain,
    number,
    carrier: 190008,
  });
  await t.run((ctx) =>
    ctx.db.patch(id, {
      snapshot: { status: "InTransit", lastEventAt: Date.now() },
    }),
  );
  provider.mockRejectedValue(new Error("provider offline"));
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await t.fetch(`${path}?nums=${number}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("En transit");
  }
  expect(provider).toHaveBeenCalledTimes(2);
});

test("only a valid storefront lookup queues first registration for the matching parcels", async () => {
  const domain = "8vvazz-uj.myshopify.com";
  const path = "/storefront/tracking-pilot";
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", domain);
  vi.stubEnv("TRACK17_API_KEY", "test-tracking-secret");
  const t = backend();
  const shop = await workspace(t, "on-demand-storefront");
  const { row } = await connect(t, shop, domain);
  const imported = order();
  const legacy = {
    ...order("gid://shopify/Order/5678"),
    name: "#5678",
    tracking: [{ number: "LEGACY123", company: "Carrier", fulfillmentId: "f3" }],
  };
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: row._id,
    generation: row.generation,
    orders: [imported, legacy],
  });
  const ship = (number: string) =>
    t.run((ctx) =>
      ctx.db
        .query("orderShipments")
        .withIndex("by_number", (q) => q.eq("number", number))
        .first(),
    );
  const legacyShipment = await ship("LEGACY123");
  if (!legacyShipment) throw new Error("Missing legacy shipment");
  await t.run((ctx) =>
    ctx.db.patch("orderShipments", legacyShipment._id, { autoTrackAt: Date.now() }),
  );
  const request = (data: Record<string, string>) =>
    t.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(data).toString(),
    });
  const deliveredAt = new Date(Date.now()).toISOString();
  const calls = vi.fn(async (url: string, init: RequestInit) =>
    Response.json({
      code: 0,
      data: {
        accepted: (JSON.parse(String(init.body)) as { number: string }[]).map(({ number }) => ({
          number,
          carrier: 3011,
          ...(url.endsWith("/gettrackinfo")
            ? {
                track_info: {
                  latest_status: { status: "Delivered" },
                  latest_event: {
                    time_utc: deliveredAt,
                    stage: "Delivered",
                    description: "Delivered",
                  },
                },
              }
            : {}),
        })),
        rejected: [],
      },
    }),
  );
  vi.stubGlobal("fetch", calls);
  expect((await t.fetch(path)).status).toBe(200);
  expect(
    (await t.fetch(`${path}?nums=TRACK1234`, { headers: { "Sec-Purpose": "prefetch" } })).status,
  ).toBe(200);
  expect(
    (await request({ mode: "order", number: imported.name, email: "wrong@example.com" })).status,
  ).toBe(404);
  const missing = await request({ mode: "tracking", number: "UNKNOWN123" });
  expect(missing.status).toBe(404);
  const prefetch = await t.fetch(`${path}?nums=UNKNOWN123`, {
    headers: { "Sec-Purpose": "prefetch" },
  });
  expect(prefetch.status).toBe(200);
  expect(await prefetch.text()).not.toContain('role="alert"');
  await t.action(internal.orderTracking.refreshStorefront, {});
  expect(calls).not.toHaveBeenCalled();
  expect((await ship("TRACK1234"))?.autoTrackAt).toBeUndefined();
  expect((await ship("LEGACY123"))?.autoTrackAt).toBeUndefined();

  const direct = await t.fetch(`${path}?nums=track1234`);
  expect(await direct.text()).toContain("En attente des premières informations du transporteur");
  expect((await ship("TRACK1234"))?.storefrontTrackingRequestedAt).toBe(Date.now());
  expect((await ship("TRACK5678"))?.autoTrackAt).toBeUndefined();
  expect((await request({ mode: "tracking", number: "LEGACY123" })).status).toBe(200);
  expect((await ship("LEGACY123"))?.storefrontTrackingRequestedAt).toBe(Date.now());
  expect(
    (await request({ mode: "order", number: imported.name, email: imported.email })).status,
  ).toBe(200);
  expect((await ship("TRACK5678"))?.storefrontTrackingRequestedAt).toBe(Date.now());
  expect(calls).not.toHaveBeenCalled();

  await t.action(internal.orderTracking.refreshStorefront, {});
  const stored = await ship("TRACK1234");
  expect(stored).toMatchObject({
    status: "Delivered",
    registered: true,
    milestones: { delivered: Date.now() },
  });
  expect(stored?.autoTrackAt).toBeUndefined();
  expect((await t.fetch(`${path}?nums=TRACK1234`)).status).toBe(200);
  await t.action(internal.orderTracking.refreshStorefront, {});
  expect(calls).toHaveBeenCalledTimes(2);
  expect(calls.mock.calls[0]?.[0]).toMatch(/\/register$/);
  expect(JSON.parse(String(calls.mock.calls[0]?.[1].body))).toEqual(
    expect.arrayContaining(
      ["TRACK1234", "TRACK5678", "LEGACY123"].map((number) => expect.objectContaining({ number })),
    ),
  );
});

test("the storefront worker refreshes an existing subscription without registering it again", async () => {
  const domain = "8vvazz-uj.myshopify.com";
  vi.stubEnv("TRACK17_API_KEY", "test-tracking-secret");
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", domain);
  const t = backend();
  const shop = await workspace(t, "existing-storefront-subscription");
  const { row } = await connect(t, shop, domain);
  const imported = order();
  imported.tracking = imported.tracking.slice(0, 1);
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: row._id,
    generation: row.generation,
    orders: [imported],
  });
  const shipment = await t.run(async (ctx) => {
    const existing = await ctx.db.query("orderShipments").first();
    if (!existing) throw new Error("Missing shipment");
    await ctx.db.patch(existing._id, {
      carrier: 3011,
      registered: true,
      autoTrackAt: Date.now(),
    });
    return existing;
  });
  const fetchTracking = vi.fn(async (_url: string) =>
    Response.json({
      code: 0,
      data: {
        accepted: [
          {
            number: shipment.number,
            carrier: 3011,
            track_info: { latest_status: { status: "InTransit" } },
          },
        ],
        rejected: [],
      },
    }),
  );
  vi.stubGlobal("fetch", fetchTracking);
  await t.action(internal.orderTracking.refreshStorefront, {});
  expect(fetchTracking.mock.calls.map(([url]) => url)).toEqual([
    "https://api.17track.net/track/v2.4/gettrackinfo",
  ]);
  expect(await t.run((ctx) => ctx.db.get(shipment._id))).toMatchObject({
    registered: true,
    status: "InTransit",
  });
});

test("storefront backfill queues an existing eligible parcel only once", async () => {
  vi.stubEnv("TRACK17_API_KEY", "test-tracking-secret");
  const domain = "8vvazz-uj.myshopify.com";
  const t = backend();
  const shop = await workspace(t, "storefront-backfill");
  const { row } = await connect(t, shop, domain);
  const imported = order();
  await t.mutation(internal.orderContext.saveLookup, {
    connectionId: row._id,
    generation: row.generation,
    orders: [imported],
  });
  const shipments = await t.run((ctx) => ctx.db.query("orderShipments").collect());
  expect(shipments).toHaveLength(2);
  await t.run((ctx) => ctx.db.patch("orderShipments", shipments[1]._id, { status: "Delivered" }));
  const args = {
    domain,
    placedSince: imported.placedAt,
    cursor: null,
    orderNames: [imported.name],
  };
  await expect(t.mutation(internal.orderTracking.queueStorefrontBackfill, args)).rejects.toThrow(
    "StorefrontTrackingDisabled",
  );
  vi.stubEnv("STOREFRONT_TRACKING_PILOT", domain);
  await expect(
    t.mutation(internal.orderTracking.queueStorefrontBackfill, { ...args, orderNames: [] }),
  ).rejects.toThrow("StorefrontBackfillRequiresOrders");
  expect(
    await t.mutation(internal.orderTracking.queueStorefrontBackfill, {
      ...args,
      placedSince: imported.placedAt + 1,
    }),
  ).toMatchObject({ queued: 0 });
  expect(
    await t.mutation(internal.orderTracking.queueStorefrontBackfill, {
      ...args,
      orderNames: ["#other"],
    }),
  ).toMatchObject({ queued: 0 });
  expect(
    await t.mutation(internal.orderTracking.queueStorefrontBackfill, {
      ...args,
      orderNames: [imported.name],
    }),
  ).toMatchObject({ queued: 1 });
  expect(await t.mutation(internal.orderTracking.queueStorefrontBackfill, args)).toEqual({
    queued: 0,
    cursor: null,
  });
  expect(await t.run((ctx) => ctx.db.get("orderShipments", shipments[0]._id))).toMatchObject({
    autoTrackAt: Date.now(),
  });
});

describe("shipment updates", () => {
  test("shipment sync uses no tracking calls and a shop member can manually refresh a sixth parcel", async () => {
    const numbers = ["QA1", "QA2", "QA3", "QA4", "QA5", "QA6"];
    vi.stubEnv("TRACK17_API_KEY", "test-tracking-secret");
    const calls = vi.fn(async () =>
      Response.json({
        code: 0,
        data: { accepted: [{ number: "QA6", carrier: 3011 }], rejected: [] },
      }),
    );
    vi.stubGlobal("fetch", calls);
    const t = backend(),
      w = await workspace(t, "manual-tracking"),
      other = await workspace(t, "tracking-other"),
      { row } = await connect(t, w);
    await t.mutation(internal.orderContext.saveLookup, {
      connectionId: row._id,
      generation: row.generation,
      orders: [
        {
          ...order(),
          tracking: numbers.map((number) => ({
            number,
            company: "Carrier",
            fulfillmentId: number,
          })),
        },
      ],
    });
    const shipment = await t.run((ctx) =>
      ctx.db
        .query("orderShipments")
        .withIndex("by_number", (q) => q.eq("number", "QA6"))
        .first(),
    );
    if (!shipment) throw new Error("Missing shipment");
    expect(calls).not.toHaveBeenCalled();
    await expect(
      other.client.action(api.orderTracking.refreshManually, { shipmentId: shipment._id }),
    ).rejects.toThrow("Forbidden");
    expect(calls).not.toHaveBeenCalled();
    const args = { shipmentId: shipment._id };
    await w.client.action(api.orderTracking.refreshManually, args);
    expect(calls.mock.calls.flat().map(String)).toEqual(
      expect.arrayContaining([
        "https://api.17track.net/track/v2.4/register",
        "https://api.17track.net/track/v2.4/gettrackinfo",
      ]),
    );
    await expect(w.client.action(api.orderTracking.refreshManually, args)).rejects.toThrow(
      "TrackingUnavailable",
    );
    expect(calls).toHaveBeenCalledTimes(2);
  });
  test("authenticates webhooks, preserves fresher history and ignores disconnected shipments", async () => {
    vi.stubEnv("TRACK17_API_KEY", "test-tracking-secret");
    const t = backend(),
      w = await workspace(t, "tracking"),
      { row } = await connect(t, w);
    await t.mutation(internal.orderContext.saveLookup, {
      connectionId: row._id,
      generation: row.generation,
      orders: [order()],
    });
    const shipment = await t.run((ctx) => ctx.db.query("orderShipments").first());
    if (!shipment) throw new Error("Missing shipment");
    await t.mutation(internal.orderTracking.registered, {
      shipmentId: shipment._id,
      generation: row.generation,
      carrier: 3011,
    });
    const body = JSON.stringify({
      event: "TRACKING_UPDATED",
      data: {
        number: shipment.number,
        carrier: 3011,
        track_info: {
          latest_status: { status: "Delivered" },
          latest_event: {
            time_utc: "2026-10-20T12:00:00Z",
            description: "Delivered",
            location: "Paris",
          },
        },
      },
    });
    const rejected = await t.fetch("/webhooks/17track", {
      method: "POST",
      body,
      headers: { sign: "0".repeat(64) },
    });
    expect(rejected.status).toBe(401);
    const accepted = await t.fetch("/webhooks/17track", {
      method: "POST",
      body,
      headers: { sign: await sha256(`${body}/test-tracking-secret`) },
    });
    expect(accepted.status).toBe(200);
    await t.mutation(internal.orderTracking.apply, {
      cursor: null,
      update: {
        number: shipment.number,
        carrier: 3011,
        status: "InTransit",
        eventAt: 1,
        events: [],
      },
    });
    const updated = await t.run((ctx) => ctx.db.get(shipment._id));
    expect(updated?.status).toBe("Delivered");
    expect(updated?.events[0].location).toBe("Paris");
    await w.client.mutation(api.shopifyConnection.disconnect, { shopId: w.shopId });
    await t.mutation(internal.orderTracking.apply, {
      cursor: null,
      update: {
        number: shipment.number,
        carrier: 3011,
        status: "Exception",
        eventAt: Date.now() + 1000,
        events: [],
      },
    });
    expect((await t.run((ctx) => ctx.db.get(shipment._id)))?.status).toBe("Delivered");
  });
  test("renews an expired Shopify token and commits the successful synchronization checkpoint", async () => {
    const t = backend(),
      w = await workspace(t, "renewal"),
      { row } = await connect(t, w);
    await t.run((ctx) => ctx.db.patch(row._id, { tokenExpiresAt: 0 }));
    await t.mutation(internal.shopifySync.start, { connectionId: row._id });
    const running = await t.run((ctx) => ctx.db.get(row._id));
    const calls = vi.fn().mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/oauth/access_token")
              ? { access_token: "renewed-token", expires_in: 86400, scope: "read_orders" }
              : url.endsWith("shop.json?fields=primary_locale")
                ? { shop: { primary_locale: "es-mx" } }
                : {
                    data: {
                      orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                    },
                  },
          ),
        ),
    );
    vi.stubGlobal("fetch", calls);
    await t.action(internal.shopifySync.page, {
      connectionId: row._id,
      generation: row.generation,
      lease: running?.syncLease ?? "",
      cursor: null,
      since: 0,
      startedAt: Date.now(),
    });
    const updated = await t.run((ctx) => ctx.db.get(row._id));
    expect(await decrypt(updated?.token ?? "", `shopify:${w.shopId}`)).toBe("renewed-token");
    expect(updated?.syncedAt).toBe(Date.now());
    expect(updated?.syncLease).toBeUndefined();
    expect(updated?.primaryLocale).toBe("es-MX");
    expect(calls).toHaveBeenCalledTimes(3);
  });
  test("persists generic provider errors and schedules retry without leaking response data", async () => {
    const t = backend(),
      w = await workspace(t, "failure"),
      { row } = await connect(t, w);
    await t.mutation(internal.shopifySync.start, { connectionId: row._id });
    const running = await t.run((ctx) => ctx.db.get(row._id));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("secret provider error", { status: 500 })),
    );
    await t.action(internal.shopifySync.page, {
      connectionId: row._id,
      generation: row.generation,
      lease: running?.syncLease ?? "",
      cursor: null,
      since: 0,
      startedAt: Date.now(),
    });
    const failed = await t.run((ctx) => ctx.db.get(row._id));
    expect(failed?.error).toBe("ProviderUnavailable");
    expect(failed?.syncLease).toBeUndefined();
    expect(failed?.nextSyncAt).toBeGreaterThan(Date.now());
  });
});
