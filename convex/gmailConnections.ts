import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  env,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { gmailRedirectOrigin } from "./lib/appOrigins";
import {
  assertCanManageOrganization,
  listVisibleShops,
  requireMembership,
  requireShopMembership,
} from "./lib/authorization";
import { effectiveReplyPolicy, validMailbox } from "./lib/automaticReplyPolicy";
import { encrypt } from "./lib/commerceSecrets";
import { emailExpiresAt, MAX_EMAIL_BYTES, RAW_EMAIL_CONTENT_TYPE } from "./lib/emailPolicy";
import { GmailError, gmailGet, googleToken } from "./lib/gmailApi";
import { gmailShopMailbox } from "./lib/shopMailboxes";
import { gmailConnection } from "./lib/shopSender";

const shopArgs = { shopId: v.id("shops") };
const idArgs = { id: v.id("gmailConnections") };
const leaseArgs = { ...idArgs, lease: v.string() };

async function activeRoute(ctx: QueryCtx, shopId: Id<"shops">) {
  return ctx.db
    .query("inboundEmailRoutes")
    .withIndex("by_shopId_and_status", (q) => q.eq("shopId", shopId).eq("status", "active"))
    .first();
}
async function target(ctx: QueryCtx, shopId: Id<"shops">) {
  const { shop, membership } = await requireShopMembership(ctx, shopId);
  assertCanManageOrganization(membership);
  const sender = shop.supportEmail?.toLowerCase();
  if (
    shop.status === "disabled" ||
    !sender ||
    !validMailbox(sender) ||
    !(await activeRoute(ctx, shopId))
  )
    throw new ConvexError("ReceptionDisabled");
  return { sender, mailbox: gmailShopMailbox(shopId) ?? sender };
}

export const expected = internalQuery({
  args: shopArgs,
  handler: (ctx, { shopId }) => target(ctx, shopId),
});

export const connect = action({
  args: { ...shopArgs, code: v.string(), origin: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { shopId, code, origin }): Promise<null> => {
    const { mailbox, sender } = await ctx.runQuery(internal.gmailConnections.expected, { shopId });
    try {
      if (!code || code.length > 4096) throw new GmailError("authorization");
      const token = await googleToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: gmailRedirectOrigin(env.SITE_URL, origin),
      });
      const profile = await gmailGet<{ emailAddress: string; historyId: string }>(
        token.access,
        "profile",
      );
      if (profile.emailAddress.toLowerCase() !== mailbox) throw new GmailError("mailbox");
      const encryptedRefresh = token.refresh
        ? await encrypt(token.refresh, `gmail:${shopId}:${mailbox}`)
        : undefined;
      await ctx.runMutation(internal.gmailConnections.activate, {
        shopId,
        sender,
        mailbox,
        encryptedRefresh,
        historyId: profile.historyId,
      });
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError(error instanceof GmailError ? error.reason : "unavailable");
    }
    return null;
  },
});

export const activate = internalMutation({
  args: {
    ...shopArgs,
    mailbox: v.string(),
    sender: v.string(),
    encryptedRefresh: v.optional(v.string()),
    historyId: v.string(),
  },
  handler: async (ctx, args) => {
    const current = await target(ctx, args.shopId);
    if (current.mailbox !== args.mailbox || current.sender !== args.sender)
      throw new ConvexError("mailbox");
    const other = await ctx.db
      .query("gmailConnections")
      .withIndex("by_mailbox", (q) => q.eq("mailbox", args.mailbox))
      .first();
    if (other && other.shopId !== args.shopId) throw new ConvexError("linked");
    const old = await gmailConnection(ctx, args.shopId);
    const encryptedRefresh = args.encryptedRefresh ?? other?.encryptedRefresh;
    if (!encryptedRefresh) throw new ConvexError("offline");
    const now = Date.now();
    // Invalidate outstanding leases and resume from the last successful sync.
    if (old) await ctx.db.delete(old._id);
    const id = await ctx.db.insert("gmailConnections", {
      ...args,
      encryptedRefresh,
      scanSince: Math.min(other?.lastSync ?? now, now - 86_400_000),
      nextSync: now,
    });
    await ctx.scheduler.runAfter(0, internal.gmailConnections.start, { id });
  },
});

export const disconnect = mutation({
  args: shopArgs,
  returns: v.null(),
  handler: async (ctx, { shopId }) => {
    const { membership } = await requireShopMembership(ctx, shopId);
    assertCanManageOrganization(membership);
    const direct = await gmailConnection(ctx, shopId);
    if (direct) await ctx.db.delete(direct._id);
    return null;
  },
});

export const retry = mutation({
  args: shopArgs,
  returns: v.null(),
  handler: async (ctx, { shopId }) => {
    await target(ctx, shopId);
    const direct = await gmailConnection(ctx, shopId);
    if (direct && (!direct.lease || direct.nextSync <= Date.now())) {
      await ctx.db.patch(direct._id, { nextSync: Date.now() });
      await ctx.scheduler.runAfter(0, internal.gmailConnections.start, { id: direct._id });
    }
    return null;
  },
});

async function ready(ctx: QueryCtx, row: Doc<"gmailConnections">) {
  const shop = await ctx.db.get(row.shopId);
  return (
    shop &&
    shop.status !== "disabled" &&
    shop.supportEmail?.toLowerCase() === row.sender &&
    (gmailShopMailbox(row.shopId) ?? row.sender) === row.mailbox &&
    (await activeRoute(ctx, row.shopId))
  );
}

async function begin(ctx: MutationCtx, row: Doc<"gmailConnections">) {
  if (row.nextSync > Date.now()) return;
  if (!(await ready(ctx, row))) {
    await ctx.db.patch(row._id, {
      problem: "paused",
      nextSync: Date.now() + 60_000,
      lease: undefined,
    });
    return;
  }
  const lease = crypto.randomUUID();
  await ctx.db.patch(row._id, { lease, nextSync: Date.now() + 180_000 });
  await ctx.scheduler.runAfter(0, internal.gmailSync.run, { id: row._id, lease });
}
export const start = internalMutation({
  args: idArgs,
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row) await begin(ctx, row);
  },
});
export const poll = internalMutation({
  args: {},
  handler: async (ctx) => {
    const due = await ctx.db
      .query("gmailConnections")
      .withIndex("by_nextSync", (q) => q.lte("nextSync", Date.now()))
      .take(25);
    for (const row of due) await begin(ctx, row);
  },
});
export const credentials = internalQuery({
  args: { ...idArgs, lease: v.optional(v.string()) },
  handler: async (ctx, { id, lease }) => {
    const row = await ctx.db.get(id);
    if (!row || (lease && row.lease !== lease) || !(await ready(ctx, row))) return null;
    return row;
  },
});
export const complete = internalMutation({
  args: {
    ...leaseArgs,
    problem: v.optional(v.string()),
    page: v.optional(v.string()),
    historyId: v.optional(v.string()),
    scanSince: v.optional(v.number()),
    skipped: v.optional(v.boolean()),
  },
  handler: async (ctx, { id, lease, problem, page, historyId, scanSince, skipped }) => {
    const row = await ctx.db.get(id);
    if (row?.lease !== lease) return;
    const now = Date.now();
    if (problem) {
      await ctx.db.patch(id, {
        problem,
        lease: undefined,
        nextSync: now + (problem === "authorization" ? 900_000 : 60_000),
      });
      return;
    }
    const more = Boolean(page || scanSince !== undefined || row.scanSince !== undefined);
    await ctx.db.patch(id, {
      lease: undefined,
      problem: undefined,
      historyId: historyId ?? row.historyId,
      page,
      scanSince,
      lastSync: more ? row.lastSync : now,
      nextSync: more ? now : now + 30_000,
      lastSkipped: skipped ? now : row.lastSkipped,
    });
    if (more) await ctx.scheduler.runAfter(0, internal.gmailConnections.start, { id });
  },
});

export const storeMessage = internalMutation({
  args: {
    ...idArgs,
    lease: v.optional(v.string()),
    relay: v.optional(v.id("emailReceipts")),
    messageId: v.string(),
    threadId: v.string(),
    sent: v.boolean(),
    receivedAt: v.number(),
    storageId: v.id("_storage"),
  },
  handler: async (ctx, { id, lease, relay, messageId, threadId, sent, receivedAt, storageId }) => {
    const row = await ctx.db.get(id);
    if (!row) throw new ConvexError("StaleGmailSync");
    if (relay) {
      const source = await relaySourceFor(ctx, relay);
      if (lease !== undefined || sent || source?.connection !== row._id || source.id !== messageId)
        throw new ConvexError("StaleRelay");
    } else if (!lease || row.lease !== lease) throw new ConvexError("StaleGmailSync");
    const route = await ready(ctx, row);
    const file = await ctx.db.system.get(storageId);
    if (
      !route ||
      !file ||
      file.size > MAX_EMAIL_BYTES ||
      (file.contentType && file.contentType !== RAW_EMAIL_CONTENT_TYPE)
    )
      throw new ConvexError("InvalidGmailUpload");
    const { shopId } = row;
    const key = `gmail:${shopId}:${row.mailbox}:${messageId}`;
    const now = Date.now();
    const expiresAt = emailExpiresAt(receivedAt);
    const existing = await ctx.db
      .query("emailReceipts")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (existing || expiresAt <= now) {
      if (existing?.rawStorageId !== storageId) await ctx.storage.delete(storageId);
      return;
    }
    const settings = await ctx.db
      .query("shopSettings")
      .withIndex("by_shopId", (q) => q.eq("shopId", shopId))
      .unique();
    const policy = effectiveReplyPolicy(settings);
    const receiptId = await ctx.db.insert("emailReceipts", {
      shopId,
      organizationId: route.organizationId,
      routeId: route._id,
      key,
      rawStorageId: storageId,
      sha256: file.sha256,
      rawSize: file.size,
      envelopeTo: route.address,
      envelopeFrom: sent ? row.mailbox : "",
      gmail: { threadId, sent },
      receivedAt,
      expiresAt,
      attempts: 0,
      updatedAt: now,
      status: "queued",
      nextAttemptAt: now,
      autoReplyEligibility: {
        revision: policy.revision,
        eligible:
          !sent &&
          !row.scanSince &&
          receivedAt >= row._creationTime &&
          policy.enabled &&
          receivedAt >= (settings?.autoReplyActivatedAt ?? Infinity),
      },
    });
    await ctx.scheduler.runAfter(0, internal.emailProcessing.process, { receiptId });
    await ctx.scheduler.runAt(expiresAt, internal.emailRetention.expireReceipt, { receiptId });
  },
});

export const health = query({
  args: { organizationId: v.id("organizations") },
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireMembership(ctx, organizationId);
    const shops = await listVisibleShops(ctx, membership, 20);
    const connections = await Promise.all(
      shops.map(async (shop) => {
        if (shop.status === "disabled") return null;
        const row = await gmailConnection(ctx, shop._id);
        return row
          ? {
              shopId: shop._id,
              name: shop.name,
              problem: row.problem || row.sendProblem,
              since: row.lastSync ?? row._creationTime,
            }
          : null;
      }),
    );
    return connections.filter((row) => row !== null);
  },
});

// A forwarded spam alert is a pointer only. Verify against the original in
// this shop's Gmail and an actual order before accepting or moving anything.
export const relaySource = internalQuery({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }) => relaySourceFor(ctx, receiptId),
});
async function relaySourceFor(ctx: QueryCtx, receiptId: Id<"emailReceipts">) {
  const r = await ctx.db.get(receiptId);
  if (
    !r?.ticketVisible ||
    r.humanReview?.status !== "open" ||
    r.triage?.bucket !== "sav" ||
    r.expiresAt <= Date.now()
  )
    return null;
  const g = await gmailConnection(ctx, r.shopId);
  const m = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
    .unique();
  const id = m?.subject?.match(/^\[Spam Gmail\] HFGM([0-9A-F]{10,24}) - /)?.[1].toLowerCase();
  if (!m || !g || !id || m.shopId !== g.shopId || m.from.address.toLowerCase() !== g.mailbox)
    return null;
  const header = (name: string) => m.headers.find((x) => x.name === name)?.value.trim();
  const sender = header("x-handlefast-original-from")?.toLowerCase();
  const messageId = header("x-handlefast-original-message-id");
  if (
    header("x-handlefast-spam") !== "gmail" ||
    header("auto-submitted") !== "auto-generated" ||
    !sender ||
    !messageId
  )
    return null;
  return { connection: g._id, id, sender, messageId };
}

export const customerOrder = internalQuery({
  args: { id: v.id("gmailConnections"), sender: v.string(), ref: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { id, sender, ref }) => {
    const g = await ctx.db.get(id);
    if (!g || !(await ready(ctx, g)) || sender === g.mailbox || sender === g.sender) return false;
    const c = await ctx.db
      .query("shopifyConnections")
      .withIndex("by_shopId", (q) => q.eq("shopId", g.shopId))
      .unique();
    if (c?.status !== "active" || c.error || !c.syncedAt || Date.now() - c.syncedAt > 3600000)
      return false;
    const found = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_generation_and_name", (q) =>
        q
          .eq("shopId", g.shopId)
          .eq("generation", c.generation)
          .eq("name", /^M&C\d{3,15}$/.test(ref) ? ref : "#" + ref),
      )
      .take(2);
    return found.length === 1 && found[0].email === sender && found[0].connectionId === c._id;
  },
});

export const auditSource = internalQuery({
  args: { receiptId: v.id("emailReceipts") },
  handler: async (ctx, { receiptId }) => {
    const r = await ctx.db.get(receiptId);
    if (!r?.ticketVisible || r.triage?.bucket !== "sav" || r.expiresAt <= Date.now()) return null;
    const g = await gmailConnection(ctx, r.shopId);
    const m = await ctx.db
      .query("supportMessages")
      .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
      .unique();
    if (
      !g ||
      !m?.gmailThreadId ||
      m.shopId !== g.shopId ||
      !m.messageId ||
      m.direction !== "inbound"
    )
      return null;
    return {
      id: g._id,
      threadId: m.gmailThreadId,
      parent: m.messageId,
      at: m.receivedAt,
      customer: m.from.address.toLowerCase(),
    };
  },
});
