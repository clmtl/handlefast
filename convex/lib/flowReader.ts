"use node";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ChangeMeta } from "./changePolicy";
import {
  type CatalogRoute,
  type ChangeSpec,
  digest,
  followChange,
  stateHash,
  supplierInstruction,
} from "./changeSupplier";
import {
  assessThread,
  type ClaimSpec,
  type ClaimStatus,
  claimDetail,
  phrases,
  reasons,
  type Thread,
} from "./claimSupplier";
import { draftPlan } from "./flowDraft";
import type { FlowInput, FlowResult } from "./flowLogistics";
import {
  cancelText,
  caseText,
  type IncidentReason,
  impossibleText,
  reminderText,
  type UrgentInquiry,
} from "./incidentModel";

const account = z.object({ apiKey: z.string().min(1), apiSecret: z.string().min(1) });
const id = z
  .union([z.string().regex(/^\d+$/), z.number().int().safe().nonnegative()])
  .transform(String);
const config = z.object({
  accounts: z.object({ personal: account, company: account }),
  shops: z.record(
    z.string(),
    z.object({ domain: z.string(), storeId: id, scope: z.enum(["personal", "company"]) }),
  ),
});

const envelope = z.object({
  success: z.literal(true),
  code: z.union([z.literal("200"), z.literal(200)]),
  data: z.unknown(),
});
const orders = z.object({
  pageNum: z.literal(1),
  totalPage: z.number().int().min(0).max(1),
  list: z
    .array(
      z.object({
        storeId: id,
        orderId: id,
        thirdOrderId: id,
        thirdOrderNo: z.string(),
        processStatus: z.string().max(64),
      }),
    )
    .max(50),
});
const label = z
  .string()
  .nullish()
  .transform((s) => s?.trim().slice(0, 128) ?? "");
const tracking = z.object({
  orderId: id,
  items: z
    .array(
      z.object({
        originTrackingNo: label,
        trackingNo: label,
        localTrackingNo: label,
        carrier: label,
        localCarrier: label,
        status: label,
        lastEventTimeUtc: label,
        cached: z.boolean().nullish(),
        cachedAt: label,
        warning: label,
      }),
    )
    .max(40),
});
const ticket = z
  .object({
    id,
    orderId: id,
    storeId: id,
    refundStatus: z.string().max(60),
    unReadReply: z.boolean().nullish(),
    replyList: z
      .array(z.object({ refundId: id, replyTime: label, textContent: z.string().nullish() }))
      .nullish(),
  })
  .nullable();

// Keep provider IDs intact when the API serializes 19-digit IDs as numeric literals.
export function parseProvider(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      if (!context?.source || !/^\d+$/.test(context.source)) throw new Error("ImpreciseId");
      return context.source;
    }
    return value;
  });
}

type Route =
  | "shipments"
  | CatalogRoute
  | `order/${string}`
  | "order/list"
  | `order/${string}/tracking`
  | `order/${string}/refund`;
type Operation = { urgent?: UrgentInquiry; before?: string } & (
  | { type: "open"; reason: IncidentReason }
  | { type: "found"; reason: IncidentReason; ticketId: string; reminded: boolean }
  | { type: "remind"; ticketId: string; reason: IncidentReason; pending?: boolean }
);
type StreetCheck = {
  ticket: string;
  name: string;
  zip: string;
  city: string;
  street: string;
  house: string;
};
type BoundCase = {
  pendingCard: (ticket: string, anchor: string) => Promise<"phone" | "hold" | null>;
  replyChecked: (
    ticket: string,
    anchor: string,
    expected: string,
    body: string,
    images: string[],
    commit: boolean,
    compact?: boolean,
  ) => Promise<boolean>;
  draft: (
    ticket: string,
    anchor: string,
  ) => Promise<
    (NonNullable<ReturnType<typeof draftPlan>> & { scope: "personal" | "company" }) | null
  >;
  latestSupplier: (
    ticket: string,
    anchor: string,
  ) => Promise<{ hash: string; text: string; history: string[]; human: boolean } | null>;
  watched: (
    ticket: string,
    anchor: string,
    reminders: number,
    expected?: string,
    caseActions?: boolean,
  ) => Promise<{
    hash: string;
    pending: boolean;
    draft?: boolean;
    sent?: boolean;
    signal?: ReturnType<typeof watchSignal>;
  }>;
  houseNumber: (
    check: StreetCheck,
    confirm?: string,
  ) => Promise<{ state: string; key?: string; cardFields?: string[] }>;
  reviewedQuestion: (
    reason: 8 | 9 | 10,
    text: string,
    expected?: string,
  ) => Promise<{
    key: string;
    ticket?: string;
    address?: {
      country: string;
      city: string;
      postcode: string;
      address1: string;
      address2?: string | null;
    };
  }>;
  productClaim: (
    s: ClaimSpec,
  ) => Promise<{ fingerprint: string; open: (photos: string[]) => Promise<string> }>;
  claimThread: (
    t: Thread,
    ticketId: string,
    op?: "six" | "day" | "authorize",
  ) => Promise<ClaimStatus>;
  replacementTracking: (original: string, since: number) => Promise<string | null>;
  orderId: string;
  activeId: string | null;
  matchesDetail: () => Promise<boolean>;
  planChange: (spec: ChangeSpec) => Promise<{ meta: ChangeMeta; open: () => Promise<string> }>;
  applied: (meta: ChangeMeta) => Promise<boolean>;
  quietChange: (meta: ChangeMeta, reminded: boolean) => Promise<boolean>;
  remindChange: (meta: ChangeMeta, ticketId: string) => Promise<boolean>;
  expected: () => Promise<string | undefined>;
  conditionalState: (u: UrgentInquiry) => Promise<string | null>;
  impossible: (
    reason: IncidentReason,
    u: UrgentInquiry,
    reminded: boolean,
    before: string,
  ) => Promise<boolean>;
  cancelVerified: (
    reason: IncidentReason,
    u: UrgentInquiry,
    reminded: boolean,
    before: string,
  ) => Promise<boolean>;
  pendingUpdate: (reason: IncidentReason) => Promise<boolean>;
  hasOnlyInitial: (
    reason: IncidentReason,
    reminded?: boolean,
    u?: UrgentInquiry,
  ) => Promise<boolean>;
  perform: (operation: Operation) => Promise<string>;
};
export async function readFlow(
  raw: string,
  input: FlowInput,
  transport: typeof fetch = fetch,
  capture?: (bound: BoundCase) => void,
): Promise<FlowResult | null> {
  const settings = config.parse(JSON.parse(raw));
  const shop = settings.shops[input.shopId];
  if (
    !shop ||
    shop.domain !== input.domain ||
    !/^gid:\/\/shopify\/Order\/\d+$/.test(input.gid) ||
    !input.name.trim()
  )
    return null;
  const { apiKey, apiSecret } = settings.accounts[shop.scope];
  const request = signedRequest(apiKey, apiSecret, transport);
  const get = (route: Route, params?: Record<string, string>) => request(route, params);
  // Despite its name, thirdOrderId filters on the *prefix* of the displayed order number.
  const list = orders.parse(
    await get("order/list", {
      pageNum: "1",
      pageSize: "50",
      platformType: "2",
      storeUrl: shop.domain,
      thirdOrderId: input.name,
    }),
  ).list;
  const matches = list.filter(
    (o) =>
      o.storeId === shop.storeId &&
      o.thirdOrderNo === input.name &&
      `gid://shopify/Order/${o.thirdOrderId}` === input.gid,
  );
  if (matches.length !== 1) return null;
  const { orderId, processStatus: stage } = matches[0];
  async function packages() {
    if (stage !== "Shipped") return [];
    const shipment = tracking.parse(await get(`order/${orderId}/tracking`));
    if (shipment.orderId !== orderId) throw Error("ShipmentMismatch");
    return shipment.items.map((item) => {
      const at = /(Z|[+-]\d\d:\d\d)$/i.test(item.lastEventTimeUtc)
        ? Date.parse(item.lastEventTimeUtc)
        : NaN;
      const lastScan = Number.isFinite(at) && at > 0 && at <= Date.now() ? at : null;
      const snapshot = /(Z|[+-]\d\d:\d\d)$/i.test(item.cachedAt) ? Date.parse(item.cachedAt) : NaN;
      // Flowpallet sometimes sends a cache wall clock with no offset. Never guess its zone.
      // Permit only corroboration with an independently refreshed carrier record.
      const confirmLocally =
        !!item.cached && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(item.cachedAt);
      const recent =
        !!lastScan &&
        snapshot >= lastScan &&
        snapshot <= Date.now() &&
        Date.now() - snapshot <= 6 * 3600000;
      return {
        number: item.originTrackingNo || item.trackingNo,
        localNumber:
          item.localTrackingNo ||
          (item.originTrackingNo && item.trackingNo !== item.originTrackingNo
            ? item.trackingNo
            : ""),
        carrier: item.carrier,
        localCarrier: item.localCarrier,
        status: item.status,
        lastScan,
        confirmLocally,
        degraded: !!(
          (item.cached && !recent && !confirmLocally) ||
          item.warning ||
          !lastScan ||
          !item.status
        ),
      };
    });
  }
  let activeId: string | null = null;
  async function activeTicket() {
    const t = ticket.parse(await get(`order/${orderId}/refund`));
    if (!t) return null;
    if (t.orderId !== orderId || t.storeId !== shop.storeId) throw Error("TicketMismatch");
    activeId = t.id;
    const messages = (t.replyList ?? [])
      .filter((r) => r.refundId === t.id && r.textContent?.trim())
      .map((r) => ({ date: r.replyTime, text: r.textContent?.trim().slice(0, 1000) ?? "" }))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-3);
    return { status: t.refundStatus, unread: !!t.unReadReply, messages };
  }
  const [parcels, caseData] = await Promise.allSettled([packages(), activeTicket()]);
  if (capture && caseData.status === "fulfilled") {
    const onlyOurs = async (initialHash: string, follow: string, reminded: boolean) => {
      if (!activeId) return false;
      const replies = z
        .array(
          z.object({
            refundId: id,
            textContent: z.string().nullish(),
            card: z.unknown().optional(),
            video: z.unknown().optional(),
            imgList: z.array(z.unknown()).nullish(),
          }),
        )
        .parse(await request(`refund/${activeId}/reply/list`));
      if (!replies.length) throw Error("EmptyThread");
      const expected = new Set([initialHash, ...(reminded ? [digest(follow)] : [])]);
      return (
        replies.every(
          (r) =>
            r.refundId === activeId &&
            !r.card &&
            !r.video &&
            !r.imgList?.length &&
            expected.delete(digest(r.textContent?.trim() ?? "")),
        ) && expected.size === 0
      );
    };
    const hasOnlyInitial = (reason: IncidentReason, reminded = false, u?: UrgentInquiry) =>
      onlyOurs(digest(caseText(reason, u)), reminderText, reminded);
    // A holding response is not a resolution. Only accept the original
    // merchant request + one plain response by a different supplier role.
    const pendingUpdate = async (reason: IncidentReason) => {
      if (
        !activeId ||
        !caseData.value ||
        ![3, 7, 8].includes(reason) ||
        !/^(pending|in ?process)$/i.test(caseData.value.status)
      )
        return false;
      const all = z
        .array(
          z.object({
            refundId: id,
            replyRole: z.number().int(),
            replyUserId: id,
            textContent: z.string(),
            card: z.unknown().optional(),
            video: z.unknown().optional(),
            imgList: z.array(z.unknown()).nullish(),
          }),
        )
        .length(2)
        .safeParse(await request(`refund/${activeId}/reply/list`));
      if (
        !all.success ||
        all.data.some((x) => x.refundId !== activeId || x.card || x.video || x.imgList?.length)
      )
        return false;
      const ours = all.data.find((x) => x.textContent.trim() === caseText(reason));
      const answer = all.data.find((x) => x !== ours);
      if (
        !ours ||
        !answer ||
        ours.replyRole === answer.replyRole ||
        ours.replyUserId === answer.replyUserId
      )
        return false;
      const note = answer.textContent
        .trim()
        .replace(/^<p>|<\/p>$/gi, "")
        .replace(/\s+/g, " ");
      if (
        /^(?:We will check with the carrier\. Once we have feedback, we will reply to you|We will contact our colleagues to handle the order|Please wait for (?:after-sales team )?confirmation)\.?$/i.test(
          note,
        )
      )
        return true;
      const hold =
        /^Tracking no\. ([A-Z0-9-]+) shows [“"]Shipment information received[”"] on [A-Za-z]+ \d{1,2}\. Please wait for after-sales team confirmation\.?$/i.exec(
          note,
        );
      return !!(
        hold &&
        reason === 8 &&
        parcels.status === "fulfilled" &&
        parcels.value.length === 1 &&
        parcels.value[0].number === hold[1] &&
        parcels.value[0].status === "InfoReceived"
      );
    };
    const detailForWrite = async (change = false, cancelled = false) => {
      const rawDetail = await get(`order/${orderId}`);
      const detail = z
        .object({
          storeId: id,
          orderId: id,
          thirdOrderId: id,
          thirdOrderNo: z.string(),
          processStatus: z.string(),
          payStatus: z.string(),
          processingRefundId: id.nullish(),
        })
        .parse(rawDetail);
      return detail.storeId === shop.storeId &&
        detail.orderId === orderId &&
        detail.thirdOrderNo === input.name &&
        `gid://shopify/Order/${detail.thirdOrderId}` === input.gid &&
        detail.processStatus === stage &&
        ((cancelled && stage === "Cancel") ||
          (["Processing", "Shipped"].includes(stage) &&
            detail.payStatus.toLowerCase() === "paid") ||
          (change && stage === "Sourcing" && detail.payStatus.toLowerCase() === "unpaid")) &&
        (detail.processingRefundId && detail.processingRefundId !== "0"
          ? detail.processingRefundId
          : null) === activeId
        ? rawDetail
        : null;
    };
    const matchesDetail = async () => !!(await detailForWrite());
    const stillEditable = async () => {
      if (stage !== "Shipped") return true;
      const fresh = await packages();
      return (
        parcels.status === "fulfilled" &&
        fresh.length === 1 &&
        !fresh[0].degraded &&
        fresh[0].status === "InfoReceived" &&
        fresh[0].number === parcels.value[0]?.number
      );
    };
    const quietChange = async (meta: ChangeMeta, reminded: boolean) => {
      if (
        !activeId ||
        !caseData.value ||
        caseData.value.unread ||
        !/^(?:pending|in ?process)$/i.test(caseData.value.status) ||
        !(await onlyOurs(meta.digest, followChange, reminded))
      )
        return false;
      const current = await detailForWrite(true);
      return !!current && stateHash(current) === meta.before && (await stillEditable());
    };
    const conditionalState = async (u: UrgentInquiry) => {
      if (!u.conditional || !u.lines?.length || u.cutoff <= Date.now() || !(await stillEditable()))
        return null;
      const raw = await detailForWrite(true);
      // Reuse process 04's exact item, quantity and refund checks. No transport is invoked.
      const { meta } = await supplierInstruction(
        raw,
        {
          kind: "cancel",
          country: "",
          items: u.lines,
          target: { street: "", city: "", zip: "", country: "", extra: "", variant: "" },
        },
        get,
        shop.storeId,
        shop.domain,
      );
      return meta.before;
    };
    const impossible = async (
      reason: IncidentReason,
      u: UrgentInquiry,
      reminded: boolean,
      before: string,
    ) => {
      if (
        !activeId ||
        !caseData.value ||
        !before ||
        !u.conditional ||
        ![7, 8].includes(reason) ||
        !/^(pending|in ?process)$/i.test(caseData.value.status)
      )
        return false;
      const all = z
        .array(
          z.object({
            refundId: id,
            replyRole: z.number().int(),
            replyUserId: id,
            textContent: z.string(),
            card: z.unknown().optional(),
            video: z.unknown().optional(),
            imgList: z.array(z.unknown()).nullish(),
          }),
        )
        .parse(await request(`refund/${activeId}/reply/list`));
      if (
        all.length !== (reminded ? 3 : 2) ||
        all.some((r) => r.refundId !== activeId || r.card || r.video || r.imgList?.length)
      )
        return false;
      const initial = all.find((r) => r.textContent.trim() === caseText(reason, u));
      const answer = all.find((r) => r.textContent.trim() === impossibleText(u));
      if (
        !initial ||
        !answer ||
        initial.replyRole === answer.replyRole ||
        initial.replyUserId === answer.replyUserId ||
        (reminded &&
          !all.some(
            (r) =>
              r.replyRole === initial.replyRole &&
              r.replyUserId === initial.replyUserId &&
              r.textContent.trim() === reminderText,
          ))
      )
        return false;
      return (await conditionalState(u)) === before;
    };
    capture({
      pendingCard: async (ticket, anchor) => {
        if (activeId !== ticket) return null;
        return waitingCard(
          await request(`refund/${ticket}/reply/list`),
          ticket,
          anchor,
          Date.now(),
        );
      },
      replyChecked: async (ticket, anchor, expected, body, images, commit, compact) => {
        if (
          activeId !== ticket ||
          !/^in ?process$/i.test(caseData.value?.status ?? "") ||
          !body ||
          body.length > 800 ||
          images.length > 3 ||
          images.some(
            (x) =>
              !/^https:\/\/[a-z0-9-]+\.convex\.site\/claim-photo\/[a-f0-9]{64}\.(jpg|png)$/.test(x),
          ) ||
          !(await detailForWrite(true, stage === "Cancel"))
        )
          return false;
        const rows = watchReplies
          .parse(await request(`refund/${ticket}/reply/list`))
          .sort((a, b) => a.replyTime.localeCompare(b.replyTime));
        const source = rows.filter(
          (x) => x.replyRole === 1 && questionHash(x.textContent ?? "") === anchor,
        );
        if (
          source.length !== 1 ||
          digest(JSON.stringify(rows)) !== expected ||
          (compact &&
            (rows.filter((x) => x.imgList?.length).length !== 1 ||
              rows.at(-2)?.replyRole !== 1 ||
              rows.at(-2)?.imgList?.length !== 1 ||
              rows.at(-1)?.replyRole === 1 ||
              images.length > 1)) ||
          rows.some(
            (x) =>
              x.refundId !== ticket ||
              plain(x.textContent ?? "") === body ||
              (images.length && ((!compact && x.imgList?.length) || x.card || x.video)),
          )
        )
          return false;
        if (!commit) return true;
        return (
          (await request(
            ("refund/" + ticket + "/reply") as `refund/${string}/reply`,
            undefined,
            JSON.stringify({ textContent: body, ...(images.length ? { imgUrls: images } : {}) }),
          )) === true
        );
      },
      draft: async (ticket, anchor) => {
        if (activeId !== ticket || !/^in ?process$/i.test(caseData.value?.status ?? ""))
          return null;
        const detail = await detailForWrite(true);
        if (!detail) return null;
        const plan = draftPlan(
          await request(`refund/${ticket}/reply/list`),
          detail,
          ticket,
          anchor,
          questionHash,
        );
        return plan ? { ...plan, scope: shop.scope } : null;
      },
      latestSupplier: async (ticket, anchor) => {
        if (activeId !== ticket || !caseData.value) return null;
        return supplierAnswer(await request(`refund/${ticket}/reply/list`), ticket, anchor);
      },
      watched: async (ticket, anchor, reminders, expected, caseActions) => {
        if (activeId !== ticket || !caseData.value) throw Error("TicketChanged");
        const read = async () => {
          const raw = await request(`refund/${ticket}/reply/list`);
          return {
            ...watchState(raw, ticket, anchor, reminders, caseActions),
            signal: watchSignal(raw, ticket, anchor),
          };
        };
        const snapshot = await read();
        if (!/^(pending|in ?process)$/i.test(caseData.value.status))
          return { ...snapshot, pending: false };
        if (!expected || expected !== snapshot.hash || !snapshot.pending || !followups[reminders])
          return snapshot;
        if (!(await detailForWrite(true, stage === "Cancel"))) throw Error("ChangedOrder");
        const latest = await read();
        if (!latest.pending || latest.hash !== expected) return latest;
        const sent = await request(
          `refund/${ticket}/reply`,
          undefined,
          JSON.stringify({ textContent: followups[reminders] }),
        );
        return { ...latest, sent: sent === true };
      },
      houseNumber: async (check, confirm) => {
        if (
          stage !== "Processing" ||
          !activeId ||
          check.ticket !== activeId ||
          !/^[1-9]\d{0,3}[a-z]?$/i.test(check.house) ||
          !/^\d{5}$/.test(check.zip) ||
          !/^(pending|in ?process)$/i.test(caseData.value?.status ?? "")
        )
          return { state: "not_editable" };
        const raw = await detailForWrite();
        const nullable = z.string().nullish();
        const a = z
          .object({
            shipping: z.object({
              consignee: z.string().min(1),
              country: z.string(),
              city: z.string(),
              state: nullable,
              company: nullable,
              postcode: z.string(),
              address1: z.string(),
              address2: nullable,
              phone: nullable,
              email: nullable,
            }),
          })
          .parse(raw).shipping;
        const norm = (s: string) => s.toLowerCase().trim().replace(/\s+/g, " ");
        if (
          !["DE", "GERMANY", "DEUTSCHLAND"].includes(a.country.toUpperCase()) ||
          a.address2?.trim() ||
          a.postcode !== check.zip ||
          norm(a.consignee) !== norm(check.name) ||
          norm(a.city) !== norm(check.city) ||
          norm(a.address1) !== norm(check.street) ||
          /\d/.test(a.address1)
        )
          return { state: "address_changed" };
        const replies = z
          .array(z.object({ refundId: id, card: z.unknown().nullish(), textContent: nullable }))
          .min(1)
          .parse(await request(`refund/${activeId}/reply/list`));
        if (replies.some((x) => x.refundId !== activeId)) return { state: "mismatch" };
        const card = replies.find((x) => x.card)?.card;
        if (card) return { state: "existing_card", cardFields: Object.keys(card).slice(0, 20) };
        const address = { ...a, address1: a.address1.trim() + " " + check.house };
        const key = digest(JSON.stringify([input, orderId, activeId, address, replies]));
        if (key !== confirm) return { state: "preview", key };
        const ok = await request(
          `refund/${activeId}/card/change_addr`,
          undefined,
          JSON.stringify({ address }),
        );
        return { state: ok === true ? "submitted_for_review" : "unconfirmed" };
      },
      productClaim: async (spec) => {
        if (stage !== "Shipped" || activeId) throw Error("Unavailable");
        const check = async () => claimDetail(await detailForWrite(), spec);
        const initial = await check();
        let used = false;
        return {
          fingerprint: initial.fingerprint,
          open: async (photos) => {
            if (
              used ||
              photos.length > 3 ||
              (!photos.length && spec.kind !== "missing" && spec.kind !== "description") ||
              photos.some(
                (url) =>
                  !/^https:\/\/[a-z0-9-]+\.convex\.site\/claim-photo\/[a-f0-9]{64}\.jpg$/.test(url),
              )
            )
              throw Error("InvalidEvidence");
            used = true;
            const latest = await check();
            if (initial.fingerprint !== latest.fingerprint || initial.line !== latest.line)
              throw Error("OrderChanged");
            return id.parse(
              await request(
                "refund",
                undefined,
                JSON.stringify({
                  orderId,
                  applyReason: reasons[spec.kind],
                  refundMode: 2,
                  refundLines: [{ orderLineId: initial.line, refundQuantity: 1 }],
                  initialMessage: { textContent: phrases(spec).initial, imgUrls: photos },
                }),
              ),
            );
          },
        };
      },
      claimThread: async (t, ticketId, op) => {
        if (
          stage !== "Shipped" ||
          !activeId ||
          ticketId !== activeId ||
          !caseData.value ||
          !/^(pending|in ?process)$/i.test(caseData.value.status)
        )
          return "manual";
        const detail = claimDetail(await detailForWrite(), t.spec);
        if (detail.fingerprint !== t.fingerprint) return "manual";
        const current = z
          .object({
            id,
            orderId: id,
            storeId: id,
            refundLines: z
              .array(z.object({ orderLineId: id, refundQuantity: z.literal(1) }))
              .length(1),
          })
          .parse(await get(`order/${orderId}/refund` as Route));
        if (
          current.id !== activeId ||
          current.storeId !== shop.storeId ||
          current.orderId !== orderId ||
          current.refundLines[0].orderLineId !== detail.line
        )
          return "manual";
        const status = assessThread(await request(`refund/${activeId}/reply/list`), ticketId, t);
        if (!op) return status;
        if (
          op === "authorize"
            ? status !== "free" || t.authorized
            : !["quiet", "pending"].includes(status) ||
              caseData.value.unread ||
              t.reminders !== (op === "six" ? 0 : 1)
        )
          throw Error("Changed");
        if (
          (await request(
            `refund/${activeId}/reply`,
            undefined,
            JSON.stringify({ textContent: phrases(t.spec)[op] }),
          )) !== true
        )
          throw Error("Unknown");
        return status;
      },
      replacementTracking: async (original, since) => {
        const res = z
          .object({
            nextCursor: z.string().nullish(),
            items: z.array(
              z.object({
                storeUrl: z.string(),
                order: z.object({
                  flowpalletOrderId: id.nullish(),
                  thirdOrderId: id,
                  thirdOrderNo: z.string(),
                }),
                shipment: z.object({
                  isReshipment: z.boolean().nullish(),
                  originalTrackingNumbers: z.array(z.string()).nullish(),
                  shippedAt: z.string().nullish(),
                  trackingNumbers: z.array(
                    z.object({ number: z.string(), active: z.boolean().nullish() }),
                  ),
                }),
              }),
            ),
          })
          .parse(
            await get("shipments", {
              thirdPlatform: "shopify",
              storeUrl: shop.domain,
              thirdOrderId: input.gid.split("/").pop() ?? "",
              limit: "20",
            }),
          );
        const rows = res.items.filter(
          (r) =>
            r.storeUrl === shop.domain &&
            r.order.flowpalletOrderId === orderId &&
            r.order.thirdOrderNo === input.name &&
            `gid://shopify/Order/${r.order.thirdOrderId}` === input.gid &&
            r.shipment.isReshipment &&
            r.shipment.originalTrackingNumbers?.includes(original) &&
            Date.parse(r.shipment.shippedAt ?? "") >= since &&
            Date.parse(r.shipment.shippedAt ?? "") <= Date.now(),
        );
        if (res.nextCursor || rows.length !== 1) return null;
        const numbers = rows[0].shipment.trackingNumbers.filter(
          (n) => n.active !== false && n.number !== original,
        );
        return numbers.length === 1 ? numbers[0].number : null;
      },
      conditionalState,
      impossible,
      cancelVerified: async (reason, u, reminded, before) => {
        if (!activeId || !(await impossible(reason, u, reminded, before)) || u.cutoff <= Date.now())
          return false;
        return (
          (await request(
            `refund/${activeId}/reply`,
            undefined,
            JSON.stringify({ textContent: cancelText }),
          )) === true
        );
      },
      expected: async () => {
        if (stage !== "Shipped" || parcels.status !== "fulfilled" || parcels.value.length !== 1)
          return;
        const p = parcels.value[0];
        if (p.degraded || p.status !== "InTransit") return;
        const result = z
          .object({
            nextCursor: z.string().nullish(),
            items: z
              .array(
                z.object({
                  storeUrl: z.string(),
                  order: z.object({
                    flowpalletOrderId: id,
                    thirdOrderId: id,
                    thirdOrderNo: z.string(),
                  }),
                  shipment: z.object({
                    isReshipment: z.literal(false).nullish(),
                    expectedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                    trackingNumbers: z.array(
                      z.object({ number: z.string(), active: z.boolean().nullish() }),
                    ),
                    tracking: z.object({ updatedAt: z.string(), status: z.string() }),
                  }),
                }),
              )
              .length(1),
          })
          .safeParse(
            await get("shipments", {
              thirdPlatform: "shopify",
              storeUrl: shop.domain,
              thirdOrderId: input.gid.split("/").pop() ?? "",
              trackingNumber: p.number,
              limit: "2",
            }),
          );
        if (!result.success || result.data.nextCursor) return;
        const { storeUrl, order, shipment } = result.data.items[0];
        const stamp = Date.parse(shipment.tracking.updatedAt);
        if (
          storeUrl === shop.domain &&
          order.flowpalletOrderId === orderId &&
          order.thirdOrderNo === input.name &&
          `gid://shopify/Order/${order.thirdOrderId}` === input.gid &&
          shipment.trackingNumbers.some((n) => n.number === p.number && n.active !== false) &&
          shipment.tracking.status === p.status &&
          stamp <= Date.now() &&
          Date.now() - stamp <= 86400000 &&
          stamp >= (p.lastScan ?? 0)
        )
          return shipment.expectedDeliveryDate;
      },
      matchesDetail,
      quietChange,
      applied: async (meta) => {
        if (meta.kind === "reduce") return false;
        const raw = await detailForWrite(false, meta.kind === "cancel");
        if (!raw) return false;
        return meta.kind === "cancel"
          ? stage === "Cancel"
          : !!meta.target && meta.target !== meta.before && stateHash(raw) === meta.target;
      },
      planChange: async (spec) => {
        if (
          activeId ||
          parcels.status !== "fulfilled" ||
          !(
            (["Processing", "Sourcing"].includes(stage) && !parcels.value.length) ||
            (stage === "Shipped" &&
              parcels.value.length === 1 &&
              parcels.value[0].status === "InfoReceived" &&
              !parcels.value[0].degraded)
          )
        )
          throw Error("NotEditable");
        const { text, meta, reason, refundLines } = await supplierInstruction(
          await detailForWrite(true),
          spec,
          get,
          shop.storeId,
          shop.domain,
        );
        let used = false;
        return {
          meta,
          open: async () => {
            if (used) throw Error("Duplicate");
            used = true;
            if (!(await stillEditable()) || stateHash(await detailForWrite(true)) !== meta.before)
              throw Error("OrderChanged");
            return id.parse(
              await request(
                "refund",
                undefined,
                JSON.stringify({
                  orderId,
                  applyReason: reason,
                  refundLines,
                  refundMode: 2,
                  initialMessage: { textContent: text },
                }),
              ),
            );
          },
        };
      },
      remindChange: async (meta, ticketId) => {
        if (activeId !== ticketId || !(await quietChange(meta, false))) return false;
        return (
          (await request(
            `refund/${ticketId}/reply`,
            undefined,
            JSON.stringify({ textContent: followChange }),
          )) === true
        );
      },
      orderId,
      activeId,
      // Operator checks can only add a message. Never change order lines, request
      // money, or approve a replacement. Bind approval to the live thread.
      reviewedQuestion: async (reason, text, expected) => {
        const raw = await detailForWrite(true, reason === 10 && stage === "Cancel");
        if (
          !raw ||
          !text.trim() ||
          text.length > 900 ||
          (activeId && !/^(pending|in ?process)$/i.test(caseData.value?.status ?? ""))
        )
          throw Error("Unavailable");
        const address =
          reason === 9
            ? z
                .object({
                  shipping: z.object({
                    country: z.string(),
                    city: z.string(),
                    postcode: z.string(),
                    address1: z.string(),
                    address2: z.string().nullish(),
                  }),
                })
                .parse(raw).shipping
            : undefined;
        const replies = activeId
          ? z
              .array(
                z.object({
                  refundId: id,
                  textContent: z.string().nullish(),
                  replyTime: z.string().optional(),
                  replyRole: z.number().optional(),
                }),
              )
              .min(1)
              .parse(await request(`refund/${activeId}/reply/list`))
          : [];
        if (
          replies.some(
            (x) =>
              x.refundId !== activeId ||
              x.textContent?.replace(/<[^>]+>/g, "").trim() === text.trim(),
          )
        )
          throw Error("ExistingOrChanged");
        const key = digest(
          JSON.stringify([input, stage, orderId, activeId, address, replies, reason, text]),
        );
        if (!expected || expected !== key) return { key, address };
        if (activeId) {
          if (
            (await request(
              `refund/${activeId}/reply`,
              undefined,
              JSON.stringify({ textContent: text }),
            )) !== true
          )
            throw Error("Unconfirmed");
          return { key, ticket: activeId };
        }
        const ticket = id.parse(
          await request(
            "refund",
            undefined,
            JSON.stringify({
              orderId,
              applyReason: reason,
              refundMode: 2,
              initialMessage: { textContent: text },
            }),
          ),
        );
        return { key, ticket };
      },
      hasOnlyInitial,
      pendingUpdate,
      perform: async (op) => {
        if (
          !(await detailForWrite(!!op.urgent)) ||
          (op.urgent &&
            (op.urgent.cutoff <= Date.now() ||
              (op.urgent.conditional &&
                (!op.before || (await conditionalState(op.urgent)) !== op.before))))
        )
          throw Error("OrderChanged");
        if (
          op.type === "found" &&
          !op.urgent &&
          activeId === op.ticketId &&
          stage === "Shipped" &&
          caseData.value &&
          !caseData.value.unread &&
          /^(pending|in ?process)$/i.test(caseData.value.status) &&
          (await hasOnlyInitial(op.reason, op.reminded))
        ) {
          const ok = await request(
            `refund/${activeId}/reply`,
            undefined,
            JSON.stringify({
              textContent:
                "The customer has confirmed receipt of the parcel. This is a delivery update only. No replacement, refund or order change is requested. Thank you.",
            }),
          );
          if (ok === true) return activeId;
          throw Error("ReceiptUpdateUnconfirmed");
        }
        if (op.type === "open" && !activeId) {
          const data = await request(
            "refund",
            undefined,
            JSON.stringify({
              orderId,
              applyReason: op.reason,
              refundMode: 2,
              initialMessage: { textContent: caseText(op.reason, op.urgent) },
            }),
          );
          return id.parse(data);
        }
        if (
          op.type === "remind" &&
          activeId === op.ticketId &&
          (op.pending
            ? !op.urgent && (await pendingUpdate(op.reason))
            : await hasOnlyInitial(op.reason, false, op.urgent))
        ) {
          const done = await request(
            `refund/${activeId}/reply`,
            undefined,
            JSON.stringify({ textContent: reminderText }),
          );
          if (done === true) return activeId;
        }
        throw Error("InquiryNotConfirmed");
      },
    });
  }
  return {
    stage,
    checkedAt: Date.now(),
    parcels: parcels.status === "fulfilled" ? parcels.value : [],
    trackingUnavailable:
      parcels.status === "rejected" || (stage === "Shipped" && !parcels.value.length),
    ticket: caseData.status === "fulfilled" ? caseData.value : null,
    ticketUnavailable: caseData.status === "rejected",
  };
}

export async function verifiedFlow(raw: string, input: FlowInput, transport: typeof fetch = fetch) {
  const bound: BoundCase[] = [];
  const data = await readFlow(raw, input, transport, (c) => bound.push(c));
  return data && bound[0] ? { data, bound: bound[0] } : null;
}

function signedRequest(apiKey: string, apiSecret: string, transport: typeof fetch) {
  return async function request(
    route:
      | Route
      | "refund"
      | `refund/${string}/card/change_addr`
      | `refund/${string}/reply`
      | `refund/${string}/reply/list`,
    params?: Record<string, string>,
    body?: string,
  ) {
    const url = new URL(`https://app.flowpallet.com/open-api/v1/${route}`);
    if (params) url.search = new URLSearchParams(params).toString();
    const stamp = String(Date.now());
    const sign = createHash("md5")
      .update(apiKey + stamp + apiSecret)
      .digest("hex");
    const res = await transport(url.href, {
      method: body ? "POST" : "GET",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "X-API-KEY": apiKey,
        "X-TIMESTAMP": stamp,
        "X-SIGN": sign,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (!res.ok) throw Error("ReadUnavailable");
    return envelope.parse(parseProvider(await res.text())).data;
  };
}

// Pre-sale queries never use an order, create a sourcing request or open a refund ticket.
export async function catalogCheck(
  raw: string,
  input: { shopId: string; domain: string; title: string; product: string; variants: string[] },
  transport: typeof fetch = fetch,
) {
  const settings = config.parse(JSON.parse(raw));
  const shop = settings.shops[input.shopId];
  if (!shop || shop.domain !== input.domain) throw Error("WrongStore");
  const { apiKey, apiSecret } = settings.accounts[shop.scope];
  const get = signedRequest(apiKey, apiSecret, transport);
  const args = {
    pageNum: "1",
    pageSize: "50",
    storeUrl: shop.domain,
    productName: input.title.trim().split(/\s+/).slice(0, 2).join(" "),
  };
  const data = z
    .object({ list: z.array(z.object({ id, storeId: id, thirdProductId: id })) })
    .parse(await get("product/list", args));
  const hits = data.list.filter(
    (x) => x.storeId === shop.storeId && x.thirdProductId === input.product,
  );
  if (hits.length !== 1) return { matched: false, connected: [], blocked: [] };
  const result = z
    .object({
      storeId: id,
      thirdProductId: id,
      status: z.string().nullish(),
      statusName: z.string().nullish(),
      skuList: z.array(
        z.object({
          thirdSkuId: id,
          status: z.string().nullish(),
          statusName: z.string().nullish(),
        }),
      ),
    })
    .parse(await get(`product/${hits[0].id}`));
  if (result.storeId !== shop.storeId || result.thirdProductId !== input.product)
    throw Error("WrongProduct");
  const skus = result.skuList.filter((s) => input.variants.includes(s.thirdSkuId));
  // Null is common on unsourced variants. Connection is not a stock count.
  const status = (sku: { status?: string | null; statusName?: string | null }) =>
    (sku.status || sku.statusName || "").toLowerCase().replace(/\s/g, "");
  const connected = skus
    .filter((s) => status(s) === "connected")
    .map((s) => s.thirdSkuId)
    .sort();
  return {
    matched: true,
    connected,
    blocked:
      status(result) === "outofstock"
        ? [...input.variants].sort()
        : skus
            .filter((s) => ["outofstock", "disconnected", "disabled"].includes(status(s)))
            .map((s) => s.thirdSkuId)
            .sort(),
  };
}

const followups = [
  "Following up on the request above. Please confirm the outcome or the specific information still needed. Status only. No new order, substitution, payment, refund or shipment is authorized by this reminder.",
  "Please confirm the latest verified status and the next step for the request above. Information only. Do not change, ship, cancel, charge or refund anything.",
  "Final status check. Please escalate the outstanding request and confirm the outcome. No new transaction, substitution, shipment or cancellation authorized.",
];
const legacyReminder =
  "24-hour follow-up on this product case. Please provide the verification result and any available evidence. This is a status check only. No replacement, payment or refund is authorized by this message.";
const watchReplies = z
  .array(
    z.object({
      refundId: id,
      replyTime: z.string(),
      replyRole: z.number().int().nullish(),
      replyUserId: z
        .union([z.string(), z.number().int()])
        .nullish()
        .transform((x) => (x == null ? "" : String(x))),
      textContent: z.string().nullish(),
      card: z.unknown().optional(),
      imgList: z.array(z.unknown()).nullish(),
      video: z.unknown().optional(),
    }),
  )
  .min(1)
  .max(100);
const plain = (text: string) =>
  text
    .replace(/<[^>]+>/g, "")
    .trim()
    .replace(/\s+/g, " ");
export const questionHash = (text: string) => digest(plain(text));
export function supplierAnswer(raw: unknown, ticket: string, anchor: string) {
  const rows = watchReplies.parse(raw).sort((a, b) => a.replyTime.localeCompare(b.replyTime));
  const own = rows.filter(
    (m) =>
      questionHash(m.textContent ?? "") === anchor ||
      digest(m.textContent?.trim() ?? "") === anchor,
  );
  const last = rows.at(-1),
    first = own[0];
  if (
    rows.some((m) => m.refundId !== ticket) ||
    own.length !== 1 ||
    !last ||
    last.replyTime <= first.replyTime ||
    rows.at(-2)?.replyTime === last.replyTime ||
    first.replyRole == null ||
    last.replyRole == null ||
    !first.replyUserId ||
    !last.replyUserId ||
    last.replyRole === first.replyRole ||
    last.replyUserId === first.replyUserId ||
    last.card ||
    last.imgList?.length ||
    last.video ||
    !last.textContent
  )
    return null;
  return {
    hash: digest(JSON.stringify(last)),
    text: last.textContent,
    human: last.replyRole === 2 && first.replyRole === 1,
    history: rows.map(
      (r) =>
        String(r.replyRole) +
        " " +
        plain(r.textContent ?? "").replace(/https?:\/\/\S+|\S+@\S+|\d{6,}/g, "[…]"),
    ),
  };
}
// Only complete automated tracking acknowledgements. A request, decision or
// additional sentence must interrupt the reminder sequence for review.
const trackingAcknowledgements = [
  /^Order #[\w-]+ was last recorded in transit on \d{1,2} [a-z]+\. The after-sales team will check the delivery estimate and available collection options; no order changes have been requested\.$/i,
  /^Tracking shows a delivery exception on [a-z]+ \d{1,2}\. The after-sales team will follow up on the next attempt and the official contact-verification method; no details have been changed\.$/i,
  /^Tracking [\w-]+ shows the parcel returning to sender as of [a-z]+ \d{1,2}, but gives no location or record of arrival back at the warehouse\. The after-sales team will follow up on the return and available delivery options; no new request has been submitted\.$/i,
  /^The last recorded tracking number is [\w-]+ with [\w-]+; its last known status was a delivery exception on [a-z]+ \d{1,2}\. The after-sales team will follow up on the reported new number and delivery status\.$/i,
  /^The latest carrier update shows your parcel in transit on [a-z]+ \d{1,2} at \d\d:\d\d UTC; no local delivery update is shown\. Tracking updates can vary, and the after-sales team will follow up on this case\.$/i,
];
export function watchState(
  raw: unknown,
  ticket: string,
  anchor: string,
  reminders: number,
  caseActions = false,
) {
  const rows = watchReplies.parse(raw).sort((a, b) => a.replyTime.localeCompare(b.replyTime));
  if (rows.some((r) => r.refundId !== ticket)) throw Error("WrongTicket");
  const matches = rows.filter((r) => questionHash(r.textContent ?? "") === anchor);
  const hash = digest(JSON.stringify(rows));
  if (matches.length !== 1 || matches[0].replyRole !== 1) return { hash, pending: false };
  if (
    rows.some(
      (r) =>
        z.object({ status: z.literal("draft"), submittable: z.literal(true) }).safeParse(r.card)
          .success,
    )
  )
    return { hash, pending: false, draft: true };
  const first = matches[0];
  if (!first.replyUserId || first.replyRole == null) return { hash, pending: false };
  const after = rows.filter((m) => m !== first && m.replyTime >= first.replyTime);
  let own = 0;
  for (const m of after) {
    const body = plain(m.textContent ?? "");
    if (
      !m.replyUserId ||
      m.replyRole == null ||
      m.card ||
      m.imgList?.length ||
      m.video ||
      !body ||
      m.replyTime === first.replyTime
    )
      return { hash, pending: false };
    if (
      caseActions &&
      m.replyRole === 4 &&
      m.replyUserId !== first.replyUserId &&
      trackingAcknowledgements.some((pattern) => pattern.test(body))
    )
      continue;
    if (m.replyRole === first.replyRole && m.replyUserId === first.replyUserId) {
      if (own >= reminders || (body !== followups[own] && !(own === 1 && body === legacyReminder)))
        return { hash, pending: false };
      own++;
    } else if (
      m.replyRole === first.replyRole ||
      m.replyUserId === first.replyUserId ||
      ![2, 4].includes(m.replyRole) ||
      (!/^(?:We will urge the carrier to expedite the process|We (?:will|shall) (?:check|investigate|follow up)(?: with (?:the )?(?:warehouse|carrier|supplier))?(?: and (?:get back to you|update you))?)[.!]?$/i.test(
        body,
      ) &&
        !/(?:Please bear with us while our after-sales team reviews your case|Please wait for after-sales team confirmation|We will contact our colleagues to handle the order|We will check with the carrier[.] Once we have feedback, we will reply to you)[.]?$/i.test(
          body,
        ))
    )
      return { hash, pending: false };
  }
  return { hash, pending: own === reminders };
}
export function waitingCard(raw: unknown, ticket: string, anchor: string, now: number) {
  const rows = z
    .array(
      z.object({
        id,
        refundId: id,
        replyRole: z.number(),
        textContent: z.string().nullish(),
        replyTime: z.string(),
        card: z.unknown().nullish(),
      }),
    )
    .max(100)
    .parse(raw)
    .sort((a, b) => a.replyTime.localeCompare(b.replyTime));
  const cards = rows.filter((x) => x.card);
  if (cards.length !== 1 || cards[0].replyRole !== 4 || rows.some((x) => x.refundId !== ticket))
    return null;
  const shape = z
    .object({
      type: z.enum(["onHold", "changeAddr"]),
      status: z.literal("pending"),
      submittable: z.literal(false),
      metaInfo: z.object({ submittedAt: id, aiSourceReplyId: id }),
    })
    .safeParse(cards[0].card);
  if (!shape.success) return null;
  const c = shape.data,
    age = now - Number(c.metaInfo.submittedAt);
  const source = rows.find((x) => x.id === c.metaInfo.aiSourceReplyId);
  if (
    !source ||
    source.replyRole !== 1 ||
    !source.textContent ||
    questionHash(source.textContent) !== anchor ||
    age < 6 * 3600000 ||
    age > 72 * 3600000 ||
    rows.some((x) => x.id !== source.id && x.replyTime >= source.replyTime && x.replyRole !== 4)
  )
    return null;
  if (c.type === "changeAddr" && /phone/i.test(source.textContent)) return "phone";
  if (c.type === "onHold" && /hold (?:the )?automatic cancellation/i.test(source.textContent))
    return "hold";
  return null;
}

// Reply timestamps from Flowpallet are local to the warehouse (UTC+8).
export function watchSignal(raw: unknown, ticket: string, anchor: string) {
  const rows = watchReplies.parse(raw).sort((a, b) => a.replyTime.localeCompare(b.replyTime));
  const start = rows.filter(
    (x) => x.replyRole === 1 && questionHash(x.textContent ?? "") === anchor,
  );
  if (start.length !== 1 || rows.some((x) => x.refundId !== ticket)) return;
  const after = rows.slice(rows.indexOf(start[0]) + 1);
  const reply = after
    .filter((x) => (x.replyRole === 2 || x.replyRole === 4) && x.textContent)
    .at(-1);
  if (!reply) return;
  const useful = after
    .filter(
      (x) =>
        x.replyRole === 2 &&
        x.textContent &&
        !/^(?:thanks?|ok|noted|we will (?:check|follow up|investigate)(?: and get back to you)?)[.! ]*$/i.test(
          plain(x.textContent),
        ),
    )
    .at(-1);
  const at = useful
    ? Date.parse(
        useful.replyTime
          .replace(" ", "T")
          .replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)$/, "$1+08:00"),
      )
    : NaN;
  const body = plain(reply.textContent ?? "");
  const excerpt = body.replace(/https?:\/\/\S+|\S+@\S+|\d[\d ()+-]{5,}\d/gi, "[…]").slice(0, 480);
  const decision = /returned to sender.{0,150}(?:transit|later)|conflicting|contradict/i.test(body)
    ? "Comparer les scans contradictoires avant de répondre."
    : reply.replyRole === 2 &&
        /please (?:confirm|choose|select|verify|pay|approve|provide)|additional (?:fee|cost)|can you confirm/i.test(
          body,
        )
      ? "Répondre à la demande du fournisseur après vérification."
      : undefined;
  return {
    excerpt,
    human: reply.replyRole === 2,
    at: Number.isFinite(at) ? at : undefined,
    decision,
  };
}
