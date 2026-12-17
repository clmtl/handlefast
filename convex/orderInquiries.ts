import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./_generated/server";
import { hasShopAccess, requireInboxScope, requireShopMembership } from "./lib/authorization";
import { AUTO_REPLY_WINDOW, signSupportReply, validMessageId } from "./lib/automaticReplyPolicy";
import { visibleTask } from "./lib/closureDesk";
import { renderLookup } from "./lib/identificationCopy";
import { decide } from "./lib/identificationDecision";
import { lookupContext, snapshot, stopInquiry } from "./lib/identificationDesk";
import { assessment, stages } from "./lib/identificationPolicy";
import { matches } from "./lib/identificationShopify";
import { savLanguage, serviceSignature } from "./lib/savCopy";
import { AUTO_REPLY_DELAY, PROCESS_VERSION } from "./lib/savProcess";

const inquiryId = v.id("orderInquiries");
export const lock = internalMutation({
  args: { id: inquiryId },
  returns: v.union(
    v.null(),
    v.object({
      shopId: v.id("shops"),
      domain: v.string(),
      generation: v.string(),
      sender: v.string(),
      source: v.string(),
      prompt: v.string(),
      token: v.string(),
      reference: v.optional(v.string()),
      saved: v.optional(assessment),
    }),
  ),
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (
      !c ||
      !["new", "scheduled"].includes(c.state) ||
      !c.nextCheck ||
      c.nextCheck > now ||
      c.replyId
    )
      return null;
    const x = await lookupContext(ctx, c);
    if (!x || (c.snapshot && c.snapshot !== snapshot(x)))
      return stopInquiry(
        ctx,
        id,
        "Contexte, identité ou demande à vérifier. Aucun envoi automatique.",
      );
    const token = crypto.randomUUID();
    await ctx.db.patch(id, {
      token,
      nextCheck: now + 120000,
      snapshot: snapshot(x),
      boundGmail: x.gmail._id,
    });
    return {
      token,
      domain: x.cache.domain,
      generation: c.generation,
      shopId: c.shopId,
      sender: x.target.to,
      source: x.source,
      prompt: JSON.stringify({
        subject: x.target.message.subject,
        latest: x.body,
        previous: x.earlierBody,
      }),
      reference: x.reference,
      saved: c.assessment,
    };
  },
});
export const finish = internalMutation({
  args: { id: inquiryId, token: v.string(), a: v.optional(assessment), live: v.optional(matches) },
  returns: v.null(),
  handler: async (ctx, { id, token, a, live }) => {
    const c = await ctx.db.get(id),
      now = Date.now();
    if (!c || c.token !== token || c.replyId) return null;
    const x = await lookupContext(ctx, c);
    if (
      !a ||
      !live ||
      !x ||
      x.gmail._id !== c.boundGmail ||
      snapshot(x) !== c.snapshot ||
      now > (c.nextCheck ?? 0) - 10000
    )
      return stopInquiry(ctx, id, "Vérification manuelle requise. Contrôler le fil et Shopify.");
    const d = await decide(ctx, c, x, a, live);
    const lang = savLanguage(a.locale);
    await ctx.db.patch(id, {
      candidate: d.candidate,
      correction: d.correction ?? c.correction,
      action: d.action,
      lang: lang ?? undefined,
      note: d.note,
      updatedAt: now,
      checkedAt: now,
      token: undefined,
    });
    if (!lang || d.action === "manual") return stopInquiry(ctx, id, d.note);
    const text = renderLookup(lang, d.action, d.missing ?? [], d.details, a.alreadyChecked);
    if (!text) return stopInquiry(ctx, id);
    const body = signSupportReply(text, serviceSignature(x.shop, lang));
    const due = x.r.receivedAt + AUTO_REPLY_DELAY;
    if (c.state === "new" && now < due) {
      await ctx.db.patch(id, { state: "scheduled", nextCheck: due, preview: body, assessment: a });
      await ctx.scheduler.runAt(due, internal.identificationProcessing.process, { id });
      return null;
    }
    if (
      now < due ||
      (c.state === "scheduled" &&
        (c.preview !== body || c.action !== d.action || c.candidate !== d.candidate)) ||
      body.length > 6000
    )
      return stopInquiry(ctx, id, "Données modifiées avant l’envoi. Vérifier la commande.");
    const close = !!d.details;
    const { message: m, from, to } = x.target;
    if (!validMessageId(m.messageId)) return stopInquiry(ctx, id);

    const replyId = await ctx.db.insert("automaticReplies", {
      receiptId: c.receiptId,
      shopId: c.shopId,
      conversationId: c.conversationId,
      revision: c.revision,
      processVersion: PROCESS_VERSION,
      createdAt: now,
      expiresAt: Math.min(now + AUTO_REPLY_WINDOW, x.r.expiresAt),
      nextAttemptAt: now,
      status: "ready",
      attempts: 0,
      replyToken: crypto.randomUUID(),
      plan: {
        intent: `identification_${d.action}`,
        confidence: a.confidence,
        customerLocale: lang,
        requiresAction: false,
      },
      identification: { id, close },

      payload: {
        from,
        to: [to],
        reply_to: from,
        text: body,
        subject:
          "Re: " +
          (m.subject ?? "")
            .replace(/[\r\n]/g, " ")
            .replace(/^re:\s*/i, "")
            .slice(0, 450),
        headers: {
          "In-Reply-To": m.messageId,
          References: [...m.references, m.messageId].filter(validMessageId).slice(-20).join(" "),
          "Auto-Submitted": "auto-replied",
          "X-HandleFast-Auto-Reply": "yes",
        },
      },
    });

    await ctx.db.patch(id, {
      state: "ready",
      replyId,
      preview: body,
      assessment: undefined,
      nextCheck: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.automaticReplyProcessing.send, { id: replyId });
    return null;
  },
});
export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("orderInquiries")
      .withIndex("by_nextCheck", (q) => q.gt("nextCheck", 0).lte("nextCheck", Date.now()))
      .take(25);
    for (const c of rows)
      await ctx.scheduler.runAfter(0, internal.identificationProcessing.process, { id: c._id });
    return null;
  },
});
export const list = query({
  args: { organizationId: v.id("organizations") },
  returns: v.array(
    v.object({
      id: inquiryId,
      shop: v.string(),
      shopId: v.id("shops"),
      receiptId: v.id("emailReceipts"),
      at: v.number(),
      state: v.string(),
      note: v.string(),
      url: v.optional(v.string()),
      canStop: v.boolean(),
      canConfirm: v.boolean(),
    }),
  ),
  handler: async (ctx, { organizationId }) => {
    const { membership } = await requireInboxScope(ctx, { organizationId });
    const rows = [];
    for (const state of stages) {
      if (state === "done") continue;
      const inquiries = await ctx.db
        .query("orderInquiries")
        .withIndex("by_organizationId_and_state_and_updatedAt", (q) =>
          q.eq("organizationId", organizationId).eq("state", state),
        )
        .order("desc")
        .take(50);
      for (const c of inquiries) {
        if (!hasShopAccess(membership, c.shopId)) continue;
        const r = await visibleTask(ctx, c);
        if (
          !r ||
          r.expiresAt <= Date.now() ||
          r.ticketVisible === false ||
          r.triage?.bucket !== "sav" ||
          r.humanReview?.status === "resolved" ||
          r.shopId !== c.shopId
        )
          continue;
        const shop = await ctx.db.get(c.shopId);
        if (!shop || shop.organizationId !== organizationId) continue;
        const conn = c.candidate
          ? await ctx.db
              .query("shopifyConnections")
              .withIndex("by_shopId", (q) => q.eq("shopId", c.shopId))
              .unique()
          : null;
        const handle = conn?.domain.match(/^([a-z0-9-]+)\.myshopify\.com$/)?.[1];
        const gid = c.candidate?.match(/^gid:\/\/shopify\/Order\/(\d+)$/)?.[1];
        const url =
          handle && gid && conn?.generation === c.generation && conn.status === "active"
            ? `https://admin.shopify.com/store/${handle}/orders/${gid}`
            : undefined;
        rows.push({
          id: c._id,
          shop: shop.name,
          shopId: c.shopId,
          receiptId: r._id,
          at: c.updatedAt,
          state,
          note: c.note,
          url,
          canConfirm: !!(
            r._id === c.receiptId &&
            membership.role !== "viewer" &&
            url &&
            c.correction &&
            state === "review" &&
            !c.replyId &&
            !c.approvedBy &&
            !r.humanReview?.updatedBy
          ),
          canStop:
            r._id === c.receiptId &&
            membership.role !== "viewer" &&
            ["new", "scheduled", "ready"].includes(state),
        });
      }
    }
    return rows.sort((a, b) => b.at - a.at);
  },
});

// The operator verifies the person and performs any edit in Shopify. This only requests a fresh read and a reply in the original conversation.
export const confirmCorrection = mutation({
  args: { id: inquiryId },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const c = await ctx.db.get(id);
    if (!c?.correction || c.state !== "review" || c.replyId || c.approvedBy || !c.candidate)
      throw new ConvexError("Unavailable");
    const { membership, profile } = await requireShopMembership(ctx, c.shopId);
    if (membership.role === "viewer") throw new ConvexError("Forbidden");
    const now = Date.now();
    const o = await ctx.db
      .query("shopifyOrders")
      .withIndex("by_shopId_and_gid", (q) =>
        q.eq("shopId", c.shopId).eq("gid", c.candidate as string),
      )
      .unique();
    if (
      !o?.email ||
      o.generation !== c.generation ||
      o.financialStatus !== "PAID" ||
      o.cancelled ||
      Number(o.refunded) !== 0 ||
      o.placedAt < now - 90 * 86400000
    )
      throw new ConvexError("SyncRequired");
    const updated = { ...c, orderId: o._id, approvedBy: profile._id, approvedAt: now };
    const x = await lookupContext(ctx, updated);
    if (
      !x?.verified ||
      x.order?._id !== o._id ||
      x.target.to !== o.email ||
      x.target.message.attachmentCount
    )
      throw new ConvexError("IdentityCheckRequired");
    await ctx.db.patch(id, {
      orderId: o._id,
      approvedBy: profile._id,
      approvedAt: now,
      updatedAt: now,
      state: "new",
      token: undefined,
      assessment: undefined,
      preview: undefined,
      snapshot: snapshot(x),
      nextCheck: now,
      note: "Accord de l’équipe enregistré. Nouvelle vérification avant confirmation.",
    });
    await ctx.scheduler.runAfter(0, internal.identificationProcessing.process, { id });
    return null;
  },
});
