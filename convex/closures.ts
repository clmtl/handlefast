import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { ensureHumanReview } from "./humanReviews";
import { AUTO_REPLY_WINDOW, emailPayload, signSupportReply } from "./lib/automaticReplyPolicy";
import { context, running, stopClosure } from "./lib/closureDesk";
import { type Assessment, assessment, closingText, eligible } from "./lib/closurePolicy";
import { gmailTarget } from "./lib/gmailApi";
import { incidentReason } from "./lib/incidentModel";
import { savLanguage, serviceSignature } from "./lib/savCopy";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";
import { aiActor, recordTicketActivity } from "./lib/ticketActivity";

const args = { receiptId: v.id("emailReceipts"), token: v.string() };
const order = v.object({
  domain: v.string(),
  gid: v.string(),
  generation: v.string(),
  name: v.string(),
  shopId: v.id("shops"),
  email: v.string(),
  placed: v.number(),
  refunded: v.number(),
  status: v.string(),
  total: v.number(),
  currency: v.string(),
  cancelled: v.boolean(),
});
const provider = v.object({
  number: v.string(),
  ticketId: v.string(),
  reason: incidentReason,
  reminded: v.boolean(),
});
async function review(ctx: MutationCtx, r: Doc<"emailReceipts">) {
  await stopClosure(ctx, r);
  if (
    r.ticketVisible !== false &&
    !r.humanReview?.updatedBy &&
    (!r.humanReview || r.humanReview.status === "open")
  )
    await ensureHumanReview(ctx, r._id);
  return null;
}
export const expire = internalMutation({
  args,
  returns: v.null(),
  handler: async (ctx, { receiptId, token }) => {
    const r = await ctx.db.get(receiptId);
    if (!r?.closure || r.closure.token !== token || !running(r)) return null;
    return review(ctx, r);
  },
});
export const claim = internalMutation({
  args,
  returns: v.union(
    v.null(),
    v.object({
      prompt: v.string(),
      gmail: gmailTarget,
      payload: emailPayload,
      order: v.optional(order),
      supplier: v.optional(provider),
    }),
  ),
  handler: async (ctx, { receiptId, token }) => {
    const r = await ctx.db.get(receiptId);
    if (
      !r?.closure ||
      r.closure.token !== token ||
      r.closure.state !== "scheduled" ||
      Date.now() < r.closure.due
    )
      return null;
    const x = await context(ctx, r);
    if (!x) return review(ctx, r);
    const { supplier: c } = x;
    const supplier =
      c?.ticketId &&
      x.last?.incident?.number &&
      c.reason !== 9 &&
      c.reason !== 10 &&
      c.reason !== 11
        ? {
            number: x.last.incident.number,
            ticketId: c.ticketId,
            reason: c.reason,
            reminded: !!c.remindedAt,
          }
        : undefined;
    await ctx.db.patch(receiptId, {
      closure: {
        ...r.closure,
        state: "checking",
        key: x.key,
        checkedAt: Date.now(),
        supplier: c?._id,
      },
    });
    return {
      prompt: JSON.stringify({ history: x.history, subject: x.t.message.subject, latest: x.body }),
      gmail: {
        id: x.g._id,
        after: x.t.message.receivedAt,
        threadId: x.t.message.gmailThreadId,
        strictThread: true,
      },
      payload: x.payload,
      order: x.order,
      supplier,
    };
  },
});
type Context = NonNullable<Awaited<ReturnType<typeof context>>>;
function decide(x: Context, a: Assessment, payment?: number) {
  const { prev, last, order, supplier, body } = x;
  if (!eligible(a, body)) return "review";
  if (a.intent === "team" || a.pending || x.blocked || x.conflict) return "pending";
  if (a.intent === "found" && !order) return "review";
  if (a.intent === "customer") return supplier ? "pending" : "waiting";
  if (
    prev?.role === "shop" &&
    /(?:\?|¿|？|(?:20|40|60)\s*%|merci de (?:nous |me )?(?:confirmer|préciser|envoyer)|please (?:send|confirm)|por favor confirma)/i.test(
      prev.text,
    ) &&
    ["thanks", "short", "satisfied"].includes(a.intent)
  )
    return "review";
  if (["thanks", "short", "satisfied"].includes(a.intent) && prev?.role !== "shop") return "review";
  if (
    a.intent === "short" &&
    (!prev ||
      !last ||
      last.sentAt !== prev.at ||
      last.ticketStatusAfterReply === "open" ||
      last.change ||
      last.returnStep ||
      last.claim ||
      last.refund ||
      (last.identification && !last.identification.close))
  )
    return "review";
  if (a.intent === "refunded") {
    if (
      !order ||
      !payment ||
      supplier ||
      !Number.isSafeInteger(payment) ||
      payment !== order.refunded ||
      order.currency !== "EUR" ||
      payment > order.total ||
      (a.amountCents && payment !== a.amountCents)
    )
      return "review";
    const completed = x.payments.filter(
      (v) => v.state === "done" && v.orderId === x.o?._id && v.cents,
    );
    if (
      completed.some((v) => v.cents !== payment) ||
      (payment !== order.total && !completed.length)
    )
      return "review";
    return "silent";
  }
  if (supplier) {
    if (!["found", "received"].includes(a.intent)) return "pending";
    if (
      order?.status !== "PAID" ||
      order.refunded !== 0 ||
      order.cancelled ||
      !last?.incident?.number ||
      x.shipment.length !== 1 ||
      x.shipment[0].number !== last?.incident?.number ||
      x.shipment[0].error ||
      ["Returned", "Returning"].includes(x.shipment[0].status)
    )
      return "review";
    return "notify";
  }
  if (last?.closure && ["received", "found", "solved", "praise"].includes(a.intent))
    return "silent";
  if (
    ["received", "found", "praise"].includes(a.intent) &&
    (order?.cancelled ||
      order?.refunded ||
      x.shipment.length > 1 ||
      x.shipment.some((s) => ["Returned", "Returning"].includes(s.status)))
  )
    return "review";
  return ["received", "found", "solved", "praise"].includes(a.intent) ? "reply" : "silent";
}
export const finish = internalMutation({
  args: {
    ...args,
    a: assessment,
    payment: v.optional(v.number()),
    notified: v.optional(v.boolean()),
  },
  returns: v.union(v.null(), v.literal("notify")),
  handler: async (ctx, { receiptId, token, a, payment, notified }) => {
    const r = await ctx.db.get(receiptId);
    if (
      !r?.closure ||
      r.closure.token !== token ||
      r.closure.state !== (notified ? "notifying" : "checking")
    )
      return null;
    const job = r.closure,
      now = Date.now();
    let x = await context(ctx, r);
    if (
      !x ||
      job.key !== x.key ||
      !job.checkedAt ||
      now - job.checkedAt > 120000 ||
      now < r.receivedAt + AUTO_REPLY_DELAY
    )
      return review(ctx, r);
    const mode = decide(x, a, payment);
    if (mode === "review" || (notified && mode !== "notify")) return review(ctx, r);
    const lang = savLanguage(a.locale);
    if (mode === "pending" || mode === "waiting" || mode === "silent") {
      const status =
        mode === "pending" ? "open" : mode === "waiting" ? "waiting_customer" : "resolved";
      const h = r.humanReview;
      await ctx.db.patch(receiptId, {
        closure: { ...job, state: mode === "silent" ? "done" : mode, key: undefined },
        humanReview: {
          reason: h?.reason ?? "auto_reply_disabled",
          createdAt: h?.createdAt ?? now,
          updatedAt: now,
          status,
          requiresTeamAction: mode === "pending" || undefined,
        },
      });
      await ctx.db.patch(x.conversationId, {
        status: mode === "pending" ? "open" : mode === "waiting" ? "pending" : "closed",
        updatedAt: now,
      });
      await recordTicketActivity(
        ctx,
        r,
        "status_changed",
        aiActor,
        mode === "silent"
          ? "Résolu sans réponse · Process 10"
          : mode === "waiting"
            ? "En attente du client · Process 10"
            : "Action en cours · Process 10",
      );
      if (mode === "pending") await ensureHumanReview(ctx, r._id);
      return null;
    }
    if (!lang) return review(ctx, r);
    const name = x.t.message.from.name?.trim().split(/\s+/)[0];
    const text = closingText(
      a.intent,
      lang,
      name && x.o?.recipientName?.toLowerCase().split(" ").includes(name.toLowerCase())
        ? name
        : undefined,
    );
    if (!text) return review(ctx, r);
    if (mode === "notify") {
      const c = x.supplier;
      if (!c || job.supplier !== c._id) return review(ctx, r);
      if (!notified) {
        await ctx.db.patch(receiptId, { closure: { ...job, state: "notifying" } });
        return "notify" as const;
      }
      await ctx.db.patch(c._id, {
        state: "closed",
        nextCheck: undefined,
        remindAt: undefined,
        note: "Réception confirmée par le client et signalée dans le ticket Flowpallet.",
      });
      await recordTicketActivity(
        ctx,
        r,
        "workflow_changed",
        aiActor,
        "Réception du colis signalée à Flowpallet.",
      );
      x = await context(ctx, r);
      if (!x) return review(ctx, r);
    }
    if (!r.autoReplyEligibility) return review(ctx, r);
    const id = await ctx.db.insert("automaticReplies", {
      closure: true,
      conversationId: x.conversationId,
      receiptId,
      shopId: r.shopId,
      revision: r.autoReplyEligibility.revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: Math.min(now + 60000, r.expiresAt),
      nextAttemptAt: now,
      status: "ready",
      attempts: 0,
      replyToken: crypto.randomUUID(),
      plan: {
        intent: `closure_${a.intent}`,
        confidence: a.confidence,
        customerLocale: lang,
        requiresAction: false,
      },
      payload: { ...x.payload, text: signSupportReply(text, serviceSignature(x.shop, lang)) },
    });
    await ctx.db.patch(receiptId, {
      closure: { ...job, state: "ready", key: x.key, checkedAt: now },
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id });
    return null;
  },
});

// Internal replay only. Never retry a send or supplier notification. The
// usual closure worker still checks Gmail, confidence and all outstanding work.
export const retryVerified = internalMutation({
  args: { receiptId: v.id("emailReceipts"), preview: v.boolean() },
  returns: v.string(),
  handler: async (ctx, { receiptId, preview }) => {
    const r = await ctx.db.get(receiptId),
      now = Date.now();
    if (
      !r?.ticketVisible ||
      r.closure?.state !== "review" ||
      r.closure.supplier ||
      r.closure.due !== r.receivedAt + AUTO_REPLY_DELAY ||
      r.receivedAt + AUTO_REPLY_WINDOW >= now ||
      now - r.receivedAt >= 7 * 86400000 ||
      r.automationBlock === "human_takeover" ||
      r.relatedRequest ||
      r.humanReview?.status !== "open" ||
      r.humanReview.requiresTeamAction ||
      r.humanReview.proposal?.source !== "ai" ||
      r.humanReview.proposal.recommendation?.action !== "resolve" ||
      (r.humanReview.proposal.confidence ?? 0) < 0.98 ||
      (await ctx.db
        .query("automaticReplies")
        .withIndex("by_receiptId", (q) => q.eq("receiptId", receiptId))
        .first())
    )
      return "protected";
    const token = crypto.randomUUID();
    const closure = { state: "scheduled" as const, token, due: now };
    const x = await context(ctx, { ...r, closure });
    if (!x || x.blocked || x.conflict || x.supplier || !x.t.message.gmailThreadId) return "review";
    if (preview) return "eligible";
    await ctx.db.patch(receiptId, { closure });
    await ctx.scheduler.runAfter(0, internal.closureProcessing.process, { receiptId, token });
    await ctx.scheduler.runAfter(180000, internal.closures.expire, { receiptId, token });
    return "scheduled";
  },
});
