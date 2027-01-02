/// <reference types="vite/client" />
import betterAuthTest from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import { routeSupportReply } from "./automaticReplies";
import { getOrCreateConversationId } from "./inboundEmails";
import {
  AUTO_REPLY_WINDOW,
  type ReplyPlan,
  renderAutomaticReply,
  suppressAutoResponse,
} from "./lib/automaticReplyPolicy";
import { orderReferences } from "./lib/commerceModel";
import type { Classification } from "./lib/emailClassificationPolicy";
import { deliverEmail } from "./lib/emailTransport";
import { dispatchChaser } from "./lib/relatedRequest";
import { flowFingerprint } from "./lib/savIncidents";
import { AUTO_REPLY_DELAY, PROCESS_VERSION, type ProcessRule } from "./lib/savProcess";
import schema from "./schema";

// Synthetic rules exist only in this test file. Production has no fallback.
vi.mock("./lib/savProcess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/savProcess")>()),
  approvedRules: [
    ...(await importOriginal<typeof import("./lib/savProcess")>()).approvedRules,
    {
      id: "test-basic",
      category: "order_status",
      condition: "fixture",
      render: (language, facts) =>
        facts.missingOrder && !facts.hasReference
          ? {
              en: "Hello",
              de: "Guten Tag",
              es: "Hola",
              fr: "Bonjour",
              it: "Buongiorno",
              pt: "Olá",
              nl: "Hallo",
            }[language]
          : null,
    },
    {
      id: "test-status",
      category: "order_status",
      condition: "fixture with parcel",
      render: (_language, facts) =>
        facts.orderName && facts.statuses[0] === "InTransit"
          ? ["En transit", ...facts.trackingUrls].join("\n")
          : null,
    },
  ] satisfies ProcessRule[],
}));

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const classification: Classification = {
  category: "order_status",
  needsReview: false,
  confidence: 0.99,
  reason: "Demande de suivi",
  source: "ai",
  model: "gpt-6-luna",
  version: 1,
};
const plan: ReplyPlan = { intent: "test-basic", requiresAction: false, confidence: 0.99 };
function enableSes() {
  vi.stubEnv("SES_REGION", "eu-west-1");
  vi.stubEnv("SES_SHOP_DOMAINS", JSON.stringify(["fixture.example"]));
  vi.stubEnv(
    "SES_SHOP_CREDENTIALS",
    JSON.stringify({ accessKeyId: "fixture-shop", secretAccessKey: "fixture-secret" }),
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENAI_API_KEY", "synthetic");
  enableSes();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("shop mail requires an approved domain and its own SES credentials", async () => {
  vi.stubEnv(
    "SES_AUTH_CREDENTIALS",
    JSON.stringify({ accessKeyId: "fixture-auth", secretAccessKey: "fixture-secret" }),
  );
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const payload = {
    from: "sav@fixture.example",
    to: ["recipient@example.com"],
    reply_to: "reply@handlefast.io",
    subject: "Test",
    text: "Test",
    headers: {},
  };
  const failed = { retryable: false, definite: true };
  await expect(deliverEmail({ ...payload, from: "sav@another.example" }, "other")).resolves.toEqual(
    failed,
  );
  vi.stubEnv("SES_SHOP_CREDENTIALS", undefined);
  await expect(deliverEmail(payload, "fixture")).resolves.toEqual(failed);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("SES signs with shop credentials and preserves the visible From and reply routing", async () => {
  const mock = vi.fn(async (_request: Request) => Response.json({ MessageId: "ses-id" }));
  vi.stubGlobal("fetch", mock);
  const replyTo = "reply@handlefast.io";
  const parent = "<parent@example.com>";
  await expect(
    deliverEmail(
      {
        from: "sav@fixture.example",
        to: ["customer@example.com"],
        reply_to: replyTo,
        subject: "Re: Où est mon colis ?",
        text: "Bonjour",
        headers: {
          "In-Reply-To": parent,
          References: [
            ...Array.from({ length: 10 }, (_, i) => `<${i}${"x".repeat(150)}@example.com>`),
            parent,
          ].join(" "),
          "Auto-Submitted": "auto-replied",
        },
      },
      "handlefast-auto/fixture",
    ),
  ).resolves.toEqual({ id: "ses-id" });
  const request = mock.mock.calls[0][0];
  expect(request.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
  expect(request.headers.get("authorization")).toContain("Credential=fixture-shop/");
  const body = (await request.json()) as {
    Content: { Simple: { Headers: { Name: string; Value: string }[] } };
  };
  expect(body).toMatchObject({
    FromEmailAddress: "sav@fixture.example",
    Destination: { ToAddresses: ["customer@example.com"] },
    ReplyToAddresses: [replyTo],
    EmailTags: [{ Name: "handlefast_delivery", Value: "handlefast-auto_fixture" }],
  });
  const headers = body.Content.Simple.Headers;
  expect(headers).toEqual(
    expect.arrayContaining([
      { Name: "In-Reply-To", Value: parent },
      { Name: "Auto-Submitted", Value: "auto-replied" },
      { Name: "References", Value: expect.stringMatching(/<parent@example\.com>$/) },
    ]),
  );
  expect(headers.find(({ Name }) => Name === "References")?.Value.length).toBeLessThanOrEqual(986);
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
  options: {
    enabled?: boolean;
    headers?: { name: string; value: string }[];
    replyTo?: string;
    old?: boolean;
    newlyReserved?: boolean;
    locale?: string | null;
    classification?: Classification;
    text?: string;
  } = {},
) {
  const t = createBackend(),
    shop = await workspace(t, "automatic");
  await t.run((ctx) => ctx.db.patch(shop.shopId, { supportEmail: "sav@fixture.example" }));
  vi.stubEnv("VERIFIED_SHOP_SENDERS", JSON.stringify({ [shop.shopId]: "sav@fixture.example" }));
  const route = await shop.client.query(api.inboundEmailRoutes.getForShop, { shopId: shop.shopId });
  if (!route) throw new Error("Missing route");
  if (options.enabled !== false)
    await shop.client.mutation(api.automaticReplySettings.save, {
      shopId: shop.shopId,
      enabled: true,
      version: PROCESS_VERSION,
    });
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
      primaryLocale: options.locale === null ? undefined : (options.locale ?? "fr"),
      generation: "g1",
      status: "active",
      nextSyncAt: now + 86400000,
      createdAt: now,
    }),
  );
  const receivedAt = options.old ? now - 1000 : now;
  const envelopeFrom = "client@example.com";
  const envelopeTo = route.address;
  const sha256 = `${"A".repeat(43)}=`;
  const rawSize = 100;
  const reserved = options.newlyReserved
    ? await t.mutation(internal.emailReceipts.reserve, {
        envelopeFrom,
        envelopeTo,
        sha256,
        rawSize,
      })
    : undefined;
  if (reserved?.status === "rejected") throw new Error("Fixture receipt rejected");
  const deliveryKey = reserved ? `${envelopeTo}:${sha256}` : "auto-fixture";
  const receiptId = await t.run(async (ctx) => {
    if (reserved) {
      await ctx.db.patch(reserved.receiptId, { status: "processing", attempts: 1 });
      return reserved.receiptId;
    }
    return ctx.db.insert("emailReceipts", {
      organizationId: shop.organizationId,
      shopId: shop.shopId,
      routeId: route._id,
      key: deliveryKey,
      envelopeFrom,
      envelopeTo,
      sha256,
      rawSize,
      receivedAt,
      expiresAt: now + 86400000,
      status: "processing",
      attempts: 1,
      nextAttemptAt: now,
      updatedAt: now,
    });
  });
  await t.mutation(internal.inboundEmails.ingestFromWorker, {
    provider: "cloudflare_email_routing",
    deliveryKey,
    envelopeFrom,
    envelopeTo,
    from: { address: "client@example.com" },
    to: [{ address: route.address }],
    cc: [],
    replyTo: options.replyTo ? [{ address: options.replyTo }] : [],
    subject: "Suivi de commande",
    text: options.text ?? "Bonjour, où en est ma commande ? Je ne retrouve plus sa référence.",
    snippet: "Demande de suivi",
    messageId: "<auto@example.com>",
    headers: options.headers ?? [],
    references: [],
    attachments: [],
    receivedAt,
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket: "sav", source: "ai", reason: "post_purchase", version: 1 },
  });
  const receipt = await t.run((ctx) => ctx.db.get(receiptId));
  if (!receipt?.classificationJob) throw new Error("Missing classification job");
  await t.mutation(internal.emailClassification.complete, {
    receiptId,
    token: receipt.classificationJob.token,
    classification: options.classification ?? classification,
  });
  return { t, shop, route, receiptId, connectionId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function row(f: Fixture) {
  return f.t.run((ctx) =>
    ctx.db
      .query("automaticReplies")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique(),
  );
}
async function requireRow(f: Fixture) {
  const r = await row(f);
  if (!r) throw new Error("Missing outbox");
  return r;
}
async function ready(f: Fixture, proposal: ReplyPlan = plan, advance = true) {
  const r = await requireRow(f),
    claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  if (!claim) throw new Error("Missing preparation claim");
  await f.t.mutation(internal.automaticReplies.prepared, {
    id: r._id,
    token: claim.token,
    contextKey: claim.contextKey,
    plan: proposal,
  });
  if (advance) {
    vi.setSystemTime(Date.now() + AUTO_REPLY_DELAY);
    const connection = await f.t.run((ctx) => ctx.db.query("gmailConnections").first());
    if (connection) await f.t.run((ctx) => ctx.db.patch(connection._id, { lastSync: Date.now() }));
  }
  return requireRow(f);
}
async function receipt(f: Fixture) {
  return f.t.run((ctx) => ctx.db.get(f.receiptId));
}

test("untouched shops never use a preset even with available rules", async () => {
  const f = await fixture({ enabled: false, newlyReserved: true });
  const settings = await f.shop.client.query(api.automaticReplySettings.get, {
    shopId: f.shop.shopId,
  });
  expect(settings).toMatchObject({ enabled: false, hasRules: true });
  expect(await receipt(f)).toMatchObject({
    autoReplyEligibility: { eligible: false, revision: 0 },
  });
  expect(await row(f)).toBeNull();
});

test("15 minutes run from receipt, including time spent preparing the reply", async () => {
  const f = await fixture();
  const receivedAt = Date.now();
  vi.setSystemTime(receivedAt + 4 * 60_000);
  const r = await ready(f, plan, false);
  const due = receivedAt + 15 * 60_000;
  expect(r.nextAttemptAt).toBe(due);
  expect(
    await f.shop.client.query(api.automaticReplies.forEmail, { receiptId: f.receiptId }),
  ).toMatchObject({ scheduledAt: due, canCancel: true });
  vi.setSystemTime(due - 1);
  await f.t.mutation(internal.automaticReplies.recover, {});
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  vi.setSystemTime(due);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).not.toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});

test("a human takeover during the delay cancels dispatch", async () => {
  const f = await fixture();
  const r = await ready(f, plan, false);
  await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  vi.setSystemTime(r.nextAttemptAt);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

test("outbox rows from the retired process cannot send", async () => {
  const f = await fixture();
  const r = await ready(f);
  await f.t.run((ctx) => ctx.db.patch(r._id, { processVersion: undefined }));
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

test("new enabled matching emails queue once, show automatic status and suppress human proposals", async () => {
  const f = await fixture(),
    r = await requireRow(f);
  expect(r.status).toBe("queued");
  expect((await receipt(f))?.humanReview).toBeUndefined();
  await f.t.run((ctx) => routeSupportReply(ctx, f.receiptId));
  expect((await requireRow(f))._id).toBe(r._id);
  expect(await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId })).toBeNull();
  await expect(
    f.shop.client.mutation(api.humanReviews.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("AutomaticReplyActive");
  const first = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  expect(first).not.toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id })).toBeNull();
});

test.each([
  { enabled: false },
  { old: true },
  { classification: { ...classification, needsReview: true } },
  { classification: { ...classification, confidence: 0.89 } },
  { classification: { ...classification, source: "manual" as const } },
  { classification: { ...classification, category: "refund" as const } },
  { replyTo: "another@example.com" },
  { text: "x".repeat(6001) },
])("rejects ineligible input %j", async (options) => {
  const f = await fixture(options);
  expect(await row(f)).toBeNull();
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

test("enabling rules never replies to historical emails", async () => {
  const f = await fixture({ enabled: false });
  await f.shop.client.mutation(api.automaticReplySettings.save, {
    shopId: f.shop.shopId,
    enabled: true,
    version: PROCESS_VERSION,
  });
  await f.t.run((ctx) => routeSupportReply(ctx, f.receiptId));
  expect(await row(f)).toBeNull();
});

test("loop suppression uses original headers even beyond the stored forty", async () => {
  const headers = [
    ...Array.from({ length: 45 }, (_, i) => ({ name: `X-Fixture-${i}`, value: "safe" })),
    { name: "Auto-Submitted", value: "auto-replied" },
  ];
  const f = await fixture({ headers });
  expect(await row(f)).toBeNull();
  expect((await receipt(f))?.automaticReplySuppressed).toBe(true);
  for (const header of [
    { name: "Precedence", value: "bulk" },
    { name: "List-ID", value: "list" },
    { name: "X-Auto-Response-Suppress", value: "All" },
    { name: "X-HandleFast-Auto-Reply", value: "1" },
  ])
    expect(suppressAutoResponse([header])).toBe(true);
  expect(suppressAutoResponse([{ name: "Auto-Submitted", value: "no" }])).toBe(false);
});

test("automation rejects unknown rules, low confidence and action requests", () => {
  const facts = {
    missingOrder: true,
    hasReference: false,
    statuses: [],
    trackingUrls: [],
    preparing: false,
  };
  for (const p of [
    { ...plan, intent: "retired" },
    { ...plan, requiresAction: true },
    { ...plan, requiresAction: undefined },
    { ...plan, confidence: NaN },
  ])
    expect(renderAutomaticReply(p, "fr", "order_status", facts, "Test")).toBeNull();
  expect(renderAutomaticReply(plan, "fr", "refund", facts, "Test")).toBeNull();
  expect(renderAutomaticReply(plan, "fr", "cancellation", facts, "Test")).toBeNull();
});

test("uncertain or action-required plans hand off without sending", async () => {
  for (const proposal of [
    { ...plan, intent: "handoff" as const },
    { ...plan, confidence: 0.9 },
    { ...plan, requiresAction: true },
    { ...plan, intent: "test-status" as const },
  ]) {
    const f = await fixture();
    const r = await ready(f, proposal);
    expect(r.status).toBe("cancelled");
    expect((await receipt(f))?.humanReview?.status).toBe("open");
  }
});

test.each([
  ["en-GB", "Hello"],
  ["de-AT", "Guten Tag"],
])("replies use %s, and a change invalidates an unsent reply", async (locale, greeting) => {
  const f = await fixture({ locale });
  const reply = await ready(f, { ...plan, language: "other" });
  expect(reply.payload?.text).toContain(greeting);
  expect(reply.payload?.text).not.toContain("Bonjour");
  await f.t.run((ctx) => ctx.db.patch(f.connectionId, { primaryLocale: "es" }));
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: reply._id })).toBeNull();
  expect(await row(f)).toMatchObject({ status: "cancelled" });
});

test.each([
  null,
  "ja",
])("hands off when the customer language %s is unusable for automatic copy", async (customerLocale) => {
  const f = await fixture({ locale: "fr" });
  expect(await ready(f, { ...plan, customerLocale })).toMatchObject({ status: "cancelled" });
  expect((await receipt(f))?.humanReview).toMatchObject({ status: "open" });
});

test("owner approval is required even for queued automatic replies in test mode", async () => {
  const f = await fixture();
  const queued = await ready(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id })).toBeNull();
  expect(await row(f)).toMatchObject({
    status: "cancelled",
    attempts: 0,
    reason: "approval_required",
  });
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  const target = review?.sendTarget;
  if (!target) throw new Error("Missing approved sending account");
  const args = { receiptId: f.receiptId, ...target, text: "Message approuvé" };
  await expect(
    f.shop.client.mutation(api.automaticReplies.approveManual, {
      ...args,
      to: "another@example.com",
    }),
  ).rejects.toThrow("ManualReplyUnavailable");
  await expect(
    f.shop.client.mutation(api.automaticReplies.approveManual, {
      ...args,
      text: "Consultez https://fixture.example/123/orders/synthetic/authenticate?key=fixture",
    }),
  ).rejects.toThrow("PrivateOrderLink");
  await f.shop.client.mutation(api.automaticReplies.approveManual, args);
  await expect(f.shop.client.mutation(api.automaticReplies.approveManual, args)).rejects.toThrow(
    "ReplyAlreadyQueued",
  );
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id });
  expect(claim?.payload).toMatchObject({
    from: target.from,
    to: [target.to],
    text: `${args.text}\n\nautomatic`,
  });
  expect(claim?.payload.from).toBe("sav@fixture.example");
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id })).toBeNull();
});

test("migrating a ticket to open does not release a queued automatic reply", async () => {
  const f = await fixture();
  const queued = await ready(f);
  const now = Date.now();
  await f.t.run((ctx) =>
    ctx.db.patch(f.receiptId, {
      humanReview: {
        status: "in_progress",
        reason: "no_authorized_rule",
        createdAt: now,
        updatedAt: now,
      },
    }),
  );
  await f.t.mutation(internal.savTickets.migrateInProgress, {
    table: "emailReceipts",
    cursor: null,
  });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id })).toBeNull();
  expect(await row(f)).toMatchObject({
    status: "cancelled",
    attempts: 0,
    reason: "human_takeover",
  });
});

test("a queued reply cannot send from an old HandleFast address or a revoked shop address", async () => {
  const f = await fixture();
  const queued = await ready(f);
  const payload = queued.payload;
  if (!payload) throw new Error("Missing queued payload");
  await f.t.run((ctx) =>
    ctx.db.patch(queued._id, { payload: { ...payload, from: f.route.address } }),
  );
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id })).toBeNull();
  expect(await row(f)).toMatchObject({ status: "cancelled", attempts: 0 });

  vi.stubEnv("VERIFIED_SHOP_SENDERS", "{}");
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  expect(review?.sendTarget).toBeNull();
});

test("adding a shop provisions a separate support identity in the same workspace", async () => {
  const f = await fixture();
  const shopId = await f.shop.client.mutation(api.shops.add, {
    organizationId: f.shop.organizationId,
    name: "Deuxième boutique",
  });
  const route = await f.shop.client.query(api.inboundEmailRoutes.getForShop, { shopId });
  expect(route?.address).toBeTruthy();
  expect(route?.address).not.toBe(f.route.address);
  expect((await f.shop.client.query(api.viewer.me)).shops.map((shop) => shop._id)).toContain(
    shopId,
  );
});

test("freezes recipient, thread headers, subject and response; dispatch is claimed only once", async () => {
  const f = await fixture(),
    r = await ready(f);
  expect(r.payload).toMatchObject({
    to: ["client@example.com"],
    reply_to: `hf_reply_${r.replyToken}@${f.route.domain}`,
    subject: "Re: Suivi de commande",
    headers: {
      "In-Reply-To": "<auto@example.com>",
      "Auto-Submitted": "auto-replied",
    },
  });
  expect(r.payload?.text).toContain("Bonjour");
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(claim).not.toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: claim?.token ?? "",
    providerId: "ses-test",
  });
  expect((await requireRow(f)).status).toBe("sent");
  expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
  expect((await receipt(f))?.ticketVisible).toBe(true);
  await expect(
    f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId }),
  ).rejects.toThrow("SendAlreadyStarted");
});

test.each([
  "disable",
  "rules",
  "manual",
  "route",
  "newer",
  "expire",
  "signature",
])("rechecks %s before provider dispatch", async (change) => {
  const f = await fixture(),
    r = await ready(f);
  if (change === "rules") await f.t.run((ctx) => ctx.db.patch(r._id, { revision: r.revision + 1 }));
  if (change === "disable")
    await f.shop.client.mutation(api.automaticReplySettings.save, {
      shopId: f.shop.shopId,
      enabled: false,
      version: PROCESS_VERSION,
    });
  if (change === "manual")
    await f.shop.client.mutation(api.emailClassification.correct, {
      receiptId: f.receiptId,
      category: "order_status",
    });
  if (change === "route") await f.t.run((ctx) => ctx.db.patch(f.route._id, { status: "disabled" }));
  if (change === "newer")
    await f.t.run(async (ctx) => {
      const m = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
        .unique();
      if (!m) throw new Error("Missing message");
      const { _id, _creationTime, ...data } = m;
      await ctx.db.insert("supportMessages", {
        ...data,
        receiptId: undefined,
        receivedAt: Date.now() + 1,
      });
    });
  if (change === "signature")
    await f.shop.client.mutation(api.automaticReplySettings.saveSignature, {
      shopId: f.shop.shopId,
      name: "Updated",
    });
  if (change === "expire") vi.setSystemTime(Date.now() + AUTO_REPLY_WINDOW + 1);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  expect((await requireRow(f)).status).toBe("cancelled");
});

test("owner and admin control rules; members and outsiders cannot change them", async () => {
  const f = await fixture(),
    outsider = await workspace(f.t, "outsider");
  await expect(
    outsider.client.query(api.automaticReplies.forEmail, { receiptId: f.receiptId }),
  ).rejects.toThrow("Forbidden");
  const membership = await f.t.run((ctx) =>
    ctx.db
      .query("memberships")
      .withIndex("by_organizationId", (q) => q.eq("organizationId", f.shop.organizationId))
      .unique(),
  );
  if (!membership) throw new Error("Missing membership");
  for (const role of ["agent", "viewer"] as const) {
    await f.t.run((ctx) => ctx.db.patch(membership._id, { role }));
    await expect(
      f.shop.client.mutation(api.automaticReplySettings.save, {
        shopId: f.shop.shopId,
        enabled: false,
        version: PROCESS_VERSION,
      }),
    ).rejects.toThrow("Forbidden");
  }
  await expect(
    f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId }),
  ).rejects.toThrow("Forbidden");
  await f.t.run((ctx) => ctx.db.patch(membership._id, { role: "admin" }));
  await f.shop.client.mutation(api.automaticReplySettings.save, {
    shopId: f.shop.shopId,
    enabled: false,
    version: PROCESS_VERSION,
  });
  await expect(
    f.shop.client.mutation(api.automaticReplySettings.save, {
      shopId: f.shop.shopId,
      enabled: true,
      version: PROCESS_VERSION - 1,
    }),
  ).rejects.toThrow("AutomaticRepliesUnavailable");
});

test("human cancellation prevents generation completion from resuming automatic sending", async () => {
  const f = await fixture(),
    r = await requireRow(f),
    claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  await f.t.mutation(internal.automaticReplies.prepared, {
    id: r._id,
    token: claim?.token ?? "",
    contextKey: claim?.contextKey ?? "",
    plan,
  });
  expect((await requireRow(f)).status).toBe("cancelled");
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

test("throttling retry keeps the original body and records acceptance only once", async () => {
  const f = await fixture(),
    r = await ready(f);
  const mock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}, { status: 429 }))
    .mockResolvedValue(Response.json({ MessageId: "ses-one" }));
  vi.stubGlobal("fetch", mock);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect((await requireRow(f)).status).toBe("retrying");
  vi.setSystemTime(Date.now() + 60001);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  const requests = mock.mock.calls.map(([request]) => request as Request);
  const [first, second] = await Promise.all(requests.map((request) => request.json()));
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    EmailTags: [{ Name: "handlefast_delivery", Value: `handlefast-auto_${r._id}` }],
  });
  expect(await requireRow(f)).toMatchObject({
    status: "sent",
    providerId: "ses-one",
    attempts: 2,
  });
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect(mock).toHaveBeenCalledTimes(2);
});

test.each([
  { status: 422, name: "validation_error", expected: "failed" },
  { status: 403, name: "access_denied", expected: "failed" },
  { status: 503, name: "unavailable", expected: "uncertain" },
  { status: 429, name: "rate_limit_exceeded", expected: "retrying" },
])("handles provider rejection %j", async ({ status, name, expected }) => {
  const f = await fixture(),
    r = await ready(f);
  const mock = vi.fn(async () => Response.json({ name }, { status }));
  vi.stubGlobal("fetch", mock);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect((await requireRow(f)).status).toBe(expected);
  expect(mock).toHaveBeenCalledTimes(1);
  if (expected === "failed") expect((await receipt(f))?.humanReview?.status).toBe("open");
});

test("uncertain recovery stops after the bounded window and cannot silently send later", async () => {
  const f = await fixture(),
    r = await ready(f);
  const first = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(first).not.toBeNull();
  vi.setSystemTime(Date.now() + AUTO_REPLY_WINDOW + 1);
  await f.t.mutation(internal.automaticReplies.recover, {});
  expect((await requireRow(f)).status).toBe("uncertain");
  expect((await receipt(f))?.humanReview?.status).toBe("open");
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});

test("retention removes the outbox and pending sends become no-ops", async () => {
  const f = await fixture(),
    r = await ready(f);
  await f.t.run((ctx) => ctx.db.patch(f.receiptId, { expiresAt: Date.now() - 1 }));
  await f.t.mutation(internal.emailRetention.expireReceipt, { receiptId: f.receiptId });
  expect(await row(f)).toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});

async function seedOrder(f: Fixture, email = "client@example.com") {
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

test.each([
  "fresh",
  "storefront",
  "stale",
  "identity",
  "unknown",
  "changed",
])("automatic tracking uses cached facts only: %s", async (kind) => {
  const f = await fixture({ text: "Bonjour, où en est ma commande #SYNTHETIC1001 ?" });
  const order = await seedOrder(f);
  if (kind === "storefront") {
    await f.t.run(async (ctx) => {
      await ctx.db.patch(order.connectionId, { domain: "8vvazz-uj.myshopify.com" });
      await ctx.db.patch(order.orderId, { customerStatusUrl: "https://example.com/status" });
      await ctx.db.patch(order.shipmentId, { number: "FIXTURE 123" });
    });
  }
  if (kind === "stale")
    await f.t.run((ctx) => ctx.db.patch(order.shipmentId, { syncedAt: Date.now() - 13 * 3600000 }));
  if (kind === "unknown")
    await f.t.run((ctx) => ctx.db.patch(order.shipmentId, { status: "NotFound" }));
  if (kind === "identity")
    await f.t.run(async (ctx) => {
      await ctx.db.patch(order.orderId, { email: "another@example.com" });
      await ctx.db.insert("orderLinks", {
        receiptId: f.receiptId,
        shopId: f.shop.shopId,
        orderId: order.orderId,
        profileId: f.shop.profileId,
        updatedAt: Date.now(),
      });
    });
  const r = await requireRow(f),
    claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  if (claim) {
    if (kind === "changed")
      await f.t.run((ctx) => ctx.db.patch(order.shipmentId, { status: "Delivered" }));
    await f.t.mutation(internal.automaticReplies.prepared, {
      id: r._id,
      token: claim.token,
      contextKey: claim.contextKey,
      plan: { ...plan, intent: "test-status" },
    });
  }
  const result = await requireRow(f);
  if (kind === "storefront") {
    expect(result.status).toBe("ready");
    expect(result.payload?.text).toContain("En transit");
    expect(result.payload?.text).toMatch(/Service client \| automatic$/);
    expect(result.payload?.text).toContain(
      "https://la-combi-bebe.fr/pages/suivi-colis?nums=FIXTURE+123",
    );
    expect(result.payload?.text).not.toContain("17track.net");
  } else {
    expect(result.status).toBe("cancelled");
    expect((await receipt(f))?.humanReview?.status).toBe("open");
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

test("replies to per-response aliases stay in the same conversation and respect its cooldown", async () => {
  const f = await fixture(),
    r = await ready(f),
    claim = await f.t.mutation(internal.automaticReplies.claimSend, {
      id: (await requireRow(f))._id,
    });
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: claim?.token ?? "",
    providerId: "provider-test",
  });
  await f.t.run((ctx) =>
    ctx.db.patch(r.conversationId, {
      savWorkflow: {
        procedureId: "returned_to_sender",
        stepId: "address",
        receiptId: f.receiptId,
        confirmed: false,
        revision: 1,
        updatedAt: Date.now(),
        updatedBy: f.shop.profileId,
      },
    }),
  );
  const now = Date.now() + 1;
  const original = await receipt(f);
  if (!original) throw new Error("Missing receipt");
  const { _id, _creationTime, ...data } = original;
  const receiptId = await f.t.run((ctx) =>
    ctx.db.insert("emailReceipts", {
      ...data,
      key: "followup",
      classification: undefined,
      humanReview: undefined,
      autoReplyEligibility: undefined,
      status: "processing",
      receivedAt: now,
    }),
  );
  await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
    provider: "cloudflare_email_routing",
    deliveryKey: "followup",
    envelopeFrom: "client@example.com",
    envelopeTo: r.payload?.reply_to ?? "",
    from: { address: "client@example.com" },
    to: [{ address: f.route.address }],
    cc: [],
    replyTo: [],
    subject: "Re: Suivi de commande",
    text: "Je ne retrouve pas encore la référence.",
    headers: [],
    references: [],
    inReplyTo: "<provider-rewritten@example.com>",
    attachments: [],
    receivedAt: now,
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket: "sav", source: "ai", reason: "post_purchase", version: 1 },
  });
  const next = await f.t.run((ctx) => ctx.db.get(receiptId));
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId,
    token: next?.classificationJob?.token ?? "",
    classification,
  });
  const message = await f.t.run((ctx) =>
    ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique(),
  );
  expect(message?.conversationId).toBe(r.conversationId);
  expect(
    await f.t.run((ctx) =>
      ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
        .unique(),
    ),
  ).toBeNull();
  const review = (await f.t.run((ctx) => ctx.db.get(receiptId)))?.humanReview;
  expect(review?.status).toBe("open");
  const analysis = await f.t.mutation(internal.humanReviews.claim, {
    receiptId,
    token: review?.job?.token ?? "",
  });
  const context = JSON.parse(analysis?.prompt ?? "{}");
  expect(context).not.toHaveProperty("playbook");
  expect(analysis?.prompt).not.toContain("returned_to_sender");
  expect(context.history).toContainEqual(expect.objectContaining({ direction: "outbound" }));
});

test("ordinary words following commande are not mistaken for an existing reference", () => {
  expect(orderReferences("Suivi de commande\nBonjour, où en est ma commande ?")).toEqual([]);
  expect(orderReferences("Commande #SYNTHETIC1001")).toEqual(["SYNTHETIC1001"]);
  expect(orderReferences("order ABC123")).toEqual(["ABC123"]);
});

test("reply aliases validate status, domain, retention and reception; another sender cannot join the thread", async () => {
  const f = await fixture(),
    r = await ready(f),
    address = r.payload?.reply_to ?? "";
  const reserve = (to: string) =>
    f.t.mutation(internal.emailReceipts.reserve, {
      envelopeFrom: "client@example.com",
      envelopeTo: to,
      sha256: `${"A".repeat(43)}=`,
      rawSize: 100,
    });
  expect((await reserve(address)).status).toBe("rejected");
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: claim?.token ?? "",
    providerId: "provider",
  });
  expect((await reserve(address)).status).toBe("upload");
  expect((await reserve(address.replace("@handlefast.io", "@example.com"))).status).toBe(
    "rejected",
  );
  const separate = await f.t.run((ctx) =>
    getOrCreateConversationId(ctx, {
      route: f.route,
      replyAddress: address,
      customerEmail: "another@example.com",
      subject: "Followup",
      inReplyTo: null,
      references: [],
      now: Date.now(),
      receivedAt: Date.now(),
    }),
  );
  expect(separate).not.toBe(r.conversationId);
  await f.t.run((ctx) => ctx.db.patch(f.route._id, { status: "disabled" }));
  expect((await reserve(address)).status).toBe("rejected");
  await f.t.run(async (ctx) => {
    await ctx.db.patch(f.route._id, { status: "active" });
    await ctx.db.patch(f.receiptId, { expiresAt: Date.now() - 1 });
  });
  expect((await reserve(address)).status).toBe("rejected");
});

test("SES dispatch interrupted after claiming goes to review without resending", async () => {
  const f = await fixture(),
    r = await ready(f);
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(claim).not.toBeNull();
  expect(await requireRow(f)).toMatchObject({ sendProvider: "ses" });
  vi.setSystemTime(Date.now() + 120001);
  await f.t.mutation(internal.automaticReplies.recover, {});
  expect(await requireRow(f)).toMatchObject({
    status: "uncertain",
    acceptanceUncertain: true,
    reason: "delivery_unknown",
  });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});

test("SES throttling retries stop if the sender domain is disabled", async () => {
  const f = await fixture(),
    r = await ready(f);
  const mock = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 429 }));
  vi.stubGlobal("fetch", mock);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect(await requireRow(f)).toMatchObject({ status: "retrying", sendProvider: "ses" });
  vi.stubEnv("SES_SHOP_DOMAINS", "[]");
  vi.setSystemTime(Date.now() + 60001);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect(await requireRow(f)).toMatchObject({ status: "uncertain", attempts: 1 });
  expect(mock).toHaveBeenCalledTimes(1);
});

test("a legacy send awaiting retry requires review before any SES request", async () => {
  const f = await fixture(),
    r = await ready(f);
  const mock = vi.fn();
  vi.stubGlobal("fetch", mock);
  await f.t.run((ctx) =>
    ctx.db.patch(r._id, { status: "retrying", attempts: 1, sendProvider: "resend" }),
  );
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect(await requireRow(f)).toMatchObject({
    status: "uncertain",
    attempts: 1,
    acceptanceUncertain: true,
    reason: "delivery_unknown",
  });
  expect(mock).not.toHaveBeenCalled();
});

test("loss of the SES response requires review and never triggers a retry", async () => {
  const f = await fixture(),
    r = await ready(f);
  const mock = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Network lost"))
    .mockResolvedValue(Response.json({ name: "validation_error" }, { status: 422 }));
  vi.stubGlobal("fetch", mock);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  vi.setSystemTime(Date.now() + 60001);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  expect(await requireRow(f)).toMatchObject({ status: "uncertain", acceptanceUncertain: true });
  expect((await receipt(f))?.humanReview?.status).toBe("open");
  expect(mock).toHaveBeenCalledTimes(1);
});

test("uses the language of the customer even when the Shopify storefront is in French", async () => {
  const f = await fixture({ locale: "fr" });
  const reply = await ready(f, { ...plan, customerLocale: "es-MX" });
  expect(reply.payload?.text).toContain("Hola");
  expect(reply.payload?.text).not.toContain("Bonjour");
});

test("a manual reply waits for the customer after delivery and can then be closed by an agent", async () => {
  const f = await fixture({ enabled: false });
  await f.t.run((ctx) => ctx.db.patch(f.receiptId, { humanReview: undefined }));
  const composer = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  expect(composer?.review).toBeNull();
  if (!composer?.sendTarget) throw new Error("Missing manual send target");
  await f.shop.client.mutation(api.automaticReplies.approveManual, {
    receiptId: f.receiptId,
    ...composer.sendTarget,
    text: "Pouvez-vous préciser votre demande ?",
  });
  const queued = await requireRow(f);
  expect((await receipt(f))?.humanReview).toBeUndefined();
  expect(queued.payload?.text).toBe("Pouvez-vous préciser votre demande ?\n\nautomatic");
  const input = await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id });
  if (!input) throw new Error("Missing manual send claim");
  const markResolved = () =>
    f.shop.client.mutation(api.humanReviews.setStatus, {
      receiptId: f.receiptId,
      status: "resolved",
    });
  await expect(markResolved()).rejects.toThrow("SendAlreadyStarted");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: queued._id,
    token: input.token,
    providerId: "accepted",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
  const timeline = () =>
    f.shop.client.query(api.emailConversations.timeline, {
      receiptId: f.receiptId,
      includeOlder: false,
    });
  expect((await timeline()).find((message) => message.receiptId === f.receiptId)).toMatchObject({
    ticketStatus: "waiting_customer",
    canResolve: true,
  });
  await markResolved();
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect((await f.t.run((ctx) => ctx.db.get(queued.conversationId)))?.status).toBe("closed");
  expect(
    (await timeline()).find((message) => message.receiptId === f.receiptId)?.canResolve,
  ).not.toBe(true);
});

test("an invited agent can approve a manual SAV reply without enabling automatic replies", async () => {
  const f = await fixture();
  const agent = await workspace(f.t, "staff-agent");
  await f.shop.client.mutation(api.team.invite, {
    organizationId: f.shop.organizationId,
    email: "staff-agent@example.com",
    name: "Nico",
  });
  await agent.client.mutation(api.onboarding.bootstrap, {});
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  const pending = await row(f);
  if (pending)
    await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  const review = await agent.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  if (!review?.sendTarget) throw new Error("Missing agent send target");
  await agent.client.mutation(api.automaticReplies.approveManual, {
    receiptId: f.receiptId,
    ...review.sendTarget,
    text: "Réponse validée par Nico.",
  });
  const queued = await row(f);
  expect(queued).toMatchObject({ status: "ready", approvedBy: agent.profileId });
  if (!queued) throw new Error("Missing manual reply");
  const input = await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id });
  if (!input) throw new Error("Missing manual send claim");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: queued._id,
    token: input.token,
    providerId: "test-accepted",
  });
  const timeline = await f.shop.client.query(api.emailConversations.timeline, {
    receiptId: f.receiptId,
    includeOlder: false,
  });
  expect(timeline.find((message) => message.id === queued._id)).toMatchObject({
    actor: { type: "human", name: "Nico" },
  });
});

test("a provider-accepted AI reply is attributed once in the ticket and transcript", async () => {
  const f = await fixture();
  const reply = await ready(f);
  const input = await f.t.mutation(internal.automaticReplies.claimSend, { id: reply._id });
  if (!input) throw new Error("Missing send claim");
  const args = { id: reply._id, token: input.token, providerId: "test-accepted" };
  await f.t.mutation(internal.automaticReplies.sent, args);
  await f.t.mutation(internal.automaticReplies.sent, args);
  const activity = await f.shop.client.query(api.ticketActivity.list, { receiptId: f.receiptId });
  expect(activity.filter((entry) => entry.action === "reply_sent")).toMatchObject([
    { actor: { type: "ai" } },
  ]);
  const transcript = await f.shop.client.query(api.emailConversations.timeline, {
    receiptId: f.receiptId,
    includeOlder: false,
  });
  expect(transcript.find((item) => item.id === reply._id)).toMatchObject({ actor: { type: "ai" } });
});

test("older clients and queued replies cannot override the status after sending", async () => {
  const f = await fixture();
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  if (!review?.sendTarget) throw new Error("Missing send target");
  await f.shop.client.mutation(api.automaticReplies.approveManual, {
    receiptId: f.receiptId,
    ...review.sendTarget,
    text: "Nous vérifions actuellement auprès du transporteur.",
    ticketStatusAfterReply: "open",
  });
  const queued = await row(f);
  if (!queued) throw new Error("Missing queued reply");
  expect(queued.ticketStatusAfterReply).toBe("waiting_customer");
  await f.t.run((ctx) => ctx.db.patch(queued._id, { ticketStatusAfterReply: "in_progress" }));
  await expect(
    f.t.mutation(internal.savTickets.migrateInProgress, {
      table: "automaticReplies",
      cursor: null,
    }),
  ).resolves.toEqual({ nextCursor: null, changed: 1, ticketsMoved: 0 });
  expect((await row(f))?.ticketStatusAfterReply).toBe("open");
  const input = await f.t.mutation(internal.automaticReplies.claimSend, { id: queued._id });
  if (!input) throw new Error("Missing send claim");
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBeUndefined();
  await f.t.mutation(internal.automaticReplies.sent, {
    id: queued._id,
    token: input.token,
    providerId: "accepted",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
  expect((await row(f))?.ticketStatusAfterReply).toBe("waiting_customer");
  expect(await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId })).toBeNull();
});

test("marking a ticket as treated cancels an automatic reply that has not been sent", async () => {
  const f = await fixture();
  const automatic = await ready(f);
  await f.shop.client.mutation(api.humanReviews.setStatus, {
    receiptId: f.receiptId,
    status: "resolved",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect((await receipt(f))?.humanReview?.job).toBeUndefined();
  expect(await row(f)).toMatchObject({ status: "cancelled", attempts: 0 });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: automatic._id })).toBeNull();
});

function enableGoogle(shopId: string) {
  vi.stubEnv("GMAIL_SHOP_MAILBOXES", JSON.stringify({ [shopId]: "fixture@gmail.com" }));
  vi.stubEnv("GMAIL_OAUTH_CLIENT_ID", "web-client");
  vi.stubEnv("GMAIL_OAUTH_CLIENT_SECRET", "test-secret");
  vi.stubEnv("COMMERCE_ENCRYPTION_KEY", btoa("k".repeat(32)));
  vi.stubEnv("SITE_URL", "https://fixture.example");
}

function googleMock(options: { mailbox?: string; newer?: boolean; timeout?: boolean } = {}) {
  const receivedAt = Date.now();
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/token"))
      return Response.json({ access_token: "access", refresh_token: "fixture-refresh" });
    if (url.endsWith("/profile"))
      return Response.json({
        emailAddress: options.mailbox ?? "fixture@gmail.com",
        historyId: "100",
      });
    if (url.includes("/threads/"))
      return Response.json({
        messages: [
          { internalDate: String(receivedAt + (options.newer ? 1000 : -1000)), labelIds: ["SENT"] },
        ],
      });
    if (url.endsWith("/messages/send") && init?.method === "POST") {
      if (options.timeout) throw new Error("transport timeout");
      return Response.json({ id: "sent-1", threadId: "abcd" });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

async function link(f: Fixture) {
  const shopId = f.shop.shopId;
  enableGoogle(shopId);
  await f.shop.client.action(api.gmailConnections.connect, { shopId, code: "oauth-code" });
  const connection = await f.t.run((ctx) =>
    ctx.db
      .query("gmailConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique(),
  );
  if (!connection) throw new Error("Gmail connection missing");
  return connection;
}

test("rejects a Google account that is not the configured primary mailbox", async () => {
  const f = await fixture();
  googleMock({ mailbox: "wrong@gmail.com" });
  await expect(link(f)).rejects.toThrow("mailbox");
  expect(await f.t.run((ctx) => ctx.db.query("gmailConnections").first())).toBeNull();
});

test("switching to Gmail holds a previously prepared reply with the old sender", async () => {
  const f = await fixture();
  const original = await ready(f);
  const mock = googleMock();
  const connection = await link(f);
  await f.t.run((ctx) =>
    ctx.db.patch(connection._id, { lastSync: Date.now(), scanSince: undefined }),
  );
  mock.mockClear();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: original._id })).toBeNull();
  expect(await requireRow(f)).toMatchObject({ status: "cancelled", attempts: 0 });
  expect(mock).not.toHaveBeenCalled();
});

test("changes to mailbox mapping block delivery until reconnection", async () => {
  const f = await fixture();
  googleMock();
  const connection = await link(f);
  const shopId = f.shop.shopId;
  await f.t.run((ctx) =>
    ctx.db.patch(connection._id, { lastSync: Date.now(), scanSince: undefined }),
  );
  vi.stubEnv("GMAIL_SHOP_MAILBOXES", JSON.stringify({ [shopId]: "other@gmail.com" }));
  expect(
    (await f.shop.client.query(api.emailInbox.connection, { shopId })).sendingAddress,
  ).toBeNull();
  expect(await f.t.query(internal.gmailConnections.credentials, { id: connection._id })).toBeNull();
});

test.each(["sent", "timeout", "newer"])("Gmail dispatch instead of SES, %s", async (scenario) => {
  const f = await fixture();
  const mock = googleMock({ timeout: scenario === "timeout", newer: scenario === "newer" });
  const connection = await link(f);
  expect(connection.encryptedRefresh).not.toContain("fixture-refresh");
  const shopId = f.shop.shopId;
  vi.stubEnv("SES_SHOP_CREDENTIALS", undefined);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(connection._id, { lastSync: Date.now(), scanSince: undefined });
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (message) await ctx.db.patch(message._id, { gmailThreadId: "abcd" });
  });
  const state = await f.shop.client.query(api.emailInbox.connection, { shopId });
  expect(state.sendingAddress).toBe("fixture@gmail.com");
  expect(state.supportEmail).toBe("sav@fixture.example");
  const r = await ready(f);
  expect(JSON.stringify(state)).not.toContain(connection.encryptedRefresh);
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  await f.t.action(internal.automaticReplyProcessing.send, { id: r._id });
  const result = await requireRow(f);
  expect(result).toMatchObject({
    sendProvider: "gmail",
    status: scenario === "timeout" ? "uncertain" : scenario === "newer" ? "failed" : "sent",
    attempts: 1,
  });
  const sends = mock.mock.calls.filter(([url]) => url.endsWith("/messages/send"));
  expect(sends).toHaveLength(scenario === "newer" ? 0 : 1);
  if (scenario === "sent") {
    const body = JSON.parse(String(sends[0][1]?.body));
    expect(body.threadId).toBe("abcd");
    const mime = atob(body.raw.replaceAll("-", "+").replaceAll("_", "/"));
    expect(mime).toContain("From: fixture@gmail.com");
    expect(mime).toContain("Reply-To: fixture@gmail.com");
    expect(mime).not.toContain("sav@fixture.example");
    expect(mime).toContain("In-Reply-To: <auto@example.com>");
    expect(mime).not.toContain("@handlefast.io");
    expect(result.gmailThreadId).toBe("abcd");
  }
});

test("Gmail cursor recovery, durable inbound ingestion, manual sent reply and stale worker fencing", async () => {
  const f = await fixture();
  googleMock();
  const row = await link(f);
  const id = row._id;
  await f.t.run((ctx) =>
    ctx.db.patch(id, { scanSince: undefined, lastSync: Date.now() - 10000, lease: "a" }),
  );
  const raw = (lines: string[]) =>
    btoa(lines.join("\r\n")).replaceAll("+", "-").replaceAll("/", "_");
  const mail = raw([
    "From: buyer@example.com",
    "To: sav@fixture.example",
    "Subject: Question",
    "Message-ID: <direct@example.com>",
    "",
    "Bonjour",
  ]);
  const reply = raw([
    "From: sav@fixture.example",
    "To: buyer@example.com",
    "Subject: Re: Question",
    "Message-ID: <external@example.com>",
    "In-Reply-To: <direct@example.com>",
    "",
    "Bien reçu",
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/token")) return Response.json({ access_token: "access" });
      if (url.includes("/history?")) return new Response(null, { status: 404 });
      if (url.endsWith("/profile")) return Response.json({ historyId: "200" });
      if (url.includes("/messages?"))
        return Response.json({ messages: [{ id: "b" }, { id: "a" }, { id: "a" }] });
      const sent = url.includes("/messages/b?");
      return Response.json({
        raw: sent ? reply : mail,
        threadId: "feed",
        internalDate: String(Date.now() - (sent ? 300 : 5000)),
        labelIds: [sent ? "SENT" : "INBOX"],
      });
    }),
  );
  await f.t.action(internal.gmailSync.run, { id, lease: "a" });
  const reset = await f.t.run((ctx) => ctx.db.get(id));
  expect(reset?.historyId).toBe("200");
  expect(reset?.scanSince).toBeLessThan(Date.now() - 10000);
  await f.t.run((ctx) => ctx.db.patch(id, { lease: "b" }));
  await f.t.action(internal.gmailSync.run, { id, lease: "b" });
  const receipts = await f.t.run(async (ctx) =>
    (await ctx.db.query("emailReceipts").take(10)).filter((r) => r.gmail),
  );
  expect(receipts).toHaveLength(2);
  const inbound = receipts.find((r) => !r.gmail?.sent);
  if (!inbound) throw new Error("Missing Gmail email");
  expect(inbound.autoReplyEligibility?.eligible).toBe(false);
  await f.t.run((ctx) =>
    ctx.db.patch(inbound._id, {
      triage: { bucket: "sav", source: "manual", version: 1, reason: "post_purchase" },
    }),
  );
  for (const entry of receipts)
    await f.t.action(internal.emailProcessing.process, { receiptId: entry._id });
  const messages = await f.t.run((ctx) =>
    ctx.db
      .query("supportMessages")
      .withIndex("by_shopId_and_gmailThreadId", (q) =>
        q.eq("shopId", f.shop.shopId).eq("gmailThreadId", "feed"),
      )
      .take(4),
  );
  expect(messages.map((m) => m.direction).sort()).toEqual(["inbound", "outbound"]);
  expect(messages[0].conversationId).toBe(messages[1].conversationId);
  expect((await f.t.run((ctx) => ctx.db.get(inbound._id)))?.humanReview?.status).toBe(
    "waiting_customer",
  );
  await f.t.mutation(internal.gmailConnections.complete, { id, lease: "a", historyId: "obsolete" });
  expect((await f.t.run((ctx) => ctx.db.get(id)))?.historyId).toBe("200");
  await f.shop.client.mutation(api.gmailConnections.disconnect, { shopId: f.shop.shopId });
  expect(await f.t.query(internal.gmailConnections.credentials, { id })).toBeNull();
});

test("revoked Gmail access keeps the cursor, alerts the shop and blocks SES fallback", async () => {
  const f = await fixture();
  googleMock();
  const row = await link(f);
  const { shopId, organizationId } = f.shop;
  await f.t.run((ctx) =>
    ctx.db.patch(row._id, { lastSync: Date.now(), lease: "sync", scanSince: undefined }),
  );
  const fetch = vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  vi.stubGlobal("fetch", fetch);
  await f.t.action(internal.gmailSync.run, { id: row._id, lease: "sync" });
  expect(await f.t.run((ctx) => ctx.db.get(row._id))).toMatchObject({
    historyId: "100",
    problem: "authorization",
  });
  expect(
    (await f.shop.client.query(api.emailInbox.connection, { shopId })).sendingAddress,
  ).toBeNull();
  expect(await f.shop.client.query(api.gmailConnections.health, { organizationId })).toMatchObject([
    { shopId, problem: "authorization" },
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
  await f.shop.client.mutation(api.gmailConnections.disconnect, { shopId });
  expect((await f.shop.client.query(api.emailInbox.connection, { shopId })).sendingAddress).toBe(
    "sav@fixture.example",
  );
});

test("a second workspace cannot link or disconnect another shop's Gmail account", async () => {
  const f = await fixture();
  const other = await workspace(f.t, "second");
  const mock = googleMock();
  const row = await link(f);
  mock.mockClear();
  const shopId = f.shop.shopId;
  await expect(
    other.client.action(api.gmailConnections.connect, { shopId, code: "other" }),
  ).rejects.toThrow("Forbidden");
  await expect(other.client.mutation(api.gmailConnections.disconnect, { shopId })).rejects.toThrow(
    "Forbidden",
  );
  expect(mock).not.toHaveBeenCalled();
  expect(await f.t.run((ctx) => ctx.db.get(row._id))).not.toBeNull();
});

test("live Process 01 uses Gmail after 15 min, including an unchanged order in a fresh Shopify sync", async () => {
  const f = await fixture({ text: "Bonjour, où en est ma commande #SYNTHETIC1001 ?" });
  const mock = googleMock();
  const gmail = await link(f);
  const order = await seedOrder(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  await f.t.run(async (ctx) => {
    await ctx.db.patch(gmail._id, { lastSync: Date.now(), scanSince: undefined });
    await ctx.db.patch(order.connectionId, {
      domain: "8vvazz-uj.myshopify.com",
      syncedAt: Date.now(),
    });
    await ctx.db.patch(order.orderId, {
      placedAt: Date.now() - 7 * 86400000,
      syncedAt: Date.now() - 5 * 86400000,
    });
    await ctx.db.patch(f.shop.shopId, { supportSignatureName: "Claire" });
  });
  mock.mockClear();
  const reply = await ready(
    f,
    { ...plan, customerLocale: "fr", intent: "status", mentionPolicy: true },
    false,
  );
  expect(reply.status).toBe("ready");
  expect(reply.payload?.text).toContain("Claire\nService client | automatic");
  expect(reply.payload?.text).toContain(
    "https://la-combi-bebe.fr/pages/suivi-colis?nums=SYNTHETIC-NEVER-REGISTER",
  );
  expect(reply.payload?.text).toContain("toutes nos fiches produits");
  const received = await receipt(f);
  if (!received) throw new Error("Missing receipt");
  expect(reply.nextAttemptAt).toBe(received.receivedAt + 900000);
  vi.setSystemTime(reply.nextAttemptAt - 1);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: reply._id })).toBeNull();
  vi.setSystemTime(reply.nextAttemptAt);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: reply._id });
  expect(claim?.payload.from).toBe("fixture@gmail.com");
  expect(claim?.gmail?.id).toBe(gmail._id);
  expect(mock).not.toHaveBeenCalled();
});
test("Process 01 reclassifies overdue orders for the team", async () => {
  const f = await fixture();
  const o = await seedOrder(f);
  await f.t.run((ctx) => ctx.db.patch(o.orderId, { placedAt: Date.now() - 30 * 86400000 }));
  const r = await requireRow(f);
  expect(await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id })).toBeNull();
  expect(await receipt(f)).toMatchObject({
    classification: { category: "delivery_issue" },
    humanReview: { status: "open" },
  });
  expect(await row(f)).toMatchObject({ status: "cancelled" });
});

const day = 86400000;
async function returnFixture(text: string, age = 4) {
  vi.setSystemTime(Date.UTC(2027, 0, 27, 11));
  const f = await fixture({ text });
  googleMock();
  const gmail = await link(f);
  const o = await seedOrder(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  vi.stubEnv("SAV_RETURN_CHINA", "Test depot");
  vi.stubEnv("SAV_RETURN_FR", "French fixture");
  vi.stubEnv("SAV_RETURN_ES", "Spanish fixture");
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (!settings) throw Error("Missing settings");
    await ctx.db.patch(settings._id, { returnsActivatedAt: now - 1 });
    await ctx.db.patch(gmail._id, { lastSync: now, scanSince: undefined });
    await ctx.db.patch(o.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: now });
    await ctx.db.patch(f.receiptId, {
      classification: { ...classification, category: "return_exchange", version: 2 },
    });
    await ctx.db.patch(o.orderId, {
      placedAt: now - 35 * day,
      destination: { country: "FR", zip: "75001", city: "Paris" },
    });
    await ctx.db.patch(o.shipmentId, {
      status: "Delivered",
      eventAt: now - age * day,
      milestones: { delivered: now - age * day },
    });
  });
  return { f, gmail, o, now };
}
async function prepareReturn(
  { f, now }: Awaited<ReturnType<typeof returnFixture>>,
  intent: string,
) {
  const id = (await requireRow(f))._id;
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id });
  if (!claim) throw Error(`No claim: ${(await requireRow(f)).reason}`);
  expect(claim.returnOrder?.itemId).toBe("item");
  await f.t.mutation(internal.automaticReplies.prepared, {
    id,
    token: claim.token,
    contextKey: claim.contextKey,
    plan: { ...plan, intent, customerLocale: "fr" },
    quote: { updatedAt: now, grams: 400, cents: 2199 },
  });
  return requireRow(f);
}
test("Process 02 verifies delivery, discounts and 15 minutes before Gmail can send", async () => {
  const data = await returnFixture("Comment puis-je retourner mon achat ?");
  const { f, gmail, now } = data;
  const r = await prepareReturn(data, "return_options");
  expect([r.status, r.reason]).toEqual(["ready", undefined]);
  expect(r.payload?.text).toContain("20 % (4,40");
  expect(r.payload?.text).toContain("37,09");
  expect(r.payload?.text).not.toContain("Test depot");
  expect(r.nextAttemptAt).toBe(now + 900000);
  vi.setSystemTime(now + 899999);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  vi.setSystemTime(now + 900000);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(claim?.payload.from).toBe("fixture@gmail.com");
});
test.each([
  "Je voudrais une autre taille",
  "Quiero cambiarlo por una talla más",
  "Ich möchte umtauschen",
  "Article cassé",
  "Voy a contactar con Consumo",
])("Process 02 holds %s even if misclassified", async (text) => {
  const { f } = await returnFixture(text);
  const r = await requireRow(f);
  expect(await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id })).toBeNull();
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});
test.each([
  [14, "offer"],
  [15, "credit"],
  [21, "credit"],
  [30, "credit"],
  [31, undefined],
] as const)("Process 02 delivery + %i days", async (age, action) => {
  const data = await returnFixture("Je souhaite retourner mon achat.", age);
  const r = await prepareReturn(data, "return_request");
  expect(r.returnStep?.action).toBe(action);
  if (action) expect(r.payload?.text).not.toMatch(/Test depot|French fixture|Spanish fixture/);
  else expect(r.status).toBe("cancelled");
});

async function sendReturn(data: Awaited<ReturnType<typeof returnFixture>>) {
  const { f, gmail } = data;
  const r = await requireRow(f);
  vi.setSystemTime(r.nextAttemptAt);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  if (!claim) throw Error(`No send: ${(await requireRow(f)).reason}`);
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: claim.token,
    providerId: `synthetic${Date.now()}`,
  });
}
async function followReturn(data: { f: Fixture }, text: string) {
  const { f } = data;

  const now = Date.now() + 1000;
  vi.setSystemTime(now);
  const original = await receipt(f);
  if (!original) throw new Error("Missing receipt");
  const { _id, _creationTime, ...fields } = original;
  const receiptId = await f.t.run((ctx) =>
    ctx.db.insert("emailReceipts", {
      ...fields,
      key: `followup-${now}`,
      closure: undefined,
      classification: undefined,
      humanReview: undefined,
      autoReplyEligibility: undefined,
      status: "processing",
      receivedAt: now,
    }),
  );
  await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
    provider: "cloudflare_email_routing",
    deliveryKey: `followup-${now}`,
    envelopeFrom: "client@example.com",
    envelopeTo: f.route.address,
    from: { address: "client@example.com" },
    to: [{ address: f.route.address }],
    cc: [],
    replyTo: [],
    subject: "Re: Suivi de commande",
    text: text,
    headers: [],
    references: [],
    inReplyTo: "<auto@example.com>",
    messageId: `<next${now}@example.com>`,
    attachments: [],
    receivedAt: now,
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket: "sav", source: "ai", reason: "post_purchase", version: 1 },
  });
  const next = await f.t.run((ctx) => ctx.db.get(receiptId));
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId,
    token: next?.classificationJob?.token ?? "",
    classification: { ...classification, category: "return_exchange", version: 2 },
  });

  data.f = { ...f, receiptId };
}
test("Process 02 only increases after explicit refusals, sends instructions at the end", async () => {
  const data = await returnFixture("Quelles sont mes options pour un retour ?");
  await prepareReturn(data, "return_options");
  for (const offer of [40, 60, undefined]) {
    await sendReturn(data);
    await followReturn(data, "Non merci.");
    const r = await prepareReturn(data, "return_decline");
    expect(r.returnStep?.offer).toBe(offer);
    if (offer) expect(r.payload?.text).not.toContain("Test depot");
    else expect(r.payload?.text).toContain("Test depot");
  }
});
test("Process 02 acceptance leaves an actionable open human review", async () => {
  const data = await returnFixture("Quelles sont mes options pour un retour ?");
  await prepareReturn(data, "return_options");
  await sendReturn(data);
  await followReturn(data, "Oui, j’accepte les 20 %.");
  const r = await prepareReturn(data, "return_accept");
  expect(r.returnStep?.action).toBe("accepted");
  await sendReturn(data);
  expect((await receipt(data.f))?.humanReview).toMatchObject({
    status: "open",
    requiresTeamAction: true,
  });
  expect(
    (await data.f.shop.client.query(api.humanReviews.get, { receiptId: data.f.receiptId }))?.stale,
  ).toBe(false);
});
test.each([
  ["Non merci, envoyez-moi l’adresse de retour.", "return_address", "instructions"],
  ["Je n’accepte pas les 20 %", "return_decline", "offer"],
  ["No acepto el 20 %", "return_decline", "offer"],
  ["Sí, acepto.", "return_accept", "accepted"],
  ["Nein danke, 20 % sind mir zu wenig.", "return_decline", "offer"],
  ["Oui mais seulement pour 60 %", "return_accept", undefined],
  ["Non, je veux 50 %", "return_decline", undefined],
  ["OK ?", "return_accept", undefined],
] as const)("Process 02 verifies the last real offer for %s", async (message, intent, action) => {
  const data = await returnFixture("Quelles sont mes options pour un retour ?");
  await prepareReturn(data, "return_options");
  await sendReturn(data);
  await followReturn(data, message);
  const r = await prepareReturn(data, intent);
  expect(r.returnStep?.action).toBe(action);
  if (!action) expect(r.status).toBe("cancelled");
});
test.each([
  "before",
  "changed",
  "multiple",
  "noAddress",
  "noDelivery",
])("Process 02 stops safely for %s", async (cause) => {
  const data = await returnFixture("Quelles sont mes options pour un retour ?");
  const { f, o, now } = data;
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (cause === "before" && settings)
      await ctx.db.patch(settings._id, { returnsActivatedAt: now + 1 });
    if (cause === "changed") await ctx.db.patch(o.orderId, { sourceUpdatedAt: now - 1 });
    if (cause === "multiple") {
      const order = await ctx.db.get(o.orderId);
      if (order) await ctx.db.patch(o.orderId, { items: [{ ...order.items[0], quantity: 2 }] });
    }
    if (cause === "noDelivery")
      await ctx.db.patch(o.shipmentId, { eventAt: undefined, milestones: undefined });
  });
  if (cause === "noAddress") vi.stubEnv("SAV_RETURN_CHINA", "");
  if (cause === "changed") await prepareReturn(data, "return_options");
  else
    expect(
      await f.t.mutation(internal.automaticReplies.claimPreparation, {
        id: (await requireRow(f))._id,
      }),
    ).toBeNull();
  expect((await requireRow(f)).status).toBe("cancelled");
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

async function incidentFixture(age = 8) {
  const { f, gmail, o, now } = await returnFixture("Bonjour, le suivi de mon colis ne bouge plus.");
  vi.stubEnv("FLOWPALLET_SAV", "test");
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (!settings) throw Error("settings");
    await ctx.db.patch(settings._id, { incidentsActivatedAt: now - 1 });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * day,
      classification: { ...classification, category: "tracking_issue", version: 2 },
    });
    await ctx.db.patch(o.orderId, { placedAt: now - 12 * day });
    await ctx.db.patch(o.shipmentId, {
      // Carrier refreshed today but the last parcel movement was earlier.
      eventAt: now,
      events: [{ time: now - age * day, description: "In transit", location: "" }],
      status: "InTransit",
      milestones: undefined,
    });
  });
  const id = (await requireRow(f))._id;
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id });
  if (!claim?.incidentInput) throw Error(`No incident: ${(await requireRow(f)).reason}`);
  const flow = {
    stage: "Shipped",
    trackingUnavailable: false,
    ticketUnavailable: false,
    checkedAt: now,
    ticket: null,
    parcels: [
      {
        number: "SYNTHETIC-NEVER-REGISTER",
        status: "InTransit",
        lastScan: now - age * day,
        confirmLocally: true,
        localNumber: "",
        carrier: "",
        localCarrier: "",
        degraded: false,
      },
    ],
  };
  await f.t.mutation(internal.automaticReplies.prepared, {
    id,
    token: claim.token,
    contextKey: claim.contextKey,
    flow,
    plan: { ...plan, customerLocale: "fr", intent: "incident" },
  });
  const reply = await requireRow(f);
  expect([reply.status, reply.reason]).toEqual(["ready", undefined]);
  const reserve = () =>
    f.t.mutation(internal.automaticReplies.reserveIncident, {
      id,
      flow: { ...flow, checkedAt: Date.now() },
      activeId: null,
    });
  expect(await reserve()).toBeNull();
  vi.setSystemTime(now + 900000);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  return { f, o, id, flow, reply, reserve };
}
test("03: 15 minutes, single case, Gmail acknowledgement, team follow-up and at most one reminder", async () => {
  const { f, o, id, reply, reserve } = await incidentFixture();
  expect(reply.incident?.reason).toBe(3);
  const caseId = (await reserve())?.open;
  if (!caseId) throw Error(`No claim ${(await requireRow(f)).reason}`);
  expect(await reserve()).toBeNull();
  expect(
    await f.t.mutation(internal.automaticReplies.finishInquiry, { caseId, ticketId: "12" }),
  ).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id });
  if (!send?.gmail) throw Error(`No Gmail ${(await requireRow(f)).reason}`);
  await f.t.mutation(internal.automaticReplies.sent, { id, token: send.token, providerId: "1" });
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
  const check = () => f.t.mutation(internal.supplierInquiries.checked, { caseId, result: "quiet" });
  expect(await check()).toBe(false);
  const c = await f.t.run((ctx) => ctx.db.get(caseId));
  if (!c?.remindAt) throw Error("No reminder");
  vi.setSystemTime(c.remindAt);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.connectionId, { syncedAt: Date.now() });
    await ctx.db.patch(o.shipmentId, { syncedAt: Date.now() });
  });
  expect(await check()).toBe(true);
  expect(await check()).toBe(false);
  await f.t.mutation(internal.supplierInquiries.reminded, { caseId, ok: true });
  expect(await check()).toBe(false);
});
test("03: an unconfirmed case blocks both client mail and repeat opening", async () => {
  const { f, id, reserve } = await incidentFixture();
  const caseId = (await reserve())?.open;
  if (!caseId) throw Error("No case");
  expect(
    await f.t.mutation(internal.automaticReplies.finishInquiry, { caseId, ticketId: null }),
  ).toBe(false);
  expect(await reserve()).toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id })).toBeNull();
});
test("03: a recent scan only needs a storefront link", async () => {
  const { reply, reserve } = await incidentFixture(2);
  expect(reply.payload?.text).toContain("la-combi-bebe.fr/pages/suivi-colis");
  expect(reply.incident?.reason).toBeUndefined();
  expect(await reserve()).toEqual({});
});
test("03: fresh movement before dispatch stops the enquiry", async () => {
  const { f, id, flow } = await incidentFixture();
  flow.parcels[0].lastScan = Date.now();
  expect(
    await f.t.mutation(internal.automaticReplies.reserveIncident, {
      id,
      flow: { ...flow, checkedAt: Date.now() },
      activeId: null,
    }),
  ).toBeNull();
  expect((await requireRow(f)).status).toBe("cancelled");
});

test.each([
  "answered",
  "changed",
  "closed",
] as const)("03: stop reminders when Flowpallet reports %s", async (result) => {
  const { f, reserve } = await incidentFixture();
  const caseId = (await reserve())?.open;
  if (!caseId) throw Error("No case");
  await f.t.mutation(internal.automaticReplies.finishInquiry, { caseId, ticketId: "12" });
  expect(await f.t.mutation(internal.supplierInquiries.checked, { caseId, result })).toBe(false);
  const c = await f.t.run((ctx) => ctx.db.get(caseId));
  expect(c?.state).toBe(result === "answered" ? "answered" : "closed");
  expect(c?.nextCheck).toBeUndefined();
});
test("03: existing Flowpallet case cannot be taken over", async () => {
  const { f, id, flow } = await incidentFixture();
  expect(
    await f.t.mutation(internal.automaticReplies.reserveIncident, {
      id,
      flow: {
        ...flow,
        checkedAt: Date.now(),
        ticket: { status: "Pending", unread: false, messages: [] },
      },
      activeId: "555",
    }),
  ).toBeNull();
  expect(await f.t.run((ctx) => ctx.db.query("supplierCases").first())).toBeNull();
});
test("03: team intervention during the delay cancels supplier opening", async () => {
  const { f, reserve } = await incidentFixture();
  await f.t.run((ctx) => ctx.db.patch(f.receiptId, { automaticReplySuppressed: true }));
  expect(await reserve()).toBeNull();
  expect(await f.t.run((ctx) => ctx.db.query("supplierCases").first())).toBeNull();
});

async function requestFixture(
  text = "Bonjour, je souhaite annuler ma commande #SYNTHETIC1001.",
  auth = "mx.google.com; dmarc=pass header.from=example.com",
  intent: "cancel" | "address" | "variant" = "cancel",
) {
  vi.setSystemTime(Date.UTC(2027, 0, 29, 18));
  const f = await fixture({ text, headers: [{ name: "authentication-results", value: auth }] });
  googleMock();
  const gmail = await link(f);
  const o = await seedOrder(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  vi.stubEnv("FLOWPALLET_SAV", "test");
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (!settings) throw Error("missing");
    await ctx.db.patch(settings._id, {
      incidentsActivatedAt: now - 1,
      changesActivatedAt: now - 1,
    });
    await ctx.db.patch(gmail._id, { lastSync: now, scanSince: undefined });
    await ctx.db.patch(o.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: now });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * day,
      classification: {
        ...classification,
        category: intent === "cancel" ? "cancellation" : "order_change",
        version: 2,
      },
    });
    await ctx.db.patch(o.orderId, { fulfillmentStatus: "UNFULFILLED" });
    await ctx.db.patch(o.shipmentId, { active: false });
  });
  const id = (await requireRow(f))._id;
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id });
  if (!claim?.change || !claim.incidentInput) throw Error(`No 04: ${(await requireRow(f)).reason}`);
  const flow = {
    stage: "Processing",
    checkedAt: now,
    parcels: [],
    trackingUnavailable: false,
    ticketUnavailable: false,
    ticket: null,
  };
  await f.t.mutation(internal.automaticReplies.prepared, {
    id,
    token: claim.token,
    contextKey: claim.contextKey,
    flow,
    target: {
      street: "1 rue Test",
      zip: "75001",
      extra: "",
      city: "Paris",
      country: "France",
      variant: "L",
    },
    plan: { ...plan, customerLocale: "fr", intent },
  });
  const reply = await requireRow(f);
  const input = claim.incidentInput;
  const reserve = () =>
    f.t.mutation(internal.automaticReplies.reserveChange, {
      id,
      input,
      meta: { kind: "cancel", digest: "hash", before: "before" },
      flow,
    });
  return { f, o, id, flow, reply, reserve, now, gmail };
}
async function requestSent() {
  const data = await requestFixture();
  const { f, id, flow, reply, reserve, now, gmail } = data;
  expect([reply.change?.kind, reply.reason]).toEqual(["cancel", undefined]);
  expect(reply.payload?.text).toContain("demandé");
  const caseId = await reserve();
  if (!caseId) throw Error(`No claim ${(await requireRow(f)).reason}`);
  expect(await reserve()).toBeNull();
  await f.t.mutation(internal.automaticReplies.finishChange, { caseId, ticketId: "123" });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id })).toBeNull();
  vi.setSystemTime(now + 900000);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  expect(
    await f.t.mutation(internal.automaticReplies.verifyChange, {
      id,
      flow: {
        ...flow,
        checkedAt: Date.now(),
        ticket: { status: "Pending", unread: false, messages: [] },
      },
      activeId: "123",
    }),
  ).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id });
  if (!send?.gmail) throw Error(`No Gmail ${(await requireRow(f)).reason}`);
  await f.t.mutation(internal.automaticReplies.sent, {
    id,
    token: send.token,
    providerId: "1",
    gmailThreadId: "thread",
  });
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
  return { ...data, caseId };
}
test("04: immediate supplier request, 15min Gmail, single reminder after 6 elapsed hours including weekends", async () => {
  const { f, caseId, now } = await requestSent();
  const check = () => f.t.mutation(internal.supplierInquiries.checked, { caseId, result: "quiet" });
  const at = now + 6 * 3600000;
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.remindAt).toBe(at);
  vi.setSystemTime(at - 1);
  expect(await check()).toBe(false);
  vi.setSystemTime(at);
  expect(await check()).toBe(true);
  expect(await check()).toBe(false);
  await f.t.mutation(internal.supplierInquiries.reminded, { caseId, ok: true });
  expect(await check()).toBe(false);
});
test("04: unconfirmed opening blocks acknowledgement and duplicate opening", async () => {
  const { f, id, reserve, now } = await requestFixture();
  const caseId = await reserve();
  if (!caseId) throw Error("No case");
  await f.t.mutation(internal.automaticReplies.finishChange, { caseId, ticketId: null });
  vi.setSystemTime(now + 900000);
  expect(await reserve()).toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id })).toBeNull();
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
});
test.each([
  "Je ne veux pas annuler ma commande.",
  "Je souhaite annuler et ouvrir un litige PayPal.",
  "Annulez seulement un article.",
  "Si le colis arrive demain, je veux annuler.",
])("04: model cannot force cancellation for %s", async (text) => {
  const { reply, reserve } = await requestFixture(text);
  expect(reply.change).toBeUndefined();
  expect(await reserve()).toBeNull();
});
test("04: forged domain does not trigger a supplier request", async () => {
  const { reply, reserve } = await requestFixture(
    undefined,
    "mx.google.com; dmarc=pass header.from=example.com.evil",
  );
  expect(reply.change?.kind).toBe("authenticate");
  expect(await reserve()).toBeNull();
});
test("04: downstream activity stops the reminder", async () => {
  const { f, caseId, now } = await requestSent();
  await f.t.mutation(internal.supplierInquiries.checked, { caseId, result: "answered" });
  vi.setSystemTime(now + 6 * 3600000);
  expect(await f.t.mutation(internal.supplierInquiries.checked, { caseId, result: "quiet" })).toBe(
    false,
  );
});
test("04: an acknowledgement, supplier text or partial refund cannot confirm a cancellation", async () => {
  const { f, caseId, id, o, gmail } = await requestSent();
  const claim = () =>
    f.t.mutation(internal.automaticReplies.claimConfirmation, {
      caseId,
      replyId: id,
      ticketId: "123",
      checkedAt: Date.now(),
    });
  await f.t.mutation(internal.supplierInquiries.checked, { caseId, result: "answered" });
  expect(await claim()).toBeNull();
  vi.setSystemTime(Date.now() + 3600000);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(gmail._id, { lastSync: Date.now() });
    await ctx.db.patch(o.orderId, {
      cancelled: true,
      financialStatus: "PARTIALLY_REFUNDED",
      refunded: "4",
    });
  });
  expect(await claim()).toBeNull();
  await f.t.run((ctx) => ctx.db.patch(o.orderId, { financialStatus: "REFUNDED", refunded: "25" }));
  const sent = await claim();
  expect(sent?.gmail.threadId).toBe("thread");
  expect(sent?.payload.text).toContain("remboursement intégral a été effectué");
  expect(await claim()).toBeNull();
  if (!sent) throw Error("missing");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: sent.id,
    token: sent.token,
    providerId: "2",
    gmailThreadId: "thread",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
});
test("04: team takeover prevents automatic confirmation", async () => {
  const { f, caseId, id, o } = await requestSent();
  const review = (await receipt(f))?.humanReview;
  if (!review) throw Error("missing");
  await f.t.run(async (ctx) => {
    await ctx.db.patch(f.receiptId, { humanReview: { ...review, editedDraft: "Team" } });
    await ctx.db.patch(o.orderId, { cancelled: true, financialStatus: "REFUNDED", refunded: "25" });
  });
  expect(
    await f.t.mutation(internal.automaticReplies.claimConfirmation, {
      caseId,
      replyId: id,
      ticketId: "123",
      checkedAt: Date.now(),
    }),
  ).toBeNull();
});
test.each([
  [
    "address",
    "Bonjour, je souhaite changer mon adresse de livraison pour 1 rue Test, 75001 Paris, France.",
  ],
  ["variant", "Bonjour, je préfère avoir la taille L."],
] as const)("04: literal %s request can trigger verification", async (intent, text) => {
  const { reply } = await requestFixture(text, undefined, intent);
  expect([reply.change?.kind, reply.reason]).toEqual([intent, undefined]);
});
test.each([
  ["address", "Changer mon adresse de livraison pour 1 rue Test, 175001 Paris, France."],
  ["variant", "Bonjour, je préfère la taille XL."],
] as const)("04: reject invented or partial %s", async (intent, text) => {
  const { reply } = await requestFixture(text, undefined, intent);
  expect(reply.change).toBeUndefined();
});

async function deadlineFixture(
  mode:
    | "pre"
    | "prep"
    | "late"
    | "condition"
    | "transit"
    | "local"
    | "today"
    | "eta"
    | "threat"
    | "negated"
    | "spoof"
    | "old",
) {
  vi.setSystemTime(Date.UTC(2027, 0, 29, 18));
  const pre = mode === "pre",
    shipped = ["transit", "local", "today", "eta"].includes(mode),
    conditional = ["condition", "transit", "spoof", "negated"].includes(mode);
  const text = pre
    ? "Si je commande aujourd’hui, arrivera-t-elle avant le 24 février ?"
    : conditional
      ? "Si je ne peux pas recevoir ma commande avant jeudi, " +
        (mode === "negated"
          ? "je ne souhaite pas annuler."
          : "je préfère l’annuler et être remboursé.")
      : "J’ai besoin de ma commande avant jeudi." +
        (mode === "threat" ? " Je vais saisir la DGCCRF." : "");
  const f = await fixture({
    text,
    headers: [
      {
        name: "authentication-results",
        value: mode === "spoof" ? "" : "mx.google.com; dmarc=pass header.from=example.com",
      },
    ],
  });
  googleMock();
  const gmail = await link(f);
  const o = pre ? null : await seedOrder(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  vi.stubEnv("FLOWPALLET_SAV", "test");
  const now = Date.now(),
    status = mode === "today" ? "OutForDelivery" : "InTransit";
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (!settings) throw Error("missing");
    await ctx.db.patch(settings._id, {
      incidentsActivatedAt: now - 1,
      changesActivatedAt: now - 1,
      deadlinesActivatedAt: mode === "old" ? now + 1 : now - 1,
    });
    await ctx.db.patch(gmail._id, { lastSync: now, scanSince: undefined });
    await ctx.db.patch(f.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: now });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * day,
      triage: {
        bucket: "sav",
        reason: pre ? "presales" : "post_purchase",
        source: "ai",
        version: 1,
      },
      classification: {
        ...classification,
        category: pre ? "presales" : conditional ? "cancellation" : "delivery_deadline",
        version: 2,
      },
    });
    if (o) {
      await ctx.db.patch(o.orderId, {
        fulfillmentStatus: shipped ? "FULFILLED" : "UNFULFILLED",
        placedAt: now - (mode === "late" ? 9 : 1) * day,
      });
      await ctx.db.patch(o.shipmentId, {
        active: shipped,
        eventAt: now,
        status,
        milestones: mode === "local" ? { localCourier: now } : undefined,
      });
    }
  });
  const id = (await requireRow(f))._id;
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id });
  const flow = {
    stage: shipped ? "Shipped" : "Processing",
    checkedAt: now,
    parcels: shipped
      ? [
          {
            number: "SYNTHETIC-NEVER-REGISTER",
            status,
            lastScan: now,
            localNumber: "",
            carrier: "",
            localCarrier: "",
            degraded: false,
            expected: mode === "eta" ? "2027-02-02" : undefined,
          },
        ]
      : [],
    trackingUnavailable: false,
    ticketUnavailable: false,
    ticket: null,
  };
  if (mode !== "old") {
    if (!claim?.deadline) throw Error(`No 05: ${(await requireRow(f)).reason}`);
    await f.t.mutation(internal.automaticReplies.prepared, {
      id,
      token: claim.token,
      contextKey: claim.contextKey,
      flow: pre ? undefined : flow,
      plan: {
        ...plan,
        intent: pre ? "before_order" : conditional ? "conditional_cancel" : "deadline",
        datePhrase: pre ? "avant le 24 février" : "avant jeudi",
        exclusive: true,
        customerLocale: "fr",
      },
    });
  }
  const reply = await requireRow(f);
  const advance = async (ms: number) => {
    vi.setSystemTime(now + ms);
    await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  };
  const reserve = () =>
    f.t.mutation(internal.automaticReplies.reserveIncident, {
      id,
      flow: { ...flow, checkedAt: Date.now() },
      activeId: null,
      before: conditional ? "orderhash" : undefined,
    });
  return { f, id, now, reply, advance, reserve };
}
test.each(["old", "spoof", "negated", "threat"] as const)("05: stop %s", async (mode) => {
  const { reply } = await deadlineFixture(mode);
  expect(reply.status).toBe("cancelled");
  expect(reply.incident).toBeUndefined();
});
test.each([
  ["pre", "devriez"],
  ["prep", "préparation"],
  ["local", "votre pays"],
  ["today", "livraison"],
  ["eta", "2 février"],
  ["transit", "retour"],
] as const)("05: %s waits 15 minutes without supplier write", async (mode, word) => {
  const { f, id, reply, advance, reserve } = await deadlineFixture(mode);
  expect([reply.status, reply.reason]).toEqual(["ready", undefined]);
  expect(reply.payload?.text).toContain(word);
  expect(reply.payload?.text).not.toMatch(/17track|Flowpallet|fournisseur/i);
  expect(reply.incident?.reason).toBeUndefined();
  await advance(899999);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id })).toBeNull();
  await advance(900000);
  if (mode !== "pre") expect(await reserve()).toEqual({});
  expect((await f.t.mutation(internal.automaticReplies.claimSend, { id }))?.gmail).toBeDefined();
});
async function openedDeadline(mode: "late" | "condition") {
  const data = await deadlineFixture(mode);
  const { f, id, reply, advance, reserve } = data;
  expect([reply.status, reply.reason]).toEqual(["ready", undefined]);
  expect(reply.incident?.urgent?.conditional).toBe(mode === "condition");
  expect(await reserve()).toBeNull();
  await advance(900000);
  const caseId = (await reserve())?.open;
  if (!caseId) throw Error(`missing case: ${(await requireRow(f)).reason}`);
  expect(await reserve()).toBeNull();
  expect(
    await f.t.mutation(internal.automaticReplies.finishInquiry, { caseId, ticketId: "123" }),
  ).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id });
  if (!send?.gmail) throw Error("no gmail");
  await f.t.mutation(internal.automaticReplies.sent, {
    id,
    token: send.token,
    providerId: "1",
    gmailThreadId: "thread",
  });
  const check = (result: "quiet" | "answered" | "impossible") =>
    f.t.mutation(internal.supplierInquiries.checked, { caseId, result, ticketId: "123" });
  return { ...data, caseId, check };
}
test("05: one reminder after 6 hours even on Saturday and no cancellation for a simple inquiry", async () => {
  const { f, now, advance, caseId, check } = await openedDeadline("late");
  expect(await check("impossible")).toBe(false);
  const ms = 900000 + 6 * 3600000;
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.remindAt).toBe(now + ms);
  await advance(ms - 1);
  expect(await check("quiet")).toBe(false);
  await advance(ms);
  expect(await check("quiet")).toBe(true);
  await f.t.mutation(internal.supplierInquiries.reminded, { caseId, ok: true });
  expect(await check("quiet")).toBe(false);
});
test("05: definite impossibility hands a single cancellation over to 04 and still requires a human refund", async () => {
  const { f, id, caseId, check } = await openedDeadline("condition");
  expect(await check("quiet")).toBe(false);
  expect(await check("impossible")).toBe(true);
  expect(await check("impossible")).toBe(false);
  await f.t.mutation(internal.supplierInquiries.cancellationRequested, { caseId, ok: true });
  expect((await requireRow(f)).change?.kind).toBe("cancel");
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
  expect(
    await f.t.query(internal.automaticReplies.changeSource, { id, refunded: true }),
  ).toBeNull();
  expect(await check("impossible")).toBe(false);
});
test("05: a human draft prevents supplier cancellation", async () => {
  const { f, check } = await openedDeadline("condition");
  const review = (await receipt(f))?.humanReview;
  if (!review) throw Error("review");
  await f.t.run((ctx) =>
    ctx.db.patch(f.receiptId, { humanReview: { ...review, editedDraft: "Team" } }),
  );
  expect(await check("impossible")).toBe(false);
});

test("05: a changed tracking status during the delay suppresses the outgoing message", async () => {
  const { f, id, advance } = await deadlineFixture("prep");
  await advance(900000);
  expect(
    await f.t.mutation(internal.automaticReplies.reserveIncident, {
      id,
      flow: {
        stage: "Shipped",
        checkedAt: Date.now(),
        parcels: [],
        trackingUnavailable: false,
        ticketUnavailable: false,
        ticket: null,
      },
      activeId: null,
    }),
  ).toBeNull();
  expect((await requireRow(f)).status).toBe("cancelled");
});
test("05: uncertainty after a conditional write never causes a retry", async () => {
  const { f, caseId, check } = await openedDeadline("condition");
  expect(await check("impossible")).toBe(true);
  await f.t.mutation(internal.supplierInquiries.cancellationRequested, { caseId, ok: false });
  expect(await check("impossible")).toBe(false);
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.state).toBe("review");
  expect((await requireRow(f)).change).toBeUndefined();
});

async function productFixture(
  mode: "ready" | "old" | "safety" | "supplier" | "changed" | "manual",
) {
  const f = await fixture({
    text:
      mode === "safety"
        ? "Cette gigoteuse est-elle certifiée ?"
        : "La doublure est-elle en flanelle ?",
  });
  googleMock();
  const gmail = await link(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  vi.stubEnv("FLOWPALLET_SAV", "test");
  const now = Date.now(),
    domain = "8vvazz-uj.myshopify.com";
  await f.t.run(async (ctx) => {
    const settings = await ctx.db.query("shopSettings").first();
    if (!settings) throw Error("Settings");
    await ctx.db.patch(settings._id, {
      incidentsActivatedAt: now - 1,
      changesActivatedAt: now - 1,
      deadlinesActivatedAt: now - 1,
      productsActivatedAt: mode === "old" ? now + 1 : now - 1,
    });
    await ctx.db.patch(gmail._id, { lastSync: now, scanSince: undefined });
    await ctx.db.patch(f.connectionId, { domain, syncedAt: now });
    await ctx.db.patch(f.receiptId, {
      triage: { bucket: "sav", reason: "presales", source: "ai", version: 1 },
      classification: { ...classification, category: "product_question", version: 2 },
    });
  });
  const id = (await requireRow(f))._id;
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id });
  if (mode === "old" || mode === "safety") {
    expect(claim).toBeNull();
    return { f, id };
  }
  if (!claim?.product) throw Error(`No 06: ${(await requireRow(f)).reason}`);
  expect(claim.product.domain).toBe(domain);
  const team = mode === "supplier";
  await f.t.mutation(internal.automaticReplies.prepared, {
    id,
    token: claim.token,
    contextKey: claim.contextKey,
    plan: {
      intent: "product_features",
      confidence: 0.99,
      requiresAction: team,
      customerLocale: "es",
    },
    product: {
      body: team ? "" : "Hola, el forro es de franela.",
      step: {
        kind: "features",
        clarification: false,
        question: team ? "Please confirm the lining material." : undefined,
        refs: [
          {
            domain,
            handle: "test",
            product: "123",
            variant: "456",
            title: "Test",
            url: "https://la-combi-bebe.fr/products/test",
            hash: "v1",
            noteAt: 0,
            flow: "null",
            label: "S",
            evidence: ["flanelle"],
          },
        ],
      },
    },
  });
  return { f, id };
}
test.each(["old", "safety"] as const)("06 excludes %s before generation", async (mode) => {
  const { f } = await productFixture(mode);
  expect((await requireRow(f)).status).toBe("cancelled");
});
test.each([
  "ready",
  "changed",
  "manual",
] as const)("06 rechecks the catalog and Gmail at intake +15min (%s)", async (mode) => {
  const { f, id } = await productFixture(mode);
  const r = await requireRow(f);
  expect(r.status).toBe("ready");
  expect(r.payload?.text).toContain("Atención");
  expect(r.nextAttemptAt).toBe(Date.now() + 900000);
  vi.setSystemTime(Date.now() + 899999);
  expect(await f.t.query(internal.automaticReplies.dueProduct, { id })).toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id })).toBeNull();
  vi.setSystemTime(Date.now() + 1);
  await f.t.run(async (ctx) => {
    const gmail = await ctx.db.query("gmailConnections").first();
    if (gmail) await ctx.db.patch(gmail._id, { lastSync: Date.now() });
  });
  expect(await f.t.query(internal.automaticReplies.dueProduct, { id })).toBeTruthy();
  await f.t.mutation(internal.automaticReplies.checkedProduct, { id, valid: mode !== "changed" });
  if (mode === "manual")
    await f.t.run(async (ctx) => {
      const k = await ctx.db.query("productKnowledge").first();
      if (k) await ctx.db.patch(k._id, { note: "Autre matière", noteAt: Date.now() });
    });
  const out = await f.t.mutation(internal.automaticReplies.claimSend, { id });
  if (mode === "ready") expect(out?.gmail).toBeDefined();
  else {
    expect(out).toBeNull();
    expect((await requireRow(f)).status).toBe("cancelled");
  }
});
test("06 supplier review, single internal reminder and scoped knowledge", async () => {
  const { f, id } = await productFixture("supplier");
  const r = await requireRow(f);
  expect(r.payload).toBeUndefined();
  expect(r.status).toBe("cancelled");
  const args = { receiptId: f.receiptId };
  const review = await f.shop.client.query(api.productKnowledge.panel, args);
  expect(review?.question).toContain("lining");
  const item = review?.items[0];
  if (!item) throw Error("Missing");
  await f.shop.client.mutation(api.productKnowledge.contacted, args);
  await expect(f.shop.client.mutation(api.productKnowledge.contacted, args)).rejects.toThrow();
  vi.setSystemTime(Date.now() + 6 * 3600000);
  await f.t.mutation(internal.productKnowledge.remind, { id });
  expect((await requireRow(f)).product?.remindedAt).toBe(Date.now());
  // The synthetic auth session lasts one hour. Rewind to test recording an earlier answer.
  vi.setSystemTime(Date.now() - 6 * 3600000 + 1000);
  await f.shop.client.mutation(api.productKnowledge.confirm, {
    ...args,
    id: item.id,
    note: "Doublure en flanelle",
    expected: 0,
  });
  const key = { shopId: f.shop.shopId, product: "123", variant: "456", hash: "v1" };
  expect((await f.t.query(internal.productKnowledge.lookup, key)).note).toContain("flanelle");
  for (const other of [{ variant: "789" }, { hash: "v2" }, { product: "321" }])
    expect((await f.t.query(internal.productKnowledge.lookup, { ...key, ...other })).note).toBe("");
  vi.setSystemTime(Date.now() + 91 * day);
  expect((await f.t.query(internal.productKnowledge.lookup, key)).note).toBe("");
});

async function refundFixture(text = "Où en est le remboursement de ma commande #SYNTHETIC1001 ?") {
  vi.setSystemTime(Date.UTC(2027, 1, 1, 12));
  const f = await fixture({
    text,
    headers: [
      {
        name: "authentication-results",
        value: "mx.google.com; dmarc=pass header.from=example.com",
      },
    ],
  });
  googleMock();
  const gmail = await link(f);
  const o = await seedOrder(f);
  vi.stubEnv("REQUIRE_EMAIL_APPROVAL", "true");
  vi.stubEnv("SAV_GMAIL_PROCESS_VERSION", String(PROCESS_VERSION));
  vi.stubEnv("FLOWPALLET_SAV", "test");
  const now = Date.now(),
    queued = await requireRow(f);
  const id = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    const m = await ctx.db.query("supportMessages").first();
    if (!s || !m) throw Error("Setup");
    await ctx.db.delete(queued._id);
    await ctx.db.patch(s._id, {
      returnsActivatedAt: now - 1,
      incidentsActivatedAt: now - 1,
      changesActivatedAt: now - 1,
      deadlinesActivatedAt: now - 1,
      productsActivatedAt: now - 1,
      refundsActivatedAt: now - 1,
    });
    await ctx.db.patch(gmail._id, { lastSync: now, scanSince: undefined });
    await ctx.db.patch(f.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: now });
    await ctx.db.patch(m._id, { gmailThreadId: "abcd" });
    await ctx.db.patch(f.receiptId, {
      classification: { ...classification, category: "refund", version: 2 },
    });
    await routeSupportReply(ctx, f.receiptId);
    await routeSupportReply(ctx, f.receiptId);
    const c = await ctx.db.query("refundCases").unique();
    if (!c) throw Error("No case");
    return c._id;
  });
  const payment = {
    state: "full" as const,
    total: 2500,
    subtotal: 2500,
    discounted: false,
    cancelled: false,
    at: now - 3600000,
    cents: 2500,
    tx: "transaction",
    card: true,
    placed: now - day,
  };
  const base = {
    kind: "status" as const,
    locale: "fr",
    confidence: 0.99,
    codeText: "",
    missingError: false,
    missingProof: false,
    alreadyChased: false,
    payment,
  };
  const claim = async () => {
    await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
    return f.t.mutation(internal.refundCases.claim, { id });
  };
  const read = () => f.t.run((ctx) => ctx.db.get(id));
  const list = () =>
    f.shop.client.query(api.refundCases.list, { organizationId: f.shop.organizationId });
  return { f, o, id, now, claim, read, list, base };
}
test("07: verify at receipt and at 15 min, send once and resolve only with proof", async () => {
  const { f, id, now, claim, read, list, base } = await refundFixture();
  const first = await claim();
  expect(first?.order?.gid).toBe("gid://shopify/Order/1");
  if (!first) throw Error("Claim");
  expect(await claim()).toBeNull();
  await f.t.mutation(internal.refundCases.finish, { id, token: first.token, a: base });
  expect((await read())?.state).toBe("ready");
  expect((await list()).items[0].scheduled).toBe(now + 900000);
  expect(await row(f)).toBeNull();
  vi.setSystemTime(now + 899999);
  expect(await claim()).toBeNull();
  vi.setSystemTime(now + 900000);
  const recheck = await claim();
  if (!recheck) throw Error("No recheck");
  await f.t.mutation(internal.refundCases.finish, { id, token: recheck.token, a: base });
  const r = await requireRow(f);
  expect(r.refund?.close).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.payload.text).toContain("25,00");
  expect(send?.payload.text).toContain("5 à 10");
  expect(send?.gmail?.strictThread).toBe(true);
  if (!send) throw Error("No send");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect((await read())?.state).toBe("done");
  expect(await claim()).toBeNull();
});
test.each([
  "dispute",
  "gesture",
  "forgot",
  "manual",
] as const)("07: %s never sends automatically", async (kind) => {
  const { f, id, claim, read, base } = await refundFixture();
  const job = await claim();
  if (!job) throw Error("Claim");
  await f.t.mutation(internal.refundCases.finish, {
    id,
    token: job.token,
    a: {
      ...base,
      kind,
      payment: { ...base.payment, state: "paid", tx: "", at: 0, cents: 0 },
      promo: { reason: "estimate", amount: 220 },
    },
  });
  const c = await read();
  expect(c?.state).toBe("review");
  if (kind === "gesture") expect(c?.cents).toBe(500);
  if (kind === "forgot") expect(c?.cents).toBe(220);
  expect(await row(f)).toBeNull();
});
test.each([
  "withdrawn",
  "human",
  "different",
  "bank",
] as const)("07: suppress changed or disputed reply (%s)", async (mode) => {
  const { f, id, now, claim, read, base } = await refundFixture();
  const job = await claim();
  if (!job) throw Error("Claim");
  await f.t.mutation(internal.refundCases.finish, {
    id,
    token: job.token,
    a: { ...base, alreadyChased: mode === "bank" },
  });
  if (mode === "human")
    await f.shop.client.mutation(api.refundCases.decideCase, {
      id,
      updated: (await read())?.updatedAt ?? 0,
      action: "dismiss",
    });
  vi.setSystemTime(now + 900000);
  const next = await claim();
  if (next)
    await f.t.mutation(internal.refundCases.finish, {
      id,
      token: next.token,
      a: {
        ...base,
        payment: {
          ...base.payment,
          state: mode === "withdrawn" ? "review" : "partial",
          cents: 1000,
        },
      },
    });
  expect(await row(f)).toBeNull();
  expect((await read())?.state).toBe(mode === "human" ? "dismissed" : "review");
});

test("07: cancellation acknowledgement, human decision, live proof and exact same thread", async () => {
  const { f, id, now, claim, list, read, base } = await refundFixture(
    "J'attends le remboursement après annulation de ma commande #SYNTHETIC1001.",
  );
  const request = {
    ...base,
    kind: "cancelled" as const,
    payment: { ...base.payment, state: "paid" as const, cancelled: true, cents: 0, at: 0, tx: "" },
  };
  vi.setSystemTime(now + 900000);
  const first = await claim();
  if (!first) throw Error("Claim");
  await f.t.mutation(internal.refundCases.finish, { id, token: first.token, a: request });
  const r = await requireRow(f);
  expect(r.refund?.wait).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  if (!send) throw Error("Send");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  expect((await receipt(f))?.humanReview?.status).toBe("open");
  const entry = (await list()).items[0];
  expect(entry.approve).toBe(true);
  await expect(
    f.shop.client.mutation(api.refundCases.decideCase, {
      id,
      updated: entry.updated,
      action: "approve",
      amount: 99,
    }),
  ).rejects.toThrow();
  await f.shop.client.mutation(api.refundCases.decideCase, {
    id,
    updated: entry.updated,
    action: "approve",
    amount: 2500,
  });
  expect((await read())?.state).toBe("watch");
  expect((await requireRow(f)).status).toBe("sent");
  vi.setSystemTime(now + 1200000);
  const next = await claim();
  if (!next) throw Error("No recheck");
  await f.t.mutation(internal.refundCases.finish, {
    id,
    token: next.token,
    a: { ...request, payment: { ...base.payment, cancelled: true, at: now + 1100000 } },
  });
  const follow = (await read())?.replyId;
  if (!follow) throw Error("Missing confirmation");
  const proof = await f.t.mutation(internal.automaticReplies.claimSend, { id: follow });
  expect(proof?.gmail?.ignoreSentId).toBe("provider");
  expect(proof?.payload.text).toContain("25,00");
});
test.each([
  "returned",
  "original",
  "accept",
  "code",
  "late",
  "risk",
  "expired",
] as const)("07: %s decision and safe draft", async (mode) => {
  const { f, o, id, now, claim, read, base } = await refundFixture(
    mode === "risk"
      ? "Débit en double. Je saisis la DGCCRF."
      : "Je souhaite un remboursement plutôt qu’un avoir.",
  );
  vi.stubEnv("SAV_RETURN_CHINA", "Test depot");
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.orderId, { destination: { country: "FR", zip: "75001", city: "Paris" } });
    await ctx.db.patch(o.shipmentId, {
      status: "Delivered",
      eventAt: now - 3600000,
      milestones: { delivered: now - 3600000 },
    });
  });
  const first = await claim();
  if (!first) throw Error("Claim");
  const kind = mode === "risk" || mode === "late" ? "status" : mode === "expired" ? "code" : mode;
  await f.t.mutation(internal.refundCases.finish, {
    id,
    token: first.token,
    a: {
      ...base,
      kind,
      missingProof: true,
      missingError: true,
      quote: { updatedAt: now, grams: 400, cents: 2199 },
      promo: mode === "expired" ? { reason: "expired", amount: 0 } : undefined,
      payment:
        kind === "status"
          ? { ...base.payment, at: now - 22 * day, placed: now - 24 * day }
          : { ...base.payment, state: "paid", tx: "", at: 0, cents: 0 },
    },
  });
  const c = await read();
  if (mode === "risk" || mode === "accept") expect(c?.state).toBe("review");
  else
    expect(c?.preview).toContain(
      {
        returned: "preuve",
        code: "capture",
        expired: "validité",
        late: "contacter votre banque",
        original: "préférence",
      }[mode],
    );
  expect(await row(f)).toBeNull();
});

test.each([439, 440])("07: accepted 02 offer must match exact cents (%i)", async (cents) => {
  const data = await returnFixture("Quelles sont mes options pour un retour ?");
  await prepareReturn(data, "return_options");
  await sendReturn(data);
  await followReturn(data, "Oui, j’accepte les 20 %.");
  const { f, now, gmail } = data;
  await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!s || !m) throw Error("Setup");
    await ctx.db.patch(s._id, { productsActivatedAt: now, refundsActivatedAt: now });
    await ctx.db.patch(m._id, {
      headers: [
        {
          name: "authentication-results",
          value: "mx.google.com; dmarc=pass header.from=example.com",
        },
      ],
      gmailThreadId: "abcd",
    });
  });
  await prepareReturn(data, "return_accept");
  await sendReturn(data);
  const c = await f.t.run((ctx) => ctx.db.query("refundCases").unique());
  expect(c?.state).toBe("watch");
  if (!c) throw Error("No case");
  expect(c.cents).toBe(440);
  vi.setSystemTime(Date.now() + 300000);
  await f.t.run((ctx) => ctx.db.patch(gmail._id, { lastSync: Date.now() }));
  const job = await f.t.mutation(internal.refundCases.claim, { id: c._id });
  if (!job?.saved) throw Error("Claim");
  await f.t.mutation(internal.refundCases.finish, {
    id: c._id,
    token: job.token,
    a: {
      ...job.saved,
      payment: {
        state: "partial",
        total: 2500,
        subtotal: 2500,
        discounted: false,
        cancelled: false,
        at: Date.now(),
        cents,
        tx: "transaction",
        card: false,
        placed: now - 35 * day,
      },
    },
  });
  const updated = await f.t.run((ctx) => ctx.db.get(c._id));
  expect(updated?.state).toBe(cents === 440 ? "ready" : "review");
  if (cents === 440) {
    expect(updated?.preview).toContain("4,40");
    expect(updated?.preview).toContain("conserver");
    expect(updated?.preview).not.toContain("5 à 10");
  }
});

const diagnosis = {
  kind: "defect" as const,
  locale: "fr",
  confidence: 0.99,
  line: 0,
  extra: 0,
  same: false,
  wantsReplacement: false,
  safeImage: false,
  clear: false,
  unsafe: false,
  mixed: false,
  asksRefund: false,
};
async function claimFixture(text = "Mon article de la commande #SYNTHETIC1001 est arrivé cassé.") {
  const { f, id: old, now, o } = await refundFixture(text);
  const id = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    if (!s) throw Error();
    await ctx.db.delete(old);
    await ctx.db.patch(s._id, { claimsActivatedAt: now - 1 });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * day,
      classification: { ...classification, category: "product_issue", version: 2 },
    });
    await routeSupportReply(ctx, f.receiptId);
    await routeSupportReply(ctx, f.receiptId);
    const c = await ctx.db.query("productClaims").unique();
    if (!c) throw Error("Missing");
    return c._id;
  });
  const lock = async () => {
    await f.t.run(async (ctx) => {
      const g = await ctx.db.query("gmailConnections").first();
      if (g) await ctx.db.patch(g._id, { lastSync: Date.now() });
      await ctx.db.patch(f.connectionId, { syncedAt: Date.now() });
    });
    return f.t.mutation(internal.claimCases.lock, { id });
  };
  const read = () => f.t.run((ctx) => ctx.db.get(id));
  const prepare = async (action: "ask" | "refund" | "opened" = "ask") => {
    const j = await lock();
    if (!j) throw Error(`Missing lock ${(await read())?.note}`);
    const a =
      action === "refund"
        ? { ...diagnosis, kind: "refund" as const, asksRefund: true }
        : action === "opened"
          ? { ...diagnosis, kind: "missing" as const }
          : diagnosis;
    const data = {
      id,
      token: j.token,
      a,
      action,
      note: "Test",
      cents: 2500,
      s:
        action === "opened"
          ? {
              item: "item",
              quantity: 1 as const,
              kind: "missing" as const,
              key: "aaaabbbbccccdddd",
            }
          : undefined,
      fingerprint: "fixed",
    };
    await f.t.mutation(internal.claimCases.finish, data);
    return data;
  };
  return { f, id, lock, read, prepare, now, o };
}
test("08: 15 minute queue, Gmail only, sent once, photo follow-up", async () => {
  const { f, lock, read, prepare, now } = await claimFixture();
  const data = await prepare();
  expect((await read())?.state).toBe("scheduled");
  expect(await row(f)).toBeNull();
  vi.setSystemTime(now + 899999);
  expect(await lock()).toBeNull();
  vi.setSystemTime(now + 900000);
  const j = await lock();
  if (!j) throw Error();
  expect(await lock()).toBeNull();
  await f.t.mutation(internal.claimCases.finish, { ...data, token: j.token });
  const r = await requireRow(f);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.payload.text).toContain("photo");
  expect(send?.payload.text).not.toContain("numéro");
  expect(send?.gmail?.strictThread).toBe(true);
  if (!send) throw Error();
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  expect((await read())?.state).toBe("photos");
  expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
  expect(await lock()).toBeNull();
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  vi.setSystemTime(now + 960000);
  const next = await f.t.run(async (ctx) => {
    const old = await ctx.db.get(f.receiptId);
    const m = await ctx.db.query("supportMessages").first();
    if (!old || !m?.conversationId) throw Error();
    const { _id, _creationTime, ...base } = old;
    const { _id: mid, _creationTime: mt, ...message } = m;
    const nextId = await ctx.db.insert("emailReceipts", {
      ...base,
      key: "receipt-next",
      humanReview: undefined,
      receivedAt: Date.now(),
      ticketVisible: true,
    });
    await ctx.db.patch(old._id, { ticketVisible: false });
    await ctx.db.patch(m.conversationId, { ticketReceiptId: nextId, status: "open" });
    await ctx.db.insert("supportMessages", {
      ...message,
      messageId: "<second@example.com>",
      receivedAt: Date.now(),
      receiptId: nextId,
      attachmentCount: 1,
      text: "Voici la photo de la commande #SYNTHETIC1001.",
    });
    await routeSupportReply(ctx, nextId);
    return ctx.db
      .query("productClaims")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", nextId))
      .unique();
  });
  if (!next) throw Error("Missing photo follow-up");
  const follow = await f.t.mutation(internal.claimCases.lock, { id: next._id });
  expect(follow?.previous).toBe("defect");
  expect(follow?.count).toBe(1);
});
test.each([
  true,
  false,
])("08: new inbound or manual takeover veto a scheduled reply (%s)", async (manual) => {
  const { f, id, lock, read, prepare, now } = await claimFixture();
  await prepare();
  if (manual) await f.shop.client.mutation(api.claimCases.takeover, { id });
  else
    await f.t.run(async (ctx) => {
      const m = await ctx.db.query("supportMessages").first();
      if (!m) throw Error();
      const { _id, _creationTime, ...base } = m;
      await ctx.db.insert("supportMessages", {
        ...base,
        receiptId: undefined,
        receivedAt: now + 1,
        messageId: "<new@example.com>",
      });
    });
  vi.setSystemTime(now + 900000);
  expect(await lock()).toBeNull();
  expect((await read())?.state).toBe("review");
  expect(await row(f)).toBeNull();
});
test("08: immediate safety alert without a send", async () => {
  const { f, read, lock } = await claimFixture("Mon bébé s’est blessé, je contacte la DGCCRF.");
  expect((await read())?.kind).toBe("danger");
  expect((await read())?.state).toBe("review");
  expect(await lock()).toBeNull();
  expect(await row(f)).toBeNull();
  expect(
    (await f.shop.client.query(api.claimCases.list, { organizationId: f.shop.organizationId }))[0]
      ?.urgent,
  ).toBe(true);
});
test("08: reserve supplier side effects only once, reminders at 6 and 24 hours then human takeover", async () => {
  const { f, id, read, lock, prepare, now } = await claimFixture();
  const data = await prepare("opened");
  vi.setSystemTime(now + 900000);
  const j = await lock();
  if (!j) throw Error();
  const open = { id, token: j.token, effect: "open" as const, photos: [] };
  expect(await f.t.mutation(internal.claimCases.reserve, open)).toBe(true);
  expect(await f.t.mutation(internal.claimCases.reserve, open)).toBe(false);
  await f.t.mutation(internal.claimCases.finish, { ...data, token: j.token, ticketId: "123" });
  const r = await requireRow(f);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  if (!send) throw Error("Send");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  expect((await read())?.state).toBe("open");
  for (const [h, effect] of [
    [6, "six"],
    [24, "day"],
  ] as const) {
    vi.setSystemTime(now + 900000 + h * 3600000);
    const poll = await lock();
    if (!poll) throw Error(`Poll ${h} ${(await read())?.note}`);
    const op = { id, token: poll.token, effect };
    expect(await f.t.mutation(internal.claimCases.reserve, op)).toBe(true);
    expect(await f.t.mutation(internal.claimCases.reserve, op)).toBe(false);
    await f.t.mutation(internal.claimCases.finish, {
      id,
      token: poll.token,
      a: data.a,
      poll: true,
      note: "Test",
    });
  }
  expect((await read())?.state).toBe("review");
  expect((await read())?.reminders).toBe(2);
  expect(await lock()).toBeNull();
});
test("08: refund acknowledged but never performed", async () => {
  const { f, lock, prepare, now } = await claimFixture();
  const data = await prepare("refund");
  vi.setSystemTime(now + 900000);
  const j = await lock();
  if (!j) throw Error();
  await f.t.mutation(internal.claimCases.finish, { ...data, token: j.token });
  const r = await requireRow(f);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  if (!send) throw Error();
  expect(send.payload.text).toContain("demande de remboursement");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  const c = await f.t.run((ctx) => ctx.db.query("refundCases").unique());
  expect(c?.approvedBy).toBeUndefined();
  expect(c?.cents).toBe(2500);
  expect(c?.eligible).toBe(false);
});

import type { Assessment } from "./lib/identificationPolicy";
import type { Matches } from "./lib/identificationShopify";

const buyer09: Assessment = {
  intent: "missing",
  locale: "fr",
  confidence: 0.99,
  unsafe: false,
  debited: false,
  proof: false,
  noEmail: false,
  alreadyChecked: false,
  mismatch: false,
  name: "",
  date: "",
  phone: "",
  alternate: "",
  zip: "",
  reference: "",
  knowsContact: false,
  noName: false,
  noZip: false,
  noDate: false,
};
async function lookupFixture(
  mode: "prep" | "absent" | "sent" | "unknown" | "attachment" | "unsigned" | "before" = "prep",
  text = "Bonjour, je n’ai reçu aucune confirmation de commande.",
) {
  const { f, id: old, now, o } = await refundFixture(text);
  const id = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first(),
      m = await ctx.db.query("supportMessages").first();
    if (!s || !m) throw Error();
    await ctx.db.delete(old);
    await ctx.db.patch(s._id, {
      claimsActivatedAt: now - 1,
      identificationActivatedAt: mode === "before" ? now + 1 : now - 1,
    });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * day,
      classification: { ...classification, category: "order_confirmation", version: 2 },
    });
    if (mode === "attachment") await ctx.db.patch(m._id, { attachmentCount: 1 });
    if (mode === "unsigned") await ctx.db.patch(m._id, { headers: [] });
    if (mode === "unknown") await ctx.db.patch(o.orderId, { email: "unrelated@example.org" });
    if (mode === "absent") await ctx.db.patch(o.orderId, { email: undefined });
    if (mode === "prep" || mode === "absent") {
      await ctx.db.patch(o.orderId, { fulfillmentStatus: "UNFULFILLED" });
      await ctx.db.patch(o.shipmentId, { active: false });
    } else await ctx.db.patch(o.shipmentId, { eventAt: now - 15000 });
    await routeSupportReply(ctx, f.receiptId);
    await routeSupportReply(ctx, f.receiptId);
    return (await ctx.db.query("orderInquiries").unique())?._id;
  });
  const lock = async () => {
    if (!id) throw Error("No case");
    await f.t.run(async (ctx) => {
      const g = await ctx.db.query("gmailConnections").first();
      if (g) await ctx.db.patch(g._id, { lastSync: Date.now() });
    });
    return f.t.mutation(internal.orderInquiries.lock, { id });
  };
  const read = () => f.t.run((ctx) => (id ? ctx.db.get(id) : Promise.resolve(null)));
  const live: Matches = {
    history: false,
    truncated: false,
    rows:
      mode === "unknown"
        ? []
        : [
            {
              gid: "gid://shopify/Order/1",
              same: true,
              ref: false,
              absent: false,
              paid: true,
              updated: now,
              status: mode === "prep" || mode === "absent" ? "UNFULFILLED" : "FULFILLED",
              number: mode === "prep" || mode === "absent" ? undefined : "SYNTHETIC-NEVER-REGISTER",
            },
          ],
  };
  const step = async (a: Assessment = buyer09, data = live) => {
    const j = await lock();
    if (!id || !j) throw Error(`Missing lock ${(await read())?.note}`);
    await f.t.mutation(internal.orderInquiries.finish, { id, token: j.token, a, live: data });
  };
  return { f, id, now, o, read, step, lock, live };
}
test.each([
  "missing",
  "account",
  "resend",
] as const)("09: verified %s reply, only once, on Gmail at 15 min and closed after send", async (intent) => {
  const { f, lock, read, step, now } = await lookupFixture();
  const a = { ...buyer09, intent };
  await step(a);
  expect((await read())?.state).toBe("scheduled");
  expect(await row(f)).toBeNull();
  vi.setSystemTime(now + 899999);
  expect(await lock()).toBeNull();
  vi.setSystemTime(now + 900000);
  await step(a);
  const r = await requireRow(f);
  expect(r.identification?.close).toBe(true);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.payload.text).toContain("#SYNTHETIC1001");
  expect(send?.payload.text).toContain(
    intent === "account" ? "espace client" : intent === "resend" ? "récapitulatif" : "préparation",
  );
  expect(send?.payload.text).not.toMatch(/PRIVATE|avons renvoyé|@|Flowpallet/);
  expect(send?.gmail?.strictThread).toBe(true);
  if (!send) throw Error();
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "provider",
    gmailThreadId: "abcd",
  });
  expect((await read())?.state).toBe("done");
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});
test("09: shipment requires live matching tracking and storefront URL", async () => {
  const { live, step, read, now, f } = await lookupFixture("sent");
  await step();
  expect((await read())?.preview).toContain("https://");
  expect((await read())?.preview).not.toMatch(/17track|myshopify|PRIVATE/);
  vi.setSystemTime(now + 900000);
  live.rows[0].number = "CHANGED";
  await step(buyer09, live);
  expect((await read())?.state).toBe("review");
  expect(await row(f)).toBeNull();
});
test.each([
  "otherShop",
  "missing",
  "change",
] as const)("09: no order information in %s request", async (intent) => {
  const { step, read } = await lookupFixture("unknown");
  await step({ ...buyer09, intent, knowsContact: true });
  const c = await read();
  expect(c?.action).toBe(intent === "missing" ? "ask" : intent === "change" ? "change" : "shop");
  expect(c?.preview).not.toMatch(/SYNTHETIC|@|téléphone|numéro de commande|PRIVATE/);
});
test("09: identity mismatch and missing address force manual verification", async () => {
  const { step, read, live, f } = await lookupFixture();
  live.rows[0].same = false;
  live.rows[0].absent = true;
  await step({ ...buyer09, noEmail: true }, live);
  expect((await read())?.state).toBe("review");
  expect((await read())?.note).toContain("Adresse absente");
  expect(await row(f)).toBeNull();
  const rows = await f.shop.client.query(api.orderInquiries.list, {
    organizationId: f.shop.organizationId,
  });
  expect(rows[0]?.url).toMatch(/^https:\/\/admin.shopify.com\/store\//);
});
test("09: masked payment proof only after identification attempts", async () => {
  const { step, read } = await lookupFixture(
    "unknown",
    "Je suis Test Client, le 25 janvier j’ai été débité. Code postal 75001.",
  );
  await step({
    ...buyer09,
    debited: true,
    knowsContact: true,
    name: "Test Client",
    date: "25 janvier",
    zip: "75001",
  });
  expect((await read())?.action).toBe("proof");
  expect((await read())?.preview).toContain("masquer");
});
test.each(["unsigned", "attachment", "before"] as const)("09: block %s", async (mode) => {
  const { f, read, lock, id } = await lookupFixture(mode);
  if (mode === "before") {
    expect(id).toBeNull();
    expect((await row(f))?.identification).toBeUndefined();
    return;
  } else {
    expect(await lock()).toBeNull();
    expect((await read())?.state).toBe("review");
  }
  expect(await row(f)).toBeNull();
});
test.each([
  "manual",
  "unpaid",
  "multiple",
  "new",
  "settings",
  "outdated",
] as const)("09: veto %s at send time", async (mode) => {
  const { f, read, lock, step, live, now, o } = await lookupFixture();
  await step();
  if (mode === "manual")
    await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  if (mode === "settings")
    await f.t.run(async (ctx) => {
      const s = await ctx.db.query("shopSettings").first();
      if (s) await ctx.db.patch(s._id, { identificationActivatedAt: undefined });
    });
  if (mode === "outdated")
    await f.t.run((ctx) => ctx.db.patch(o.orderId, { sourceUpdatedAt: now + 2 }));
  if (mode === "new")
    await f.t.run(async (ctx) => {
      const m = await ctx.db.query("supportMessages").first();
      if (!m) throw Error();
      const { _id, _creationTime, ...base } = m;
      await ctx.db.insert("supportMessages", {
        ...base,
        receiptId: undefined,
        receivedAt: now + 5,
        messageId: "<another@example.com>",
      });
    });
  vi.setSystemTime(now + 900000);
  if (mode === "unpaid" || mode === "multiple") {
    if (mode === "unpaid") live.rows[0].paid = false;
    else live.rows.push({ ...live.rows[0], gid: "gid://shopify/Order/2" });
    await step(buyer09, live);
  } else expect(await lock()).toBeNull();
  expect((await read())?.state).toBe("review");
  expect(await row(f)).toBeNull();
});

test.each([
  true,
  false,
])("09: explicit approval requires synced email and a fresh Shopify match (%s)", async (match) => {
  const { f, id, now, o, read, step, live } = await lookupFixture(
    "absent",
    "Bonjour, j’ai oublié mon e-mail pour la commande #SYNTHETIC1001.",
  );
  if (!id) throw Error();
  const a = { ...buyer09, intent: "change" as const, noEmail: true, reference: "SYNTHETIC1001" };
  Object.assign(live.rows[0], { same: false, absent: true, ref: true });
  await step(a);
  expect((await read())?.state).toBe("review");
  expect((await read())?.correction).toBe(true);
  const confirm = () => f.shop.client.mutation(api.orderInquiries.confirmCorrection, { id });
  await expect(confirm()).rejects.toThrow("SyncRequired");
  vi.setSystemTime(now + 60000);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.orderId, { email: "client@example.com", sourceUpdatedAt: now + 60000 });
    const r = await ctx.db.get(f.receiptId);
    if (r?.humanReview)
      await ctx.db.patch(f.receiptId, {
        humanReview: { ...r.humanReview, job: undefined, requiresTeamAction: true },
      });
  });
  expect(await row(f)).toBeNull();
  await confirm();
  await expect(confirm()).rejects.toThrow("Unavailable");
  Object.assign(live.rows[0], { same: true, absent: false, updated: now + 60000 });
  await step(a);
  expect((await read())?.state).toBe("scheduled");
  vi.setSystemTime(now + 900000);
  live.rows[0].same = match;
  await step(a);
  if (!match) {
    expect((await read())?.state).toBe("review");
    expect(await row(f)).toBeNull();
    return;
  }
  const r = await requireRow(f);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.payload.text).toContain("désormais");
});

import { type Assessment as Closing, closingText, eligible } from "./lib/closurePolicy";

const ack: Closing = {
  intent: "thanks",
  confidence: 0.99,
  requiresDecision: false,
  pending: false,
  unsafe: false,
  locale: "fr",
  amountCents: 0,
};
async function closingFixture(text = "Merci beaucoup !", variant = "normal") {
  const { f, id, now, o } = await refundFixture(text);
  const base = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first(),
      m = await ctx.db.query("supportMessages").first(),
      r = await ctx.db.get(f.receiptId);
    if (!s || !m?.conversationId || !r) throw Error();
    const conversationId = m.conversationId;
    if (variant !== "pending") await ctx.db.delete(id);
    await ctx.db.patch(s._id, {
      claimsActivatedAt: now - 1,
      identificationActivatedAt: now - 1,
      closuresActivatedAt: variant === "before" ? now + 1 : now - 1,
    });
    const prior = await ctx.db.insert("emailReceipts", {
      organizationId: r.organizationId,
      shopId: r.shopId,
      routeId: r.routeId,
      key: "prior",
      triage: r.triage,
      envelopeFrom: r.envelopeFrom,
      envelopeTo: r.envelopeTo,
      sha256: r.sha256,
      rawSize: 10,
      receivedAt: now - 10000,
      expiresAt: r.expiresAt,
      attempts: 1,
      nextAttemptAt: now,
      status: "processed",
      updatedAt: now - 10000,
      humanReview: {
        reason: "auto_reply_disabled",
        status: variant === "case" ? "open" : "waiting_customer",
        requiresTeamAction: variant === "case",
        createdAt: now - 9000,
        updatedAt: now - 9000,
      },
    });
    const gmail = await ctx.db.query("gmailConnections").first();
    if (!gmail) throw Error();
    const input = {
      domain: "8vvazz-uj.myshopify.com",
      shopId: r.shopId,
      gid: "gid://shopify/Order/1",
      name: "#SYNTHETIC1001",
    };
    const replyId = await ctx.db.insert("automaticReplies", {
      revision: 1,
      conversationId,
      shopId: r.shopId,
      receiptId: prior,
      status: "sent",
      createdAt: now - 10000,
      attempts: 1,
      nextAttemptAt: now,
      expiresAt: r.expiresAt,
      providerId: "SYNTHETIC",
      gmailConnectionId: gmail._id,
      sentAt: now - 5000,
      ticketStatusAfterReply: variant === "case" ? "open" : "waiting_customer",
      incident:
        variant === "case"
          ? { input, reason: 5, fingerprint: "mock", number: "SYNTHETIC-NEVER-REGISTER" }
          : undefined,
      payload: {
        text:
          variant === "offer"
            ? "Nous vous proposons 40 % du prix. Acceptez-vous ?"
            : "Voici les informations demandées.",
        from: gmail.mailbox,
        to: ["client@example.com"],
        reply_to: gmail.mailbox,
        subject: "Re: Suivi",
        headers: {},
      },
    });
    if (variant === "case")
      await ctx.db.insert("supplierCases", {
        replyId,
        shopId: r.shopId,
        gid: input.gid,
        input,
        reason: 5,
        fingerprint: "mock",
        state: "open",
        ticketId: "1234",
        note: "open",
        openedAt: now - 2000,
        nextCheck: now + 1200000,
      });
    if (variant === "payment")
      await ctx.db.patch(o.orderId, { financialStatus: "REFUNDED", refunded: "25.00" });
    if (variant === "attachment") await ctx.db.patch(m._id, { attachmentCount: 1 });
    await ctx.db.patch(r._id, {
      classification: {
        ...classification,
        category: "closure",
        confidence: variant === "low" ? 0.979 : 0.99,
      },
      humanReview:
        variant === "case"
          ? {
              reason: "auto_reply_disabled",
              status: "open",
              requiresTeamAction: true,
              createdAt: now,
              updatedAt: now,
            }
          : undefined,
    });
    await routeSupportReply(ctx, f.receiptId);
    await routeSupportReply(ctx, f.receiptId);
    return {
      conversationId,
      receiptId: f.receiptId,
      token: (await ctx.db.get(f.receiptId))?.closure?.token ?? "",
    };
  });
  const { conversationId, ...args } = base;
  const claim = async (ms = 900000) => {
    vi.setSystemTime(now + ms);
    await f.t.run(async (ctx) => {
      const g = await ctx.db.query("gmailConnections").first();
      if (g) await ctx.db.patch(g._id, { lastSync: Date.now() });
    });
    return f.t.mutation(internal.closures.claim, args);
  };
  const finish = (a: Closing = ack, payment?: number, notified?: boolean) =>
    f.t.mutation(internal.closures.finish, { ...args, a, payment, notified });
  const status = () => f.t.run(async (ctx) => (await ctx.db.get(conversationId))?.status);
  return { f, args, claim, finish, status, o, now, conversationId };
}
test.each([
  "thanks",
  "short",
  "satisfied",
] as const)("10 silent %s after 15 min and no earlier", async (intent) => {
  const { f, claim, finish, status } = await closingFixture(
    intent === "short" ? "👍" : "Merci, parfait !",
  );
  expect(await claim(899999)).toBeNull();
  expect(await claim()).not.toBeNull();
  expect(await claim()).toBeNull();
  await finish({ ...ack, intent });
  expect(await status()).toBe("closed");
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect(await row(f)).toBeNull();
});
test.each([
  "received",
  "solved",
  "praise",
  "found",
] as const)("10 %s in original thread, close after success only", async (intent) => {
  const { f, claim, finish, status } = await closingFixture(
    "Quelle bonne nouvelle, il est arrivé !",
  );
  expect(await claim()).not.toBeNull();
  await finish({ ...ack, intent });
  await finish({ ...ack, intent });
  const r = await requireRow(f);
  expect(await status()).toBe("open");
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.gmail?.strictThread).toBe(true);
  expect(send?.payload.text).not.toMatch(/\bavis\b|review|https:|SYNTHETIC|Flowpallet/i);
  if (!send) throw Error();
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    providerId: "sent",
    token: send.token,
  });
  expect(await status()).toBe("closed");
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
});
test.each([
  "before",
  "low",
  "attachment",
  "offer",
  "cancel",
  "new",
  "settings",
  "pending",
  "team",
  "customer",
  "risk",
  "mixed",
  "edited",
  "low2",
])("10 safeguards %s", async (v) => {
  const { f, claim, finish, status, args, now } = await closingFixture(
    v === "mixed" ? "Merci, mais il manque un article." : "Merci !",
    v,
  );
  if (v === "before" || v === "low") {
    expect(args.token).toBe("");
    return;
  }
  if (v === "cancel")
    await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  const j = await claim();
  if (v === "cancel" || v === "attachment") {
    expect(j).toBeNull();
    return;
  }
  expect(j).not.toBeNull();
  await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first(),
      m = await ctx.db.query("supportMessages").first();
    if (!s || !m) throw Error();
    if (v === "settings") await ctx.db.patch(s._id, { closuresActivatedAt: undefined });
    if (v === "edited") await ctx.db.patch(m._id, { updatedAt: now + 1 });
    if (v === "new") {
      const { _id, _creationTime, ...base } = m;
      await ctx.db.insert("supportMessages", {
        ...base,
        receiptId: undefined,
        messageId: "<new@example.com>",
        receivedAt: now + 8,
      });
    }
  });
  await finish({
    ...ack,
    confidence: v === "low2" ? 0.97 : 1,
    unsafe: v === "risk",
    intent: v === "team" || v === "customer" ? v : "thanks",
  });
  expect(await row(f)).toBeNull();
  expect(await status()).toBe(v === "customer" ? "pending" : "open");
  if (v === "customer") expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
});
test.each([
  undefined,
  1000,
  2500,
])("10 refund requires full coherent evidence %s", async (cents) => {
  const { claim, finish, status } = await closingFixture(
    "Mon remboursement est bien arrivé, merci.",
    "payment",
  );
  expect(await claim()).not.toBeNull();
  await finish({ ...ack, intent: "refunded" }, cents);
  expect(await status()).toBe(cents === 2500 ? "closed" : "open");
});
test("10 one supplier reservation and no client reply before verified receipt notification", async () => {
  const { claim, finish, status, f } = await closingFixture("J’ai retrouvé mon colis !", "case");
  expect((await claim())?.supplier?.ticketId).toBe("1234");
  const a = { ...ack, intent: "found" as const };
  expect(await finish(a)).toBe("notify");
  expect(await finish(a)).toBeNull();
  expect(await status()).toBe("open");
  expect(await row(f)).toBeNull();
  await finish(a, undefined, true);
  const c = await f.t.run((ctx) => ctx.db.query("supplierCases").first());
  expect(c?.state).toBe("closed");
  expect(c?.nextCheck).toBeUndefined();
  const r = await requireRow(f);
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).not.toBeNull();
});
test("10 no solicitation or data in localized copy, no silent acceptance", () => {
  for (const lang of ["fr", "es", "de", "en", "it", "nl", "pt"] as const)
    for (const intent of ["praise", "received", "solved", "found"] as const) {
      expect(closingText(intent, lang)).not.toMatch(/\bavis\b|review|https?:|@/);
    }
  for (const body of [
    "Merci mais mon colis manque",
    "Thanks, but I still need help",
    "OK pour 40 %",
    "Merci de me rembourser",
    "Vielen Dank, aber wie geht es weiter?",
    "Gracias, quiero cambiarlo?",
  ])
    expect(eligible(ack, body)).toBe(false);
});

test("10 an actual new inbound reopens a silently resolved conversation and keeps its history", async () => {
  const data = await closingFixture();
  await data.claim();
  await data.finish();
  expect(await data.status()).toBe("closed");
  const original = data.f;
  await followReturn(data, "Je souhaite effectuer un retour.");
  expect(await data.status()).toBe("open");
  expect((await receipt(original))?.ticketVisible).toBe(false);
  expect((await receipt(data.f))?.ticketVisible).toBe(true);
  expect((await receipt(data.f))?.closure).toBeUndefined();
  expect((await receipt(data.f))?.classification?.category).toBe("return_exchange");
});
test("10 outstanding payments stay visible for the team on a followup", async () => {
  const { claim, finish, f } = await closingFixture("Merci, j’attends votre retour.", "pending");
  await f.t.run(async (ctx) => {
    const c = await ctx.db.query("refundCases").first(),
      older = await ctx.db.query("automaticReplies").first();
    if (!c || !older) throw Error();
    await ctx.db.patch(older.receiptId, { ticketVisible: false });
    await ctx.db.patch(c._id, { receiptId: older.receiptId, state: "review" });
  });
  await claim();
  await finish({ ...ack, intent: "team", pending: true });
  const list = await f.shop.client.query(api.refundCases.list, {
    organizationId: f.shop.organizationId,
  });
  expect(list.items[0]?.receiptId).toBe(f.receiptId);
  expect(list.items[0]?.approve).toBe(false);
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
});
test.each([
  "thanks",
  "found",
] as const)("10 pending inquiry on %s and no retry on ambiguous write", async (intent) => {
  const { claim, finish, status, f, args } = await closingFixture(
    intent === "thanks" ? "Merci." : "Colis retrouvé",
    "case",
  );
  await claim();
  await finish({ ...ack, intent });
  if (intent === "found") await f.t.mutation(internal.closures.expire, args);
  expect(await claim()).toBeNull();
  expect(await status()).toBe("open");
  expect((await f.t.run((ctx) => ctx.db.query("supplierCases").first()))?.state).toBe("open");
  expect(await row(f)).toBeNull();
});
test("10 a changed thread before dispatch vetoes the warm reply", async () => {
  const { claim, finish, f, status } = await closingFixture("Je suis ravie, il est magnifique !");
  await claim();
  await finish({ ...ack, intent: "praise" });
  const r = await requireRow(f);
  await f.t.run(async (ctx) => {
    const m = await ctx.db.query("supportMessages").first();
    if (!m) throw Error();
    await ctx.db.patch(m._id, { updatedAt: Date.now() });
  });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  expect(await status()).toBe("open");
  expect((await receipt(f))?.closure?.state).toBe("review");
});
async function parcelFixture(
  dest: "CN" | "FR" | "ES" = "CN",
  count = 1,
  text = "Voici ma preuve de dépôt de retour #SYNTHETIC1001.",
) {
  const f0 = await refundFixture(text);
  const { f, now, id, o } = f0;
  vi.stubEnv("SAV_RETURN_CHINA", "Test depot");
  vi.stubEnv("SAV_RETURN_FR", "Test France");
  vi.stubEnv("SAV_RETURN_ES", "Test Spain");
  const job = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").unique(),
      m = await ctx.db.query("supportMessages").first();
    if (!s || !m?.conversationId) throw Error("Setup");
    await ctx.db.delete(id);
    await ctx.db.patch(s._id, { closuresActivatedAt: now - 1, parcelsActivatedAt: now - 1 });
    await ctx.db.patch(o.orderId, {
      placedAt: now - 18 * day,
      destination: { country: dest === "ES" ? "ES" : "FR", zip: "28001", city: "City" },
    });
    await ctx.db.patch(o.shipmentId, {
      status: "Delivered",
      eventAt: now - 12 * day,
      milestones: { delivered: now - 12 * day },
    });
    await ctx.db.patch(m._id, { attachmentCount: count });
    await ctx.db.patch(f.receiptId, {
      classification: {
        ...classification,
        category: "return_exchange",
        reason: "Le client transmet un justificatif ou poursuit un retour en cours.",
        version: 2,
      },
    });
    await ctx.db.insert("returnParcels", {
      shopId: f.shop.shopId,
      organizationId: f.shop.organizationId,
      orderId: o.orderId,
      generation: "g1",
      conversationId: m.conversationId,
      receiptId: f.receiptId,
      destination: dest,
      stage: "waiting",
      updatedAt: now - 5000,
      note: "Test",
    });
    await routeSupportReply(ctx, f.receiptId);
    await routeSupportReply(ctx, f.receiptId);
    const c = await ctx.db.query("refundCases").unique();
    if (!c?.parcelJob) throw Error("Route");
    return c._id;
  });
  const assessment: import("./lib/parcelPolicy").Analysis = {
    kind: "proof",
    locale: "fr",
    confidence: 0.99,
    unsafe: false,
    ordinary: true,
    priorProof: false,
    missing: "",
    destination: dest,
    clear: true,
    number: "RR987654321FR",
    order: "#SYNTHETIC1001",
    posted: "2027-01-30",
  };
  const payment = { ...f0.base.payment, state: "paid" as const, tx: "", cents: 0, at: 0 };
  const finish = async (
    patch: Partial<typeof assessment> = {},
    scan?: import("./lib/parcelPolicy").Scan,
    full = false,
  ) => {
    await f.t.run(async (ctx) => {
      const g = await ctx.db.query("gmailConnections").unique();
      if (g) await ctx.db.patch(g._id, { lastSync: Date.now() });
    });
    const j = await f.t.mutation(internal.refundCases.claim, { id: job });
    if (!j?.parcel) throw Error(`No parcel job ${(await f.t.run((ctx) => ctx.db.get(job)))?.note}`);
    await f.t.mutation(internal.refundCases.finish, {
      id: job,
      token: j.token,
      a: {
        ...f0.base,
        kind: "returned",
        payment: full ? f0.base.payment : payment,
        assessment: { ...assessment, ...patch },
        scan,
      },
    });
    return await f.t.run((ctx) => ctx.db.get(job));
  };
  const get = () => f.t.run((ctx) => ctx.db.query("returnParcels").unique());
  const list = () =>
    f.shop.client.query(api.returnParcels.list, { organizationId: f.shop.organizationId });
  return { f, job, now, get, list, finish };
}
test.each([
  "CN",
  "FR",
  "ES",
] as const)("11: %s proof, 15 minutes, no payment or duplicate", async (d) => {
  const { f, job, now, get, list, finish } = await parcelFixture(d);
  expect((await finish())?.state).toBe("ready");
  expect((await get())?.stage).toBe("refund");
  expect((await list()).items[0].busy).toBe(true);
  vi.setSystemTime(now + 899999);
  expect(await f.t.mutation(internal.refundCases.claim, { id: job })).toBeNull();
  vi.setSystemTime(now + 900000);
  await finish();
  const r = await requireRow(f);
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(send?.gmail?.strictThread).toBe(true);
  expect(send?.payload.text).toContain("traitement du remboursement");
  if (!send) throw Error("missing");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: r._id,
    token: send.token,
    providerId: "synthetic",
  });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  const x = (await list()).items[0];
  expect(x.canApprove).toBe(true);
  expect(x.canCheck).toBe(false);
  expect(x.approved).toBe(false);
  expect(x.proof).toBe(f.receiptId);
  await expect(
    f.shop.client.mutation(api.returnParcels.update, {
      id: x.id,
      action: "approve",
      amount: 2501,
      updated: x.updated,
    }),
  ).rejects.toThrow();
  const y = (await list()).items[0];
  expect(y.canApprove).toBe(true);
  await f.shop.client.mutation(api.returnParcels.update, {
    id: x.id,
    action: "approve",
    amount: 2500,
    updated: y.updated,
  });
  expect((await get())?.stage).toBe("refund");
  expect((await get())?.approvedBy).toBeTruthy();
});
test.each([
  "mixed",
  "wrong",
  "identity",
  "amount",
  "date",
  "ambiguous",
  "prior",
  "unsafe",
  "outbound",
  "repeat",
] as const)("11: manual hold %s", async (k) => {
  const { f, get, finish } = await parcelFixture();
  const p = await get();
  if (!p) throw Error("missing");
  if (k === "repeat")
    await f.t.run((ctx) => ctx.db.patch(p._id, { requested: true, receiptId: f.receiptId }));
  if (k === "outbound")
    await f.t.run(async (ctx) => {
      const s = await ctx.db.query("orderShipments").first();
      if (s) await ctx.db.patch(s._id, { number: "RR987654321FR" });
    });
  const c = await finish(
    k === "mixed"
      ? { unsafe: true }
      : k === "wrong"
        ? { destination: "ES" }
        : k === "identity"
          ? { order: "9999" }
          : k === "date"
            ? { posted: "2028-01-01" }
            : k === "ambiguous"
              ? { confidence: 0.9 }
              : k === "prior"
                ? { kind: "unclear", priorProof: true }
                : k === "unsafe"
                  ? { number: "abc" }
                  : k === "amount"
                    ? { kind: "manual" }
                    : k === "repeat"
                      ? { kind: "unclear", priorProof: true }
                      : {},
  );
  expect(c?.state).toBe("review");
  expect(await row(f)).toBeNull();
});
test("11: delivered scan triggers physical check, alert at 24 h, then only full payment completes", async () => {
  const { f, finish, get, now } = await parcelFixture(
    "FR",
    0,
    "Numéro du retour RR987654321FR pour #SYNTHETIC1001",
  );
  await finish();
  expect((await get())?.proof).toBeUndefined();
  const p = await get();
  if (!p) throw Error("missing");
  await f.t.run((ctx) => ctx.db.patch(p._id, { lease: "owned" }));
  await f.t.mutation(internal.returnParcels.apply, {
    id: p._id,
    lease: "expired",
    full: 2500,
    problem: false,
  });
  expect((await get())?.stage).toBe("transit");
  await f.t.mutation(internal.returnParcels.apply, {
    id: p._id,
    lease: "owned",
    scan: { registered: true, status: "Delivered", movement: now - 3600000 },
    problem: false,
  });
  expect((await get())?.stage).toBe("delivered");
  expect((await get())?.alert).toBeUndefined();
  vi.setSystemTime(now + 23 * 3600000);
  await f.t.run((ctx) => ctx.db.patch(p._id, { lease: "2" }));
  await f.t.mutation(internal.returnParcels.apply, { id: p._id, lease: "2", problem: true });
  expect((await get())?.alert).toContain("24 h");
  await f.t.run((ctx) => ctx.db.patch(p._id, { lease: "3" }));
  await f.t.mutation(internal.returnParcels.apply, {
    id: p._id,
    lease: "3",
    full: 2500,
    problem: false,
  });
  expect((await get())?.stage).toBe("done");
});
test.each([
  "form",
  "unclear",
  "posted",
  "arrival",
  "delay",
  "refund",
  "incomplete",
  "label",
] as const)("11: %s is routed once, with the right facts", async (kind) => {
  const { f, job, get, finish, now } = await parcelFixture(
    "FR",
    ["form", "unclear", "incomplete"].includes(kind) ? 1 : 0,
    "Bonjour, voici les informations pour le retour #SYNTHETIC1001.",
  );
  const p = await get();
  if (!p) throw Error();
  const inTransit = kind === "arrival" || kind === "delay";
  if (inTransit)
    await f.t.run((ctx) =>
      ctx.db.patch(p._id, {
        stage: "transit",
        number: "RR987654321FR",
        registered: true,
        posted: now - 9 * day,
      }),
    );
  if (kind === "incomplete")
    await f.t.run(async (ctx) => {
      const o = await ctx.db.query("shopifyOrders").unique();
      if (o) await ctx.db.patch(o._id, { items: [...o.items, { ...o.items[0], id: "item2" }] });
    });
  if (kind === "label")
    await f.t.run(async (ctx) => {
      const c = await ctx.db.get(job);
      if (!c?.orderId) throw Error();
      await ctx.db.patch(p._id, { destination: "CN" });
      await ctx.db.insert("automaticReplies", {
        shopId: c.shopId,
        receiptId: await ctx.db.insert(
          "emailReceipts",
          await (async () => {
            const r = await ctx.db.get(f.receiptId);
            if (!r) throw Error();
            const { _id, _creationTime, ...rest } = r;
            return { ...rest, key: "previous-incoming", receivedAt: now - day };
          })(),
        ),
        conversationId: c.conversationId,
        revision: c.revision,
        processVersion: PROCESS_VERSION,
        createdAt: now - day,
        expiresAt: now + day,
        nextAttemptAt: now - day,
        status: "sent",
        attempts: 1,
        providerId: "previous",
        sentAt: now - day,
        returnStep: {
          action: "instructions",
          firstAt: now - day,
          notifiedAt: now - day,
          orderId: c.orderId,
          cents: 2500,
        },
        payload: {
          from: "fixture@gmail.com",
          to: ["client@example.com"],
          reply_to: "fixture@gmail.com",
          headers: {},
          subject: "Retour",
          text: "Test depot",
        },
      });
    });
  const facts = {
    kind,
    number: "",
    posted: "",
    destination: "",
    missing: kind === "incomplete" ? "item" : "",
    clear: kind === "form",
  };
  const snapshot = inTransit
    ? { status: "InTransit", registered: true, movement: now - (kind === "delay" ? 7 : 1) * day }
    : undefined;
  const initial = await finish(facts, snapshot, kind === "refund");
  expect(initial?.state).toBe("ready");
  const expected = {
    form: "Test France",
    unclear: "plus nette",
    posted: "photo du reçu",
    arrival: "en transit",
    delay: "pas progressé",
    refund: "25,00",
    incomplete: "Quel article",
    label: "à votre charge",
  };
  expect(initial?.preview).toContain(expected[kind]);
  if (kind === "delay") expect((await get())?.alert).toContain("7 jours");
  vi.setSystemTime(now + 900000);
  const rechecked = await finish(facts, snapshot, kind === "refund");
  expect(rechecked?.replyId).toBeTruthy();
  const r = await requireRow(f);
  expect(
    (await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id }))?.payload.text,
  ).toContain(expected[kind]);
});
test("11: a human cancels a pending message with no send", async () => {
  const { f, finish, job, now } = await parcelFixture();
  await finish();
  await f.shop.client.mutation(api.automaticReplies.cancel, { receiptId: f.receiptId });
  vi.setSystemTime(now + 900000);
  expect(await f.t.mutation(internal.refundCases.claim, { id: job })).toBeNull();
  expect(await row(f)).toBeNull();
});

test.each([
  "scan",
  "number",
  "order",
  "repeat",
])("refresh shipment draft safely at send time: %s", async (kind) => {
  const f = await fixture({ text: "Où est ma commande #SYNTHETIC1001 ?" });
  const o = await seedOrder(f);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: Date.now() });
    await ctx.db.patch(o.shipmentId, { eventAt: Date.now() - 60000, number: "TRACK12345" });
  });
  const r = await ready(f, { ...plan, intent: "status" });
  expect(r.status).toBe("ready");
  await f.t.run(async (ctx) => {
    if (kind === "order") await ctx.db.patch(o.orderId, { cancelled: true });
    await ctx.db.patch(o.shipmentId, {
      eventAt: Date.now() - 5000,
      events: [{ time: Date.now() - 5000, description: "New scan", location: "" }],
      ...(kind === "number" ? { number: "TRACK54321" } : {}),
    });
  });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id })).toBeNull();
  if (kind === "number" || kind === "order") {
    expect((await requireRow(f)).status).toBe("cancelled");
    return;
  }
  expect(await requireRow(f)).toMatchObject({
    _id: r._id,
    status: "queued",
    attempts: 0,
    trackingRefreshed: true,
  });
  expect((await requireRow(f)).payload).toBeUndefined();
  const refreshed = await ready(f, { ...plan, intent: "status" }, false);
  expect(refreshed.nextAttemptAt).toBe(Date.now());
  if (kind === "repeat")
    await f.t.run((ctx) =>
      ctx.db.patch(o.shipmentId, {
        eventAt: Date.now(),
        events: [{ time: Date.now(), description: "Next scan", location: "" }],
      }),
    );
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: r._id });
  expect(!!claim).toBe(kind === "scan");
  expect((await requireRow(f)).attempts).toBe(kind === "scan" ? 1 : 0);
});
test.each([
  true,
  false,
])("lower confidence only with confirmed tracking identity (%s)", async (verified) => {
  const f = await fixture({
    headers: verified
      ? [
          {
            name: "authentication-results",
            value: "amazonses.com; dmarc=pass header.from=example.com",
          },
        ]
      : [],
    text: "Où est ma commande #SYNTHETIC1001 ?",
  });
  const o = await seedOrder(f);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: Date.now() });
    await ctx.db.patch(f.receiptId, { classification: { ...classification, confidence: 0.87 } });
  });
  const r = await requireRow(f);
  const claim = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  expect(!!claim).toBe(verified);
});
test("a verified follow-up adds the new scan date after a previous reply", async () => {
  const f = await fixture({ text: "Où est ma commande #SYNTHETIC1001 ?" });
  const o = await seedOrder(f);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(o.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: Date.now() });
    await ctx.db.patch(o.shipmentId, { eventAt: Date.now() - 60000, number: "TRACK12345" });
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!m) throw Error("missing");
    const { _id, _creationTime, ...base } = m;
    await ctx.db.insert("supportMessages", {
      ...base,
      receiptId: undefined,
      expiresAt: Date.now() + 86400000,
      direction: "outbound",
      to: [m.from],
      from: m.to[0],
      text: "Votre commande est en préparation",
      receivedAt: Date.now() - 3600000,
    });
  });
  const r = await ready(f, { ...plan, intent: "status" });
  expect(r.payload?.text).toContain("Dernière mise à jour");
});
test.each([
  "same",
  "otherShop",
  "distinct",
  "otherBuyer",
])("hold duplicate requests without merging threads (%s)", async (mode) => {
  const f = await fixture({
    text: "Bonjour, ma commande #2207 est encore en acheminement, aucun livreur et Noël arrive très vite. Pouvez-vous m’aider ?",
  });
  const b = await f.t.run(async (ctx) => {
    const r = await ctx.db.get(f.receiptId);
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!m?.conversationId || !r) throw Error("missing");
    const c = await ctx.db.get(m.conversationId);
    const shop = await ctx.db.get(r.shopId);
    if (!c || !shop) throw Error("missing");
    const { _id, _creationTime, ...base } = r;
    const { _id: cid, _creationTime: ct, ...conv } = c;
    const { _id: mid, _creationTime: mt, ...msg } = m;
    const { _id: sid, _creationTime: st, ...store } = shop;
    const shopId =
      mode === "otherShop"
        ? await ctx.db.insert("shops", { ...store, slug: "other-shop" })
        : r.shopId;
    const id = await ctx.db.insert("emailReceipts", {
      ...base,
      shopId,
      key: "duplicate",
      receivedAt: Date.now() + 1000,
    });
    const address = mode === "otherBuyer" ? "other@fixture.example" : m.from.address;
    const conversationId = await ctx.db.insert("supportConversations", {
      ...conv,
      shopId,
      customerEmail: address,
      ticketReceiptId: id,
      autoReplyReservedAt: undefined,
    });
    await ctx.db.insert("supportMessages", {
      ...msg,
      shopId,
      conversationId,
      from: { address },
      receiptId: id,
      receivedAt: Date.now() + 1000,
      text:
        mode === "distinct"
          ? "Commande #2208 où est la commande ?"
          : mode === "same"
            ? "Bonjour pour la commande #2207, toujours en acheminement, pas de livreur et Noël arrive vite. Pouvez-vous m’aider ?"
            : m.text,
    });
    await routeSupportReply(ctx, id);
    return ctx.db.get(id);
  });
  expect(b?.relatedRequest).toBe(["same", "otherShop"].includes(mode) ? f.receiptId : undefined);
  if (mode === "otherShop") expect((await receipt(f))?.automationBlock).toBe("duplicate_request");
  if (mode === "same") {
    expect((await receipt(f))?.automationBlock).toBeUndefined();
    if (!b) throw Error();
    const row = await requireRow(f);
    const { orderId, shipmentId } = await seedOrder(f);
    const primary = f.receiptId;
    const reconcile = () => f.t.mutation(internal.savTickets.reconcileCopies, { primary });
    const now = Date.now();
    const h = { reason: "automatic_rule" as const, createdAt: now, updatedAt: now };
    await f.t.run(async (ctx) => {
      await ctx.db.patch(f.connectionId, { domain: "8vvazz-uj.myshopify.com" });
      await ctx.db.patch(orderId, { name: "#2207" });
      await ctx.db.patch(shipmentId, { number: "YT1234567891234567" });
      await ctx.db.patch(primary, { humanReview: { ...h, status: "waiting_customer" } });
      await ctx.db.patch(b._id, { humanReview: { ...h, status: "open" } });
    });
    expect(await reconcile()).toBe(0);
    const payload = {
      from: "sav@example.org",
      to: ["client@example.com"],
      reply_to: "sav@example.org",
      subject: "Re: Suivi",
      text: "https://la-combi-bebe.fr/pages/suivi-colis?nums=YT1234567891234567",
      headers: {},
    };
    await f.t.run((ctx) =>
      ctx.db.patch(row._id, {
        payload,
        status: "sent",
        sendProvider: "gmail",
        providerId: "confirmed",
        sentAt: now,
      }),
    );
    expect(await reconcile()).toBe(0);
    await f.t.run((ctx) =>
      ctx.db.patch(row._id, {
        sentAt: now + 2000,
        payload: { ...payload, to: ["other@example.com"] },
      }),
    );
    expect(await reconcile()).toBe(0);
    await f.t.run((ctx) => ctx.db.patch(row._id, { payload }));
    expect(
      await f.t.mutation(internal.savTickets.reconcileCopies, { primary, preview: true }),
    ).toBe(1);
    await f.t.run(async (ctx) => {
      const a = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", primary))
        .first();
      const copy = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", b._id))
        .first();
      if (!a || !copy) throw Error();
      await ctx.db.patch(primary, {
        classification: { ...classification, version: 2, category: "order_status" },
      });
      await ctx.db.patch(b._id, {
        classification: { ...classification, version: 2, category: "delivery_deadline" },
      });
      await ctx.db.patch(a._id, {
        subject: "RE: Bestellung #2207 bestätigt",
        text: "Könntet ihr das Plüschtier so schnell wie möglich versenden?\n-------- Ursprüngliche Nachricht --------Von: Shop\nBestellung #2207\n   Paypal\n",
      });
      await ctx.db.patch(copy._id, {
        subject: "Bestellung 2207",
        text: "Ich bitte um schnelle Versendung des Artikels, wegen Weihnachten",
      });
    });
    expect(
      await f.t.mutation(internal.savTickets.reconcileCopies, { primary, preview: true }),
    ).toBe(1);
    await f.t.run(async (ctx) => {
      const a = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", primary))
        .first();
      if (!a) throw Error();
      await ctx.db.patch(a._id, { text: a.text + "Paypal dispute" });
    });
    expect(await reconcile()).toBe(0);
    await f.t.run(async (ctx) => {
      const a = await ctx.db
        .query("supportMessages")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", primary))
        .first();
      if (!a) throw Error();
      await ctx.db.patch(a._id, { text: a.text?.replace("Paypal dispute", "") });
    });
    expect(await reconcile()).toBe(1);
    expect(await reconcile()).toBe(0);
    expect((await f.t.run((ctx) => ctx.db.get(b._id)))?.humanReview?.status).toBe("resolved");
    expect((await receipt(f))?.humanReview?.status).toBe("waiting_customer");
  }
});

test("operator replay cannot claim a live automated inquiry or override a stale review", async () => {
  const { f, flow, id } = await incidentFixture();
  const args = {
    receiptId: f.receiptId,
    generatedAt: Date.now(),
    flow: { ...flow, checkedAt: Date.now() },
    kind: "stalled" as const,
  };
  await expect(f.t.mutation(internal.automaticReplies.releaseInquiry, args)).rejects.toThrow(
    "ReviewChanged",
  );
  await expect(
    f.t.mutation(internal.automaticReplies.releaseInquiry, { ...args, confirm: "stale" }),
  ).rejects.toThrow("ReviewChanged");
  expect((await requireRow(f))._id).toBe(id);
  expect(await f.t.run((ctx) => ctx.db.query("supplierCases").first())).toBeNull();
});

async function followUpFixture() {
  const f = await fixture({
    headers: [
      {
        name: "authentication-results",
        value: "mx.google.com; dmarc=pass header.from=example.com",
      },
    ],
  });
  googleMock();
  const gmail = await link(f);
  const a = await requireRow(f);
  vi.setSystemTime(Date.now() + AUTO_REPLY_DELAY);
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    if (!s) throw Error();
    await ctx.db.patch(s._id, { parcelsActivatedAt: now - 1, reassessmentSince: now });
    await ctx.db.patch(f.connectionId, { domain: "8vvazz-uj.myshopify.com", syncedAt: now });
    await ctx.db.patch(gmail._id, { lastSync: now });
    await ctx.db.patch(a._id, { status: "cancelled", reason: "human_required" });
    await ctx.db.patch(f.receiptId, {
      humanReview: {
        status: "open",
        reason: "automatic_unavailable",
        createdAt: now,
        updatedAt: now,
        requiresTeamAction: true,
      },
    });
  });
  return f;
}
test.each([
  "ok",
  "draft",
  "duplicate",
  "uncertain",
  "tooEarly",
  "refund",
  "edited",
  "shopDisabled",
])("re-evaluate latest receipt without sending twice: %s", async (kind) => {
  const f = await followUpFixture();
  const id = f.receiptId;
  if (kind === "tooEarly") vi.setSystemTime(Date.now() - 1);
  const a = await requireRow(f);
  const r = await receipt(f);
  if (!r?.humanReview) throw Error();
  const h = r.humanReview;
  await f.t.run(async (ctx) => {
    if (kind === "uncertain") await ctx.db.patch(a._id, { status: "uncertain", attempts: 1 });
    if (kind === "duplicate") await ctx.db.patch(id, { automationBlock: "duplicate_request" });
    if (kind === "draft")
      await ctx.db.patch(id, { humanReview: { ...h, editedDraft: "en cours" } });
    if (kind === "refund")
      await ctx.db.patch(id, { classification: { ...classification, category: "refund" } });
    if (kind === "shopDisabled") await ctx.db.patch(f.shop.shopId, { status: "disabled" });
  });
  const s = await f.t.query(internal.reassessment.source, { id });
  if (kind !== "ok" && kind !== "edited") {
    expect(s.reason).not.toBeNull();
    return;
  }
  expect(s.reason).toBeNull();
  if (s.reason !== null) throw Error(s.reason);
  const args = {
    id,
    key: s.key,
    started: Date.now(),
    result: {
      reason: "ready",
      intent: "ask",
      language: "fr",
      text: "Pourriez-vous nous communiquer votre numéro de commande ?",
      confidence: 0.97,
    },
  };
  expect(await f.t.mutation(internal.reassessment.finish, args)).toBe("queued");
  expect(await f.t.mutation(internal.reassessment.finish, args)).toBe("changed");
  const created = await f.t.run((ctx) => ctx.db.query("automaticReplies").order("desc").first());
  if (!created?.reassessment) throw Error();
  if (kind === "edited")
    await f.t.run((ctx) => ctx.db.patch(id, { humanReview: { ...h, editedDraft: "stop" } }));
  const sent = await f.t.mutation(internal.automaticReplies.claimSend, { id: created._id });
  if (kind === "edited") expect(sent).toBeNull();
  else expect(sent?.gmail).toMatchObject({ strictThread: true });
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: created._id })).toBeNull();
});

test.each([
  "fresh",
  "reviewed",
  "changed",
  "wrongName",
  "wrongAmount",
  "otherEmail",
  "unconditional",
  "unsigned",
  "duplicate",
])("missing email confirmation after dispatch: %s", async (kind) => {
  const f = await followUpFixture();
  const id = f.receiptId;
  const a = await requireRow(f);
  const { orderId, shipmentId } = await seedOrder(f);
  const now = Date.now();
  const date = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris" })
    .format(now - day)
    .replaceAll("/", " ");
  const reviewed = kind === "reviewed";
  vi.stubEnv("TRACK17_API_KEY", "test");
  await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").unique(),
      m = await ctx.db.query("supportMessages").first();
    if (!s || !m) throw Error();
    await ctx.db.delete(a._id);
    await ctx.db.patch(s._id, {
      identificationActivatedAt: now - day,
      claimsActivatedAt: now - day,
      refundsActivatedAt: now - day,
      productsActivatedAt: now - day,
      reassessmentSince: now - day,
      autoReplyActivatedAt: reviewed ? now : now - day,
      autoReplyRevision: 1,
    });
    await ctx.db.patch(id, {
      classification: { ...classification, category: "order_confirmation", version: 2 },
      autoReplyEligibility: { eligible: true, revision: reviewed ? 0 : 1 },
    });
    await ctx.db.patch(orderId, {
      email: kind === "otherEmail" ? "other@example.org" : undefined,
      recipientName: "alice martin",
      total: kind === "wrongAmount" ? "25.40" : "25.49",
    });
    if (kind === "duplicate") {
      const order = await ctx.db.get(orderId);
      if (!order) throw Error();
      const { _creationTime, _id, ...fields } = order;
      await ctx.db.insert("shopifyOrders", { ...fields, gid: "gid://shopify/Order/2" });
    }
    await ctx.db.patch(shipmentId, { status: "Unavailable" });
    await ctx.db.patch(m._id, {
      from: { ...m.from, name: kind === "wrongName" ? "Alice Bernard" : "Alice Martin" },
      headers: kind === "unsigned" ? [] : m.headers,
      attachmentCount: 1,
      subject: "Commande introuvable",
      text: undefined,
      html:
        "<p>J’ai effectué une commande le " +
        date +
        " d’un montant de 25 € 49. Je n’ai reçu aucun mail de confirmation. Paiement ci-joint.</p>Merci de me rembourser " +
        (kind === "unconditional"
          ? "immédiatement."
          : "puisque la commande est introuvable. Merci pour votre retour."),
    });
    if (!reviewed) {
      await routeSupportReply(ctx, id);
      const review = (await ctx.db.get(id))?.humanReview;
      if (["fresh", "changed"].includes(kind)) {
        expect(await ctx.db.query("orderInquiries").first()).toBeNull();
        expect(review?.job).toBeDefined();
        expect((await ctx.db.get(shipmentId))?.storefrontTrackingRequestedAt).toBe(now);
      }
      // The scheduled draft has finished before the 15-minute sweep.
      if (review) await ctx.db.patch(id, { humanReview: { ...review, job: undefined } });
    }
  });
  if (reviewed)
    expect((await f.t.query(internal.reassessment.source, { id })).reason).toBe("policy_changed");
  const args = { id, reviewedMissingOrder: reviewed ? orderId : undefined };
  const x = await f.t.query(internal.reassessment.source, args);
  if (!["fresh", "reviewed", "changed"].includes(kind)) {
    expect(x.reason).not.toBeNull();
    return;
  }
  expect(x.reason).toBeNull();
  if (x.reason !== null) throw Error(x.reason);
  expect(x.missing).toBe(true);
  expect(
    await f.t.mutation(internal.reassessment.finish, {
      ...args,
      key: x.key,
      started: now,
      result: {
        reason: "ready",
        intent: "missing_contact_shipped",
        confidence: 1,
        language: "fr",
        text: "Votre commande est expédiée.",
      },
    }),
  ).toBe("queued");
  const row = await requireRow(f);
  if (kind === "changed")
    await f.t.run((ctx) => ctx.db.patch(orderId, { email: "other@example.org" }));
  const sent = await f.t.mutation(internal.automaticReplies.claimSend, { id: row._id });
  if (kind === "changed") expect(sent).toBeNull();
  else expect(sent?.gmail).toMatchObject({ strictThread: true });
  if (kind === "fresh" && sent) {
    const claim = { id: row._id, preview: false };
    expect(await f.t.mutation(internal.orderContact.claim, claim)).toBeNull();
    await f.t.mutation(internal.automaticReplies.sent, {
      id: row._id,
      token: sent.token,
      providerId: "provider",
      gmailThreadId: "thread",
    });
    expect(await f.t.mutation(internal.orderContact.claim, claim)).toBeNull();
    await f.t.run((ctx) =>
      ctx.db.patch(f.connectionId, { scopes: ["read_orders", "read_discounts", "write_orders"] }),
    );
    expect(
      await f.t.mutation(internal.orderContact.claim, { ...claim, preview: true }),
    ).toMatchObject({ to: "client@example.com", order: { _id: orderId } });
    expect(await f.t.mutation(internal.orderContact.claim, claim)).toMatchObject({
      to: "client@example.com",
    });
    expect(await f.t.mutation(internal.orderContact.claim, claim)).toBeNull();
    await f.t.mutation(internal.orderContact.finish, { id: row._id, confirmed: true });
    expect((await f.t.run((ctx) => ctx.db.get(orderId)))?.email).toBe("client@example.com");
  }
});

test("reassessment keeps a fixed window past page one while the 15 minute threshold moves", async () => {
  const f = await followUpFixture();
  const now = Date.now();
  const ids = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").unique();
    const r = await ctx.db.get(f.receiptId);
    if (!s || !r) throw Error();
    await ctx.db.patch(s._id, { reassessmentSince: now - day });
    const { _id, _creationTime, ...base } = r;
    await ctx.db.patch(f.receiptId, { ticketVisible: false });
    const ids = [];
    for (let i = 0; i < 62; i++) {
      const receivedAt = now - AUTO_REPLY_DELAY + (i - 60) * 100;
      ids.push(
        await ctx.db.insert("emailReceipts", {
          ...base,
          key: "receipt-" + i,
          receivedAt,
          ticketVisible: true,
          reassessment: i < 60 ? { at: now, attempts: 1, reason: "protected" } : undefined,
        }),
      );
    }
    return ids;
  });
  await f.t.mutation(internal.reassessment.sweep, {});
  const jobs = () =>
    f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").order("desc").take(20));
  const next = (await jobs()).find(
    (x) => x.name.includes("reassessment") && x.name.endsWith(":sweep"),
  );
  if (!next) throw Error("missing second page");
  vi.setSystemTime(now + 500);
  await f.t.mutation(internal.reassessment.sweep, next.args[0]);
  const evaluated = (await jobs())
    .filter((x) => x.name.endsWith(":evaluate"))
    .map((x) => x.args[0].id);
  expect(evaluated).toEqual([ids[60]]);
});

test.each([
  "conditional",
  "firm",
  "edited",
  "other",
  "refundReview",
  "confirmation",
  "dispute",
  "multiple",
  "noAction",
])("verified transit reassessment: %s", async (kind) => {
  const f = await followUpFixture();
  const id = f.receiptId;
  const { orderId, shipmentId } = await seedOrder(f);
  const firm = ["firm", "refundReview", "dispute"].includes(kind);
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const m = await ctx.db.query("supportMessages").first();
    if (!m?.conversationId) throw Error();
    await ctx.db.patch(id, {
      classification: {
        ...classification,
        version: 2,
        category: firm ? "refund" : "tracking_issue",
        needsReview: firm,
      },
    });
    await ctx.db.patch(m._id, {
      subject: kind === "confirmation" ? "Pedido N°0UI51ZZ68" : "Livraison",
      text: firm
        ? "Toujours rien reçu je souhaite un remboursement" +
          (kind === "dispute" ? " et saisir la DGCCRF" : "")
        : kind === "noAction"
          ? "Bonjour, où en est mon colis ?"
          : "Necesito información o cancelaré el pedido.",
    });
    if (kind === "other") await ctx.db.patch(orderId, { email: "other@example.net" });
    if (kind === "multiple") {
      const shipment = await ctx.db.get(shipmentId);
      if (!shipment) throw Error();
      const { _id, _creationTime, ...fields } = shipment;
      await ctx.db.insert("orderShipments", { ...fields, number: "SECOND" });
    }
    if (kind === "refundReview")
      await ctx.db.insert("refundCases", {
        receiptId: id,
        conversationId: m.conversationId,
        shopId: f.shop.shopId,
        organizationId: f.shop.organizationId,
        orderId,
        generation: "g1",
        kind: "manual",
        state: "review",
        note: "Review",
        eligible: false,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      });
  });
  const s = await f.t.query(internal.reassessment.source, { id });
  if (["other", "multiple", "dispute"].includes(kind)) {
    expect(s.reason).not.toBeNull();
    return;
  }
  if (s.reason !== null) throw Error(s.reason);
  expect(s.transit).toBe(kind !== "noAction");
  if (kind === "noAction") return;
  expect(s.reviewingRefund).toBe(kind === "refundReview");
  expect(s.confirmation).toBe(kind === "confirmation" ? "0UI51ZZ68" : undefined);
  const result = {
    reason: "ready",
    intent: firm ? "transit_request" : "transit_update",
    language: "fr",
    text: "Suivi vérifié",
    confidence: 0.99,
  };
  expect(
    await f.t.mutation(internal.reassessment.finish, { id, result, key: s.key, started: now }),
  ).toBe("queued");
  const row = await f.t.run((ctx) => ctx.db.query("automaticReplies").order("desc").first());
  if (!row?.reassessment) throw Error();
  if (kind === "edited") await f.t.run((ctx) => ctx.db.patch(shipmentId, { status: "Delivered" }));
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: row._id });
  if (kind === "edited") {
    expect(claim).toBeNull();
    return;
  }
  if (!claim) throw Error("claim");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: row._id,
    token: claim.token,
    providerId: "synthetic",
  });
  const review = (await receipt(f))?.humanReview;
  expect(review?.status).toBe(firm ? "open" : "waiting_customer");
  if (firm) expect(review?.requiresTeamAction).toBe(true);
  if (kind === "refundReview")
    expect((await f.t.run((ctx) => ctx.db.query("refundCases").first()))?.state).toBe("review");
  expect((await f.t.query(internal.reassessment.source, { id })).reason).not.toBeNull();
});

test("answered logistics inquiry keeps polling, hands off on a manual takeover", async () => {
  const { f, id, reserve } = await incidentFixture();
  const caseId = (await reserve())?.open;
  if (!caseId) throw Error();
  await f.t.mutation(internal.automaticReplies.finishInquiry, { caseId, ticketId: "12" });
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id });
  if (!send?.gmail) throw Error();
  await f.t.mutation(internal.automaticReplies.sent, { id, token: send.token, providerId: "1" });
  const status = (result: "answered" | "quiet" | "holding") =>
    f.t.mutation(internal.supplierInquiries.checked, { caseId, ticketId: "12", result });
  expect(await status("answered")).toBe(false);
  const c = await f.t.run((ctx) => ctx.db.get(caseId));
  expect(c?.state).toBe("answered");
  expect(c?.nextCheck).toBeGreaterThan(Date.now());
  expect(await status("quiet")).toBe(false);
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.state).toBe("answered");
  expect(await status("holding")).toBe(false);
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.state).toBe("open");
  await f.t.run(async (ctx) => {
    const r = await ctx.db.get(f.receiptId);
    if (!r?.humanReview) throw Error();
    await ctx.db.patch(f.receiptId, { humanReview: { ...r.humanReview, editedDraft: "Team" } });
    await ctx.db.patch(caseId, { nextCheck: Date.now() });
  });
  await f.t.mutation(internal.supplierInquiries.scan, {});
  expect((await f.t.run((ctx) => ctx.db.get(caseId)))?.nextCheck).toBeUndefined();
  expect((await receipt(f))?.humanReview?.editedDraft).toBe("Team");
});
test("two simple requests for prompt dispatch qualify, a deadline or refund does not", () => {
  expect(
    dispatchChaser(
      "Könntet ihr das Plüschtier so schnell wie möglich versenden?Mit Freundlichen Grüßen Lisa Müller\n-----",
    ),
  ).toBe(true);
  expect(
    dispatchChaser(
      "Ich bitte um schnelle Versendung des Artikels, wegen Weihnachten Mit Freundlichen Grüßen Lisa Müller",
    ),
  ).toBe(true);
  expect(dispatchChaser("Ich bitte um schnelle Versendung, sonst Stornierung")).toBe(false);
  expect(dispatchChaser("Ich bitte um schnelle Versendung bis zum 21.12.")).toBe(false);
});

test("do not ask mixed script presales spam for order information", async () => {
  const f = await followUpFixture();
  await f.t.run(async (ctx) => {
    const m = await ctx.db.query("supportMessages").first();
    if (!m) throw Error();
    await ctx.db.patch(f.receiptId, {
      classification: { ...classification, version: 2, category: "presales" },
    });
    await ctx.db.patch(m._id, { text: "ı ωαηηα ρυяcнαsє" });
  });
  expect((await f.t.query(internal.reassessment.source, { id: f.receiptId })).reason).toBe(
    "classification_review",
  );
});
test.each([
  "ok",
  "changed",
  "unconfirmed",
  "existing",
])("withdrawal at label creation only requests collection evidence: %s", async (kind) => {
  const f = await followUpFixture(),
    id = f.receiptId;
  const { shipmentId } = await seedOrder(f);
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const m = await ctx.db.query("supportMessages").first();
    const settings = await ctx.db.query("shopSettings").first();
    if (!m || !settings) throw Error();
    await ctx.db.patch(settings._id, { incidentsActivatedAt: now - day });
    await ctx.db.patch(id, {
      classification: { ...classification, version: 2, confidence: 0.99, category: "cancellation" },
    });
    await ctx.db.patch(m._id, {
      gmailThreadId: "12345",
      subject: "Commande #SYNTHETIC1001",
      text: "Je veux annuler ma commande.",
    });
    await ctx.db.patch(shipmentId, { status: "InfoReceived", registered: true });
  });
  const s = await f.t.query(internal.reassessment.source, { id });
  if (s.reason !== null) throw Error(s.reason);
  expect(s.labelInquiryEnabled).toBe(true);
  const flow = {
    stage: "Shipped",
    trackingUnavailable: false,
    ticketUnavailable: false,
    checkedAt: now,
    ticket: null,
    parcels: [
      {
        number: "SYNTHETIC-NEVER-REGISTER",
        status: "InfoReceived",
        lastScan: now,
        confirmLocally: true,
        localNumber: "",
        carrier: "",
        localCarrier: "",
        degraded: false,
      },
    ],
  };
  const result = {
    reason: "ready",
    intent: "pickup_inquiry",
    confidence: 0.99,
    language: "fr",
    text: "Vérification en cours",
    pickupFingerprint: flowFingerprint(flow),
  };
  expect(
    await f.t.mutation(internal.reassessment.finish, { id, result, key: s.key, started: now }),
  ).toBe("queued");
  const row = await f.t.run((ctx) => ctx.db.query("automaticReplies").order("desc").first());
  if (!row?.incident) throw Error();
  expect(row.incident.reason).toBe(8);
  expect(row.change).toBeUndefined();
  if (kind === "changed") flow.parcels[0].status = "InTransit";
  const claim = await f.t.mutation(internal.automaticReplies.reserveIncident, {
    id: row._id,
    flow,
    activeId: kind === "existing" ? "123" : null,
  });
  if (kind === "changed" || kind === "existing") {
    expect(claim).toBeNull();
    return;
  }
  if (!claim?.open) throw Error("missing inquiry");
  await f.t.mutation(internal.automaticReplies.finishInquiry, {
    caseId: claim.open,
    ticketId: kind === "ok" ? "123" : null,
  });
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: row._id });
  if (kind === "unconfirmed") {
    expect(send).toBeNull();
    return;
  }
  if (!send?.gmail) throw Error("missing Gmail");
  await f.t.mutation(internal.automaticReplies.sent, {
    id: row._id,
    token: send.token,
    providerId: "1",
  });
  expect((await receipt(f))?.humanReview?.requiresTeamAction).toBe(true);
  expect((await receipt(f))?.humanReview?.status).toBe("open");
});

import {
  ambiguousCancellation,
  clarificationReply,
  dispatchRegistration,
  openQuestion,
} from "./lib/savClarifications";

test("order-free clarification only accepts a complete authenticated form question", async () => {
  const text =
    "Du hast eine neue Nachricht über das Kontaktformular deines\nOnlineshops erhalten.\nLändercode:\nDE\nE-Mail:\nclient@example.com\nText:\nHey, ich hätte nur eine Frage zu meiner Bestellung.";
  expect(openQuestion(text, "client@example.com")).toBe(true);
  expect(openQuestion(text, "different@example.com")).toBe(false);
  expect(openQuestion(text + " Bitte stornieren!", "client@example.com")).toBe(false);
  const f = await followUpFixture();
  await f.t.run(async (ctx) => {
    const m = await ctx.db.query("supportMessages").first();
    const previous = await ctx.db.query("automaticReplies").first();
    if (previous) await ctx.db.delete(previous._id);
    if (!m) throw Error();
    await ctx.db.patch(f.receiptId, {
      classification: {
        ...classification,
        version: 2,
        category: "other",
        needsReview: true,
        confidence: 0.99,
      },
    });
    await ctx.db.patch(m._id, {
      subject: "Neue Kundennachricht",
      text,
      from: { address: "mailer@shopify.com" },
      replyTo: [{ address: "client@example.com" }],
      gmailThreadId: "12345",
      headers: [
        {
          name: "authentication-results",
          value:
            "mx.google.com; dkim=pass header.i=@shopify.com; dmarc=pass header.from=shopify.com;",
        },
      ],
    });
  });
  const id = f.receiptId;
  const s = await f.t.query(internal.reassessment.source, { id });
  if (s.reason !== null) throw Error(s.reason);
  expect(s.clarification).toBe("question");
  const result = {
    reason: "ready",
    intent: "question",
    language: "de",
    confidence: 0.99,
    text: clarificationReply("question", s.shop),
  };
  expect(
    await f.t.mutation(internal.reassessment.finish, {
      id,
      result: { ...result, text: "Tracking" },
      key: s.key,
      started: Date.now(),
    }),
  ).toBe("changed");
  expect(
    await f.t.mutation(internal.reassessment.finish, {
      id,
      result,
      key: s.key,
      started: Date.now(),
    }),
  ).toBe("queued");
});
test("request only a missing number and never imply successful cancellation", () => {
  const subject = "Stornierung dieser Bestellung";
  const text =
    "Sehr geehrte Damen und Herren, hiermit storniere ich diese Bestellung mit sofortiger Wirkung.";
  expect(ambiguousCancellation(subject, text)).toBe(true);
  for (const extra of [
    " Falls möglich.",
    " Bitte erstatten.",
    " Teil 2",
    " #123",
    " Wenn es geht.",
    " Nur einen Artikel.",
  ])
    expect(ambiguousCancellation(subject, text + extra)).toBe(false);
  const copy = clarificationReply("cancel_number", { name: "Shop" });
  expect(copy).toContain("noch nicht bestätigt");
  expect(copy).not.toContain("https");
});
test("a dispatch acknowledgement does not claim handover before carrier confirmation", () => {
  const copy = dispatchRegistration({ name: "Shop" }, "dp2iki-0b.myshopify.com", "TEST-123");
  expect(copy).toContain("angemeldet");
  expect(copy).toContain("pluschwelt.com/");
  expect(copy).not.toMatch(/unterwegs|17track|übernommen|wurde versendet/i);
});

test("operator reply must match the preview, is single-use, and still checks for a draft at send", async () => {
  const f = await followUpFixture();
  const args = {
    receiptId: f.receiptId,
    text: "Bonjour",
    subject: "Suivi",
    language: "fr" as const,
  };
  const run = internal.automaticReplies.reviewedFollowup;
  const p = await f.t.mutation(run, args);
  expect(p.state).toBe("preview");
  const confirm = p.fingerprint;
  expect((await f.t.mutation(run, { ...args, confirm, text: "Modified" })).state).toBe("changed");
  const x = await f.t.mutation(run, { ...args, confirm });
  expect(x.state).toBe("queued");
  expect((await f.t.mutation(run, { ...args, confirm })).state).toBe("blocked");
  if (!x.id) throw Error();
  const h = (await receipt(f))?.humanReview;
  if (!h) throw Error();
  await f.t.run(async (ctx) =>
    ctx.db.patch(f.receiptId, { humanReview: { ...h, editedDraft: "nouveau" } }),
  );
  expect(await f.t.mutation(internal.automaticReplies.claimSend, { id: x.id })).toBeNull();
});

test("supplier silence can only resolve a verified dimensions question after 24 hours", async () => {
  const f = await followUpFixture();
  const now = Date.now();
  await f.t.run(async (ctx) => {
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!m) throw Error();
    await ctx.db.patch(m._id, { text: "Quelles sont les dimensions ?" });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 30 * 86400000,
      classification: { ...classification, category: "product_question" },
    });
  });
  const args = {
    receiptId: f.receiptId,
    evidence: { kind: "dimensions" as const, askedAt: now, silenceCheckedAt: now },
  };
  expect(await f.t.mutation(internal.savTickets.reviewedResolution, args)).toBe(false);
  vi.setSystemTime(now + 86400000);
  expect(await f.t.mutation(internal.savTickets.reviewedResolution, args)).toBe(false);
  args.evidence.silenceCheckedAt = Date.now();
  expect(await f.t.mutation(internal.savTickets.reviewedResolution, args)).toBe(true);
  expect((await receipt(f))?.humanReview?.status).toBe("resolved");
});

import { dueTime } from "./flowWatch";

test("operator supplier deadlines have no calendar cutoff and stop after the allowed reminders", () => {
  const w = { started: Date.now(), claim: false, paused: false, reminders: 0 };
  expect(dueTime(w)).toBe(w.started + 24 * 3600000);
  expect(dueTime({ ...w, reminders: 1 })).toBe(w.started + 48 * 3600000);
  expect(dueTime({ ...w, verifiedPhone: true, reminders: 1 })).toBe(w.started + 24 * 3600000);
  expect(dueTime({ ...w, verifiedPhone: true, reminders: 2 })).toBe(w.started + 48 * 3600000);
  expect(dueTime({ ...w, verifiedPhone: true, reminders: 3 })).toBeNull();
  expect(dueTime({ ...w, paused: true })).toBeNull();
});
test.each([
  "pending",
  "answered",
  "closed",
  "offline",
] as const)("server watches reserve at most one supplier reminder on %s", async (state) => {
  const f = await fixture();
  await seedOrder(f);
  await f.t.run((ctx) => ctx.db.patch(f.connectionId, { syncedAt: Date.now() }));
  const args = {
    input: {
      shopId: f.shop.shopId,
      domain: "fixture.myshopify.com",
      gid: "gid://shopify/Order/1",
      name: "#SYNTHETIC1001",
    },
    ticket: "22",
    stage: "Shipped",
    anchor: "a".repeat(64),
    started: Date.now() - 25 * 3600000,
    claim: false,
  };
  const id = await f.t.mutation(internal.flowWatch.enroll, args);
  if (!id) throw Error();
  expect(await f.t.mutation(internal.flowWatch.enroll, args)).toBe(id);
  expect(
    await f.t.mutation(internal.flowWatch.enroll, {
      ...args,
      input: { ...args.input, name: "Other" },
    }),
  ).toBeNull();
  await f.t.mutation(internal.flowWatch.scan, {});
  const w = await f.t.run((ctx) => ctx.db.get(id));
  if (!w?.lease) throw Error();
  const check = { id, lease: w.lease, state, hash: "test", stage: "Shipped" };
  expect(await f.t.mutation(internal.flowWatch.checked, check)).toBe(state === "pending");
  expect(await f.t.mutation(internal.flowWatch.checked, check)).toBe(false);
  if (state === "pending") {
    await f.t.mutation(internal.flowWatch.finish, { id, lease: w.lease, ok: true });
    await f.t.mutation(internal.flowWatch.finish, { id, lease: w.lease, ok: true });
    expect((await f.t.run((ctx) => ctx.db.get(id)))?.reminders).toBe(1);
  }
});

test("schedule only the exact reviewed payment once and never initiate a new payment", async () => {
  const f = await followUpFixture();
  const { orderId } = await seedOrder(f);
  const a = {
    receiptId: f.receiptId,
    text: "Remboursement lancé de 16,30 €.",
    subject: "Votre commande",
    language: "fr" as const,
  };
  const run = internal.automaticReplies.reviewedFollowup;
  const p = await f.t.mutation(run, a);
  const x = await f.t.mutation(run, { ...a, confirm: p.fingerprint });
  const h = (await receipt(f))?.humanReview;
  if (!x.id || !h) throw Error();
  const reply = x.id;
  await f.t.run(async (ctx) => {
    await ctx.db.patch(reply, {
      status: "sent",
      providerId: "test",
      sendProvider: "gmail",
      sentAt: Date.now(),
    });
    await ctx.db.patch(f.receiptId, { humanReview: { ...h, status: "waiting_customer" } });
  });
  const args = { id: orderId, receiptId: f.receiptId, reply, cents: 1630 };
  const schedule = internal.refundChecks.followReviewed;
  expect(await f.t.mutation(schedule, { ...args, cents: 630 })).toBe(false);
  expect(await f.t.mutation(schedule, args)).toBe(true);
  expect(await f.t.mutation(schedule, args)).toBe(false);
});

test("Process 02: transit only explains the return and records notice, never offers a refund", async () => {
  const data = await returnFixture("Je souhaite retourner mon achat dès réception.");
  await data.f.t.run((ctx) =>
    ctx.db.patch(data.o.shipmentId, {
      status: "InTransit",
      milestones: {},
      eventAt: data.now - 1000,
    }),
  );
  const row = await prepareReturn(data, "return_request");
  expect(row.returnStep?.action).toBe("transit");
  expect(row.returnStep?.notifiedAt).toBe(data.now);
  expect(row.payload?.text).toContain("attendre la livraison");
  expect(row.payload?.text).not.toMatch(/Test depot|20 %/);
});

test.each([
  false,
  true,
])("recheck a linked return in transit without overwriting an edit (%s)", async (edited) => {
  const data = await returnFixture("Je souhaite retourner mon achat dès réception.");
  const { f, o, now } = data;
  const queued = await requireRow(f);
  await f.t.run(async (ctx) => {
    await ctx.db.delete(queued._id);
    await ctx.db.patch(o.shipmentId, { status: "InTransit", milestones: {}, eventAt: now - 1000 });
    await ctx.db.patch(queued.conversationId, { autoReplyReservedAt: undefined });
    await ctx.db.patch(f.receiptId, {
      automationBlock: "return_unverified",
      humanReview: {
        status: "open",
        reason: "sensitive_request",
        requiresTeamAction: true,
        createdAt: now,
        updatedAt: now,
        editedDraft: edited ? "Team" : undefined,
      },
    });
  });
  await f.shop.client.mutation(api.orderContext.link, {
    receiptId: f.receiptId,
    orderId: o.orderId,
  });
  if (edited) {
    expect(await row(f)).toBeNull();
    return;
  }
  expect((await prepareReturn(data, "return_request")).returnStep?.action).toBe("transit");
});

test.each([
  0, 1,
])("manual recovery after generation failure requires zero send attempts (%s)", async (attempts) => {
  const f = await fixture();
  const queued = await ready(f);
  await f.t.run(async (ctx) =>
    ctx.db.patch(queued._id, {
      status: "failed",
      reason: "generation_unavailable",
      payload: undefined,
      attempts,
    }),
  );
  const review = await f.shop.client.query(api.humanReviews.get, { receiptId: f.receiptId });
  if (attempts) expect(review?.sendTarget).toBeNull();
  else expect(review?.sendTarget).toBeTruthy();
  const send = () =>
    f.shop.client.mutation(api.automaticReplies.approveManual, {
      receiptId: f.receiptId,
      ...(review?.sendTarget ?? { from: "sav@fixture.example", to: "client@example.com" }),
      text: "Message approuvé",
    });
  if (!attempts) {
    await send();
    expect(await row(f)).toMatchObject({ status: "ready", attempts: 0 });
  }
  await expect(send()).rejects.toThrow("ReplyAlreadyQueued");
});
test.each([
  true,
  false,
])("supplier update waits 15 minutes, deduplicates and rechecks team edits (%s)", async (changed) => {
  const f = await followUpFixture(),
    o = await seedOrder(f);
  const a = {
    receiptId: f.receiptId,
    text: "Nous vérifions.",
    subject: "Commande",
    language: "fr" as const,
  };
  const fn = internal.automaticReplies.reviewedFollowup,
    p = await f.t.mutation(fn, a);
  const x = await f.t.mutation(fn, { ...a, confirm: p.fingerprint });
  if (!x.id) throw Error(x.state);
  const reply = x.id,
    now = Date.now();
  const source = await f.t.run(async (ctx) => {
    const g = await ctx.db.query("gmailConnections").first(),
      r = await ctx.db.get(f.receiptId),
      sent = await ctx.db.get(reply);
    if (!g || !r?.humanReview || !sent) throw Error();
    await ctx.db.patch(reply, {
      status: "sent",
      providerId: "first",
      sendProvider: "gmail",
      gmailConnectionId: g._id,
      sentAt: now,
      gmailThreadId: "thread",
    });
    await ctx.db.patch(f.receiptId, {
      ticketVisible: true,
      humanReview: { ...r.humanReview, status: "waiting_customer" },
    });
    return ctx.db.insert("flowWatches", {
      input: {
        domain: "8vvazz-uj.myshopify.com",
        name: "#SYNTHETIC1001",
        shopId: f.shop.shopId,
        gid: "gid://shopify/Order/1",
      },
      receiptId: f.receiptId,
      orderId: o.orderId,
      anchor: "anchor",
      ticket: "111",
      claim: false,
      revision: sent.revision,
      started: now,
      nextCheck: now,
      reminders: 0,
      paused: true,
      failures: 0,
      note: "",
      stage: "Shipped",
      supplierSeen: "pending",
    });
  });
  const b = { source, ticket: "111", kind: "expedite", event: "unique", mode: "auto" as const };
  const run = () => f.t.mutation(internal.automaticReplies.supplierUpdate, b);
  expect((await run()).state).toBe("grace");
  vi.setSystemTime(now + 900001);
  await f.t.run(async (ctx) => {
    const g = await ctx.db.query("gmailConnections").first();
    if (!g) throw Error();
    await ctx.db.patch(g._id, { lastSync: Date.now() });
  });
  const notice = await run();
  expect(notice.state).toBe("queued");
  expect((await run()).state).toBe("unchanged");
  if (changed)
    await f.t.run(async (ctx) => {
      const r = await ctx.db.get(f.receiptId);
      if (!r?.humanReview) throw Error();
      await ctx.db.patch(f.receiptId, { humanReview: { ...r.humanReview, editedDraft: "team" } });
    });
  if (!notice.id) throw Error();
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: notice.id });
  if (changed) expect(claim).toBeNull();
  else expect(claim?.gmail?.ignoreSentId).toBe("first");
});

test("only one server reservation for an order hold, including an uncertain response", async () => {
  const { f, o, now } = await returnFixture("Commande");
  await f.t.run(async (ctx) => ctx.db.patch(o.orderId, { fulfillmentStatus: "UNFULFILLED" }));
  const args = {
    input: {
      shopId: f.shop.shopId,
      domain: "8vvazz-uj.myshopify.com",
      gid: "gid://shopify/Order/1",
      name: "#SYNTHETIC1001",
    },
    ticket: "22",
    stage: "Sourcing",
    anchor: "a".repeat(64),
    started: now,
    claim: false,
  };
  const id = await f.t.mutation(internal.flowWatch.enroll, args);
  if (!id) throw Error();
  const reserve = internal.flowWatch.reserveDraft;
  const spec = {
    id,
    ticket: args.ticket,
    anchor: args.anchor,
    card: "11",
    kind: "onHold" as const,
    commit: true,
    updated: now,
  };
  expect(await f.t.mutation(reserve, { ...spec, kind: "changeAddr" })).toBeNull();
  expect(await f.t.mutation(reserve, { ...spec, updated: now - 1 })).toBeNull();
  const first = await f.t.mutation(reserve, spec);
  if (!first?.run) throw Error("missing lock");
  expect(await f.t.mutation(reserve, spec)).toBeNull();
  await f.t.mutation(internal.flowWatch.finishDraft, { run: first.run, submitted: false });
  expect(await f.t.mutation(reserve, spec)).toBeNull();
});
test("generation retries stop before a third retry and never count as a send", async () => {
  const f = await fixture(),
    r = await requireRow(f);
  for (let i = 0; i < 3; i++) {
    const c = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
    if (!c) throw Error("missing lease");
    await f.t.mutation(internal.automaticReplies.preparationFailed, { id: r._id, token: c.token });
    expect(await requireRow(f)).toMatchObject({
      attempts: 0,
      status: i === 2 ? "failed" : "queued",
    });
    if (i < 2) {
      expect(
        await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id }),
      ).toBeNull();
      await f.t.run((ctx) => ctx.db.patch(r._id, { nextAttemptAt: Date.now() - 1 }));
    }
  }
});

import { storefrontQuestion } from "./lib/deskReplies";

test.each([
  ["es", "Contacto,\n¿Sigues aceptando pedidos?", ""],
  ["en", "Are you currently accepting new orders?", "Product Availability"],
  ["de", "Haben Sie heute geöffnet?", "Testshop"],
  [
    "en",
    "Hi Test-Shop,\nWhile browsing on my phone, I noticed your online store test-shop.example and was curious if you also have a physical location where customers can shop in person?",
    "Test-shop, test-shop.example?",
  ],
  ["fr", "Avez-vous une boutique physique ?", ""],
  ["en", "Shop Is anyone here to take my order?", ""],
])("answers a complete storefront question in %s: %s", (language, body, subject) => {
  expect(storefrontQuestion(body, subject, "https://test-shop.example")?.language).toBe(language);
});
test.each([
  ["Haben Sie heute geöffnet? Bestellung stornieren", ""],
  ["Are you currently accepting new orders?", "Refund"],
  ["Are you currently accepting new orders? Send it today.", "Order"],
  ["Do you have a physical store?", "other-shop.example"],
  ["Do you have a physical store? Where is my parcel?", "Question"],
])("does not partially answer mixed messages %s", (body, subject) => {
  expect(storefrontQuestion(body, subject, "https://test-shop.example")).toBeNull();
});
test("retry a failed preparation only once via the storefront desk, with a safe subject", async () => {
  const f = await followUpFixture();
  const row = await requireRow(f);
  await f.t.run(async (ctx) => {
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!m) throw Error();
    await ctx.db.patch(m._id, {
      text: "¿Sigues aceptando pedidos?",
      subject: undefined,
      references: [],
      inReplyTo: undefined,
    });
    await ctx.db.patch(row._id, {
      status: "failed",
      reason: "generation_unavailable",
      generationRetries: 2,
    });
    await ctx.db.patch(f.receiptId, {
      classification: { ...classification, category: "presales" },
    });
  });
  const run = internal.automaticReplies.simpleDesk;
  const args = { receiptId: f.receiptId, preview: true };
  expect(await f.t.mutation(run, args)).toBe("purchase");
  expect(await f.t.mutation(run, { ...args, preview: false })).toBe("queued");
  expect(await f.t.mutation(run, { ...args, preview: false })).toBe("blocked");
});
test("an intentional product handoff is not a technical failure", async () => {
  const f = await fixture(),
    r = await requireRow(f);
  const c = await f.t.mutation(internal.automaticReplies.claimPreparation, { id: r._id });
  if (!c) throw Error();
  await f.t.mutation(internal.automaticReplies.preparationFailed, {
    id: r._id,
    token: c.token,
    productHandoff: true,
  });
  expect(await requireRow(f)).toMatchObject({
    attempts: 0,
    status: "cancelled",
    reason: "human_required",
  });
});
test.each([
  "normal",
  "case",
  "low",
])("closure recovery rechecks work and cannot replay a send (%s)", async (variant) => {
  const { f, now } = await closingFixture("Merci beaucoup !", variant);
  vi.setSystemTime(now + 3 * 3600000);
  await f.t.run(async (ctx) => {
    const g = await ctx.db.query("gmailConnections").first();
    if (g) await ctx.db.patch(g._id, { lastSync: Date.now() });
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!m) throw Error();
    await ctx.db.patch(m._id, { gmailThreadId: "thread" });
    await ctx.db.patch(f.receiptId, {
      expiresAt: now + 86400000,
      ticketVisible: true,
      closure: { state: "review", due: now + AUTO_REPLY_DELAY, token: "old" },
      humanReview: {
        status: "open",
        reason: "automatic_unavailable",
        createdAt: now,
        updatedAt: now,
        proposal: {
          summary: "merci",
          solution: "terminé",
          draftReply: "",
          missingInformation: [],
          warnings: [],
          source: "ai",
          confidence: 0.99,
          version: 8,
          recommendation: { action: "resolve" },
        },
      },
    });
  });
  const args = { receiptId: f.receiptId, preview: true };
  const run = internal.closures.retryVerified;
  const state = await f.t.mutation(run, args);
  if (variant !== "normal") {
    expect(state).toBe("review");
    return;
  }
  expect(state).toBe("eligible");
  expect(await f.t.mutation(run, { ...args, preview: false })).toBe("scheduled");
  expect(await f.t.mutation(run, { ...args, preview: false })).toBe("protected");
});

test.each([
  "normal",
  "changed",
  "disabled",
])("new follow-up is opt-in and binds the latest facts at dispatch (%s)", async (mode) => {
  const f = await followUpFixture();
  const { orderId, shipmentId } = await seedOrder(f);
  const id = f.receiptId;
  const read = (historical = false) => f.t.query(internal.casePreview.inputs, { id, historical });
  const receiptRow = await receipt(f);
  if (!receiptRow) throw Error();
  const at = receiptRow.receivedAt;
  const settings = await f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    if (!s) throw Error();
    await ctx.db.patch(s._id, { caseActionsAt: at - 1, caseFollowupsAt: at + 1 });
    await ctx.db.patch(orderId, { customerLocale: "fr", placedAt: at - 86400000 });
    await ctx.db.patch(shipmentId, { eventAt: at });
    return s._id;
  });
  expect(await read()).toBeNull();
  expect(await read(true)).toBeNull();
  await f.t.run(async (ctx) => ctx.db.patch(settings, { caseFollowupsAt: at - 1 }));
  const x = await read();
  expect(x?.facts.verified).toBe(true);
  if (!x?.key) throw Error("no key");
  const args = {
    receiptId: id,
    key: x.key,
    analysis: JSON.stringify({
      language: "fr",
      topic: "tracking",
      confidence: 0.99,
      risk: false,
      seeksRefund: false,
      redundant: false,
      brokenLink: false,
      image: "none",
    }),
  };
  const queue = internal.automaticReplies.queueCasePlan;
  expect(await f.t.mutation(queue, { ...args, key: "not-the-key" })).toBe("changed");
  expect(await f.t.mutation(queue, args)).toBe("queued");
  expect(await f.t.mutation(queue, args)).toBe("changed");
  const job = await f.t.run((ctx) => ctx.db.query("automaticReplies").order("desc").first());
  if (!job) throw Error();
  expect(job.plan?.intent).toBe("auto_case_tracking");
  if (mode === "disabled")
    await f.t.run((ctx) => ctx.db.patch(settings, { caseFollowupsAt: undefined }));
  if (mode === "changed") await f.t.run((ctx) => ctx.db.patch(shipmentId, { status: "Delivered" }));
  const outcome = await f.t.mutation(internal.automaticReplies.claimSend, { id: job._id });
  if (mode === "normal") expect(outcome?.gmail?.strictThread).toBe(true);
  else expect(outcome).toBeNull();
});

import { nextStep } from "./lib/pendingCase";
test("monitor owns only the waiting stage, never a financial or warehouse action", () => {
  const action = {
    topic: "tracking",
    age: 0,
    status: "InTransit",
    verified: true,
    now: 100,
    sent: 25,
    scan: 12,
  };
  const w = { nextCheck: 120, started: 1, failures: 0, stage: "Shipped", paused: false };
  expect(nextStep({ ...action, watch: w })).toBe("supplier");
  expect(nextStep({ ...action, watch: { ...w, urgentOnce: true } })).toBe("urgent");
  expect(nextStep({ ...action, watch: w, now: 72 * 3600000 + 1 })).toBe("overdue");
  expect(nextStep({ ...action, watch: { ...w, uncertain: true } })).toBe("review");
  expect(nextStep({ ...action, topic: "withdrawal", verified: false })).toBe("identityReview");
  expect(nextStep({ ...action, topic: "withdrawal" })).toBe("arrival");
  expect(nextStep({ ...action, topic: "withdrawal", status: "Delivered", legacy: true })).toBe(
    "instructions",
  );
  expect(nextStep({ ...action, topic: "withdrawal", status: "Delivered" })).toBe("instructions");
  expect(nextStep({ ...action, topic: "address" })).toBe("feasibility");
  expect(nextStep({ ...action, topic: "address", inquiry: "reserved" })).toBe("addressReview");
  expect(nextStep({ ...action, topic: "defect", watch: { ...w, evidence: "private" } })).toBe(
    "privateProof",
  );
  expect(nextStep({ ...action, topic: "confirmation", verified: false })).toBe("identify");
  expect(nextStep({ ...action, status: "AvailableForPickup", scan: 50 })).toBe("progress");
  expect(nextStep({ ...action, status: "AvailableForPickup", scan: 50, milestone: "sent" })).toBe(
    "carrier",
  );
});
test.each([
  "progress",
  "address",
  "withdrawal",
  "manual",
  "changed",
  "disabled",
])("confirmed case followup starts a bounded monitor (%s)", async (mode) => {
  vi.setSystemTime(Date.UTC(2026, 11, 29, 12));
  vi.stubEnv("SAV_RETURN_CHINA", "Warehouse CN fixture");
  const topic = mode === "address" || mode === "withdrawal" ? mode : "tracking";
  const f = await followUpFixture();
  const { shipmentId, orderId } = await seedOrder(f);
  const id = f.receiptId;
  const at = (await receipt(f))!.receivedAt;
  const settings = await f.t.run(async (ctx) => {
    const s = (await ctx.db.query("shopSettings").first())!;
    await ctx.db.patch(s._id, { caseActionsAt: at - 1, caseFollowupsAt: at - 1 });
    await ctx.db.patch(orderId, { customerLocale: "fr", placedAt: at - 86400000 });
    if (topic !== "tracking") {
      const m = (await ctx.db.query("supportMessages").first())!;
      await ctx.db.patch(id, {
        classification: {
          ...classification,
          version: 2,
          confidence: 0.99,
          category: topic === "address" ? "order_change" : "return_exchange",
        },
      });
      await ctx.db.patch(m._id, {
        text:
          topic === "address"
            ? "Je souhaite corriger mon adresse"
            : "Je vous informe de ma rétractation.\n\n> Paiement par PayPal",
      });
      await ctx.db.patch(orderId, { destination: { country: "FR", zip: "75001", city: "Paris" } });
    }
    await ctx.db.patch(shipmentId, { eventAt: at });
    return s._id;
  });
  const x = await f.t.query(internal.casePreview.inputs, { id, historical: false });
  const args = {
    receiptId: id,
    key: x!.key!,
    analysis: JSON.stringify({
      language: "fr",
      topic,
      confidence: 0.99,
      risk: false,
      seeksRefund: topic === "tracking",
      redundant: false,
      brokenLink: false,
      image: "none",
    }),
  };
  expect(await f.t.mutation(internal.automaticReplies.queueCasePlan, args)).toBe("queued");
  const job = (await f.t.run((ctx) => ctx.db.query("automaticReplies").order("desc").first()))!;
  const claim = await f.t.mutation(internal.automaticReplies.claimSend, { id: job._id });
  expect(claim?.gmail?.strictThread).toBe(true);
  await f.t.mutation(internal.automaticReplies.sent, {
    id: job._id,
    providerId: "confirmed",
    token: claim!.token,
    gmailThreadId: "thread",
  });
  const r = (await receipt(f))!;
  expect(r.casePending?.topic).toBe(topic);
  expect(r.humanReview?.status).toBe("waiting_customer");
  const due = r.casePending!.due;
  const replay = await f.t.query(internal.casePreview.pending, { id, topic });
  if (mode === "address") {
    expect(replay.step).toBe("feasibility");
    const reserved = {
      id,
      reply: job._id,
      stage: "reserve" as const,
      number: "SYNTHETIC-NEVER-REGISTER",
      status: "InTransit",
    };
    expect(await f.t.mutation(internal.automaticReplies.addressCheck, reserved)).toBe(true);
    expect(await f.t.mutation(internal.automaticReplies.addressCheck, reserved)).toBe(false);
    return;
  }
  expect(replay.step).toBe(mode === "withdrawal" ? "arrival" : "carrier");
  expect((await receipt(f))!.casePending?.due).toBe(due);
  vi.setSystemTime(due);
  await f.t.run(async (ctx) => {
    const mailbox = (await ctx.db.query("gmailConnections").first())!;
    await ctx.db.patch(mailbox._id, { lastSync: due });
    if (mode === "disabled") await ctx.db.patch(settings, { caseFollowupsAt: undefined });
    if (mode === "manual")
      await ctx.db.patch(id, { humanReview: { ...r.humanReview!, updatedBy: f.shop.profileId } });
    await ctx.db.patch(shipmentId, {
      status: mode === "withdrawal" ? "Delivered" : "OutForDelivery",
      milestones: mode === "withdrawal" ? { delivered: due } : undefined,
      syncedAt: due,
      events: [{ time: due, description: "Out for delivery", location: "" }],
    });
  });
  for (let i = 0; i < 2; i++)
    await f.t.mutation(internal.automaticReplies.checkPending, { id, due });
  const updated = (await receipt(f))!;
  if (mode === "disabled" || mode === "manual") {
    expect(updated.casePending).toBeUndefined();
    expect(
      mode === "manual" ? updated.humanReview?.updatedBy : updated.humanReview?.requiresTeamAction,
    ).toBeTruthy();
    return;
  }
  expect(updated.casePending?.milestone).toBe("preparing");
  for (let i = 0; i < 2; i++)
    await f.t.mutation(internal.automaticReplies.queueNext, {
      id,
      reply: job._id,
      quote:
        mode === "withdrawal" ? { grams: 200, cents: 2500, updatedAt: job.createdAt } : undefined,
    });
  const rows = await f.t.run((ctx) => ctx.db.query("automaticReplies").collect());
  const notices = rows.filter((v) => v.reassessment?.pending);
  expect(notices).toHaveLength(1);
  if (mode === "changed") await f.t.run((ctx) => ctx.db.patch(orderId, { cancelled: true }));
  const send = await f.t.mutation(internal.automaticReplies.claimSend, { id: notices[0]._id });
  expect(!!send?.gmail?.strictThread).toBe(mode !== "changed");
  if (mode === "withdrawal") {
    expect(notices[0].returnStep?.notifiedAt).toBe(at);
    expect(notices[0].payload?.text).not.toContain("Warehouse CN fixture");
    expect(notices[0].returnStep?.offer).toBe(20);
  }
});

test.each([
  "FR",
  "DE",
  "ES",
])("retention never leaks the address until the last refusal (%s)", async (country) => {
  const data = await returnFixture("Envoyez-moi votre adresse de retour.");
  await data.f.t.run((ctx) =>
    ctx.db.patch(data.o.orderId, {
      destination: { country, zip: "28001", city: "City" },
      placedAt: data.now - 60 * day,
    }),
  );
  const first = await prepareReturn(data, "return_address");
  expect(first.returnStep?.offer).toBe(20);
  for (const offer of [40, 60, undefined]) {
    await sendReturn(data);
    await followReturn(data, "Non merci.");
    const r = await prepareReturn(data, "return_decline");
    expect(r.returnStep?.offer).toBe(offer);
    if (offer) expect(r.payload?.text).not.toMatch(/Test depot|French fixture|Spanish fixture/);
    else expect(r.payload?.text).toContain("Test depot");
  }
});
test.each([
  ["J’accepte le retour en Chine.", true],
  ["Je n’accepte pas le retour en Chine.", false],
  ["Retour en Chine ?", false],
  ["Non merci.\n> J’accepte le retour en Chine.", false],
  ["Acepto la devolución a China.", true],
  ["Ich bin mit der Rücksendung nach China einverstanden.", true],
] as const)("explicit China choice %s", async (body, yes) => {
  const data = await returnFixture(body);
  const first = await prepareReturn(data, "return_address");
  expect(first.payload?.text.includes("Test depot") ?? false).toBe(yes);
});

test.each([
  "normal",
  "uncertain",
  "edited",
  "reviewed",
  "disabled",
])("backlog respects shop activation, ownership and replay protection (%s)", async (mode) => {
  const f = await followUpFixture();
  const { orderId, shipmentId } = await seedOrder(f);
  const id = f.receiptId;
  const at = (await receipt(f))!.receivedAt;
  vi.setSystemTime(at + 3 * 3600000);
  const a = await requireRow(f);
  await f.t.run(async (ctx) => {
    const s = (await ctx.db.query("shopSettings").first())!;
    await ctx.db.patch(s._id, {
      caseActionsAt: at + 1,
      caseFollowupsAt: at + 1,
      backlogAt: mode === "disabled" ? undefined : Date.now(),
    });
    await ctx.db.patch(orderId, { customerLocale: "fr", placedAt: at - 86400000 });
    await ctx.db.patch(shipmentId, { eventAt: at });
    if (mode === "uncertain") await ctx.db.patch(a._id, { acceptanceUncertain: true });
    if (mode === "reviewed") await ctx.db.patch(id, { recovery: { reviewed: true, tries: 0, at } });
    if (mode === "edited") await ctx.db.patch(id, { automationBlock: "human_takeover" });
  });
  const result = await f.t.mutation(internal.backlog.retry, { id });
  expect(result).toBe(
    mode === "normal" ? "scheduled" : mode === "uncertain" ? "answered" : "protected",
  );
  expect(await f.t.mutation(internal.backlog.retry, { id })).not.toBe("scheduled");
});
test("backlog operator decisions require an unchanged ticket and never generate a message", async () => {
  const f = await followUpFixture();
  const id = f.receiptId;
  await f.t.run(async (ctx) => {
    const s = (await ctx.db.query("shopSettings").first())!;
    await ctx.db.patch(s._id, { caseActionsAt: Date.now() });
  });
  const args = { id, mode: "review" as const, note: "Décision à vérifier" };
  const x = await f.t.mutation(internal.backlog.route, args);
  expect(x.state).toBe("preview");
  const confirm = x.key;
  expect(
    (await f.t.mutation(internal.backlog.route, { ...args, mode: "done", confirm })).state,
  ).toBe("changed");
  expect((await f.t.mutation(internal.backlog.route, { ...args, confirm })).state).toBe("open");
  expect((await f.t.mutation(internal.backlog.route, { ...args, confirm })).state).toBe("changed");
  expect((await requireRow(f)).status).toBe("cancelled");
});

test.each([
  ["FR", "Je souhaite retourner mon article. Sinon je vous signale à la DGCCRF.", "French fixture"],
  ["FR", "Je souhaite un retour. Je vais vous dénoncer.", "French fixture"],
  ["ES", "Quiero devolver el producto o voy a denunciaros a Consumo.", "Spanish fixture"],
  [
    "DE",
    "Ich möchte den Artikel zurücksenden. Sonst werde ich den Verbraucherschutz einschalten.",
    "French fixture",
  ],
])("return exception goes straight to the verified depot (%s, %s)", async (country, text, address) => {
  const d = await returnFixture(text);
  await d.f.t.run((ctx) =>
    ctx.db.patch(d.o.orderId, { destination: { country, zip: "28001", city: "City" } }),
  );
  const row = await prepareReturn(d, "return_report");
  expect(row.returnStep?.action).toBe("instructions");
  expect(row.payload?.text).toContain(address);
  expect(row.payload?.text).toContain("facultatif");
  expect(row.payload?.text).not.toMatch(/Test depot|20 %|40 %|60 %/);
  await sendReturn(d);
});
test.each([
  "Je choisis le retour.",
  "Elijo la devolución.",
  "Ich entscheide mich für die Rücksendung.",
])("buyer can opt out of all offers %s", async (text) => {
  const row = await prepareReturn(await returnFixture(text), "return_address");
  expect(row.payload?.text).toContain("Test depot");
  expect(row.payload?.text).not.toContain("20 %");
});
test("a fresh threat overrides a prior offer without starting a second ladder", async () => {
  const d = await returnFixture("Je souhaite retourner ce produit");
  await prepareReturn(d, "return_request");
  await sendReturn(d);
  await followReturn(d, "Voy a denunciaros a Consumo.");
  const row = await prepareReturn(d, "return_report");
  expect(row.payload?.text).toContain("French fixture");
  expect(row.payload?.text).not.toContain("40 %");
});
test.each([
  "Je ne vais pas vous signaler à la DGCCRF. Je souhaite un retour.",
  "Article cassé. Je veux un retour ou je vais vous dénoncer.",
  "Je demande un retour. J’ai déjà déposé plainte.",
  "Retour ou je vais vous signaler à PayPal.",
])("no report shortcut for %s", async (text) => {
  const { f } = await returnFixture(text);
  expect(
    await f.t.mutation(internal.automaticReplies.claimPreparation, {
      id: (await requireRow(f))._id,
    }),
  ).toBeNull();
});
test("a quoted threat does not route an ordinary request to Europe", async () => {
  const d = await returnFixture(
    "Je souhaite retourner mon article.\n> Je vais vous signaler à la DGCCRF.",
  );
  const row = await prepareReturn(d, "return_request");
  expect(row.returnStep?.offer).toBe(20);
});

test("an order-specific receipt without a tracking number is submitted for validation only", async () => {
  const { f, finish, get } = await parcelFixture("FR");
  expect((await finish({ number: "" }))?.state).toBe("ready");
  expect(await get()).toMatchObject({ stage: "refund", proof: f.receiptId, cents: 2500 });
  expect((await get())?.approvedBy).toBeUndefined();
});
test("an untracked attachment without an order number is not sufficient", async () => {
  const { finish, get } = await parcelFixture("FR");
  expect((await finish({ number: "", order: "" }))?.state).toBe("review");
  expect((await get())?.proof).toBeUndefined();
});

test.each([
  "waiting",
  "proof",
  "shipped",
] as const)("switch a prior China address on a new threat only before dispatch (%s)", async (mode) => {
  const d = await returnFixture("Je choisis le retour.");
  await d.f.t.run(async (ctx) => {
    const s = await ctx.db.query("shopSettings").first();
    await ctx.db.patch(s!._id, { parcelsActivatedAt: Date.now() - 1 });
  });
  await prepareReturn(d, "return_address");
  await sendReturn(d);
  const parcel = await d.f.t.run((ctx) => ctx.db.query("returnParcels").first());
  expect(parcel?.destination).toBe("CN");
  const prior = d.f.receiptId;
  await followReturn(d, "Je refuse de renvoyer en Chine, je vais vous signaler à la DGCCRF.");
  if (mode === "proof") {
    await d.f.t.run((ctx) => ctx.db.patch(parcel!._id, { proof: prior }));
    const row = await requireRow(d.f);
    expect(
      await d.f.t.mutation(internal.automaticReplies.claimPreparation, { id: row._id }),
    ).toBeNull();
    return;
  }
  const row = await prepareReturn(d, "return_report");
  expect(row.payload?.text).toContain("French fixture");
  if (mode === "shipped") {
    vi.setSystemTime(row.nextAttemptAt);
    await d.f.t.run(async (ctx) => {
      await ctx.db.patch(d.gmail._id, { lastSync: Date.now() });
      await ctx.db.patch(parcel!._id, { stage: "transit", number: "RR987654321FR" });
    });
    expect(await d.f.t.mutation(internal.automaticReplies.claimSend, { id: row._id })).toBeNull();
  } else await sendReturn(d);
  const parcels = await d.f.t.run((ctx) => ctx.db.query("returnParcels").take(2));
  expect(parcels).toHaveLength(1);
  expect(parcels[0].destination).toBe(mode === "waiting" ? "FR" : "CN");
});

test("the decision board reads old team notes without resending and rejects a superseded analysis", async () => {
  const f = await followUpFixture();
  const { orderId } = await seedOrder(f);
  const id = f.receiptId;
  const at = (await receipt(f))!.receivedAt;
  await f.t.run(async (ctx) => {
    const s = (await ctx.db.query("shopSettings").first())!;
    await ctx.db.patch(s._id, {
      caseActionsAt: at + 1,
      caseFollowupsAt: at + 1,
      backlogAt: at + 1,
      decisionDeskAt: at + 1,
    });
    await ctx.db.patch(orderId, { placedAt: at - 86400000 });
    await ctx.db.patch(id, {
      caseNote: "En attente du transporteur.",
      recovery: { reviewed: true, tries: 0, at },
    });
  });
  const before = await receipt(f);
  const x = await f.t.query(internal.decisionInputs.read, { id });
  expect(x?.verified).toBe(true);
  const plan = {
    group: "review" as const,
    topic: "risk",
    summary: "Vérifier",
    next: "Relire",
    payment: "",
    proof: "",
    stock: "",
  };
  const args = { id, key: x!.key, plan };
  expect(await f.t.mutation(internal.decisionDesk.save, args)).toBe(true);
  expect(await f.t.mutation(internal.decisionDesk.save, args)).toBe(false);
  expect(await receipt(f)).toEqual(before);
  expect((await requireRow(f)).status).toBe("cancelled");
  await f.t.run((ctx) => ctx.db.patch(id, { caseNote: "Justificatif reçu." }));
  const changed = await f.t.query(internal.decisionInputs.read, { id });
  expect(changed?.key).not.toEqual(x!.key);
  expect(await f.t.mutation(internal.decisionDesk.save, args)).toBe(false);
  await f.t.run((ctx) => ctx.db.patch(id, { ticketVisible: false }));
  expect(await f.t.query(internal.decisionInputs.read, { id })).toBeNull();
});
