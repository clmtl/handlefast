// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { Id } from "./_generated/dataModel";
import { flowReview } from "./lib/flowLogistics";
import { parseProvider, readFlow, verifiedFlow } from "./lib/flowReader";

const domain = "example.myshopify.com";
const input = {
  shopId: "example" as Id<"shops">,
  domain,
  gid: "gid://shopify/Order/456",
  name: "M&C10",
};
const order = {
  storeId: "123",
  thirdOrderId: "456",
  thirdOrderNo: "M&C10",
  orderId: "1887116721601572866",
  processStatus: "Shipped",
};
const config = JSON.stringify({
  accounts: {
    personal: { apiKey: "a", apiSecret: "first" },
    company: { apiKey: "b", apiSecret: "second" },
  },
  shops: { example: { scope: "company", domain, storeId: "123" } },
});
const respond = (data: unknown) => Response.json({ success: true, code: "200", data });
const page = (list: unknown[]) => respond({ pageNum: 1, totalPage: 1, list });
test("preserves exact 19-digit provider IDs", () => {
  expect(parseProvider('{"id":1887116721601572866}')).toEqual({ id: order.orderId });
});
test("only signed reads, exact order, isolate staff messages and tracking numbers", async () => {
  const fetcher = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(options?.headers);
    expect(u.origin).toBe("https://app.flowpallet.com");
    expect(options?.method).toBe("GET");
    expect(options?.redirect).toBe("error");
    expect(h.get("X-API-KEY")).toBe("b");
    expect(h.get("X-SIGN")).toBe(
      createHash("md5")
        .update(`b${h.get("X-TIMESTAMP")}second`)
        .digest("hex"),
    );
    if (u.pathname.endsWith("/order/list")) {
      expect(u.searchParams.get("thirdOrderId")).toBe("M&C10");
      expect(u.searchParams.get("storeUrl")).toBe(domain);
      return page([{ ...order, thirdOrderNo: "M&C101" }, order]);
    }
    expect(u.pathname).toContain(order.orderId);
    if (u.pathname.endsWith("/tracking"))
      return respond({
        orderId: order.orderId,
        items: [
          {
            originTrackingNo: "original",
            trackingNo: "lastmile",
            status: "InTransit",
            lastEventTime: "2025-01-03",
            cached: true,
          },
        ],
      });
    if (u.pathname.endsWith("/refund"))
      return respond({
        id: "12",
        storeId: 123,
        orderId: order.orderId,
        refundStatus: "In process",
        replyList: [
          { refundId: "12", textContent: "private text" },
          { refundId: "13", textContent: "wrong thread" },
        ],
      });
    throw Error("Unexpected route");
  });
  const result = await readFlow(config, input, fetcher);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(result?.parcels[0]).toMatchObject({
    number: "original",
    localNumber: "lastmile",
    lastScan: null,
    degraded: true,
  });
  expect(result?.ticket?.messages).toEqual([{ date: "", text: "private text" }]);
  if (!result) throw Error("missing");
  expect(JSON.stringify(flowReview(result))).not.toMatch(/private|lastmile|original|wrong thread/);
});
test.each([
  [],
  [order, order],
  [{ ...order, storeId: "888" }],
  [{ ...order, thirdOrderId: "123" }],
  [{ ...order, thirdOrderNo: "M&C101" }],
])("reject mismatches and duplicate rows %#", async (...rows) => {
  const fetcher = vi.fn(async () => page(rows));
  expect(await readFlow(config, input, fetcher)).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("never probes a second account on a domain mismatch", async () => {
  const fetcher = vi.fn(async () => page([order]));
  expect(await readFlow(config, { ...input, domain: "foreign.myshopify.com" }, fetcher)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});
test("provider failures are not an empty case history or successful tracking", async () => {
  const result = await readFlow(config, input, async (u) =>
    String(u).endsWith("refund")
      ? new Response(null, { status: 429 })
      : String(u).endsWith("tracking")
        ? respond({ orderId: "88", items: [] })
        : page([order]),
  );
  expect(result).toMatchObject({ ticketUnavailable: true, trackingUnavailable: true, parcels: [] });
});

import { caseText, reminderText } from "./lib/incidentModel";
import { reminderDue } from "./lib/savIncidents";

test("48 business hours exclude weekends and configured holidays", () => {
  expect(
    reminderDue(Date.parse("2026-12-18T16:30:00Z"), {
      timezone: "Europe/Madrid",
      holidays: ["2026-12-21"],
    }),
  ).toBe(Date.parse("2026-12-23T16:30:00Z"));
});
test("only mode other, fixed texts, verified order and no reminder on a changed thread", async () => {
  const writes: unknown[] = [];
  const thread: { refundId: string; textContent: string }[] = [];
  const transport: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (options?.method === "POST") {
      const payload = JSON.parse(String(options.body));
      writes.push(payload);
      if (path.endsWith("/refund")) {
        thread.push({ refundId: "1234", textContent: payload.initialMessage.textContent });
        return respond("1234");
      }
      if (path.endsWith("/refund/1234/reply")) {
        thread.push({ refundId: "1234", textContent: payload.textContent });
        return respond(true);
      }
      throw Error("Unexpected POST");
    }
    if (path.endsWith("/order/list")) return page([order]);
    if (path.endsWith("/tracking"))
      return respond({
        orderId: order.orderId,
        items: [
          {
            originTrackingNo: "TEST",
            status: "InTransit",
            lastEventTimeUtc: "2025-01-03T00:00:00Z",
            cached: true,
            cachedAt: new Date().toISOString(),
          },
        ],
      });
    if (path.endsWith(`/order/${order.orderId}`))
      return respond({
        ...order,
        payStatus: "Paid",
        processingRefundId: thread.length ? "1234" : null,
      });
    if (path.endsWith("/refund/1234/reply/list")) return respond(thread);
    if (path.endsWith("/refund"))
      return respond(
        thread.length
          ? { id: "1234", orderId: order.orderId, storeId: "123", refundStatus: "Pending" }
          : null,
      );
    throw Error("Unexpected GET");
  };
  const initial = await verifiedFlow(config, input, transport);
  expect(initial?.data.parcels[0].degraded).toBe(false);
  expect(await initial?.bound.perform({ type: "open", reason: 3 })).toBe("1234");
  const active = await verifiedFlow(config, input, transport);
  if (!active) throw Error("Missing");
  await expect(active.bound.perform({ type: "open", reason: 3 })).rejects.toThrow();
  const op = { type: "remind", ticketId: "1234", reason: 3 } as const;
  await expect(active.bound.perform({ ...op, ticketId: "12" })).rejects.toThrow();
  thread.push({ refundId: "1234", textContent: "On the way." });
  await expect(active.bound.perform(op)).rejects.toThrow();
  thread.pop();
  expect(await active.bound.perform(op)).toBe("1234");
  expect(await active.bound.hasOnlyInitial(3, true)).toBe(true);
  await expect(active.bound.perform(op)).rejects.toThrow();
  expect(writes).toEqual([
    {
      orderId: order.orderId,
      applyReason: 3,
      refundMode: 2,
      initialMessage: { textContent: caseText(3) },
    },
    { textContent: reminderText },
  ]);
});
test.each([
  false,
  true,
])("undated cache requires independent confirmation and never bypasses a warning (%s)", async (warning) => {
  const result = await readFlow(config, input, async (u) =>
    String(u).endsWith("refund")
      ? respond(null)
      : String(u).endsWith("tracking")
        ? respond({
            orderId: order.orderId,
            items: [
              {
                originTrackingNo: "TEST",
                status: "InTransit",
                lastEventTimeUtc: "2025-01-03T00:00:00Z",
                cached: true,
                cachedAt: "2026-12-17 18:25:00",
                warning: warning ? "Degraded" : null,
              },
            ],
          })
        : page([order]),
  );
  expect(result?.parcels[0]).toMatchObject({ confirmLocally: true, degraded: warning });
  if (!result) throw Error("No tracking");
  expect(flowReview(result).parcels[0].degraded).toBe(true);
});
