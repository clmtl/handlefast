"use node";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { FlowInput, FlowResult } from "./flowLogistics";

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

type Route = "order/list" | `order/${string}/tracking` | `order/${string}/refund`;
export async function readFlow(
  raw: string,
  input: FlowInput,
  transport: typeof fetch = fetch,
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
  async function get(route: Route, params?: Record<string, string>) {
    const url = new URL(`https://app.flowpallet.com/open-api/v1/${route}`);
    if (params) url.search = new URLSearchParams(params).toString();
    const stamp = String(Date.now());
    const sign = createHash("md5")
      .update(apiKey + stamp + apiSecret)
      .digest("hex");
    const res = await transport(url.href, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "X-API-KEY": apiKey, "X-TIMESTAMP": stamp, "X-SIGN": sign },
    });
    if (!res.ok) throw Error("ReadUnavailable");
    return envelope.parse(parseProvider(await res.text())).data;
  }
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
        degraded: !!(item.cached || item.warning || !lastScan || !item.status),
      };
    });
  }
  async function activeTicket() {
    const t = ticket.parse(await get(`order/${orderId}/refund`));
    if (!t) return null;
    if (t.orderId !== orderId || t.storeId !== shop.storeId) throw Error("TicketMismatch");
    const messages = (t.replyList ?? [])
      .filter((r) => r.refundId === t.id && r.textContent?.trim())
      .map((r) => ({ date: r.replyTime, text: r.textContent?.trim().slice(0, 1000) ?? "" }))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-3);
    return { status: t.refundStatus, unread: !!t.unReadReply, messages };
  }
  const [parcels, caseData] = await Promise.allSettled([packages(), activeTicket()]);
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
