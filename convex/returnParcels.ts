import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, type QueryCtx, query } from "./_generated/server";
import {
  assertCanManageOrganization,
  hasShopAccess,
  requireInboxScope,
  requireShopMembership,
} from "./lib/authorization";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { unclaimed } from "./lib/parcelDesk";
import { alerts, day, nextPoll, type Parcel, scanResult, usableScan } from "./lib/parcelPolicy";
import { forReceipt } from "./lib/refundDesk";
import { requiresSavApproval } from "./lib/savGate";

const statuses = ["refund", "delivered", "review", "transit", "waiting", "done"] as const;
const item = v.object({
  id: v.id("returnParcels"),
  shopId: v.id("shops"),
  shop: v.string(),
  receiptId: v.id("emailReceipts"),
  proof: v.optional(v.id("emailReceipts")),
  order: v.string(),
  url: v.optional(v.string()),
  stage: v.string(),
  updated: v.number(),
  destination: v.optional(v.string()),
  number: v.optional(v.string()),
  note: v.string(),
  movement: v.optional(v.number()),
  alert: v.optional(v.string()),
  amount: v.optional(v.number()),
  approved: v.boolean(),
  canCheck: v.boolean(),
  canApprove: v.boolean(),
  busy: v.boolean(),
});
async function orderFor(ctx: QueryCtx, p: Parcel) {
  const o = p.orderId ? await ctx.db.get(p.orderId) : null;
  if (
    !o ||
    o.generation !== p.generation ||
    o.shopId !== p.shopId ||
    o.organizationId !== p.organizationId ||
    !o.email
  )
    return;
  const conn = await ctx.db.get(o.connectionId);
  if (
    !conn ||
    conn.shopId !== p.shopId ||
    conn.generation !== p.generation ||
    conn.status !== "active"
  )
    return;
  return { o, conn };
}
async function controls(ctx: QueryCtx, p: Parcel) {
  const c = await forReceipt(ctx, p.receiptId);
  const busy = !!(c && ["new", "ready"].includes(c.state));
  const order = await orderFor(ctx, p);
  const { o, conn } = order ?? {};
  const handle = conn?.domain.match(/^([a-z0-9-]+)\.myshopify\.com$/)?.[1];
  const gid = o?.gid.match(/^gid:\/\/shopify\/Order\/(\d+)$/)?.[1];
  const url = gid && handle ? `https://admin.shopify.com/store/${handle}/orders/${gid}` : undefined;
  const proof = p.proof ? await ctx.db.get(p.proof) : null;
  const validProof = !!(
    p.destination &&
    proof &&
    proof.shopId === p.shopId &&
    proof.organizationId === p.organizationId &&
    proof.status === "processed" &&
    proof.triage?.bucket === "sav" &&
    proof.expiresAt > Date.now()
  );
  const available = !!(
    !p.paymentHold &&
    !p.alert?.includes("suspendue") &&
    !busy &&
    url &&
    o &&
    p.cents &&
    o.currency === "EUR" &&
    Number(o.refunded) === 0 &&
    o.financialStatus === "PAID" &&
    !o.cancelled &&
    Math.round(Number(o.total) * 100) === p.cents &&
    conn?.syncedAt &&
    Date.now() - conn.syncedAt < day
  );
  return {
    busy,
    order: url ? (o?.name ?? "") : "",
    url,
    canCheck:
      available &&
      p.destination !== "CN" &&
      !!p.destination &&
      ["transit", "delivered"].includes(p.stage),
    canApprove: available && p.stage === "refund" && !p.approvedBy && !!(p.checkedBy || validProof),
  };
}
export const list = query({
  args: { organizationId: v.id("organizations"), refundOnly: v.optional(v.boolean()) },
  returns: v.object({ manage: v.boolean(), limited: v.boolean(), items: v.array(item) }),
  handler: async (ctx, { organizationId, refundOnly }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId });
    const items = [];
    let limited = false;
    for (const stage of statuses) {
      if (refundOnly && stage !== "refund") continue;
      const rows = await ctx.db
        .query("returnParcels")
        .withIndex("by_organizationId_and_stage_and_updatedAt", (q) =>
          q.eq("organizationId", organizationId).eq("stage", stage),
        )
        .order("desc")
        .take(51);
      if (rows.length > 50) limited = true;
      for (const p of rows.slice(0, 50)) {
        if (!hasShopAccess(membership, p.shopId)) continue;
        const r = await ctx.db.get(p.receiptId),
          shop = await ctx.db.get(p.shopId);
        if (
          !r ||
          r.shopId !== p.shopId ||
          r.expiresAt <= Date.now() ||
          r.triage?.bucket !== "sav" ||
          shop?.organizationId !== organizationId
        )
          continue;
        const proof = p.proof ? await ctx.db.get(p.proof) : null;
        items.push({
          id: p._id,
          shopId: p.shopId,
          shop: shop.name,
          receiptId: p.receiptId,
          proof:
            proof && proof.shopId === p.shopId && proof.expiresAt > Date.now()
              ? proof._id
              : undefined,
          stage,
          updated: p.updatedAt,
          destination: p.destination,
          number: p.number,
          movement: p.movement,
          note: p.note,
          alert: p.alert ?? alerts(p, Date.now()),
          amount: p.cents,
          approved: !!p.approvedBy,
          ...(await controls(ctx, p)),
        });
      }
    }
    return { manage: ["admin", "owner"].includes(membership.role), items, limited };
  },
});
export const update = mutation({
  args: {
    id: v.id("returnParcels"),
    updated: v.number(),
    action: v.union(
      v.literal("check"),
      v.literal("approve"),
      v.literal("refresh"),
      v.literal("close"),
    ),
    amount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { id, updated, action, amount }) => {
    const p = await ctx.db.get(id);
    if (!p || p.stage === "done" || updated !== p.updatedAt) throw new ConvexError("Changed");
    const { membership, profile, shop } = await requireShopMembership(ctx, p.shopId);
    assertCanManageOrganization(membership);
    if (shop.organizationId !== p.organizationId) throw new ConvexError("Forbidden");
    const ctl = await controls(ctx, p),
      now = Date.now();
    if (ctl.busy) throw new ConvexError("Busy");
    const common = { lease: undefined, updatedAt: Math.max(now, p.updatedAt + 1) };
    if (action === "close")
      await ctx.db.patch(id, {
        ...common,
        stage: "done",
        next: undefined,
        alert: undefined,
        closedBy: profile._id,
        note: "Traitement terminé par l’équipe.",
      });
    else if (action === "check" && ctl.canCheck)
      await ctx.db.patch(id, {
        ...common,
        stage: "refund",
        next: now,
        checkedBy: profile._id,
        alert: undefined,
        note: "Colis contrôlé par l’équipe. Remboursement à valider.",
      });
    else if (action === "approve" && ctl.canApprove && amount === p.cents) {
      const peers = await ctx.db
        .query("refundCases")
        .withIndex("by_order", (q) => q.eq("orderId", p.orderId))
        .take(51);
      if (
        (
          await ctx.db
            .query("returnParcels")
            .withIndex("by_orderId", (q) => q.eq("orderId", p.orderId))
            .order("desc")
            .first()
        )?._id !== p._id ||
        peers.length > 50 ||
        peers.some(
          (c) => !c.parcelJob && (!["done", "dismissed"].includes(c.state) || c.approvedBy),
        )
      )
        throw new ConvexError("Conflict");
      await ctx.db.patch(id, {
        ...common,
        next: now,
        approvedBy: profile._id,
        approvedAt: now,
        note: "Accord enregistré. Vérifier la transaction et effectuer le remboursement dans Shopify.",
      });
    } else if (
      action === "refresh" &&
      ["refund", "transit", "delivered"].includes(p.stage) &&
      !p.lease &&
      now - p.updatedAt >= 60000
    )
      await ctx.db.patch(id, { ...common, next: now });
    else throw new ConvexError("Changed");
    if (action !== "close") await ctx.scheduler.runAfter(0, internal.returnParcels.scan, {});
    return null;
  },
});
export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("returnParcels")
      .withIndex("by_next", (q) => q.gt("next", 0).lte("next", now))
      .take(20);
    for (const p of rows) {
      const c = await forReceipt(ctx, p.receiptId);
      if (c && ["new", "ready"].includes(c.state)) {
        await ctx.db.patch(p._id, { next: now + 60000 });
        continue;
      }
      const s = await ctx.db
        .query("shopSettings")
        .withIndex("by_shopId", (q) => q.eq("shopId", p.shopId))
        .unique();
      const r = await ctx.db.get(p.receiptId);
      const source = await orderFor(ctx, p);
      if (
        !s?.parcelsActivatedAt ||
        !effectiveReplyPolicy(s).enabled ||
        requiresSavApproval() ||
        !r ||
        r.expiresAt <= now ||
        r.shopId !== p.shopId ||
        !source ||
        !source.o.email ||
        r.triage?.bucket !== "sav" ||
        r.receivedAt < s.parcelsActivatedAt ||
        now - p._creationTime > 90 * day
      ) {
        await ctx.db.patch(p._id, {
          next: undefined,
          lease: undefined,
          updatedAt: now,
          alert: "Surveillance suspendue. Vérification manuelle nécessaire.",
        });
        continue;
      }
      const lease = crypto.randomUUID();
      await ctx.db.patch(p._id, { lease, next: now + 5 * 60000, alert: alerts(p, now) ?? p.alert });
      const track = !!(p.stage === "transit" && p.number && (await unclaimed(ctx, p.number, p)));
      await ctx.scheduler.runAfter(0, internal.parcelMonitor.refresh, {
        id: p._id,
        lease,
        domain: source.conn.domain,
        shopId: p.shopId,
        generation: source.o.generation,
        gid: source.o.gid,
        email: source.o.email,
        number: track ? p.number : undefined,
        carrier: p.carrier,
        registered: p.registered,
      });
    }
    return null;
  },
});
export const apply = internalMutation({
  args: {
    id: v.id("returnParcels"),
    lease: v.string(),
    scan: v.optional(scanResult),
    full: v.optional(v.number()),
    problem: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { id, lease, scan, full, problem }) => {
    const p = await ctx.db.get(id);
    if (!p || p.lease !== lease || p.stage === "done") return null;
    const now = Date.now(),
      base = { lease: undefined, updatedAt: Math.max(now, p.updatedAt + 1) };
    if (full && full === p.cents) {
      await ctx.db.patch(id, {
        ...base,
        stage: "done",
        note: "Remboursement intégral vérifié dans Shopify.",
        next: undefined,
        alert: undefined,
      });
      return null;
    }
    const valid =
      usableScan(scan, (p.posted ?? p._creationTime) - day, now) &&
      scan?.movement &&
      scan.movement >= (p.movement ?? 0);
    const delivered =
      p.delivered ?? (valid && scan?.status === "Delivered" ? scan.movement : undefined);
    const stage = delivered && p.stage === "transit" ? "delivered" : p.stage;
    const movement = valid ? scan?.movement : p.movement;
    const failures = problem || (p.stage === "transit" && !valid) ? (p.failures ?? 0) + 1 : 0;
    const patch = {
      ...base,
      stage,
      delivered,
      movement,
      failures,
      paymentHold: problem,
      registered: scan?.registered ?? p.registered,
      carrier: scan?.carrier ?? p.carrier,
    };
    const changed = { ...p, ...patch };
    const incident = scan && ["Exception", "DeliveryFailure", "Expired"].includes(scan.status);
    await ctx.db.patch(id, {
      ...patch,
      alert:
        alerts(changed, now) ??
        (problem
          ? "Vérifier Shopify avant toute opération."
          : incident || failures >= 2
            ? "Suivi à contrôler manuellement."
            : undefined),
      note: stage === "delivered" ? "Contrôler le contenu du colis." : p.note,
      next: nextPoll(changed, now),
    });
    return null;
  },
});
