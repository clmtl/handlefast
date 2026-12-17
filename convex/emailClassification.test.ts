/// <reference types="vite/client" />
import betterAuthTest from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import { classifySupportEmail } from "./lib/emailClassificationModel";
import {
  type Classification,
  categoryKeys,
  classificationFallback,
  classificationPrompt,
  guardClassification,
  requiresDecision,
} from "./lib/emailClassificationPolicy";
import schema from "./schema";

vi.mock("./lib/emailClassificationModel", () => ({ classifySupportEmail: vi.fn() }));
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const model = vi.mocked(classifySupportEmail);
const automatic: Classification = {
  category: "product_issue",
  reason: "Article inutilisable à réception.",
  needsReview: false,
  confidence: 0.98,
  source: "ai",
  model: "gpt-6-luna",
  version: 2,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
  model.mockReset();
  model.mockResolvedValue(automatic);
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
  text = "Mon article est arrivé cassé, je ne peux pas l’utiliser.",
) {
  const t = createBackend();
  const shop = await workspace(t, "classification");
  const route = await shop.client.query(api.inboundEmailRoutes.getForShop, { shopId: shop.shopId });
  if (!route) throw new Error("Missing route");
  const now = Date.now();
  const receiptId = await t.run((ctx) =>
    ctx.db.insert("emailReceipts", {
      organizationId: shop.organizationId,
      shopId: shop.shopId,
      routeId: route._id,
      key: "classification-fixture",
      envelopeFrom: "client@example.com",
      envelopeTo: route.address,
      sha256: "synthetic-hash",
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
    deliveryKey: "classification-fixture",
    envelopeFrom: "client@example.com",
    envelopeTo: route.address,
    from: { address: "client@example.com" },
    to: [{ address: route.address }],
    cc: [],
    replyTo: [],
    subject: "Article cassé",
    text,
    snippet: text,
    messageId: "<classification@example.com>",
    headers: [],
    references: [],
    attachments: [],
    receivedAt: now,
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket, source: "ai", reason: "post_purchase", version: 1 },
  });
  const receipt = await t.run((ctx) => ctx.db.get(receiptId));
  return { t, shop, route, receiptId, token: receipt?.classificationJob?.token ?? "", receipt };
}

test("historical SAV receives an automatic classification without restarting reply processing", async () => {
  const f = await fixture();
  const existing = await f.t.run(async (ctx) => {
    const receipt = await ctx.db.get(f.receiptId);
    if (!receipt?.humanReview) throw new Error("Missing review");
    const humanReview = { ...receipt.humanReview, status: "resolved" as const };
    await ctx.db.patch(f.receiptId, { humanReview, classificationJob: undefined, source: "gmail" });
    return humanReview;
  });
  expect(await f.t.mutation(internal.emailClassification.backfill, {})).toBe(1);
  expect(await f.t.mutation(internal.emailClassification.backfill, {})).toBe(0);
  const queued = await f.t.run((ctx) => ctx.db.get(f.receiptId));
  if (!queued?.classificationJob) throw new Error("Missing classification job");
  await f.t.action(internal.emailClassificationProcessing.process, {
    receiptId: f.receiptId,
    token: queued.classificationJob.token,
  });
  const result = await f.t.run((ctx) => ctx.db.get(f.receiptId));
  expect(result?.classification).toEqual(automatic);
  expect(result?.humanReview).toEqual(existing);
  expect(await f.t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
});

test("new SAV email schedules one classification, duplicate requests and execution do not duplicate AI calls", async () => {
  const f = await fixture();
  expect(f.token).not.toBe("");
  await f.shop.client.mutation(api.emailClassification.request, { receiptId: f.receiptId });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob?.token).toBe(f.token);
  await f.t.action(internal.emailClassificationProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  await f.t.action(internal.emailClassificationProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect(model).toHaveBeenCalledTimes(1);
  expect(await f.t.run((ctx) => ctx.db.get(f.receiptId))).toMatchObject({
    status: "processed",
    triage: { bucket: "sav" },
    classification: automatic,
    automaticClassification: automatic,
  });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob).toBeUndefined();
});

test("manual correction wins an in-flight AI response and preserves the automatic decision and actor", async () => {
  const f = await fixture();
  const args = { receiptId: f.receiptId, token: f.token };
  expect(await f.t.mutation(internal.emailClassification.claim, args)).not.toBeNull();
  expect(await f.t.mutation(internal.emailClassification.claim, args)).toBeNull();
  await f.shop.client.mutation(api.emailClassification.correct, {
    receiptId: f.receiptId,
    category: "refund",
  });
  await f.t.mutation(internal.emailClassification.complete, { ...args, classification: automatic });
  expect(await f.t.run((ctx) => ctx.db.get(f.receiptId))).toMatchObject({
    classification: {
      category: "refund",
      source: "manual",
      needsReview: false,
    },
    automaticClassification: automatic,
    classificationUpdatedBy: f.shop.profileId,
  });
  await f.shop.client.mutation(api.emailClassification.request, { receiptId: f.receiptId });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob).toBeUndefined();
});

test("non-SAV is excluded, moving to SAV queues analysis and moving out invalidates its result", async () => {
  const f = await fixture("review");
  expect(f.token).toBe("");
  await expect(
    f.shop.client.mutation(api.emailClassification.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("NotSupportEmail");
  await f.shop.client.mutation(api.emailTriage.reclassify, {
    receiptId: f.receiptId,
    bucket: "sav",
  });
  const token = (await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob?.token;
  expect(token).toBeTruthy();
  await f.shop.client.mutation(api.emailTriage.reclassify, {
    receiptId: f.receiptId,
    bucket: "other",
  });
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId: f.receiptId,
    token: token ?? "",
    classification: automatic,
  });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classification).toBeUndefined();
  expect(
    await f.shop.client.query(api.emailClassification.get, { receiptId: f.receiptId }),
  ).toBeNull();
});

test("provider failure, missing key and attachment-only mail retain SAV with a visible review fallback", async () => {
  const f = await fixture();
  model.mockRejectedValueOnce(new Error("provider unavailable"));
  await f.t.action(internal.emailClassificationProcessing.process, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect(await f.t.run((ctx) => ctx.db.get(f.receiptId))).toMatchObject({
    status: "processed",
    triage: { bucket: "sav" },
    classification: { source: "fallback", needsReview: true },
  });
  vi.stubEnv("OPENAI_API_KEY", "");
  const absent = await fixture();
  await absent.t.action(internal.emailClassificationProcessing.process, {
    receiptId: absent.receiptId,
    token: absent.token,
  });
  expect((await absent.t.run((ctx) => ctx.db.get(absent.receiptId)))?.classification?.source).toBe(
    "fallback",
  );
  vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
  const empty = await fixture("sav", "");
  await empty.t.action(internal.emailClassificationProcessing.process, {
    receiptId: empty.receiptId,
    token: empty.token,
  });
  expect(
    (await empty.t.run((ctx) => ctx.db.get(empty.receiptId)))?.classification?.reason,
  ).toContain("pièces jointes");
  expect(model).toHaveBeenCalledTimes(1);
});

test("timeouts are recoverable and late results cannot replace a newer request", async () => {
  const f = await fixture();
  vi.advanceTimersByTime(120001);
  await f.t.mutation(internal.emailClassification.expireJob, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classification).toMatchObject({
    source: "fallback",
    needsReview: true,
  });
  await f.shop.client.mutation(api.emailClassification.request, { receiptId: f.receiptId });
  const next = (await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob?.token;
  expect(next).not.toBe(f.token);
  await f.t.mutation(internal.emailClassification.complete, {
    receiptId: f.receiptId,
    token: f.token,
    classification: automatic,
  });
  expect((await f.t.run((ctx) => ctx.db.get(f.receiptId)))?.classificationJob?.token).toBe(next);
});

test("unauthenticated and cross-shop access is denied; viewers read but cannot write, agents can correct", async () => {
  const f = await fixture();
  const outsider = await workspace(f.t, "outsider");
  for (const client of [f.t, outsider.client]) {
    await expect(
      client.query(api.emailClassification.get, { receiptId: f.receiptId }),
    ).rejects.toThrow();
    await expect(
      client.mutation(api.emailClassification.correct, {
        receiptId: f.receiptId,
        category: "refund",
      }),
    ).rejects.toThrow();
    await expect(
      client.mutation(api.emailClassification.request, { receiptId: f.receiptId }),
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
    await f.shop.client.query(api.emailClassification.get, { receiptId: f.receiptId }),
  ).toMatchObject({ canCorrect: false });
  await expect(
    f.shop.client.mutation(api.emailClassification.correct, {
      receiptId: f.receiptId,
      category: "refund",
    }),
  ).rejects.toThrow("Forbidden");
  await expect(
    f.shop.client.mutation(api.emailClassification.request, { receiptId: f.receiptId }),
  ).rejects.toThrow("Forbidden");
  await f.t.run((ctx) => ctx.db.patch(membership._id, { role: "agent" }));
  await f.shop.client.mutation(api.emailClassification.correct, {
    receiptId: f.receiptId,
    category: "refund",
  });
});

test("category filter applies before pagination and exclude expired receipts even with an old asOf", async () => {
  const f = await fixture();
  await f.t.run(async (ctx) => {
    const original = await ctx.db.get(f.receiptId);
    if (!original) throw new Error("Missing receipt");
    const { _id, _creationTime, ...fields } = original;
    for (const [key, category] of [
      ["a", "refund"],
      ["b", "refund"],
      ["c", "delivery_issue"],
    ] as const) {
      await ctx.db.insert("emailReceipts", {
        ...fields,
        key,
        classificationJob: undefined,
        classification: { ...automatic, category },
      });
    }
    await ctx.db.patch(f.receiptId, {
      classification: { ...automatic, category: "refund" },
      expiresAt: Date.now() - 1,
    });
  });
  const args = {
    shopId: f.shop.shopId,
    bucket: "sav" as const,
    asOf: Date.now() - 1000,
    paginationOpts: { numItems: 1, cursor: null },
  };
  const both = await f.shop.client.query(api.emailTriage.list, {
    ...args,
    category: "refund",
  });
  expect(both.page).toHaveLength(1);
  expect(both.page[0].classification).toMatchObject({ category: "refund" });
  const category = await f.shop.client.query(api.emailTriage.list, {
    ...args,
    category: "refund",
    paginationOpts: { numItems: 25, cursor: null },
  });
  expect(category.page).toHaveLength(2);
  await expect(
    f.shop.client.mutation(api.emailClassification.correct, {
      receiptId: f.receiptId,
      category: "refund",
    }),
  ).rejects.toThrow("EmailUnavailable");
});

test("reply context stays within the same shop and sender", async () => {
  const f = await fixture();
  await f.t.run(async (ctx) => {
    const message = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", f.receiptId))
      .unique();
    if (!message) throw new Error("Missing message");
    const { _id, _creationTime, ...fields } = message;
    await ctx.db.insert("supportMessages", {
      ...fields,
      receiptId: undefined,
      messageId: "<earlier@example.com>",
      text: "Earlier safe context",
    });
    await ctx.db.insert("supportMessages", {
      ...fields,
      receiptId: undefined,
      from: { address: "someone-else@example.com" },
      messageId: "<outsider@example.com>",
      text: "Private outsider context",
    });
    await ctx.db.patch(message._id, {
      inReplyTo: "<outsider@example.com>",
      references: ["<earlier@example.com>"],
    });
  });
  const input = await f.t.mutation(internal.emailClassification.claim, {
    receiptId: f.receiptId,
    token: f.token,
  });
  expect(input?.prompt).toContain("Earlier safe context");
  expect(input?.prompt).not.toContain("Private outsider context");
});

test("classification guards bound data and mark low confidence or truncated content for review", () => {
  const input = {
    category: "refund" as const,
    reasonCode: "safety_risk" as const,
    confidence: 0.6,
    needsReview: false,
  };
  expect(guardClassification(input)).toMatchObject({
    category: "other",
    needsReview: true,
  });
  expect(guardClassification({ ...input, confidence: Number.NaN })).toEqual(
    classificationFallback(),
  );
  expect(guardClassification({ ...input, confidence: 0.99 }, true).needsReview).toBe(true);
  const prompt = classificationPrompt({ subject: "x".repeat(700), text: "a".repeat(10000) });
  expect(prompt.truncated).toBe(true);
  expect(prompt.prompt.length).toBeLessThan(6000);
});

test("migration applies one category per email once and leaves replies and manual edits alone", async () => {
  const f = await fixture();
  const legacy = {
    ...automatic,
    version: 1,
    category: "cancellation_change",
    priority: "high" as const,
  };
  await f.t.run((ctx) =>
    ctx.db.patch(f.receiptId, {
      classification: legacy,
      automaticClassification: legacy,
      classificationJob: undefined,
    }),
  );
  const before = await f.t.run((ctx) => ctx.db.get(f.receiptId));
  const args = {
    shopId: f.shop.shopId,
    entries: [{ receiptId: f.receiptId, category: "order_change" as const, needsReview: false }],
  };
  const migrate = () => f.t.mutation(internal.emailClassification.migrateCategories, args);
  expect(await migrate()).toBe(1);
  expect(await migrate()).toBe(0);
  const after = await f.t.run((ctx) => ctx.db.get(f.receiptId));
  expect(after?.classification).toMatchObject({ category: "order_change", version: 2 });
  expect(after?.classification).not.toHaveProperty("priority");
  expect(after?.automaticClassification).toEqual(after?.classification);
  expect(after?.humanReview).toEqual(before?.humanReview);
  expect(await f.t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
  await f.t.run((ctx) =>
    ctx.db.patch(f.receiptId, { classification: { ...legacy, source: "manual" } }),
  );
  expect(await migrate()).toBe(0);
});
test("one choice per email with a catch-all and decision safeguards", () => {
  expect(categoryKeys).toHaveLength(14);
  expect(categoryKeys).toContain("closure");
  expect(categoryKeys).toContain("other");
  for (const key of categoryKeys) {
    const value = guardClassification({
      category: key,
      reasonCode: "routine_request",
      confidence: 0.98,
      needsReview: false,
    });
    expect(value.category).toBe(key);
    expect(value).not.toHaveProperty("priority");
  }
  expect(requiresDecision("cancellation")).toBe(true);
  expect(requiresDecision("refund")).toBe(true);
  expect(requiresDecision("order_change")).toBe(true);
  expect(
    guardClassification({
      category: "order_status",
      reasonCode: "safety_risk",
      confidence: 0.98,
      needsReview: false,
    }).needsReview,
  ).toBe(true);
});
