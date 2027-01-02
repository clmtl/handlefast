import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalQuery, type QueryCtx } from "./_generated/server";
import { effectiveReplyPolicy } from "./lib/automaticReplyPolicy";
import { family, ticket, untouched } from "./lib/caseDesk";
import { sha256 } from "./lib/commerceSecrets";
import { hour, risk } from "./lib/decisionPolicy";
import { trackingUpdateShop } from "./lib/storefrontTrackingShops";

const file = v.object({ id: v.id("emailReceipts"), raw: v.id("_storage"), count: v.number() });
const source = v.object({
  id: v.id("emailReceipts"),
  shopId: v.id("shops"),
  organizationId: v.id("organizations"),
  key: v.string(),
  name: v.string(),
  domain: v.string(),
  category: v.string(),
  note: v.string(),
  latest: v.string(),
  verified: v.boolean(),
  answered: v.boolean(),
  manual: v.boolean(),
  danger: v.boolean(),
  ambiguous: v.boolean(),
  escalated: v.boolean(),
  active: v.boolean(),
  issue: v.boolean(),
  orderPaid: v.boolean(),
  priorCredit: v.boolean(),
  lastSent: v.number(),
  lastBody: v.string(),
  reminderAt: v.optional(v.number()),
  received: v.number(),
  started: v.optional(v.number()),
  prior: v.string(),
  files: v.array(file),
  count: v.number(),
  links: v.array(v.id("emailReceipts")),
  history: v.string(),
  facts: v.string(),
  order: v.optional(
    v.object({
      connectionId: v.id("shopifyConnections"),
      generation: v.string(),
      gid: v.string(),
      email: v.string(),
      single: v.boolean(),
      total: v.number(),
      items: v.array(v.object({ title: v.string(), variant: v.string() })),
    }),
  ),
});
function clean(text: string) {
  return text
    .split(/\n(?:>|Le .+ écrit|On .+ wrote|Am .+ schrieb|El .+ escribió|_{5,}|-----)/i)[0]
    .trim()
    .slice(0, 1700);
}
export async function inspectDesk(ctx: QueryCtx, id: Id<"emailReceipts">) {
  const t = await ticket(ctx, id);
  if (
    !t?.cache ||
    !trackingUpdateShop(t.cache.domain) ||
    t.r.humanReview?.status !== "open" ||
    !t.r.humanReview.requiresTeamAction
  )
    return null;
  const { r, c, m, order: o } = t,
    now = Date.now();
  const s = await ctx.db
    .query("shopSettings")
    .withIndex("by_shopId", (q) => q.eq("shopId", r.shopId))
    .unique();
  if (
    !s?.backlogAt ||
    !s.caseActionsAt ||
    !s.caseFollowupsAt ||
    s.organizationId !== r.organizationId ||
    !effectiveReplyPolicy(s).enabled
  )
    return null;
  const peers = await family(ctx, t);
  const w =
    o &&
    (await ctx.db
      .query("flowWatches")
      .withIndex("by_orderId_and_started", (q) => q.eq("orderId", o._id))
      .order("desc")
      .first());
  const active = !!(
    w?.nextCheck &&
    w.nextCheck > now - 15 * 60000 &&
    w.checked &&
    w.checked > now - 2 * hour &&
    w.stage !== "Cancel"
  );
  const escalated = !!(w && (w.escalated || w.started + 72 * hour <= now));
  const messages: { at: number; role: string; text: string; attachments?: number }[] = [];
  const files: { id: Id<"emailReceipts">; raw: Id<"_storage">; count: number }[] = [];
  const links: Id<"emailReceipts">[] = [];
  let count = 0,
    lastSent = 0,
    ambiguous = peers.limited || peers.list.length > 5;
  const rows = [t, ...peers.list.filter((p) => p.r._id !== id)].slice(0, 5);
  for (const p of rows) {
    const current = p.r._id === id;
    const inbound = await ctx.db
      .query("supportMessages")
      .withIndex("by_conversationId_and_direction_and_receivedAt", (q) =>
        q.eq("conversationId", p.c._id).eq("direction", "inbound"),
      )
      .order("desc")
      .take(41);
    const sent = await ctx.db
      .query("automaticReplies")
      .withIndex("by_conversationId", (q) => q.eq("conversationId", p.c._id))
      .order("desc")
      .take(41);
    if (
      inbound.length >= 41 ||
      sent.length >= 41 ||
      (!current && p.r.receivedAt > r.receivedAt && p.r.humanReview?.status !== "resolved")
    )
      ambiguous = true;
    if (!current) links.push(p.r._id);
    for (const a of sent) {
      if (a.shopId !== r.shopId) continue;
      if (a.acceptanceUncertain || !["cancelled", "failed", "sent"].includes(a.status))
        ambiguous = true;
      if (a.status !== "sent" || !a.sentAt || !a.providerId || !a.payload) continue;
      messages.push({ at: a.sentAt, role: "SAV", text: clean(a.payload.text) });
      if (
        current &&
        a.receiptId === id &&
        a.sentAt >= r.receivedAt &&
        a.sendProvider === "gmail" &&
        a.payload.to.length === 1 &&
        a.payload.to[0] === t.email
      )
        lastSent = a.sentAt;
    }
    for (const x of inbound) {
      if (
        x.shopId !== r.shopId ||
        x.organizationId !== r.organizationId ||
        !x.receiptId ||
        (x.expiresAt && x.expiresAt <= now)
      )
        continue;
      if (current && x.receivedAt > r.receivedAt) ambiguous = true;
      messages.push({
        at: x.receivedAt,
        role: "client",
        text: clean(x.text ?? x.snippet ?? ""),
        attachments: x.attachmentCount,
      });
      count += x.attachmentCount;
      if (x.attachmentCount && files.length < 6 && x.from.address.toLowerCase() === t.email) {
        const f = await ctx.db.get(x.receiptId);
        if (
          f?.rawStorageId &&
          f.status === "processed" &&
          f.shopId === r.shopId &&
          f.organizationId === r.organizationId &&
          f.expiresAt > now
        )
          files.push({ id: f._id, raw: f.rawStorageId, count: x.attachmentCount });
      }
    }
  }
  messages.sort((a, b) => a.at - b.at);
  const latest = clean(m.text ?? m.snippet ?? ""),
    note = r.caseNote ?? "",
    category = r.classification?.category ?? "other";
  const jobs: { note: string; state: string; kind: string }[] = [];
  for (const table of [
    "refundCases",
    "productClaims",
    "returnParcels",
    "orderInquiries",
  ] as const) {
    const entries = await ctx.db
      .query(table)
      .withIndex("by_conversationId", (q) => q.eq("conversationId", c._id))
      .order("desc")
      .take(8);
    for (const j of entries) {
      if (j.shopId !== r.shopId || j.organizationId !== r.organizationId) continue;
      const state = "state" in j ? j.state : j.stage;
      if (!["done", "closed", "dismissed"].includes(state))
        jobs.push({ note: "note" in j ? j.note : "", state, kind: "kind" in j ? j.kind : table });
    }
  }
  const danger =
    risk(latest + " " + note) || jobs.some((j) => ["danger", "dispute"].includes(j.kind));
  const history = JSON.stringify(messages.slice(-60));
  const prior = messages
    .filter((x) => x.role === "SAV")
    .map((x) => x.text)
    .join("\n")
    .slice(-18000);
  const facts = JSON.stringify({
    order: o?.name,
    financial: o?.financialStatus,
    items: o?.items.map((i) => [i.title, i.variant, i.quantity]),
    shipments: t.cache.shipments
      .filter((z) => z.active)
      .map((z) => ({
        status: z.status,
        at: z.eventAt,
        details: z.events?.slice(0, 2).map((e) => e.description),
      })),
    supplier: w?.supplierExcerpt,
    decision: w?.decision,
    opened: w?.started,
    reminders: w?.reminders,
    alert: w?.note,
    jobs,
    stock: s.stockNotices?.some((x) => x.order === o?._id),
  });
  const base = {
    id,
    shopId: r.shopId,
    organizationId: r.organizationId,
    name: o?.name ?? "",
    domain: t.cache.domain,
    category,
    note,
    latest,
    verified: !!o && !!t.email,
    answered: !!lastSent,
    manual: !untouched(r),
    danger,
    ambiguous: ambiguous || messages.length > 60,
    escalated,
    active,
    issue: !!(
      w?.uncertain ||
      w?.reserved ||
      (w && w.failures >= 3) ||
      w?.decision ||
      r.casePending ||
      r.closure
    ),
    orderPaid: o?.financialStatus === "PAID" && !o.cancelled,
    priorCredit: Number(o?.refunded ?? 0) > 0,
    lastSent,
    lastBody: messages.find((a) => a.role === "SAV" && a.at === lastSent)?.text ?? "",
    reminderAt: w?.escalated,
    received: r.receivedAt,
    started: w?.started,
    prior,
    files,
    count,
    links,
    history,
    facts,
    order: o?.email
      ? {
          connectionId: o.connectionId,
          generation: o.generation,
          gid: o.gid,
          email: o.email,
          single:
            o.items.length === 1 &&
            o.items[0].quantity === 1 &&
            !o.detailsTruncated &&
            o.currency === "EUR",
          total: Math.round(Number(o.total) * 100),
          items: o.items.map((i) => ({ title: i.title, variant: i.variant })),
        }
      : undefined,
  };
  return {
    ...base,
    key: await sha256(
      JSON.stringify([
        "2027-01-02.2",
        base,
        o?.sourceUpdatedAt,
        r.humanReview?.updatedAt,
        s.backlogAt,
      ]),
    ),
  };
}
export const read = internalQuery({
  args: { id: v.id("emailReceipts") },
  returns: v.union(v.null(), source),
  handler: (ctx, { id }) => inspectDesk(ctx, id),
});
