"use node";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { FlowInput, FlowResult } from "./flowLogistics";
import { caseText, type IncidentReason, reminderText } from "./incidentModel";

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
  | `order/${string}`
  | "order/list"
  | `order/${string}/tracking`
  | `order/${string}/refund`;
type Operation =
  | { type: "open"; reason: IncidentReason }
  | { type: "remind"; ticketId: string; reason: IncidentReason };
type BoundCase = {
  orderId: string;
  activeId: string | null;
  matchesDetail: () => Promise<boolean>;
  hasOnlyInitial: (reason: IncidentReason, reminded?: boolean) => Promise<boolean>;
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
  async function request(
    route: Route | "refund" | `refund/${string}/reply` | `refund/${string}/reply/list`,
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
  }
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
    const hasOnlyInitial = async (reason: IncidentReason, reminded = false) => {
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
      const expected = new Set([caseText(reason), ...(reminded ? [reminderText] : [])]);
      return (
        replies.every(
          (r) =>
            r.refundId === activeId &&
            !r.card &&
            !r.video &&
            !r.imgList?.length &&
            expected.delete(r.textContent?.trim() ?? ""),
        ) && expected.size === 0
      );
    };
    const matchesDetail = async () => {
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
        .parse(await get(`order/${orderId}`));
      return (
        detail.storeId === shop.storeId &&
        detail.orderId === orderId &&
        detail.thirdOrderNo === input.name &&
        `gid://shopify/Order/${detail.thirdOrderId}` === input.gid &&
        detail.processStatus === stage &&
        ["Processing", "Shipped"].includes(stage) &&
        detail.payStatus.toLowerCase() === "paid" &&
        (detail.processingRefundId && detail.processingRefundId !== "0"
          ? detail.processingRefundId
          : null) === activeId
      );
    };
    capture({
      matchesDetail,
      orderId,
      activeId,
      hasOnlyInitial,
      perform: async (op) => {
        if (!(await matchesDetail())) throw Error("OrderChanged");
        if (op.type === "open" && !activeId) {
          const data = await request(
            "refund",
            undefined,
            JSON.stringify({
              orderId,
              applyReason: op.reason,
              refundMode: 2,
              initialMessage: { textContent: caseText(op.reason) },
            }),
          );
          return id.parse(data);
        }
        if (op.type === "remind" && activeId === op.ticketId && (await hasOnlyInitial(op.reason))) {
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
