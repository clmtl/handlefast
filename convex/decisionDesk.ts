import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalQuery,
  internalMutation,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { inspectDesk } from "./decisionInputs";
import {
  assertCanManageOrganization,
  hasShopAccess,
  requireInboxScope,
  requireShopMembership,
} from "./lib/authorization";
import { assessment, hour } from "./lib/decisionPolicy";

const lookup = (ctx: QueryCtx, id: Id<"emailReceipts">) =>
  ctx.db
    .query("decisionCards")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", id))
    .unique();
const settings = (ctx: QueryCtx, shop: Id<"shops">) =>
  ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", shop))
    .unique();
export const enable = internalMutation({
  args: { organizationId: v.id("organizations"), shops: v.array(v.id("shops")), on: v.boolean() },
  returns: v.number(),
  handler: async (ctx, { organizationId, shops, on }) => {
    for (const shop of new Set(shops)) {
      const s = await settings(ctx, shop);
      if (
        !s ||
        s.organizationId !== organizationId ||
        (on && (!s.backlogAt || !s.caseActionsAt || !s.caseFollowupsAt))
      )
        throw Error("Settings");
      await ctx.db.patch(s._id, {
        decisionDeskAt: on ? (s.decisionDeskAt ?? Date.now()) : undefined,
      });
    }
    return new Set(shops).size;
  },
});
export const scan = internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query("shopSettings")
      .withIndex("by_decisionDeskAt", (q) => q.gt("decisionDeskAt", 0))
      .paginate({ cursor: cursor ?? null, numItems: 30 });
    for (const s of page.page)
      if (s.backlogAt)
        await ctx.scheduler.runAfter(0, internal.decisionDesk.shop, { shopId: s.shopId });
    if (!page.isDone)
      await ctx.scheduler.runAfter(1500, internal.decisionDesk.scan, {
        cursor: page.continueCursor,
      });
    for (const c of await ctx.db
      .query("decisionCards")
      .withIndex("by_expires", (q) => q.lte("expires", Date.now()))
      .take(50))
      await ctx.db.delete(c._id);
    return null;
  },
});
export const shop = internalMutation({
  args: { shopId: v.id("shops"), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { shopId, cursor }) => {
    const page = await ctx.db
      .query("emailReceipts")
      .withIndex("by_shop_ticket_status_date", (q) =>
        q.eq("shopId", shopId).eq("ticketVisible", true).eq("humanReview.status", "open"),
      )
      .paginate({ cursor: cursor ?? null, numItems: 40, maximumBytesRead: 1000000 });
    let i = 0;
    for (const r of page.page)
      if (r.humanReview?.requiresTeamAction && r.expiresAt > Date.now())
        await ctx.scheduler.runAfter(3500 * i++, internal.decisionDesk.refresh, { id: r._id });
    if (!page.isDone)
      await ctx.scheduler.runAfter(3500 * i + 1000, internal.decisionDesk.shop, {
        shopId,
        cursor: page.continueCursor,
      });
    return null;
  },
});
export const refresh = internalMutation({
  args: { id: v.id("emailReceipts") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const x = await inspectDesk(ctx, id);
    const old = await lookup(ctx, id);
    if (!x || !(await settings(ctx, x.shopId))?.decisionDeskAt) {
      if (old) await ctx.db.delete(old._id);
      return null;
    }
    if (old?.key === x.key && old.next > Date.now()) return null;
    if (old && old.key !== x.key) await ctx.db.delete(old._id);
    await ctx.scheduler.runAfter(0, internal.decisionReading.prepare, { id, key: x.key });
    return null;
  },
});
export const save = internalMutation({
  args: { id: v.id("emailReceipts"), key: v.string(), plan: assessment },
  returns: v.boolean(),
  handler: async (ctx, { id, key, plan }) => {
    const x = await inspectDesk(ctx, id);
    if (!x || x.key !== key || !(await settings(ctx, x.shopId))?.decisionDeskAt) return false;
    const now = Date.now(),
      old = await lookup(ctx, id);
    if (old?.key === key && old.next > now) return false;
    const due = [
      plan.deadline ? plan.deadline - 24 * hour : 0,
      x.started ? x.started + 72 * hour : 0,
      x.lastSent + 72 * hour,
      x.received + 72 * hour,
      x.started ? Math.max(x.reminderAt ?? x.started + 72 * hour, x.lastSent) + 24 * hour : 0,
    ].filter((ts) => ts > now);
    const next = Math.min(
      now + (plan.topic === "retry" ? hour : plan.group === "follow" ? 6 * hour : 24 * hour),
      ...due,
    );
    const same =
      old?.key === key &&
      old.plan.topic === plan.topic &&
      old.plan.cents === plan.cents &&
      old.plan.group === plan.group &&
      old.plan.next === plan.next;
    const row = {
      receiptId: id,
      shopId: x.shopId,
      organizationId: x.organizationId,
      key,
      checked: now,
      next,
      expires: now + 48 * hour,
      name: x.name,
      escalated: x.escalated,
      answered: x.answered,
      monitored: x.active,
      links: x.links,
      files: x.files.map((f) => f.id),
      plan,
      reviewer: same ? old?.reviewer : undefined,
      reviewedAt: same ? old?.reviewedAt : undefined,
    };
    if (old) await ctx.db.replace(old._id, row);
    else await ctx.db.insert("decisionCards", row);
    return true;
  },
});
const item = v.object({
  id: v.id("emailReceipts"),
  shop: v.string(),
  shopId: v.id("shops"),
  name: v.string(),
  checked: v.number(),
  due: v.number(),
  answered: v.boolean(),
  escalated: v.boolean(),
  monitored: v.boolean(),
  plan: assessment,
  links: v.array(v.id("emailReceipts")),
  files: v.array(v.id("emailReceipts")),
  reviewed: v.boolean(),
});
export const list = query({
  args: { organizationId: v.id("organizations") },
  returns: v.object({ limited: v.boolean(), manage: v.boolean(), items: v.array(item) }),
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId });
    const rows = await ctx.db
      .query("emailReceipts")
      .withIndex("by_org_ticket_status_date", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("ticketVisible", true)
          .eq("humanReview.status", "open"),
      )
      .order("desc")
      .take(101);
    const items = [];
    for (const r of rows.slice(0, 100)) {
      if (
        !hasShopAccess(membership, r.shopId) ||
        !r.humanReview?.requiresTeamAction ||
        r.expiresAt <= Date.now()
      )
        continue;
      const shop = await ctx.db.get(r.shopId),
        s = await settings(ctx, r.shopId);
      if (
        !s?.decisionDeskAt ||
        !s.backlogAt ||
        shop?.organizationId !== organizationId ||
        s.organizationId !== organizationId
      )
        continue;
      const row = await lookup(ctx, r._id);
      const c =
        row &&
        row.shopId === r.shopId &&
        row.organizationId === organizationId &&
        row.expires > Date.now() &&
        (row.plan.group !== "follow" || row.next > Date.now()) &&
        row.checked >= r.humanReview.updatedAt
          ? row
          : null;
      items.push({
        id: r._id,
        shop: shop.name,
        shopId: r.shopId,
        name: c?.name ?? "",
        checked: c?.checked ?? 0,
        due: c?.next ?? 0,
        answered: !!c?.answered,
        escalated: !!c?.escalated,
        monitored: !!c?.monitored,
        plan: c?.plan ?? {
          group: "review" as const,
          topic: "pending",
          summary: "Vérification en cours",
          next: r.caseNote ?? "Ouvrir le dossier pour vérifier les éléments.",
          proof: "",
          payment: "",
          stock: "",
        },
        links: c?.links ?? [],
        files: c?.files ?? [],
        reviewed: !!c?.reviewer,
      });
    }
    return {
      items,
      limited: rows.length > 100,
      manage: ["owner", "admin"].includes(membership.role),
    };
  },
});
// Sign off only on an internal proposal. No mutation here can dispatch a message, authorize
// a financial transaction, close a ticket or change the approval state of a specialist workflow.
export const review = mutation({
  args: { id: v.id("emailReceipts"), checked: v.number(), accept: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, checked, accept }) => {
    const c = await lookup(ctx, id);
    if (!c) throw new ConvexError("Changed");
    const { membership, profile, shop } = await requireShopMembership(ctx, c.shopId);
    assertCanManageOrganization(membership);
    if (
      shop.organizationId !== c.organizationId ||
      c.checked !== checked ||
      c.plan.group !== "proposal" ||
      !!c.reviewer === accept ||
      c.next <= Date.now() ||
      !(await settings(ctx, c.shopId))?.decisionDeskAt
    )
      throw new ConvexError("Changed");
    const x = await inspectDesk(ctx, id);
    if (
      !x ||
      x.key !== c.key ||
      x.organizationId !== shop.organizationId ||
      !x.verified ||
      !x.answered ||
      x.manual ||
      x.danger ||
      x.ambiguous
    )
      throw new ConvexError("Changed");
    await ctx.db.patch(c._id, {
      reviewer: accept ? profile._id : undefined,
      reviewedAt: accept ? Date.now() : undefined,
    });
    return null;
  },
});

// A projection of the analysis used by the board. No workflow or ticket writes.
export const preview = internalQuery({
  args: { id: v.id("emailReceipts") },
  returns: v.union(
    v.null(),
    v.object({
      plan: assessment,
      answered: v.boolean(),
      escalated: v.boolean(),
      monitored: v.boolean(),
      checked: v.number(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const c = await lookup(ctx, id);
    if (!c || c.next <= Date.now() || c.key !== (await inspectDesk(ctx, id))?.key) return null;
    return {
      plan: c.plan,
      answered: c.answered,
      escalated: c.escalated,
      monitored: c.monitored,
      checked: c.checked,
    };
  },
});
