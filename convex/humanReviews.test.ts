/// <reference types="vite/client" />
import betterAuthTest from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import type { Classification } from "./lib/emailClassificationPolicy";
import { humanReviewContext } from "./lib/humanReviewContext";
import { prepareHumanReview } from "./lib/humanReviewModel";
import {
  normalizeProposal,
  type Proposal,
  REVIEW_VERSION,
  replyBlockReason,
  reviewFallback,
} from "./lib/humanReviewPolicy";
import { defaultSavProfile } from "./lib/savPlaybook";
import schema from "./schema";

vi.mock("./lib/humanReviewModel", () => ({ prepareHumanReview: vi.fn() }));
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const model = vi.mocked(prepareHumanReview);
const classification: Classification = {
  category: "delivery_issue",
  priority: "high",
  needsReview: false,
  reason: "Retard signalé",
  source: "ai",
  version: 1,
};
const proposal: Proposal = {
  summary: "Le client signale une livraison en retard.",
  solution: "Vérifier la livraison avant de proposer une solution.",
  draftReply: "Bonjour, nous allons vérifier les informations de livraison.",
  customerLocale: "fr",
  missingInformation: [],
  warnings: [],
  source: "ai",
  model: "gpt-6-luna",
  confidence: 0.98,
  version: 1,
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
  model.mockReset();
  model.mockResolvedValue(proposal);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
function createBackend() {
  const t = convexTest({ schema, modules });
  betterAuthTest.register(t);
  return t;
}

async function workspace(t: ReturnType<typeof createBackend>, seed: string) {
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
        token: `session-${seed}`,
        userId: user._id,
        expiresAt: now + 3600000,
        createdAt: now,
        updatedAt: now,
      },
    },
  })) as { _id: string };
  const client = t.withIdentity({
    issuer: "https://test.convex.site",
    subject: user._id,
    tokenIdentifier: `https://test.convex.site|${user._id}`,
    sessionId: session._id,
  });
  const result = await client.mutation(api.onboarding.bootstrap, {
    organizationName: seed,
    shopName: seed,
  });
  if (!result.shopId) throw new Error("Missing shop");
  return { ...result, shopId: result.shopId, client };
}

async function fixture(
  bucket: "sav" | "review" | "other" = "sav",
  ready = true,
  text = "Bonjour, ma commande #SYNTHETIC1001 est en retard. Pouvez-vous vérifier ?",
  primaryLocale = "fr",
) {
  const t = createBackend(),
    shop = await workspace(t, "review");
  const route = await shop.client.query(api.inboundEmailRoutes.getForShop, { shopId: shop.shopId });
  if (!route) throw new Error("Missing route");
  const now = Date.now();
  const connectionId = await t.run((ctx) =>
    ctx.db.insert("shopifyConnections", {
      shopId: shop.shopId,
      organizationId: shop.organizationId,
      domain: "fixture.myshopify.com",
      shopifyShopId: "gid://shopify/Shop/1",
      clientId: "test",
      secret: "never-decrypted",
      token: "never-decrypted",
      tokenExpiresAt: now + 86400000,
      scopes: ["read_orders"],
      primaryLocale,
      generation: "g1",
      status: "active",
      nextSyncAt: now + 86400000,
      createdAt: now,
    }),
  );
  const receiptId = await t.run((ctx) =>
    ctx.db.insert("emailReceipts", {
      organizationId: shop.organizationId,
      shopId: shop.shopId,
      routeId: route._id,
      key: "review-fixture",
      envelopeFrom: "client@example.com",
      envelopeTo: route.address,
      sha256: "synthetic",
      rawSize: 100,
      receivedAt: now,
      expiresAt: now + 86400000,
      status: "processing",
      attempts: 1,
      nextAttemptAt: now,
      updatedAt: now,
    }),
  );
  await t.mutation(internal.inboundEmails.ingestFromWorker, {
    provider: "cloudflare_email_routing",
    deliveryKey: "review-fixture",
    envelopeFrom: "client@example.com",
    envelopeTo: route.address,
    from: { address: "client@example.com" },
    to: [{ address: route.address }],
    cc: [],
    replyTo: [],
    subject: "Commande #SYNTHETIC1001",
    text,
    snippet: text,
    messageId: "<review@example.com>",
    headers: [],
    references: [],
    attachments: [],
    receivedAt: now,
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket, source: "ai", reason: "post_purchase", version: 1 },
  });
  const initial = await t.run((ctx) => ctx.db.get(receiptId));
  if (ready && initial?.classificationJob)
    await t.mutation(internal.emailClassification.complete, {
      receiptId,
      token: initial.classificationJob.token,
      classification,
    });
  const receipt = await t.run((ctx) => ctx.db.get(receiptId));
  return {
    t,
    shop,
    route,
    receiptId,
    initial,
    connectionId,
    token: receipt?.humanReview?.job?.token ?? "",
  };
}
test("a tracking request without a reference gets a signed draft in the detected language", async () => {
  const f = await fixture("sav", true, "Bonjour, où en est ma commande ?");
  await f.shop.client.mutation(api.automaticReplySettings.saveSignature, {
    shopId: f.shop.shopId,
    name: " Camille Dupont ",
  });
  await f.t.run(async (ctx) => {
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error("Missing message");
    await ctx.db.patch(message._id, { subject: "Suivi de commande" });
  });
  const pending = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  expect(pending?.suggestedDraft).toBeNull();
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  expect(review?.suggestedDraft).toContain("communiquer son numéro");
  expect(review?.suggestedDraft?.endsWith("Camille Dupont")).toBe(true);
  expect(await f.t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
});

async function seedOrder(f: Awaited<ReturnType<typeof fixture>>, email = "client@example.com") {
  const now = Date.now();
  return f.t.run(async (ctx) => {
    const connectionId = f.connectionId;
    const orderId = await ctx.db.insert("shopifyOrders", {
      shopId: f.shop.shopId,
      organizationId: f.shop.organizationId,
      connectionId,
      generation: "g1",
      gid: "gid://shopify/Order/1",
      name: "#SYNTHETIC1001",
      email,
      placedAt: now - 86400000,
      sourceUpdatedAt: now,
      syncedAt: now,
      financialStatus: "PAID",
      fulfillmentStatus: "FULFILLED",
      cancelled: false,
      total: "25.00",
      refunded: "0.00",
      currency: "EUR",
      destination: { city: "Private City", zip: "PRIVATE-ZIP", country: "FR" },
      items: [
        { id: "item", title: "Test shirt", quantity: 1, sku: "PRIVATE-SKU", variant: "blue" },
      ],
      detailsTruncated: false,
    });
    const shipmentId = await ctx.db.insert("orderShipments", {
      shopId: f.shop.shopId,
      organizationId: f.shop.organizationId,
      connectionId,
      generation: "g1",
      orderId,
      number: "SYNTHETIC-NEVER-REGISTER",
      company: "Fixture",
      fulfillmentId: "f1",
      registered: false,
      nextAttemptAt: now + 86400000,
      status: "InTransit",
      events: [{ time: now, description: "Parcel in transit", location: "Private warehouse" }],
      syncedAt: now,
      active: true,
    });
    return { connectionId, orderId, shipmentId };
  });
}
async function current(f: Awaited<ReturnType<typeof fixture>>) {
  return f.t.run((ctx) => ctx.db.get(f.receiptId));
}
async function context(f: Awaited<ReturnType<typeof fixture>>) {
  return f.t.run(async (ctx) => {
    const receipt = await ctx.db.get(f.receiptId);
    if (!receipt) throw new Error("Missing receipt");
    return humanReviewContext(ctx, receipt);
  });
}

test("creates a visible alert before AI/classification and hands off after classification, without duplicates", async () => {
  const f = await fixture("sav", false);
  expect(f.initial?.humanReview).toMatchObject({ status: "open", reason: "auto_reply_disabled" });
  expect(f.initial?.humanReview?.job).toBeUndefined();
  expect(
    await f.shop.client.query(api.humanReviews.overview, {
      shopId: f.shop.shopId,
      asOf: Date.now(),
    }),
  ).toMatchObject({ open: 1, inProgress: 0 });
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId: f.receiptId,
    token: f.initial?.classificationJob?.token ?? "",
    classification,
  });
  const token = (await current(f))?.humanReview?.job?.token;
  expect(token).toBeTruthy();
  await f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId });
  expect((await current(f))?.humanReview?.job?.token).toBe(token);
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: token ?? "",
  });
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: token ?? "",
  });
  expect(model).toHaveBeenCalledTimes(1);
  expect((await current(f))?.humanReview).toMatchObject({ status: "open", proposal });
  expect(await f.t.run((ctx) => ctx.db.query("supportMessages").take(10))).toHaveLength(1);
});

test("a tracking draft that quotes a parcel number also includes the verified storefront link", async () => {
  const f = await fixture();
  const order = await seedOrder(f);
  await f.t.run((ctx) => ctx.db.patch(order.connectionId, { domain: "8vvazz-uj.myshopify.com" }));
  model.mockResolvedValueOnce({
    ...proposal,
    version: REVIEW_VERSION,
    draftReply: "Votre colis {{TRACKING_1}} est en transit.",
  });
  const input = await context(f);
  expect(JSON.parse(input.prompt).cachedOrder.shipments[0].trackingUrlPlaceholder).toBe(
    "{{TRACKING_URL_1}}",
  );
  expect(input.prompt).not.toContain("SYNTHETIC-NEVER-REGISTER");
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview?.proposal?.draftReply).toBe(
    "Votre colis SYNTHETIC-NEVER-REGISTER est en transit.\n\nhttps://la-combi-bebe.fr/pages/suivi-colis?nums=SYNTHETIC-NEVER-REGISTER",
  );
});

test("a contact form tracking number identifies the order and adds the common delays and direct link", async () => {
  const f = await fixture(
    "sav",
    true,
    "Corps :\nBonjour, je suis surprise du délai. Voici mon numéro de suivi : YT1234567890\nPouvez-vous me donner une date de livraison ?",
  );
  const order = await seedOrder(f);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(order.connectionId, { domain: "8vvazz-uj.myshopify.com" });
    await ctx.db.patch(order.shipmentId, { number: "YT1234567890" });
    const savedOrder = await ctx.db.get(order.orderId);
    if (!savedOrder) throw new Error("Missing order");
    const { _id, _creationTime, ...fields } = savedOrder;
    await ctx.db.insert("shopifyOrders", {
      ...fields,
      gid: "gid://shopify/Order/2",
      name: "#OTHER",
    });
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error("Missing message");
    await ctx.db.patch(message._id, {
      subject: "Nouveau message de client",
      from: { address: "mailer@shopify.com" },
      replyTo: [{ address: "client@example.com" }],
    });
  });
  const input = JSON.parse((await context(f)).prompt);
  expect(input).toMatchObject({
    cachedOrder: { name: "#SYNTHETIC1001" },
    delivery: {
      timeframe: { preparationAndDispatch: "1–3", transit: "7–12", total: "8–15" },
      reportedNumber: "YT1234567890",
      deadlineExceeded: null,
    },
  });
  expect(
    await f.shop.client.query(api.orderContext.forEmail, { receiptId: f.receiptId }),
  ).toMatchObject({ matchedBy: "tracking", identityMatches: true });

  model.mockResolvedValueOnce({
    ...proposal,
    procedureId: "order_tracking",
    recommendation: { action: "reply", stepId: "update" },
    draftReply:
      "Je comprends votre attente. Je n’ai pas encore de date précise à vous communiquer.",
  });
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview?.proposal?.draftReply).toBe(
    "Je comprends votre attente. Je n’ai pas encore de date précise à vous communiquer.\n\n" +
      "Le délai annoncé est de 8–15 jours ouvrés au total : 1–3 pour la préparation et l’expédition, puis 7–12 pour la livraison.\n\n" +
      "https://la-combi-bebe.fr/pages/suivi-colis?nums=YT1234567890",
  );
});

test("a reported tracking number preserves the storefront link without exposing a different customer's order", async () => {
  const f = await fixture(
    "sav",
    true,
    "¿Cuándo llegará mi pedido? Mi número de seguimiento es: YT1234567890",
    "es",
  );
  const order = await seedOrder(f, "different@example.com");
  await f.t.run(async (ctx) => {
    await ctx.db.patch(order.connectionId, { domain: "1k6cdz-v0.myshopify.com" });
    await ctx.db.patch(order.shipmentId, { number: "YT1234567890" });
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error("Missing message");
    await ctx.db.patch(message._id, {
      subject: "Fecha de entrega",
    });
  });
  expect(JSON.parse((await context(f)).prompt)).toMatchObject({
    cachedOrder: null,
    warnings: ["missing_order"],
  });
  model.mockResolvedValueOnce({
    ...proposal,
    customerLocale: "es",
    procedureId: "order_tracking",
    recommendation: { action: "reply", stepId: "update" },
    draftReply: "Entiendo su preocupación.\n\n{{DELIVERY_TIMEFRAME}}\n\n{{DELIVERY_LINKS}}",
  });
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview?.proposal?.draftReply).toBe(
    "Entiendo su preocupación.\n\n" +
      "El plazo de entrega anunciado es de 8–15 días laborables en total: 1–3 para preparar y enviar el pedido y, después, 7–12 para la entrega.\n\n" +
      "https://mundo-joyero.com/pages/seguimiento-de-pedidos?nums=YT1234567890",
  );
});

test("a confirmed unshipped order gets the delivery window and the dispatch email without a private link", async () => {
  const f = await fixture(
    "sav",
    true,
    "Avez-vous bien reçu ma commande ? Quand sera-t-elle livrée ?",
  );
  const order = await seedOrder(f);
  const privateLink = "https://fixture.example/123/orders/synthetic/authenticate?key=fixture";
  await f.t.run(async (ctx) => {
    await ctx.db.patch(order.connectionId, { domain: "8vvazz-uj.myshopify.com" });
    await ctx.db.patch(order.orderId, {
      fulfillmentStatus: "UNFULFILLED",
      customerStatusUrl: privateLink,
    });
    await ctx.db.delete(order.shipmentId);
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error("Missing message");
    await ctx.db.patch(message._id, {
      text: `${message.text}\n> Ancienne confirmation : ${privateLink}`,
    });
  });
  const { prompt } = await context(f);
  expect(prompt).not.toContain(privateLink);
  expect(JSON.parse(prompt).delivery).toMatchObject({ preparing: true, linksPlaceholder: null });
  model.mockResolvedValueOnce({
    ...proposal,
    procedureId: "order_tracking",
    recommendation: { action: "reply", stepId: "preparing" },
    draftReply: `Je ne peux pas confirmer de date de livraison. Consultez ${privateLink}.`,
  });
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview?.proposal?.draftReply).toBe(
    "Bonjour,\n\nVotre commande #SYNTHETIC1001 a bien été reçue et est en préparation.\n\n" +
      "Le délai annoncé est de 8–15 jours ouvrés au total : 1–3 pour la préparation et l’expédition, puis 7–12 pour la livraison.\n\n" +
      "Dès que votre commande sera expédiée, vous recevrez un e-mail avec votre numéro de suivi.",
  );
});

test("human support suppresses a draft without customer language and ignores the shop locale", async () => {
  const f = await fixture("sav", true, "Where is my order?", "es-MX");
  const input = await context(f);
  expect(JSON.parse(input.prompt)).toMatchObject({ replyLocale: "es-MX" });

  model.mockResolvedValueOnce({ ...proposal, customerLocale: undefined });
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview?.proposal).toMatchObject({ draftReply: "" });
});

test("the enable flag never grants a reply without an authorized rule", () => {
  expect(replyBlockReason(false, classification)).toBe("auto_reply_disabled");
  expect(replyBlockReason(true, { ...classification, priority: "normal" })).toBe(
    "no_authorized_rule",
  );
  expect(replyBlockReason(true, { ...classification, needsReview: true })).toBe(
    "classification_review",
  );
  expect(replyBlockReason(true, classification)).toBe("sensitive_request");
});

test("manual status and edited draft win an in-flight generation and actor is recorded server-side", async () => {
  const f = await fixture();
  const args = { receiptId: f.receiptId, token: f.token };
  const input = await f.t.mutation(internal.humanReviews.claim, args);
  if (!input) throw new Error("Missing input");
  expect(await f.t.mutation(internal.humanReviews.claim, args)).toBeNull();
  await f.shop.client.mutation(api.humanReviews.saveDraft, {
    receiptId: f.receiptId,
    draft: "Notre brouillon validé par un humain.",
  });
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId: f.receiptId,
    status: "resolved",
  });
  await f.t.mutation(internal.humanReviews.complete, {
    ...args,
    contextKey: input.contextKey,
    proposal,
  });
  expect((await current(f))?.humanReview).toMatchObject({
    status: "resolved",
    editedDraft: "Notre brouillon validé par un humain.",
    draftUpdatedBy: f.shop.profileId,
    updatedBy: f.shop.profileId,
    proposal,
  });
  expect(
    await f.shop.client.query(api.humanReviews.overview, {
      shopId: f.shop.shopId,
      asOf: Date.now(),
    }),
  ).toMatchObject({ open: 0 });
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId: f.receiptId,
    status: "open",
  });
  expect(
    await f.shop.client.query(api.humanReviews.overview, {
      shopId: f.shop.shopId,
      asOf: Date.now(),
    }),
  ).toMatchObject({ open: 1 });
});

test("provider failure, missing key and empty content retain the alert with no invented reply", async () => {
  const f = await fixture();
  model.mockRejectedValueOnce(new Error("provider failed"));
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await current(f))?.humanReview).toMatchObject({
    status: "open",
    proposal: { source: "fallback", draftReply: "" },
  });
  vi.stubEnv("OPENAI_API_KEY", "");
  const noKey = await fixture();
  await noKey.t.action(internal.humanReviewProcessing.process, {
    receiptId: noKey.receiptId,
    token: noKey.token,
  });
  expect((await current(noKey))?.humanReview?.proposal?.source).toBe("fallback");
  vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
  const empty = await fixture("sav", true, "");
  await empty.t.action(internal.humanReviewProcessing.process, {
    receiptId: empty.receiptId,
    token: empty.token,
  });
  expect((await current(empty))?.humanReview?.proposal?.summary).toContain("pièces jointes");
  expect(model).toHaveBeenCalledTimes(1);
});

test("expired jobs can be relaunched and stale completions cannot replace a newer request", async () => {
  const f = await fixture();
  vi.setSystemTime(Date.now() + 120001);
  await f.t.mutation(internal.humanReviews.expireJob, { receiptId: f.receiptId, token: f.token });
  expect((await current(f))?.humanReview).toMatchObject({
    status: "open",
    proposal: { source: "fallback" },
  });
  await f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId });
  const next = (await current(f))?.humanReview?.job?.token;
  expect(next).not.toBe(f.token);
  await f.t.mutation(internal.humanReviews.complete, {
    receiptId: f.receiptId,
    token: f.token,
    contextKey: "stale",
    proposal,
  });
  expect((await current(f))?.humanReview?.job?.token).toBe(next);
});

test("non-SAV emails have no alert; manual SAV correction creates it and moving out cancels results", async () => {
  const f = await fixture("review");
  expect((await current(f))?.humanReview).toBeUndefined();
  await expect(
    f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("NotSupportEmail");
  await f.shop.client.mutation(api.emailTriage.reclassify, {
    receiptId: f.receiptId,
    bucket: "sav",
  });
  expect((await current(f))?.humanReview?.status).toBe("open");
  const classJob = (await current(f))?.classificationJob;
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId: f.receiptId,
    token: classJob?.token ?? "",
    classification,
  });
  const token = (await current(f))?.humanReview?.job?.token ?? "";
  await f.shop.client.mutation(api.emailTriage.reclassify, {
    receiptId: f.receiptId,
    bucket: "other",
  });
  await f.t.mutation(internal.humanReviews.complete, {
    receiptId: f.receiptId,
    token,
    contextKey: "stale",
    proposal,
  });
  expect((await current(f))?.humanReview).toBeUndefined();
  expect(await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId })).toBeNull();
});

test("cache-only context reuses the selected matching order, excludes private address/SKU/tracking and never queues tracking", async () => {
  const f = await fixture();
  const ids = await seedOrder(f);
  const before = await f.t.run((ctx) => ctx.db.get(ids.shipmentId));
  const input = await context(f);
  expect(input.warnings).not.toContain("missing_order");
  expect(input.prompt).toContain("#SYNTHETIC1001");
  expect(input.prompt).toContain("Parcel in transit");
  for (const privateValue of [
    "PRIVATE-ZIP",
    "PRIVATE-SKU",
    "Private City",
    "SYNTHETIC-NEVER-REGISTER",
    "never-decrypted",
    "Private warehouse",
  ])
    expect(input.prompt).not.toContain(privateValue);
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect(model).toHaveBeenCalledTimes(1);
  expect(await f.t.run((ctx) => ctx.db.get(ids.shipmentId))).toEqual(before);
});

test("ambiguous or mismatched identities never expose another order to the model", async () => {
  const f = await fixture();
  const ids = await seedOrder(f, "different@example.com");
  expect((await context(f)).warnings).toContain("identity_mismatch");
  expect(JSON.parse((await context(f)).prompt).cachedOrder).toBeNull();
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  const draft = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  expect(draft?.suggestedDraft).toContain("confirmer l’adresse email");
  expect(draft?.suggestedDraft).not.toContain("different@example.com");
  await f.shop.client.mutation(api.orderContext.link, {
    receiptId: f.receiptId,
    orderId: ids.orderId,
  });
  const input = await context(f);
  expect(input.warnings).toContain("identity_mismatch");
  expect(JSON.parse(input.prompt).cachedOrder).toBeNull();
  expect(input.prompt).not.toContain("Test shirt");
});

test("changed cached order during generation discards its result; subsequent context changes mark a proposal stale", async () => {
  const f = await fixture();
  const ids = await seedOrder(f);
  const args = { receiptId: f.receiptId, token: f.token };
  const input = await f.t.mutation(internal.humanReviews.claim, args);
  if (!input) throw new Error("Missing input");
  await f.t.run((ctx) =>
    ctx.db.patch(ids.orderId, { sourceUpdatedAt: Date.now() + 1, total: "30.00" }),
  );
  await f.t.mutation(internal.humanReviews.complete, {
    ...args,
    contextKey: input.contextKey,
    proposal,
  });
  expect((await current(f))?.humanReview?.proposal?.source).toBe("fallback");
  expect((await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId }))?.stale).toBe(
    true,
  );
  await f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId });
  const token = (await current(f))?.humanReview?.job?.token ?? "";
  await f.t.action(internal.humanReviewProcessing.process, { receiptId: f.receiptId, token });
  expect((await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId }))?.stale).toBe(
    false,
  );
  await f.shop.client.mutation(api.emailClassification.correct, {
    receiptId: f.receiptId,
    category: "refund",
    priority: "urgent",
  });
  expect((await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId }))?.stale).toBe(
    true,
  );
});

test("recommendations from the previous SAV policy must be refreshed before approval", async () => {
  const f = await fixture();
  const receiptId = f.receiptId;
  model.mockResolvedValueOnce({
    ...proposal,
    version: 2,
    procedureId: "stalled_parcel",
    recommendation: { action: "team", stepId: "refunded" },
  });
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  const review = (await current(f))?.humanReview;
  if (!review?.contextKey || !review.generatedAt) throw new Error("Missing proposal");
  const { reviewVersion: _reviewVersion, ...previousContext } = JSON.parse(review.contextKey);
  await f.t.run((ctx) =>
    ctx.db.patch(receiptId, {
      humanReview: { ...review, contextKey: JSON.stringify(previousContext) },
    }),
  );

  const workflow = await f.shop.client.query(api.savPlaybook.forTicket, { receiptId });
  expect(workflow?.suggestedStepId).toBeNull();
  expect(await f.shop.client.query(api.humanReviews.get, { receiptId })).toMatchObject({
    stale: true,
    draftLanguageMatches: false,
  });
  await expect(
    f.shop.client.mutation(api.savPlaybook.setStep, {
      receiptId,
      procedureId: "stalled_parcel",
      stepId: "refunded",
      confirmed: true,
      expectedRevision: 0,
      expectedProposalAt: review.generatedAt,
    }),
  ).rejects.toThrow("SavProposalChanged");

  await f.shop.client.mutation(api.humanReviews.refreshIfNeeded, { receiptId });
  expect((await current(f))?.humanReview?.job).toBeDefined();
});

test("stale tracking, omitted attachments, long content and missing order are explicit warnings", async () => {
  const f = await fixture("sav", true, "a".repeat(8000));
  const ids = await seedOrder(f);
  await f.t.run(async (ctx) => {
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (message) await ctx.db.patch(message._id, { attachmentCount: 1 });
    await ctx.db.patch(ids.shipmentId, { syncedAt: Date.now() - 13 * 3600000 });
  });
  const input = await context(f);
  expect(input.warnings).toEqual(
    expect.arrayContaining(["truncated_input", "attachments_not_read", "stale_tracking"]),
  );
  expect(JSON.parse(input.prompt).email.body).toHaveLength(6000);
});

test("read/write operations enforce auth, tenant isolation and roles", async () => {
  const f = await fixture(),
    outsider = await workspace(f.t, "outsider");
  for (const client of [f.t, outsider.client]) {
    await expect(client.query(api.humanReviews.get, { receiptId: f.receiptId })).rejects.toThrow();
    await expect(
      client.query(api.humanReviews.overview, { shopId: f.shop.shopId, asOf: Date.now() }),
    ).rejects.toThrow();
    await expect(
      client.query(api.humanReviews.list, {
        shopId: f.shop.shopId,
        status: "open",
        asOf: Date.now(),
        paginationOpts: { cursor: null, numItems: 20 },
      }),
    ).rejects.toThrow();
    await expect(
      client.mutation(api.humanReviews.request, { receiptId: f.receiptId }),
    ).rejects.toThrow();
    await expect(
      client.mutation(api.humanReviews.setStatus, { receiptId: f.receiptId, status: "resolved" }),
    ).rejects.toThrow();
    await expect(
      client.mutation(api.humanReviews.saveDraft, { receiptId: f.receiptId, draft: "x" }),
    ).rejects.toThrow();
  }
  const membership = await f.t.run((ctx) =>
    ctx.db
      .query("memberships")
      .withIndex("by_organizationId", (q) => q.eq("organizationId", f.shop.organizationId))
      .first(),
  );
  if (!membership) throw new Error("Missing membership");
  await f.t.run((ctx) => ctx.db.patch(membership._id, { role: "viewer" }));
  expect(
    (await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId }))?.canManage,
  ).toBe(false);
  await expect(
    f.shop.client.mutation(api.humanReviews.saveDraft, { receiptId: f.receiptId, draft: "x" }),
  ).rejects.toThrow("Forbidden");
  await expect(
    f.shop.client.mutation(api.humanReviews.setStatus, {
      receiptId: f.receiptId,
      status: "resolved",
    }),
  ).rejects.toThrow("Forbidden");
  await expect(
    f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("Forbidden");
  await f.t.run((ctx) => ctx.db.patch(membership._id, { role: "agent" }));
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId: f.receiptId,
    status: "waiting_customer",
  });
  expect((await current(f))?.humanReview?.updatedBy).toBe(f.shop.profileId);
  await expect(
    f.shop.client.mutation(api.humanReviews.saveDraft, {
      receiptId: f.receiptId,
      draft: "x".repeat(6001),
    }),
  ).rejects.toThrow("DraftTooLong");
});

test("pagination filters status before page limits; counters are capped and expired receipts cannot be edited or read", async () => {
  const f = await fixture();
  await f.t.run(async (ctx) => {
    const receipt = await ctx.db.get(f.receiptId);
    if (!receipt) throw new Error();
    const { _id, _creationTime, ...fields } = receipt;
    for (let i = 0; i < 55; i++)
      await ctx.db.insert("emailReceipts", { ...fields, key: `count-${i}` });
  });
  expect(
    await f.shop.client.query(api.humanReviews.overview, {
      shopId: f.shop.shopId,
      asOf: Date.now(),
    }),
  ).toMatchObject({ open: 50, openMore: true });
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId: f.receiptId,
    status: "waiting_customer",
  });
  const page = await f.shop.client.query(api.humanReviews.list, {
    shopId: f.shop.shopId,
    status: "waiting_customer",
    asOf: Date.now(),
    paginationOpts: { cursor: null, numItems: 1 },
  });
  expect(page.page.map((r) => r.receiptId)).toEqual([f.receiptId]);
  await f.t.run((ctx) => ctx.db.patch(f.receiptId, { expiresAt: Date.now() - 1 }));
  expect(await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId })).toBeNull();
  await expect(
    f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("EmailUnavailable");
  await f.t.mutation(internal.emailRetention.expireReceipt, { receiptId: f.receiptId });
  expect(await current(f)).toBeNull();
});

test("migrates existing SAV tickets and their saved post-reply status without losing drafts", async () => {
  const f = await fixture();
  const original = (await current(f))?.humanReview;
  if (!original) throw new Error("Missing review");
  await f.t.run((ctx) =>
    ctx.db.patch(f.receiptId, {
      ticketVisible: true,
      humanReview: {
        ...original,
        status: "in_progress",
        editedDraft: "Brouillon sauvegardé.",
        proposal: {
          ...proposal,
          recommendation: { action: "reply", afterReply: "in_progress" },
        },
      },
    }),
  );
  const migrate = () =>
    f.t.mutation(internal.savTickets.migrateInProgress, { table: "emailReceipts", cursor: null });
  await expect(migrate()).resolves.toEqual({ nextCursor: null, changed: 1, ticketsMoved: 1 });
  expect((await current(f))?.humanReview).toMatchObject({
    ...original,
    status: "open",
    requiresTeamAction: true,
    editedDraft: "Brouillon sauvegardé.",
    proposal: { recommendation: { afterReply: "open" } },
  });
  const inbox = await f.shop.client.query(api.emailTriage.list, {
    shopId: f.shop.shopId,
    bucket: "sav",
    ticketsOnly: true,
    ticketStatus: "open",
    asOf: Date.now(),
    paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(inbox.page.map(({ id }) => id)).toEqual([f.receiptId]);
  await expect(migrate()).resolves.toEqual({ nextCursor: null, changed: 0, ticketsMoved: 0 });
});

test("reply context is bounded to the same sender and shop", async () => {
  const f = await fixture();
  await f.t.run(async (ctx) => {
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error();
    const { _id, _creationTime, ...fields } = message;
    await ctx.db.insert("supportMessages", {
      ...fields,
      receiptId: undefined,
      messageId: "<earlier@example.com>",
      text: "Earlier relevant context",
    });
    await ctx.db.insert("supportMessages", {
      ...fields,
      receiptId: undefined,
      messageId: "<outsider@example.com>",
      from: { address: "other@example.com" },
      text: "Other person's private email",
    });
    await ctx.db.patch(message._id, {
      inReplyTo: "<outsider@example.com>",
      references: ["<earlier@example.com>"],
    });
  });
  const input = await context(f);
  expect(input.prompt).toContain("Earlier relevant context");
  expect(input.prompt).not.toContain("Other person's private email");
});

test("low confidence clears the proposed reply, and malformed output falls back", () => {
  expect(
    normalizeProposal(
      {
        summary: "Résumé",
        solution: "À vérifier",
        draftReply: "Promesse dangereuse",
        missingInformation: [],
        confidence: 0.5,
      },
      [],
    ),
  ).toMatchObject({ draftReply: "", warnings: ["uncertain_output"] });
  expect(
    normalizeProposal(
      { summary: "", solution: "x", draftReply: "x", missingInformation: [], confidence: 1 },
      [],
    ),
  ).toEqual(reviewFallback());
});

test("a cache refresh with unchanged facts does not make the proposal stale", async () => {
  const f = await fixture();
  const ids = await seedOrder(f);
  await f.t.action(internal.humanReviewProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  await f.t.run(async (ctx) => {
    await ctx.db.patch(ids.orderId, { syncedAt: Date.now() + 1000 });
    await ctx.db.patch(ids.shipmentId, { syncedAt: Date.now() + 1000 });
  });
  expect((await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId }))?.stale).toBe(
    false,
  );
});

test("shop policy and human confirmation drive the selected ticket step", async () => {
  const f = await fixture();
  const other = await workspace(f.t, "other");
  await expect(
    other.client.query(api.savPlaybook.settings, { shopId: f.shop.shopId }),
  ).rejects.toThrow();
  await f.shop.client.mutation(api.savPlaybook.saveProfile, {
    shopId: f.shop.shopId,
    profile: { ...defaultSavProfile, stalledDays: 10 },
  });
  const settings = await f.shop.client.query(api.savPlaybook.settings, { shopId: f.shop.shopId });
  const procedure = settings.procedures.find((item) => item.id === "stalled_parcel");
  if (!procedure) throw new Error("Missing procedure");
  await f.shop.client.mutation(api.savPlaybook.saveProcedure, {
    shopId: f.shop.shopId,
    procedure: {
      id: procedure.id,
      enabled: true,
      steps: procedure.steps.map(({ id, instructions, template }) => ({
        id,
        instructions,
        template: id === "refunded" ? "Exemple personnalisé" : template,
      })),
    },
  });
  const args = {
    receiptId: f.receiptId,
    procedureId: "stalled_parcel",
    stepId: "refunded",
    expectedRevision: 0,
  };
  await expect(
    f.shop.client.mutation(api.savPlaybook.setStep, { ...args, confirmed: false }),
  ).rejects.toThrow("SavStepUnavailable");
  await f.shop.client.mutation(api.savPlaybook.setStep, { ...args, confirmed: true });
  await expect(
    f.shop.client.mutation(api.savPlaybook.setStep, { ...args, confirmed: true }),
  ).rejects.toThrow("SavStepChanged");
  expect(JSON.parse((await context(f)).prompt).playbook).toMatchObject({
    profile: { stalledDays: 10 },
    selectedStep: {
      template: "Exemple personnalisé",
      verifiedAction: "J’ai vérifié la rupture de stock et le remboursement.",
    },
  });
  expect((await current(f))?.humanReview?.job?.token).not.toBe(f.token);
});

test("ticket activity distinguishes separate human accounts from AI and protects the workspace", async () => {
  const f = await fixture();
  const colleague = await workspace(f.t, "nico");
  const outsider = await workspace(f.t, "outsider");
  await f.t.run(async (ctx) => {
    await ctx.db.patch(f.shop.profileId, { name: "Clément" });
    await ctx.db.patch(colleague.profileId, { name: "Nico" });
    await ctx.db.insert("memberships", {
      organizationId: f.shop.organizationId,
      profileId: colleague.profileId,
      role: "agent",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  const receiptId = f.receiptId;
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  vi.advanceTimersByTime(1);
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId,
    status: "waiting_customer",
  });
  vi.advanceTimersByTime(1);
  await colleague.client.mutation(api.humanReviews.saveDraft, {
    receiptId,
    draft: "Réponse préparée.",
  });
  vi.advanceTimersByTime(1);
  await colleague.client.mutation(api.humanReviews.setStatus, { receiptId, status: "resolved" });
  const events = await f.shop.client.query(api.ticketActivity.list, { receiptId });
  expect(
    events.filter((event) =>
      ["draft_generated", "status_changed", "draft_edited"].includes(event.action),
    ),
  ).toMatchObject([
    { action: "status_changed", actor: { type: "human", name: "Nico" }, detail: "Traité" },
    { action: "draft_edited", actor: { type: "human", name: "Nico" } },
    {
      action: "status_changed",
      actor: { type: "human", name: "Clément" },
      detail: "En attente du client",
    },
    { action: "draft_generated", actor: { type: "ai" } },
  ]);
  await expect(outsider.client.query(api.ticketActivity.list, { receiptId })).rejects.toThrow(
    "Forbidden",
  );
});

test("suggests the relevant step and reuses its draft after an agent validates it", async () => {
  const f = await fixture();
  model.mockResolvedValueOnce({
    ...proposal,
    version: 2,
    procedureId: "returned_to_sender",
    recommendation: { action: "reply", stepId: "address", afterReply: "waiting_customer" },
    draftReply: "Pouvez-vous confirmer votre adresse de livraison ?",
  });
  const receiptId = f.receiptId;
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  const view = await f.shop.client.query(api.savPlaybook.forTicket, { receiptId });
  expect(view).toMatchObject({
    workflow: null,
    suggestedId: "returned_to_sender",
    suggestedStepId: "address",
  });
  expect(
    (await f.shop.client.query(api.humanReviews.get, { receiptId }))?.suggestedStepPending,
  ).toBe(true);
  await f.shop.client.mutation(api.savPlaybook.setStep, {
    receiptId,
    procedureId: "returned_to_sender",
    stepId: "address",
    confirmed: false,
    expectedRevision: 0,
    expectedProposalAt: view?.suggestedAt ?? undefined,
  });
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId });
  expect(review).toMatchObject({
    stale: false,
    suggestedStepPending: false,
    review: { proposal: { draftReply: "Pouvez-vous confirmer votre adresse de livraison ?" } },
  });
  expect(review?.review?.job).toBeUndefined();
  expect(await f.t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
});

test("suggests a refund confirmation step while withholding its draft until the team confirms", async () => {
  const f = await fixture();
  const receiptId = f.receiptId;
  model.mockResolvedValueOnce({
    ...proposal,
    version: 2,
    procedureId: "stalled_parcel",
    recommendation: { action: "reply", stepId: "refunded", afterReply: "resolved" },
    draftReply: "Nous avons remboursé votre commande.",
  });
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  const view = await f.shop.client.query(api.savPlaybook.forTicket, { receiptId });
  expect(view?.suggestedStepId).toBe("refunded");
  expect((await current(f))?.humanReview?.proposal?.draftReply).toBe("");
  const input = {
    receiptId,
    procedureId: "stalled_parcel",
    stepId: "refunded",
    expectedRevision: 0,
    expectedProposalAt: view?.suggestedAt ?? undefined,
  };
  await expect(
    f.shop.client.mutation(api.savPlaybook.setStep, { ...input, confirmed: false }),
  ).rejects.toThrow("SavStepUnavailable");
  await f.shop.client.mutation(api.savPlaybook.setStep, { ...input, confirmed: true });
  const contextInput = JSON.parse((await context(f)).prompt);
  expect(contextInput.playbook.selectedStep.verifiedAction).toContain("remboursement");
  expect((await current(f))?.humanReview?.job).toBeDefined();
});

test("a recommendation cannot automatically put a ticket in waiting status without an outgoing message", async () => {
  const f = await fixture();
  const receiptId = f.receiptId;
  model.mockResolvedValueOnce({
    ...proposal,
    version: 2,
    recommendation: { action: "wait_customer" },
  });
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  const review = (await current(f))?.humanReview;
  expect(review).toMatchObject({
    status: "open",
    proposal: { draftReply: "", recommendation: { action: "wait_customer" } },
  });
  const args = {
    receiptId,
    status: "waiting_customer" as const,
    expectedProposalAt: review?.generatedAt,
  };
  await expect(
    f.shop.client.mutation(api.humanReviews.setStatus, { ...args, expectedProposalAt: -1 }),
  ).rejects.toThrow("SavProposalChanged");
  await f.shop.client.mutation(api.humanReviews.setStatus, args);
  expect((await current(f))?.humanReview?.status).toBe("waiting_customer");
});

test.each([
  "wait_customer",
  "resolve",
] as const)("keeps a ticket open when AI recommends %s after an earlier reply", async (action) => {
  const f = await fixture();
  const receiptId = f.receiptId;
  const conversationId = await f.t.run(async (ctx) => {
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (!message?.conversationId) throw new Error("Missing test conversation");
    const { _id, _creationTime, ...fields } = message;
    await ctx.db.insert("supportMessages", {
      ...fields,
      receiptId: undefined,
      direction: "outbound",
      messageId: "<previous-outbound@fixture.example>",
      receivedAt: message.receivedAt - 1000,
      from: { address: "sav@fixture.example" },
      to: [message.from],
      text:
        action === "wait_customer"
          ? "Pouvez-vous envoyer une photo ?"
          : "Avez-vous reçu le colis ?",
    });
    return message.conversationId;
  });
  model.mockResolvedValueOnce({ ...proposal, recommendation: { action } });
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  expect((await current(f))?.humanReview?.status).toBe("open");
  expect((await f.t.run((ctx) => ctx.db.get(conversationId)))?.status).toBe("open");
  expect(await f.shop.client.query(api.ticketActivity.list, { receiptId })).not.toContainEqual(
    expect.objectContaining({ action: "status_changed", actor: { type: "ai" } }),
  );
  expect(await f.t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
});

test("one approval records a simple SAV step and waits for the customer only after sending", async () => {
  const f = await fixture();
  const receiptId = f.receiptId;
  const text = "Pouvez-vous confirmer votre adresse de livraison ?";
  await f.t.run((ctx) => ctx.db.patch(f.shop.shopId, { supportEmail: "sav@fixture.example" }));
  vi.stubEnv("VERIFIED_SHOP_SENDERS", JSON.stringify({ [f.shop.shopId]: "sav@fixture.example" }));
  vi.stubEnv("SES_REGION", "eu-west-1");
  vi.stubEnv("SES_SHOP_DOMAINS", JSON.stringify(["fixture.example"]));
  vi.stubEnv(
    "SES_SHOP_CREDENTIALS",
    JSON.stringify({ accessKeyId: "fixture-shop", secretAccessKey: "fixture-secret" }),
  );
  model.mockResolvedValueOnce({
    ...proposal,
    version: REVIEW_VERSION,
    procedureId: "returned_to_sender",
    recommendation: { action: "reply", stepId: "address", afterReply: "waiting_customer" },
    draftReply: text,
  });
  await f.t.action(internal.humanReviewProcessing.process, { receiptId, token: f.token });
  const reply = await f.shop.client.query(api.humanReviews.get, { receiptId });
  if (!reply?.sendTarget || !reply.review?.generatedAt) throw new Error("Missing approval target");
  expect(reply).toMatchObject({ suggestedStepPending: true, stepRequiresConfirmation: false });
  expect(await f.shop.client.query(api.humanReviews.hasDraftToApprove, { receiptId })).toBe(true);
  await f.t.run(async (ctx) => {
    const row = await ctx.db.get(receiptId);
    if (!row?.humanReview) throw new Error("Missing review");
    await ctx.db.patch(receiptId, { humanReview: { ...row.humanReview, contextKey: "stale" } });
  });
  expect(await f.shop.client.query(api.humanReviews.hasDraftToApprove, { receiptId })).toBe(false);
  await f.t.run(async (ctx) => {
    if (!reply.review) throw new Error("Missing review");
    await ctx.db.patch(receiptId, { humanReview: reply.review });
  });
  const args = {
    receiptId,
    ...reply.sendTarget,
    text,
    expectedReply: { generatedAt: reply.review.generatedAt },
  };
  await expect(
    f.shop.client.mutation(api.automaticReplies.approveManual, {
      ...args,
      expectedReply: { generatedAt: -1 },
    }),
  ).rejects.toThrow("SavProposalChanged");
  await f.shop.client.mutation(api.automaticReplies.approveManual, args);
  const queued = await f.t.run((ctx) => ctx.db.query("automaticReplies").first());
  if (!queued) throw new Error("Missing queued reply");
  expect(queued).toMatchObject({
    status: "ready",
    approvedBy: f.shop.profileId,
    generatedDraft: true,
    workflowRevision: 1,
    ticketStatusAfterReply: "waiting_customer",
  });
  expect((await f.t.run((ctx) => ctx.db.get(queued.conversationId)))?.savWorkflow).toMatchObject({
    procedureId: "returned_to_sender",
    stepId: "address",
    confirmed: false,
  });
  expect((await current(f))?.humanReview?.status).toBe("open");
  expect(await f.shop.client.query(api.humanReviews.hasDraftToApprove, { receiptId })).toBe(false);
  const claimed = await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id });
  if (!claimed) throw new Error("Missing accepted claim");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: queued._id,
    token: claimed.token,
    providerId: "synthetic-provider",
  });
  expect((await current(f))?.humanReview?.status).toBe("waiting_customer");
});
