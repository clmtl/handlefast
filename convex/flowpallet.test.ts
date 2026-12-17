// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { Id } from "./_generated/dataModel";
import { flowReview } from "./lib/flowLogistics";
import { parseProvider, readFlow } from "./lib/flowReader";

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
