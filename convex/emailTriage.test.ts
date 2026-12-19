/// <reference types="vite/client" />
import betterAuthTest from "@convex-dev/better-auth/test";
import type { UserIdentity } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, components, internal } from "./_generated/api";
import { guardedDecision, reviewDecision, TRIAGE_VERSION } from "./lib/emailTriagePolicy";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const issuer = "https://handlefast-test.convex.site";

function createTestBackend() {
  const t = convexTest({ schema, modules });
  betterAuthTest.register(t);
  return t;
}

async function createAuthenticatedClient(t: ReturnType<typeof createTestBackend>, seed: string) {
  const now = Date.now();
  const user = (await t.mutation(components.betterAuth.adapter.create, {
    input: {
      model: "user",
      data: {
        name: `User ${seed}`,
        email: `${seed}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    },
  })) as { _id: string; email: string; name: string };

  const session = (await t.mutation(components.betterAuth.adapter.create, {
    input: {
      model: "session",
      data: {
        token: `session-${seed}`,
        userId: user._id,
        expiresAt: now + 60 * 60 * 1000,
        createdAt: now,
        updatedAt: now,
      },
    },
  })) as { _id: string };

  const tokenIdentifier = `${issuer}|${user._id}`;
  const identity = {
    issuer,
    subject: user._id,
    tokenIdentifier,
    sessionId: session._id,
    email: user.email,
    name: user.name,
  } as Partial<UserIdentity> & { sessionId: string };

  return {
    authUserId: user._id,
    client: t.withIdentity(identity),
    tokenIdentifier,
  };
}

async function createWorkspace(t: ReturnType<typeof createTestBackend>, seed: string) {
  const auth = await createAuthenticatedClient(t, seed);
  const result = await auth.client.mutation(api.onboarding.bootstrap, {
    organizationName: `${seed} Organization`,
    shopName: `${seed} Shop`,
  });

  if (!result.shopId) {
    throw new Error("Expected workspace bootstrap to include a shop id");
  }

  return {
    ...auth,
    ...result,
    shopId: result.shopId,
  };
}

async function fixture(bucket: "sav" | "review" | "other" = "review") {
  const t = createTestBackend();
  const workspace = await createWorkspace(t, "triage");
  const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
    shopId: workspace.shopId,
  });
  if (!route) throw new Error("Missing route");
  const receiptFields = {
    organizationId: workspace.organizationId,
    shopId: workspace.shopId,
    routeId: route._id,
    key: "test-key",
    envelopeFrom: "customer@example.com",
    envelopeTo: route.address,
    sha256: "hash",
    rawSize: 100,
    receivedAt: Date.now(),
    expiresAt: Date.now() + 86400000,
    status: "processing" as const,
    attempts: 1,
    nextAttemptAt: Date.now() + 300000,
    updatedAt: Date.now(),
  };
  const receiptId = await t.run((ctx) => ctx.db.insert("emailReceipts", receiptFields));
  const payload = {
    provider: "cloudflare_email_routing" as const,
    deliveryKey: "test-key",
    envelopeFrom: "customer@example.com",
    envelopeTo: route.address,
    from: { address: "customer@example.com" },
    to: [{ address: route.address }],
    cc: [],
    replyTo: [],
    subject: "Where is my order?",
    text: "I bought it last week.",
    headers: [],
    references: [],
    messageId: "<first@example.com>",
    attachments: [{ filename: "photo.png", contentType: "image/png", size: 50 }],
    receivedAt: Date.now(),
    rawSize: 100,
    receiptId,
    processingAttempt: 1,
    triage: { bucket, reason: "unclear", source: "ai" as const, version: TRIAGE_VERSION },
  };
  const result = await t.mutation(internal.inboundEmails.ingestFromWorker, payload);
  return { t, workspace, route, receiptId, receiptFields, payload, result };
}

describe("SAV triage", () => {
  test("team assignment preserves the original routing reason and rule gaps", async () => {
    const f = await fixture("sav");
    const { client, organizationId } = f.workspace;
    for (const reason of [
      "no_authorized_rule",
      "sensitive_request",
      "classification_review",
    ] as const) {
      await f.t.run(async (ctx) => {
        const receipt = await ctx.db.get(f.receiptId);
        if (!receipt?.humanReview) throw new Error("Missing review");
        await ctx.db.patch(f.receiptId, {
          classificationJob: undefined,
          humanReview: { ...receipt.humanReview, requiresTeamAction: true, reason },
          autoReplyEligibility: { eligible: true, revision: 1 },
          automationBlock:
            reason === "classification_review" ? "classification_or_rule" : undefined,
        });
      });
      const { page } = await client.query(api.automationMetrics.list, {
        organizationId,
        from: Date.now() - 60000,
        paginationOpts: { cursor: null, numItems: 10 },
      });
      expect(page).toMatchObject([
        { outcome: "blocked", reason, gap: reason === "no_authorized_rule", recovered: false },
      ]);
    }
    const retryAt = Date.now() + 600000;
    await f.t.run(async (ctx) =>
      ctx.db.patch(f.receiptId, {
        ticketVisible: true,
        reassessment: { reason: "tracking_unavailable", attempts: 1, at: Date.now(), retryAt },
      }),
    );
    const { page } = await client.query(api.automationMetrics.list, {
      organizationId,
      from: Date.now() - 60000,
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page).toMatchObject([{ next: "retry", retryAt, recovered: false, outcome: "blocked" }]);
  });
  test("automation counts live mail once, separates reviews from ticket actions and checks access", async () => {
    const f = await fixture("sav");
    const { client, organizationId, shopId, profileId } = f.workspace;
    if (f.result.status !== "received" || !f.result.conversationId)
      throw new Error("Missing ticket");
    const conversationId = f.result.conversationId;
    const now = Date.now();
    const args = {
      organizationId,
      from: now - 60000,
      paginationOpts: { cursor: null, numItems: 10 },
    };
    const base = {
      receiptId: f.receiptId,
      shopId,
      conversationId,
      plan: { intent: "status", confidence: 1 },
      revision: 1,
      attempts: 1,
      createdAt: now,
      expiresAt: now + 60000,
      nextAttemptAt: now,
    };
    const failed = await f.t.run(async (ctx) => {
      const r = await ctx.db.get(f.receiptId);
      if (!r?.humanReview) throw new Error("Missing review");
      const fields = {
        humanReview: { ...r.humanReview, status: "resolved" as const },
        autoReplyEligibility: { eligible: true, revision: 1 },
      };
      await ctx.db.patch(f.receiptId, fields);
      await ctx.db.insert("emailReceipts", {
        ...f.receiptFields,
        ...fields,
        key: "archive",
        status: "processed",
        triage: r.triage,
        source: "gmail",
      });
      await ctx.db.insert("emailReceipts", {
        ...f.receiptFields,
        ...fields,
        key: "outbound",
        status: "processed",
        triage: r.triage,
        gmail: { sent: true, threadId: "sent" },
      });
      return ctx.db.insert("automaticReplies", { ...base, status: "failed" });
    });
    const load = async () => (await client.query(api.automationMetrics.list, args)).page;
    expect(await load()).toMatchObject([
      { outcome: "blocked", reason: "failed", replies: [], resolution: "other" },
    ]);
    await expect(
      client.mutation(api.automationMetrics.review, { id: failed, verdict: "incorrect" }),
    ).rejects.toThrow();
    const sent = { ...base, status: "sent" as const, sentAt: now };
    const id = await f.t.run(async (ctx) => {
      await ctx.db.insert("automaticReplies", sent);
      return ctx.db.insert("automaticReplies", sent);
    });
    expect(await load()).toMatchObject([
      { outcome: "ai", resolution: "automatic", replies: [{ id }, { followUp: false }] },
    ]);
    const outside = await createWorkspace(f.t, "outside-automation");
    await expect(outside.client.query(api.automationMetrics.list, args)).rejects.toThrow();
    await expect(
      outside.client.mutation(api.automationMetrics.review, { id, verdict: "correct" }),
    ).rejects.toThrow();
    await client.mutation(api.automationMetrics.review, { id, verdict: "incorrect" });
    expect((await load())[0].replies[0].verdict).toBe("incorrect");
    await client.mutation(api.automationMetrics.review, { id, verdict: null });
    expect((await load())[0].replies[0].verdict).toBeUndefined();
    const human = await f.t.run((ctx) =>
      ctx.db.insert("automaticReplies", { ...sent, approvedBy: profileId, generatedDraft: true }),
    );
    await expect(
      client.mutation(api.automationMetrics.review, { id: human, verdict: "correct" }),
    ).rejects.toThrow();
    expect((await load())[0].resolution).toBe("other");
    expect((await load())[0].replies).toHaveLength(2);
  });
  test("combines shop queues inside one organization without mixing workspaces", async () => {
    const f = await fixture("sav");
    const { client, organizationId, shopId } = f.workspace;
    const secondShop = await client.mutation(api.shops.add, {
      organizationId,
      name: "Second shop",
    });
    const outside = await createWorkspace(f.t, "outside-inbox");
    const second = await f.t.run(async (ctx) => {
      const row = await ctx.db.get(f.receiptId);
      if (!row?.humanReview) throw new Error("Missing open review");
      const { _id, _creationTime, ...fields } = row;
      await ctx.db.insert("emailReceipts", {
        ...fields,
        key: "outside",
        organizationId: outside.organizationId,
        shopId: outside.shopId,
      });
      return ctx.db.insert("emailReceipts", {
        ...fields,
        key: "second-shop",
        shopId: secondShop,
        receivedAt: row.receivedAt + 1,
      });
    });
    const args = {
      bucket: "sav" as const,
      ticketStatus: "open" as const,
      ticketsOnly: true,
      asOf: Date.now(),
      paginationOpts: { cursor: null, numItems: 1 },
    };
    const first = await client.query(api.emailTriage.list, { ...args, organizationId });
    expect(first.page).toMatchObject([{ id: second, shopId: secondShop }]);
    const next = await client.query(api.emailTriage.list, {
      ...args,
      organizationId,
      paginationOpts: { ...args.paginationOpts, cursor: first.continueCursor },
    });
    expect(next.page).toMatchObject([{ id: f.receiptId, shopId }]);
    expect(next.isDone).toBe(true);
    expect((await client.query(api.emailTriage.list, { ...args, shopId })).page).toMatchObject([
      { id: f.receiptId, shopId },
    ]);
    expect(
      await client.query(api.humanReviews.overview, { organizationId, asOf: args.asOf }),
    ).toMatchObject({ open: 2 });
    await expect(
      outside.client.query(api.emailTriage.list, { ...args, organizationId }),
    ).rejects.toThrow("Forbidden");
  });

  test("keeps restricted shops out of an agent's dashboard and unified inbox", async () => {
    const { t, workspace, receiptId } = await fixture("sav");
    const { client: owner, organizationId, shopId: hiddenShopId } = workspace;
    const visibleShopId = await owner.mutation(api.shops.add, {
      organizationId,
      name: "Visible shop",
    });
    const visibleReceiptId = await t.run(async (ctx) => {
      const row = await ctx.db.get(receiptId);
      if (!row?.humanReview) throw new Error("Missing open review");
      const { _id, _creationTime, ...fields } = row;
      return await ctx.db.insert("emailReceipts", {
        ...fields,
        key: "visible-shop",
        shopId: visibleShopId,
        receivedAt: row.receivedAt - 1,
      });
    });

    await owner.mutation(api.team.invite, {
      organizationId,
      email: "restricted-agent@example.com",
      name: "Agent",
    });
    const { client: agent } = await createAuthenticatedClient(t, "restricted-agent");
    await agent.mutation(api.onboarding.bootstrap, {});
    const { memberships } = await agent.query(api.viewer.me);
    await t.mutation(internal.team.setShopRestrictions, {
      membershipId: memberships[0]._id,
      shopIds: [hiddenShopId],
    });

    const viewer = await agent.query(api.viewer.me);
    expect(viewer.shops.map((shop) => shop._id)).toEqual([visibleShopId]);
    expect(viewer.shopSettings.map((settings) => settings.shopId)).toEqual([visibleShopId]);
    expect(viewer.inboundEmailRoutes.map((route) => route.shopId)).toEqual([visibleShopId]);
    expect(await agent.query(api.shops.listForOrganization, { organizationId })).toMatchObject([
      { _id: visibleShopId },
    ]);
    await expect(agent.mutation(api.onboarding.bootstrap, {})).resolves.toMatchObject({
      shopId: visibleShopId,
    });
    await expect(agent.query(api.shops.getWithSettings, { shopId: hiddenShopId })).rejects.toThrow(
      "Forbidden",
    );

    const args = {
      bucket: "sav" as const,
      ticketStatus: "open" as const,
      ticketsOnly: true,
      asOf: Date.now(),
      paginationOpts: { cursor: null, numItems: 1 },
    };
    const first = await agent.query(api.emailTriage.list, { ...args, organizationId });
    expect(first).toMatchObject({ page: [], isDone: false });
    const next = await agent.query(api.emailTriage.list, {
      ...args,
      organizationId,
      paginationOpts: { ...args.paginationOpts, cursor: first.continueCursor },
    });
    expect(next.page).toMatchObject([{ id: visibleReceiptId }]);
    await expect(
      agent.query(api.emailTriage.list, { ...args, shopId: hiddenShopId }),
    ).rejects.toThrow("Forbidden");
    await expect(
      agent.query(api.humanReviews.overview, { organizationId, asOf: args.asOf }),
    ).resolves.toMatchObject({ open: 1 });
    await expect(
      owner.query(api.humanReviews.overview, { organizationId, asOf: args.asOf }),
    ).resolves.toMatchObject({ open: 2 });
  });

  test("filters a unified ticket list by status and excludes historical messages", async () => {
    const f = await fixture("sav");
    const now = Date.now();
    const waitingId = await f.t.run(async (ctx) => {
      const current = await ctx.db.get(f.receiptId);
      if (!current?.humanReview) throw new Error("Missing open review");
      const { _id, _creationTime, ...fields } = current;
      await ctx.db.insert("emailReceipts", { ...fields, key: "historical", ticketVisible: false });
      return await ctx.db.insert("emailReceipts", {
        ...fields,
        key: "waiting",
        humanReview: { ...current.humanReview, status: "waiting_customer", job: undefined },
      });
    });
    const args = {
      shopId: f.workspace.shopId,
      bucket: "sav" as const,
      ticketsOnly: true,
      asOf: now,
      paginationOpts: { cursor: null, numItems: 10 },
    };
    const open = await f.workspace.client.query(api.emailTriage.list, {
      ...args,
      ticketStatus: "open",
    });
    const waiting = await f.workspace.client.query(api.emailTriage.list, {
      ...args,
      ticketStatus: "waiting_customer",
    });
    expect(open.page.map(({ id }) => id)).toEqual([f.receiptId]);
    expect(waiting.page).toMatchObject([{ id: waitingId, ticketStatus: "waiting_customer" }]);
    expect((await f.workspace.client.query(api.emailTriage.list, args)).page).toHaveLength(2);
  });

  test("lists each human who sent a reply anywhere in the ticket conversation", async () => {
    const f = await fixture("sav");
    const { client, organizationId, profileId, shopId } = f.workspace;
    const conversationId = f.result.status === "received" && f.result.conversationId;
    if (!conversationId) throw new Error("Missing SAV conversation");

    await client.mutation(api.team.invite, {
      organizationId,
      email: "nico@example.com",
      name: "Nico",
    });
    const { client: nico } = await createAuthenticatedClient(f.t, "nico");
    const { profileId: nicoId } = await nico.mutation(api.onboarding.bootstrap, {});
    await f.t.run((ctx) => ctx.db.patch(profileId, { name: "Clément" }));
    const deliveryKey = "customer-follow-up";
    const receivedAt = f.payload.receivedAt + 1;
    const followUpId = await f.t.run((ctx) =>
      ctx.db.insert("emailReceipts", { ...f.receiptFields, key: deliveryKey, receivedAt }),
    );
    const followUp = await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
      ...f.payload,
      receiptId: followUpId,
      deliveryKey,
      messageId: "<follow-up@example.com>",
      inReplyTo: f.payload.messageId,
      receivedAt,
    });
    expect(followUp).toMatchObject({ status: "received", conversationId });

    const now = Date.now();
    const nicoReplyId = await f.t.run(async (ctx) => {
      const base = {
        receiptId: f.receiptId,
        shopId,
        conversationId,
        revision: 0,
        createdAt: now,
        expiresAt: now + 60_000,
        nextAttemptAt: now,
        attempts: 1,
      };
      const sent = { ...base, status: "sent" as const, sentAt: now };
      await ctx.db.insert("automaticReplies", { ...sent, approvedBy: profileId });
      await ctx.db.insert("automaticReplies", { ...sent, approvedBy: profileId });
      await ctx.db.insert("automaticReplies", {
        ...sent,
        plan: { intent: "status", confidence: 1 },
      });
      await ctx.db.insert("automaticReplies", { ...sent, receiptId: followUpId });
      return await ctx.db.insert("automaticReplies", {
        ...base,
        status: "sending",
        token: "pending-send",
        approvedBy: nicoId,
      });
    });
    const args = {
      shopId,
      bucket: "sav" as const,
      ticketsOnly: true,
      asOf: now,
      paginationOpts: { cursor: null, numItems: 25 },
    };
    const clement = { profileId, actor: { type: "human", name: "Clément" } };
    const before = await client.query(api.emailTriage.list, args);
    expect(before.page).toMatchObject([
      { id: followUpId, aiReplied: true, replyBy: { type: "system" }, replyAuthors: [clement] },
    ]);

    await f.t.mutation(internal.automaticReplies.sent, {
      id: nicoReplyId,
      token: "pending-send",
      providerId: "test-send",
    });
    const after = await client.query(api.emailTriage.list, args);
    expect(after.page[0].id).toBe(followUpId);
    expect(after.page[0].aiReplied).toBe(true);
    expect(after.page[0].replyAuthors).toEqual([
      { profileId: nicoId, actor: { type: "human", name: "Nico" } },
      clement,
    ]);
  });

  test("a filtered intermediate reply does not split a later SAV response from its conversation", async () => {
    const f = await fixture("sav");
    if (f.result.status !== "received") throw new Error("Expected SAV");
    const conversationId = f.result.conversationId;
    await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
      ...f.payload,
      receiptId: undefined,
      processingAttempt: undefined,
      deliveryKey: "filtered-middle",
      messageId: "<middle@example.com>",
      inReplyTo: "<first@example.com>",
      triage: reviewDecision("unclear"),
    });
    const reply = await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
      ...f.payload,
      receiptId: undefined,
      processingAttempt: undefined,
      deliveryKey: "later-sav",
      messageId: "<later@example.com>",
      inReplyTo: "<middle@example.com>",
      references: ["<first@example.com>", "<middle@example.com>"],
    });
    expect(reply.status).toBe("received");
    if (reply.status === "received") expect(reply.conversationId).toBe(conversationId);
    expect(await f.t.run((ctx) => ctx.db.query("supportConversations").take(10))).toHaveLength(1);
  });
  test("retains non-SAV message and attachments without creating a conversation; retries are idempotent", async () => {
    const f = await fixture("other");
    expect(f.result.status).toBe("filtered");
    expect(await f.t.run((ctx) => ctx.db.query("supportConversations").take(10))).toHaveLength(0);
    expect(await f.t.run((ctx) => ctx.db.query("emailAttachments").take(10))).toHaveLength(1);
    const receipt = await f.t.run((ctx) => ctx.db.get(f.receiptId));
    expect(receipt).toMatchObject({
      status: "processed",
      triage: { bucket: "other" },
      automaticTriage: { bucket: "other" },
    });
    const page = await f.workspace.client.query(api.emailTriage.list, {
      shopId: f.workspace.shopId,
      bucket: "other",
      asOf: Date.now(),
      paginationOpts: { cursor: null, numItems: 25 },
    });
    expect(page.page[0]).toMatchObject({ id: f.receiptId, subject: "Where is my order?" });
    expect(
      (
        await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
          ...f.payload,
          receiptId: undefined,
          processingAttempt: undefined,
        })
      ).status,
    ).toBe("duplicate");
    expect(await f.t.run((ctx) => ctx.db.query("supportMessages").take(10))).toHaveLength(1);
  });

  test("reply context is restricted to the same shop, same sender and unexpired messages", async () => {
    const f = await fixture("sav");
    const args = {
      receiptId: f.receiptId,
      now: Date.now(),
      subject: "Re: help",
      from: "customer@example.com",
      to: [f.route.address],
      references: ["<first@example.com>"],
    };
    expect((await f.t.query(internal.emailTriage.context, args)).previous).toContain(
      "I bought it last week",
    );
    expect(
      (await f.t.query(internal.emailTriage.context, { ...args, from: "outsider@example.com" }))
        .previous,
    ).toBe("");
    expect(
      (await f.t.query(internal.emailTriage.context, { ...args, now: Date.now() + 2 * 86400000 }))
        .previous,
    ).toBe("");
  });

  test("manual correction creates and removes SAV conversations without deleting message content or attachments", async () => {
    const f = await fixture();
    await f.workspace.client.mutation(api.emailTriage.reclassify, {
      receiptId: f.receiptId,
      bucket: "sav",
    });
    let messages = await f.t.run((ctx) => ctx.db.query("supportMessages").take(10));
    expect(messages[0].conversationId).toBeDefined();
    await f.workspace.client.mutation(api.emailTriage.reclassify, {
      receiptId: f.receiptId,
      bucket: "other",
    });
    messages = await f.t.run((ctx) => ctx.db.query("supportMessages").take(10));
    expect(messages[0]).toMatchObject({ text: "I bought it last week." });
    expect(messages[0].conversationId).toBeUndefined();
    expect(await f.t.run((ctx) => ctx.db.query("supportConversations").take(10))).toHaveLength(0);
    expect(await f.t.run((ctx) => ctx.db.get(f.receiptId))).toMatchObject({
      triage: { source: "manual", bucket: "other" },
      automaticTriage: { bucket: "review" },
    });
    expect(await f.t.run((ctx) => ctx.db.query("emailAttachments").take(10))).toHaveLength(1);
  });

  test("filtered replies do not reopen an existing SAV conversation", async () => {
    const f = await fixture("sav");
    if (f.result.status !== "received") throw new Error("Expected SAV");
    const conversationId = f.result.conversationId;
    await f.t.run((ctx) => ctx.db.patch(conversationId, { status: "closed" }));
    await f.t.mutation(internal.inboundEmails.ingestFromWorker, {
      ...f.payload,
      receiptId: undefined,
      processingAttempt: undefined,
      deliveryKey: "reply",
      messageId: "<reply@example.com>",
      inReplyTo: "<first@example.com>",
      triage: reviewDecision("unclear"),
    });
    expect(await f.t.run((ctx) => ctx.db.get(conversationId))).toMatchObject({ status: "closed" });
  });

  test("forbids unauthenticated, cross-shop and viewer corrections", async () => {
    const f = await fixture();
    const outsider = await createWorkspace(f.t, "outsider");
    await expect(
      f.t.mutation(api.emailTriage.reclassify, { receiptId: f.receiptId, bucket: "sav" }),
    ).rejects.toThrow();
    await expect(
      outsider.client.mutation(api.emailTriage.reclassify, {
        receiptId: f.receiptId,
        bucket: "sav",
      }),
    ).rejects.toThrow("Forbidden");
    await expect(
      outsider.client.query(api.emailTriage.list, {
        shopId: f.workspace.shopId,
        bucket: "review",
        asOf: Date.now(),
        paginationOpts: { cursor: null, numItems: 25 },
      }),
    ).rejects.toThrow("Forbidden");
    await f.t.run(async (ctx) => {
      const membership = await ctx.db
        .query("memberships")
        .withIndex("by_organizationId", (q) => q.eq("organizationId", f.workspace.organizationId))
        .first();
      if (membership) await ctx.db.patch(membership._id, { role: "viewer" });
    });
    await expect(
      f.workspace.client.mutation(api.emailTriage.reclassify, {
        receiptId: f.receiptId,
        bucket: "sav",
      }),
    ).rejects.toThrow("Forbidden");
  });

  test("connection test emails stay accessible outside SAV and cannot be moved", async () => {
    const f = await fixture();
    await f.t.run((ctx) =>
      ctx.db.patch(f.receiptId, {
        triage: { bucket: "setup", reason: "connection", source: "rules", version: 1 },
      }),
    );
    await expect(
      f.workspace.client.mutation(api.emailTriage.reclassify, {
        receiptId: f.receiptId,
        bucket: "sav",
      }),
    ).rejects.toThrow("ConnectionEmail");
  });

  test("uncertain or contradictory model outputs always go to review", () => {
    expect(
      guardedDecision({ bucket: "other", confidence: 0.94, reasonCode: "promotion" }).bucket,
    ).toBe("review");
    expect(
      guardedDecision({ bucket: "other", confidence: 1, reasonCode: "post_purchase" }).bucket,
    ).toBe("review");
    expect(
      guardedDecision({ bucket: "sav", confidence: 0.9, reasonCode: "post_purchase" }).bucket,
    ).toBe("sav");
  });
});
