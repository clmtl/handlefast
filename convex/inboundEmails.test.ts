/// <reference types="vite/client" />

import betterAuthTest from "@convex-dev/better-auth/test";
import type { FunctionArgs, UserIdentity } from "convex/server";
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { signWebhookBody, verifyWebhookSignature } from "./lib/webhookSignatures";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const issuer = "https://handlefast-test.convex.site";
type InboundWorkerPayload = FunctionArgs<typeof internal.inboundEmails.ingestFromWorker>;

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

function inboundPayload(
  routeAddress: string,
  overrides: Partial<InboundWorkerPayload> = {},
): InboundWorkerPayload {
  const receivedAt = Date.parse("2026-06-28T12:00:00.000Z");
  return {
    provider: "cloudflare_email_routing" as const,
    deliveryKey: `cloudflare_email_routing:${routeAddress}:message-1`,
    envelopeFrom: "customer@example.com",
    envelopeTo: routeAddress,
    from: { address: "customer@example.com", name: "Customer" },
    to: [{ address: routeAddress }],
    cc: [],
    replyTo: [],
    subject: "Where is my order?",
    text: "Hello, I need help with my order.",
    html: "<p>Hello, I need help with my order.</p>",
    snippet: "Hello, I need help with my order.",
    headers: [
      { name: "message-id", value: "<message-1@example.com>" },
      { name: "subject", value: "Where is my order?" },
    ],
    messageId: "<message-1@example.com>",
    references: [],
    attachments: [],
    receivedAt,
    rawSize: 2048,
    ...overrides,
  };
}

describe("inbound email routing", () => {
  test.each([
    "takeout",
    "gmail",
  ])("imports a %s thread once and keeps only the unanswered message open", async (source) => {
    const t = createTestBackend();
    const owner = await createWorkspace(t, "takeout-owner");
    const outsider = await createWorkspace(t, "takeout-outsider");
    const shopId = owner.shopId;
    const address = "support@shop.example";
    const customer = "customer@example.com";
    await owner.client.mutation(api.emailInbox.saveSupportAddress, {
      shopId,
      supportEmail: address,
    });
    const path = `/takeout/message?shop=${shopId}&source=${source}`;
    const raw = (id: string, from: string, to: string, age: number, reply?: string) =>
      [
        `From: ${from}`,
        `To: ${to}`,
        "Subject: Order from last week",
        `Date: ${new Date(Date.now() - age * 1000).toUTCString()}`,
        `Message-ID: <${id}@example.com>`,
        ...(reply ? [`In-Reply-To: <${reply}@example.com>`] : []),
        "",
        "Message original",
      ].join("\r\n");
    const request = (body: string) => ({
      method: "POST",
      headers: { "Content-Type": "message/rfc822" },
      body,
    });
    const first = raw("takeout-first", customer, address, 90);
    expect((await t.fetch(path, request(first))).status).toBe(401);
    expect((await outsider.client.fetch(path, request(first))).status).toBe(403);
    async function load(body: string) {
      const response = await owner.client.fetch(path, request(body));
      expect(response.status).toBe(200);
      return response.json();
    }
    expect(await load(raw("not-this-shop", customer, "other@shop.example", 120))).toEqual({
      result: "skipped",
    });
    const streamingBlob = vi.spyOn(Request.prototype, "blob").mockImplementationOnce(async () => {
      throw new TypeError("A streaming request Blob cannot be read twice");
    });
    try {
      expect(await load(first)).toEqual({ result: "imported" });
      expect(streamingBlob).not.toHaveBeenCalled();
    } finally {
      streamingBlob.mockRestore();
    }
    expect(await load(raw("takeout-second", address, customer, 60, "takeout-first"))).toEqual({
      result: "imported",
    });
    expect(await load(raw("takeout-third", customer, address, 30, "takeout-second"))).toEqual({
      result: "imported",
    });
    expect(await load(first)).toEqual({ result: "duplicate" });

    const receipts = await t.run((ctx) =>
      ctx.db
        .query("emailReceipts")
        .withIndex("by_shopId_and_receivedAt", (q) => q.eq("shopId", shopId))
        .take(4),
    );
    expect(receipts.map((receipt) => receipt.humanReview?.status)).toEqual([
      source === "gmail" ? "open" : "resolved",
      undefined,
      "open",
    ]);
    expect(receipts.every((receipt) => receipt.autoReplyEligibility?.eligible === false)).toBe(
      true,
    );
    expect(receipts.map((receipt) => receipt.source)).toEqual([source, source, source]);
    expect(receipts[0].classificationJob?.classifyOnly ?? Boolean(receipts[0].classification)).toBe(
      true,
    );
    expect(receipts[1].classificationJob).toBeUndefined();
    expect(receipts[2].classificationJob?.classifyOnly ?? Boolean(receipts[2].classification)).toBe(
      true,
    );
    expect(await t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
    expect(
      await owner.client.query(api.takeoutImport.thread, { receiptId: receipts[2]._id }),
    ).toMatchObject([
      { direction: "inbound" },
      { direction: "outbound" },
      { direction: "inbound" },
    ]);

    const args = { receiptId: receipts[2]._id, includeOlder: false };
    const timeline = await owner.client.query(api.emailConversations.timeline, args);
    expect(timeline.map((message) => [message.direction, message.text])).toEqual([
      ["inbound", "Message original"],
      ["outbound", "Message original"],
      ["inbound", "Message original"],
    ]);
    await expect(outsider.client.query(api.emailConversations.timeline, args)).rejects.toThrow(
      "Forbidden",
    );
    const id = timeline[0].id;
    await expect(outsider.client.mutation(internal.emailTranslation.claim, { id })).rejects.toThrow(
      "Forbidden",
    );
    const job = await owner.client.mutation(internal.emailTranslation.claim, { id });
    expect(job?.text).toBe("Message original");
    expect(await owner.client.mutation(internal.emailTranslation.claim, { id })).toBeNull();
    if (!job) throw new Error("Translation job missing");
    await t.mutation(internal.emailTranslation.complete, {
      id,
      retryAt: job.retryAt,
      text: "Traduction de test",
    });
    const [translated] = await owner.client.query(api.emailConversations.timeline, args);
    expect(translated.text).toBe("Message original");
    expect(translated.translation).toEqual({ state: "translated", text: "Traduction de test" });

    if (source === "gmail") {
      const gmailPath = `${path}&thread=abcdef123`;
      await owner.client.fetch(gmailPath, request(first));
      const unreferenced = raw("no-references", address, customer, 20);
      const response = await owner.client.fetch(gmailPath, request(unreferenced));
      expect(await response.json()).toEqual({ result: "imported" });
      expect(
        (await owner.client.query(api.emailConversations.timeline, args)).map(
          (item) => item.direction,
        ),
      ).toEqual(["inbound", "outbound", "inbound", "outbound"]);
    }
  });

  test("reconciles an earlier-imported Gmail reply without closing the ticket", async () => {
    const t = createTestBackend();
    const owner = await createWorkspace(t, "gmail-reconcile");
    const outsider = await createWorkspace(t, "gmail-reconcile-outsider");
    const { shopId } = owner;
    const support = "support@shop.example";
    const gmail = "team.shop@gmail.com";
    const customer = "customer@example.com";
    vi.stubEnv("GMAIL_SHOP_MAILBOXES", JSON.stringify({ [shopId]: gmail }));
    try {
      await owner.client.mutation(api.emailInbox.saveSupportAddress, {
        shopId,
        supportEmail: support,
      });
      async function importMail(
        id: string,
        thread: string,
        from: string,
        to: string,
        secondsAgo: number,
        replyTo?: string,
        parent?: string,
      ) {
        const response = await owner.client.fetch(
          `/takeout/message?shop=${shopId}&source=gmail&thread=${thread}`,
          {
            method: "POST",
            headers: { "Content-Type": "message/rfc822" },
            body: [
              `From: ${from}`,
              `To: ${to}`,
              `Date: ${new Date(Date.now() - secondsAgo * 1000).toUTCString()}`,
              `Message-ID: <${id}@example.com>`,
              ...(replyTo ? [`In-Reply-To: <${replyTo}@example.com>`] : []),
              ...(parent ? [`References: <${parent}@example.com>`] : []),
              "",
              "Test message",
            ].join("\r\n"),
          },
        );
        expect(await response.json()).toEqual({ result: "imported" });
      }

      await importMail("reply", "abcd1", gmail, customer, 60, "request", "first");
      await importMail("request", "abcd2", customer, support, 120);
      await importMail("first", "abcd3", customer, support, 180);
      const [reply, request, first] = await t.run((ctx) => ctx.db.query("supportMessages").take(3));
      if (!request.receiptId) throw new Error("Missing request receipt");
      const receiptId = request.receiptId;
      expect(reply.conversationId).not.toBe(request.conversationId);

      const args = { shopId, cursor: null };
      await expect(
        outsider.client.mutation(api.gmailReconciliation.finishImport, args),
      ).rejects.toThrow("Forbidden");
      expect(await owner.client.mutation(api.gmailReconciliation.finishImport, args)).toEqual({
        attached: 1,
        grouped: 1,
        cursor: null,
      });
      const thread = await owner.client.query(api.emailConversations.timeline, {
        receiptId,
        includeOlder: false,
      });
      expect(thread.map((message) => message.id)).toEqual([first._id, request._id, reply._id]);
      expect(thread[1].ticketStatus).toBe("open");
      expect(await t.run(async (ctx) => (await ctx.db.get(receiptId))?.humanReview)).toMatchObject({
        requiresTeamAction: true,
      });
      expect(await owner.client.mutation(api.gmailReconciliation.finishImport, args)).toEqual({
        attached: 0,
        grouped: 0,
        cursor: null,
      });
      expect(await t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();

      expect(
        await t.mutation(internal.gmailReconciliation.setReviewedReplyStatus, {
          replyId: reply._id,
          expectedTicketId: receiptId,
          status: "waiting_customer",
        }),
      ).toBe(true);
      expect(await t.run(async (ctx) => (await ctx.db.get(receiptId))?.humanReview?.status)).toBe(
        "waiting_customer",
      );

      // A newer customer follow-up takes precedence over a decision about the earlier reply.
      await importMail("follow-up", "abcd2", customer, support, 30, "reply");
      expect(
        await t.mutation(internal.gmailReconciliation.setReviewedReplyStatus, {
          replyId: reply._id,
          expectedTicketId: receiptId,
          status: "resolved",
        }),
      ).toBe(false);
      const latest = (
        await owner.client.query(api.emailConversations.timeline, {
          receiptId,
          includeOlder: false,
        })
      ).at(-1);
      expect(latest).toMatchObject({ direction: "inbound", ticketStatus: "open" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    false,
    true,
  ])("reconnects a Shopify form and a reply with existing follow-up: %s", async (followUp) => {
    const t = createTestBackend();
    const owner = await createWorkspace(t, "shopify-form");
    const supportEmail = "support@shop.example";
    const customer = "customer@example.com";
    await owner.client.mutation(api.emailInbox.saveSupportAddress, {
      shopId: owner.shopId,
      supportEmail,
    });
    async function importMail(headers: string[], secondsAgo: number) {
      const response = await owner.client.fetch(`/takeout/message?shop=${owner.shopId}`, {
        method: "POST",
        headers: { "Content-Type": "message/rfc822" },
        body: [
          ...headers,
          `Date: ${new Date(Date.now() - secondsAgo * 1000).toUTCString()}`,
          "",
          "Contenu du message",
        ].join("\r\n"),
      });
      expect(await response.json()).toMatchObject({ result: "imported" });
    }
    await importMail(
      [
        "From: mailer@shopify.com",
        `To: ${supportEmail}`,
        `Reply-To: ${customer}`,
        "Subject: Formulaire de contact",
        "Message-ID: <form@example.com>",
      ],
      60,
    );
    const form = await t.run(async (ctx) => {
      const message = await ctx.db.query("supportMessages").first();
      if (!message?.receiptId || !message?.conversationId) throw new Error("Missing form");
      const conversation = await ctx.db.get(message.conversationId);
      expect(conversation?.customerEmail).toBe(customer);
      // Restore the identity stored by versions before the fix.
      await ctx.db.patch(message.conversationId, { customerEmail: message.from.address });
      return { receiptId: message.receiptId, conversationId: message.conversationId };
    });
    await importMail(
      [
        `From: ${supportEmail}`,
        `To: ${customer}`,
        "Subject: Voici les informations",
        "Message-ID: <reply@example.com>",
        "In-Reply-To: <form@example.com>",
      ],
      30,
    );
    if (followUp)
      await importMail(
        [
          `From: ${customer}`,
          `To: ${supportEmail}`,
          "Subject: Re: Voici les informations",
          "Message-ID: <followup@example.com>",
          "In-Reply-To: <reply@example.com>",
        ],
        15,
      );
    const timeline = () =>
      owner.client.query(api.emailConversations.timeline, {
        receiptId: form.receiptId,
        includeOlder: false,
      });
    expect(await timeline()).toHaveLength(1);
    expect(
      await t.mutation(internal.historyMaintenance.reconnectHistoricalReplies, {
        shopId: owner.shopId,
        cursor: null,
      }),
    ).toEqual({ nextCursor: null, changed: 1 });
    expect(await timeline()).toMatchObject([
      { direction: "inbound", sender: customer },
      { direction: "outbound", sender: supportEmail },
      ...(followUp ? [{ direction: "inbound", sender: customer }] : []),
    ]);
    if (!followUp)
      expect((await t.run((ctx) => ctx.db.get(form.conversationId)))?.customerEmail).toBe(customer);
    expect(
      await t.mutation(internal.historyMaintenance.reconnectHistoricalReplies, {
        shopId: owner.shopId,
        cursor: null,
      }),
    ).toEqual({ nextCursor: null, changed: 0 });
    expect(await t.run((ctx) => ctx.db.query("automaticReplies").first())).toBeNull();
  });

  test("verifies reception on the first ordinary email to the configured support address", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "ordinary-forward");
    const { shopId } = workspace;
    const address = "support@shop.example";
    await workspace.client.mutation(api.emailInbox.saveSupportAddress, {
      shopId,
      supportEmail: address,
    });
    const connection = () => workspace.client.query(api.emailInbox.connection, { shopId });
    const route = (await connection()).address;
    if (!route) throw new Error("Missing route");
    await t.mutation(internal.inboundEmails.ingestFromWorker, inboundPayload(route));
    await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route, {
        deliveryKey: "forwarding-confirmation",
        messageId: "<forwarding-confirmation@gmail.com>",
        from: { address: "forwarding-noreply@google.com" },
        to: [{ address }],
      }),
    );
    expect((await connection()).verified).toBe(false);
    await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route, {
        deliveryKey: "ordinary-forward",
        messageId: "<ordinary-forward@example.com>",
        to: [{ address }],
      }),
    );
    expect(await connection()).toMatchObject({ verified: true, sendingAddress: null });
    await workspace.client.mutation(api.emailInbox.saveSupportAddress, {
      shopId,
      supportEmail: "new@shop.example",
    });
    expect((await connection()).verified).toBe(false);
  });

  test("creates and exposes an inbound email route during onboarding", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "inbound-route");

    const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
      shopId: workspace.shopId,
    });
    const viewer = await workspace.client.query(api.viewer.me);

    expect(route?.address).toMatch(/@handlefast\.io$/);
    expect(route?.status).toBe("active");
    expect(viewer.inboundEmailRoutes).toMatchObject([{ _id: route?._id }]);
  });

  test("keeps route provisioning idempotent", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "inbound-idempotent");

    const first = await workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, {
      shopId: workspace.shopId,
    });
    const second = await workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, {
      shopId: workspace.shopId,
    });
    const routes = await t.run(async (ctx) => {
      return await ctx.db
        .query("inboundEmailRoutes")
        .withIndex("by_shopId", (q) => q.eq("shopId", workspace.shopId))
        .take(10);
    });

    expect(first).not.toBeNull();
    expect(first?._id).toBe(second?._id);
    expect(routes).toHaveLength(1);
  });

  test("stores a matched inbound email as a support message", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "inbound-store");
    const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
      shopId: workspace.shopId,
    });

    if (!route) {
      throw new Error("Expected route");
    }

    const result = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address, {
        attachments: [
          {
            contentType: "application/pdf",
            filename: "invoice.pdf",
            size: 1200,
            disposition: "attachment",
          },
        ],
      }),
    );
    const rows = await readSupportRows(t, workspace.shopId);

    expect(result.status).toBe("received");
    expect(rows.deliveries).toMatchObject([{ status: "received", routeId: route._id }]);
    expect(rows.conversations).toMatchObject([
      { customerEmail: "customer@example.com", status: "open" },
    ]);
    expect(rows.messages).toMatchObject([
      {
        attachmentCount: 1,
        direction: "inbound",
        from: { address: "customer@example.com", name: "Customer" },
        subject: "Where is my order?",
      },
    ]);
    expect(rows.attachments).toMatchObject([{ filename: "invoice.pdf" }]);
  });

  test("deduplicates repeated email deliveries", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "inbound-duplicate");
    const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
      shopId: workspace.shopId,
    });

    if (!route) {
      throw new Error("Expected route");
    }

    const payload = inboundPayload(route.address);
    const first = await t.mutation(internal.inboundEmails.ingestFromWorker, payload);
    const second = await t.mutation(internal.inboundEmails.ingestFromWorker, payload);
    const rows = await readSupportRows(t, workspace.shopId);

    expect(first.status).toBe("received");
    expect(second.status).toBe("duplicate");
    expect(rows.deliveries).toHaveLength(1);
    expect(rows.messages).toHaveLength(1);
  });

  test("suppresses a Gmail spam relay only when the original has a stored receipt", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "gmail-spam-receipt-dedup");
    const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
      shopId: workspace.shopId,
    });
    if (!route) throw new Error("Expected route");
    const now = Date.now();

    async function addReceipt(key: string) {
      return t.run(async (ctx) => {
        const rawStorageId = await ctx.storage.store(new Blob(["Original test mail"]));
        return ctx.db.insert("emailReceipts", {
          organizationId: workspace.organizationId,
          shopId: workspace.shopId,
          routeId: route._id,
          key,
          envelopeFrom: "customer@example.com",
          envelopeTo: route.address,
          sha256: key,
          rawSize: 2048,
          rawStorageId,
          status: "processing",
          receivedAt: now,
          expiresAt: now + 86_400_000,
          attempts: 1,
          nextAttemptAt: now,
          updatedAt: now,
        });
      });
    }

    const originalReceipt = await addReceipt("original-message");
    const original = inboundPayload(route.address, {
      receiptId: originalReceipt,
      processingAttempt: 1,
      deliveryKey: "original-message",
    });
    expect(await t.mutation(internal.inboundEmails.ingestFromWorker, original)).toMatchObject({
      status: "received",
    });

    const wrap = (originalId: string): Partial<InboundWorkerPayload> => ({
      envelopeFrom: "team@gmail.com",
      from: { address: "team@gmail.com" },
      subject: "[Spam Gmail] HFGMAB123 - Where is my order?",
      headers: [
        { name: "Auto-Submitted", value: "auto-generated" },
        { name: "X-HandleFast-Spam", value: "gmail" },
        { name: "X-HandleFast-Original-Message-ID", value: originalId },
        { name: "X-HandleFast-Original-From", value: "customer@example.com" },
      ],
    });
    const relayReceipt = await addReceipt("gmail-spam-copy");
    const relay = inboundPayload(route.address, {
      ...wrap("<message-1@example.com>"),
      receiptId: relayReceipt,
      processingAttempt: 1,
      deliveryKey: "gmail-spam-copy",
      messageId: "<relay-copy@gmail.com>",
    });
    expect(await t.mutation(internal.inboundEmails.ingestFromWorker, relay)).toMatchObject({
      status: "duplicate",
    });
    expect(await t.run((ctx) => ctx.db.get(relayReceipt))).toMatchObject({
      status: "processed",
      automaticReplySuppressed: true,
      ticketVisible: false,
    });
    expect((await readSupportRows(t, workspace.shopId)).messages).toHaveLength(1);
    expect(
      (await workspace.client.query(api.emailInbox.recent, { shopId: workspace.shopId })).map(
        (receipt) => receipt.id,
      ),
    ).toEqual([originalReceipt]);

    const unseen = inboundPayload(route.address, {
      ...wrap("<absent@example.com>"),
      deliveryKey: "gmail-spam-unseen",
      messageId: "<relay-unseen@gmail.com>",
    });
    expect(await t.mutation(internal.inboundEmails.ingestFromWorker, unseen)).toMatchObject({
      status: "received",
    });
    expect((await readSupportRows(t, workspace.shopId)).messages).toHaveLength(2);

    const sentMessageId = "010201a247a95324-63d5eea6-814d-4886-ab4c-bbb0e7fa1dbc-000000";
    await t.run(async (ctx) => {
      await ctx.db.patch(workspace.shopId, { supportEmail: "support@example.com" });
      await ctx.db.patch(originalReceipt, {
        gmailCopy: { status: "sent", attempts: 1, sentMessageId },
      });
    });
    vi.stubEnv("GMAIL_SHOP_MAILBOXES", JSON.stringify({ [workspace.shopId]: "team@gmail.com" }));
    try {
      const echoed = wrap(`<${sentMessageId}@eu-west-1.amazonses.com>`);
      echoed.headers = echoed.headers?.map((item) =>
        item.name === "X-HandleFast-Original-From"
          ? { ...item, value: "support@example.com" }
          : item,
      );
      const echoReceipt = await addReceipt("spam-relay-of-sent-copy");
      const result = await t.mutation(
        internal.inboundEmails.ingestFromWorker,
        inboundPayload(route.address, {
          ...echoed,
          receiptId: echoReceipt,
          processingAttempt: 1,
          deliveryKey: "spam-relay-of-sent-copy",
          messageId: "<echo-copy@gmail.com>",
        }),
      );
      expect(result.status).toBe("duplicate");
      expect((await readSupportRows(t, workspace.shopId)).messages).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    "GMAIL_INBOUND_SYNC_SHOP_ID",
    "GMAIL_INBOUND_SYNC_SHOP_IDS",
  ])("deduplicates SMTP copies for a shop enabled by %s", async (variable) => {
    const t = createTestBackend();
    const { client, shopId, organizationId } = await createWorkspace(t, "gmail-dual-delivery");
    const route = await client.query(api.inboundEmailRoutes.getForShop, { shopId });
    if (!route) throw new Error("Expected route");
    vi.stubEnv(
      variable,
      variable.endsWith("_IDS") ? JSON.stringify([shopId, "another-shop"]) : shopId,
    );
    vi.stubEnv("GMAIL_SHOP_MAILBOXES", JSON.stringify({ [shopId]: "team@gmail.com" }));
    try {
      const now = Date.now();
      const stored = await t.run(async (ctx) => {
        const [direct, gmail] = await Promise.all(
          ["improvmx", "gmail"].map(async (key) => {
            const rawStorageId = await ctx.storage.store(new Blob([key]));
            return ctx.db.insert("emailReceipts", {
              shopId,
              organizationId,
              routeId: route._id,
              key,
              envelopeFrom: "customer@example.com",
              envelopeTo: route.address,
              sha256: key,
              rawSize: 2048,
              rawStorageId,
              status: "processing",
              receivedAt: now,
              expiresAt: now + 86_400_000,
              attempts: 1,
              nextAttemptAt: now,
              updatedAt: now,
            });
          }),
        );
        return { direct, gmail };
      });
      const [original, copy] = await Promise.all([
        t.mutation(
          internal.inboundEmails.ingestFromWorker,
          inboundPayload(route.address, {
            deliveryKey: "improvmx",
            receiptId: stored.direct,
            processingAttempt: 1,
          }),
        ),
        t.mutation(
          internal.inboundEmails.ingestFromWorker,
          inboundPayload(route.address, {
            deliveryKey: "gmail",
            envelopeFrom: "changed-return-path@gmail.com",
            receiptId: stored.gmail,
            processingAttempt: 1,
          }),
        ),
      ]);
      expect([original.status, copy.status].sort()).toEqual(["duplicate", "received"]);
      expect(original.deliveryId).toBe(copy.deliveryId);
      expect((await readSupportRows(t, shopId)).messages).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("records unmatched deliveries without creating support messages", async () => {
    const t = createTestBackend();

    const result = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload("unknown@handlefast.io"),
    );
    const rows = await t.run(async (ctx) => {
      const deliveries = await ctx.db.query("inboundEmailDeliveries").take(10);
      const messages = await ctx.db.query("supportMessages").take(10);
      return { deliveries, messages };
    });

    expect(result.status).toBe("unmatched");
    expect(rows.deliveries).toMatchObject([{ status: "unmatched" }]);
    expect(rows.messages).toHaveLength(0);
  });

  test("verifies signed Cloudflare Worker webhook payloads", async () => {
    const body = JSON.stringify({ ok: true });
    const secret = "test-secret";
    const timestamp = Date.now().toString();
    const signature = await signWebhookBody(secret, timestamp, body);
    const headers = new Headers({
      "x-handlefast-signature": signature,
      "x-handlefast-timestamp": timestamp,
    });

    await expect(verifyWebhookSignature(headers, body, secret)).resolves.toEqual({ ok: true });
    await expect(verifyWebhookSignature(headers, `${body} `, secret)).resolves.toMatchObject({
      ok: false,
      reason: "WebhookSignatureInvalid",
    });
  });
});

async function readSupportRows(t: ReturnType<typeof createTestBackend>, shopId: Id<"shops">) {
  return await t.run(async (ctx) => {
    const deliveries = await ctx.db
      .query("inboundEmailDeliveries")
      .withIndex("by_shopId_and_receivedAt", (q) => q.eq("shopId", shopId))
      .take(10);
    const conversations = await ctx.db
      .query("supportConversations")
      .withIndex("by_shopId_and_status_and_lastMessageAt", (q) => q.eq("shopId", shopId))
      .take(10);
    const messages = await ctx.db
      .query("supportMessages")
      .withIndex("by_shopId_and_createdAt", (q) => q.eq("shopId", shopId))
      .take(10);
    const attachments = await ctx.db
      .query("emailAttachments")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .take(10);

    return {
      deliveries,
      conversations,
      messages,
      attachments,
    };
  });
}

async function setupInbound(seed: string, t = createTestBackend()) {
  const workspace = await createWorkspace(t, seed);
  const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
    shopId: workspace.shopId,
  });
  if (!route) throw new Error("Expected route");
  return { t, workspace, route };
}

describe("inbound email regression coverage", () => {
  test("retries a previously unmatched delivery after the route is restored", async () => {
    const { t, route } = await setupInbound("retry");
    const payload = inboundPayload(route.address);
    await t.run((ctx) => ctx.db.patch(route._id, { status: "disabled" }));
    const unmatched = await t.mutation(internal.inboundEmails.ingestFromWorker, payload);
    expect(unmatched.status).toBe("unmatched");
    expect((await t.mutation(internal.inboundEmails.ingestFromWorker, payload)).status).toBe(
      "unmatched",
    );
    await t.run((ctx) => ctx.db.patch(route._id, { status: "active" }));
    const recovered = await t.mutation(internal.inboundEmails.ingestFromWorker, payload);
    expect(recovered.status).toBe("received");
    expect(recovered.deliveryId).toBe(unmatched.deliveryId);
    expect((await t.mutation(internal.inboundEmails.ingestFromWorker, payload)).status).toBe(
      "duplicate",
    );
    const delivery = await t.run((ctx) => ctx.db.get(recovered.deliveryId));
    expect(delivery?.status).toBe("received");
    expect(delivery?.error).toBeUndefined();
  });

  test("lists one SAV ticket per thread and reopens it for a genuine customer reply", async () => {
    const t = createTestBackend();
    const workspace = await createWorkspace(t, "ticket-lifecycle");
    const route = await workspace.client.query(api.inboundEmailRoutes.getForShop, {
      shopId: workspace.shopId,
    });
    if (!route) throw new Error("Missing route");
    const now = Date.now();
    async function receive(index: number, parent?: number) {
      const receiptId = await t.run((ctx) =>
        ctx.db.insert("emailReceipts", {
          organizationId: workspace.organizationId,
          shopId: workspace.shopId,
          routeId: route._id,
          key: `ticket-${index}`,
          envelopeFrom: "customer@example.com",
          envelopeTo: route.address,
          sha256: `ticket-${index}`,
          rawSize: 100,
          receivedAt: now - 100 + index,
          expiresAt: now + 86_400_000,
          status: "processing",
          attempts: 1,
          nextAttemptAt: now,
          updatedAt: now,
        }),
      );
      const result = await t.mutation(
        internal.inboundEmails.ingestFromWorker,
        inboundPayload(route.address, {
          receiptId,
          processingAttempt: 1,
          deliveryKey: `ticket-${index}`,
          messageId: `<ticket-${index}@example.com>`,
          receivedAt: now - 100 + index,
          inReplyTo: parent ? `<ticket-${parent}@example.com>` : undefined,
          triage: {
            bucket: parent ? "review" : "sav",
            reason: "post_purchase",
            source: "rules",
            version: 1,
          },
        }),
      );
      if (result.status !== "received") throw new Error("Expected a SAV reply");
      return { receiptId, conversationId: result.conversationId };
    }
    const list = (status: "open" | "waiting_customer" | "resolved") =>
      workspace.client.query(api.humanReviews.list, {
        shopId: workspace.shopId,
        asOf: now,
        status,
        ticketsOnly: true,
        paginationOpts: { cursor: null, numItems: 10 },
      });
    const first = await receive(1);
    await workspace.client.mutation(api.humanReviews.setStatus, {
      receiptId: first.receiptId,
      status: "waiting_customer",
    });
    const second = await receive(2, 1);
    expect(second.conversationId).toBe(first.conversationId);
    expect((await list("open")).page.map((x) => x.receiptId)).toEqual([second.receiptId]);
    await workspace.client.mutation(api.humanReviews.setStatus, {
      receiptId: second.receiptId,
      status: "resolved",
    });
    const third = await receive(3, 2);
    expect(third.conversationId).toBe(first.conversationId);
    expect((await list("resolved")).page).toEqual([]);
    expect((await list("open")).page.map((x) => x.receiptId)).toEqual([third.receiptId]);

    const unrelated = await receive(4);
    expect(unrelated.conversationId).not.toBe(first.conversationId);
    const sav = await workspace.client.query(api.emailTriage.list, {
      shopId: workspace.shopId,
      asOf: now,
      bucket: "sav",
      ticketsOnly: true,
      paginationOpts: { cursor: null, numItems: 1 },
    });
    expect(sav.page.map((x) => x.id)).toEqual([unrelated.receiptId]);
    const next = await workspace.client.query(api.emailTriage.list, {
      shopId: workspace.shopId,
      asOf: now,
      bucket: "sav",
      ticketsOnly: true,
      paginationOpts: { cursor: sav.continueCursor, numItems: 1 },
    });
    expect(next.page.map((x) => x.id)).toEqual([third.receiptId]);
    expect(
      await workspace.client.query(api.humanReviews.overview, {
        shopId: workspace.shopId,
        asOf: now,
        ticketsOnly: true,
      }),
    ).toMatchObject({ open: 2, inProgress: 0 });

    await t.run(async (ctx) => {
      for (const item of [first, second, third, unrelated])
        await ctx.db.patch(item.receiptId, { ticketVisible: undefined });
      for (const item of [first, unrelated])
        await ctx.db.patch(item.conversationId, { ticketReceiptId: undefined });
    });
    await t.mutation(internal.savTickets.backfill, { cursor: null });
    expect((await list("open")).page.map((x) => x.receiptId)).toEqual([
      unrelated.receiptId,
      third.receiptId,
    ]);
    expect((await list("resolved")).page).toEqual([]);

    await workspace.client.mutation(api.humanReviews.setStatus, {
      receiptId: third.receiptId,
      status: "waiting_customer",
    });
    expect((await list("waiting_customer")).page.map((item) => item.receiptId)).toEqual([
      third.receiptId,
    ]);
    expect(
      await workspace.client.query(api.humanReviews.overview, {
        shopId: workspace.shopId,
        asOf: now,
        ticketsOnly: true,
      }),
    ).toMatchObject({ open: 1, waiting: 1 });
    const reply = await receive(5, 3);
    expect(reply.conversationId).toBe(first.conversationId);
    expect((await list("waiting_customer")).page).toEqual([]);
    expect((await list("open")).page.map((item) => item.receiptId)).toEqual([
      reply.receiptId,
      unrelated.receiptId,
    ]);

    expect(
      await t.mutation(internal.savTickets.mergeSingleMessageTicket, {
        sourceId: unrelated.conversationId,
        targetId: first.conversationId,
      }),
    ).toBe(true);
    expect((await list("open")).page.map((item) => item.receiptId)).toEqual([reply.receiptId]);
    expect(
      await workspace.client.query(api.emailConversations.timeline, {
        receiptId: reply.receiptId,
        includeOlder: false,
      }),
    ).toHaveLength(5);
  });

  test("keeps unrelated messages from the same customer in separate conversations", async () => {
    const { t, route } = await setupInbound("separate");
    const first = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address),
    );
    const second = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address, {
        deliveryKey: "second-issue",
        messageId: "<second@example.com>",
        subject: "Refund for another order",
      }),
    );
    if (first.status !== "received" || second.status !== "received")
      throw new Error("Expected received");
    expect(first.conversationId).not.toBe(second.conversationId);
  });

  test("finds references in the correct shop and reopens the closed conversation", async () => {
    const { t, route: a } = await setupInbound("thread-a");
    const { route: b } = await setupInbound("thread-b", t);
    await t.mutation(internal.inboundEmails.ingestFromWorker, inboundPayload(a.address));
    const original = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(b.address),
    );
    if (original.status !== "received") throw new Error("Expected received");
    await t.run((ctx) => ctx.db.patch(original.conversationId, { status: "closed" }));
    const reply = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(b.address, {
        deliveryKey: "reply-b",
        messageId: "<reply-b@example.com>",
        inReplyTo: "<message-1@example.com>",
      }),
    );
    if (reply.status !== "received") throw new Error("Expected received");
    expect(reply.conversationId).toBe(original.conversationId);
    expect((await t.run((ctx) => ctx.db.get(original.conversationId)))?.status).toBe("open");
  });

  test("ignores references belonging only to another shop", async () => {
    const { t, route: a } = await setupInbound("foreign-a");
    const { route: b } = await setupInbound("foreign-b", t);
    const original = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(a.address),
    );
    const reply = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(b.address, {
        deliveryKey: "foreign-reply",
        messageId: "<foreign-reply@example.com>",
        inReplyTo: "<message-1@example.com>",
      }),
    );
    if (original.status !== "received" || reply.status !== "received")
      throw new Error("Expected received");
    expect(reply.conversationId).not.toBe(original.conversationId);
  });

  test("uses the closest reference when no In-Reply-To is provided", async () => {
    const { t, route } = await setupInbound("closest");
    await t.mutation(internal.inboundEmails.ingestFromWorker, inboundPayload(route.address));
    const second = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address, {
        deliveryKey: "second",
        messageId: "<second@example.com>",
      }),
    );
    const reply = await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address, {
        deliveryKey: "closest-reply",
        messageId: "<closest-reply@example.com>",
        references: ["<message-1@example.com>", "<second@example.com>"],
      }),
    );
    if (second.status !== "received" || reply.status !== "received")
      throw new Error("Expected received");
    expect(reply.conversationId).toBe(second.conversationId);
  });

  test("records server receipt time separately from sender time", async () => {
    const { t, workspace, route } = await setupInbound("clock");
    const before = Date.now();
    const sentAt = Date.parse("2001-01-01T00:00:00Z");
    await t.mutation(
      internal.inboundEmails.ingestFromWorker,
      inboundPayload(route.address, { receivedAt: sentAt, sentAt }),
    );
    const rows = await readSupportRows(t, workspace.shopId);
    expect(rows.messages[0].receivedAt).toBeGreaterThanOrEqual(before);
    expect(rows.messages[0].sentAt).toBe(sentAt);
    expect(rows.conversations[0].lastMessageAt).toBe(rows.messages[0].receivedAt);
    expect(rows.deliveries[0].receivedAt).toBe(rows.messages[0].receivedAt);
  });

  test.each([
    "agent",
    "viewer",
  ] as const)("%s cannot provision through onboarding or route management", async (role) => {
    const { t, workspace, route } = await setupInbound(`role-${role}`);
    await t.run(async (ctx) => {
      const member = await ctx.db
        .query("memberships")
        .withIndex("by_organizationId", (q) => q.eq("organizationId", workspace.organizationId))
        .first();
      if (!member) throw new Error("Expected membership");
      await ctx.db.patch(member._id, { role });
      await ctx.db.delete(route._id);
    });
    await expect(
      workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, { shopId: workspace.shopId }),
    ).rejects.toThrow("Forbidden");
    await workspace.client.mutation(api.onboarding.bootstrap, {});
    expect(
      await workspace.client.query(api.inboundEmailRoutes.getForShop, { shopId: workspace.shopId }),
    ).toBeNull();
  });

  test.each([
    "owner",
    "admin",
  ] as const)("%s can provision a legacy shop without a route", async (role) => {
    const { t, workspace, route } = await setupInbound(`legacy-${role}`);
    await t.run(async (ctx) => {
      const member = await ctx.db
        .query("memberships")
        .withIndex("by_organizationId", (q) => q.eq("organizationId", workspace.organizationId))
        .first();
      if (!member) throw new Error("Expected membership");
      await ctx.db.patch(member._id, { role });
      await ctx.db.delete(route._id);
    });
    expect(
      await workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, {
        shopId: workspace.shopId,
      }),
    ).toMatchObject({ status: "active" });
  });

  test.each(["disabled", "rotated"] as const)("does not replace a %s route", async (status) => {
    const { t, workspace, route } = await setupInbound(`route-${status}`);
    await t.run((ctx) => ctx.db.patch(route._id, { status }));
    await workspace.client.mutation(api.onboarding.bootstrap, {});
    expect(
      await workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, {
        shopId: workspace.shopId,
      }),
    ).toBeNull();
    const routes = await t.run((ctx) =>
      ctx.db
        .query("inboundEmailRoutes")
        .withIndex("by_shopId", (q) => q.eq("shopId", workspace.shopId))
        .take(5),
    );
    expect(routes).toHaveLength(1);
    expect(routes[0].status).toBe(status);
  });

  test("disabled shops do not receive messages or provision routes", async () => {
    const { t, workspace, route } = await setupInbound("disabled-shop");
    await t.run((ctx) => ctx.db.patch(workspace.shopId, { status: "disabled" }));
    expect(
      (await t.mutation(internal.inboundEmails.ingestFromWorker, inboundPayload(route.address)))
        .status,
    ).toBe("unmatched");
    expect(
      await workspace.client.mutation(api.inboundEmailRoutes.ensureForShop, {
        shopId: workspace.shopId,
      }),
    ).toBeNull();
    expect((await readSupportRows(t, workspace.shopId)).messages).toHaveLength(0);
  });

  test("requires authentication and organization membership for route access", async () => {
    const { t, workspace: a } = await setupInbound("access-a");
    const { workspace: b } = await setupInbound("access-b", t);
    await expect(t.query(api.inboundEmailRoutes.getForShop, { shopId: a.shopId })).rejects.toThrow(
      "Unauthenticated",
    );
    await expect(
      a.client.query(api.inboundEmailRoutes.getForShop, { shopId: b.shopId }),
    ).rejects.toThrow("Forbidden");
    await expect(
      a.client.mutation(api.inboundEmailRoutes.ensureForShop, { shopId: b.shopId }),
    ).rejects.toThrow("Forbidden");
  });
});
