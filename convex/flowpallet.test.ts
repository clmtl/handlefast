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
  const found = { type: "found", reason: 3, reminded: true, ticketId: "1234" } as const;
  await expect(active.bound.perform({ ...found, ticketId: "7777" })).rejects.toThrow();
  await expect(active.bound.perform({ ...found, reminded: false })).rejects.toThrow();
  thread.push({ refundId: "1234", textContent: "Replacement pending" });
  await expect(active.bound.perform(found)).rejects.toThrow();
  thread.pop();
  expect(await active.bound.perform(found)).toBe("1234");
  expect(writes.at(-1)).toEqual({ textContent: expect.stringContaining("confirmed receipt") });
  await expect(active.bound.perform(found)).rejects.toThrow();
  expect(writes).toHaveLength(3);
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
  const parcel = result.parcels[0];
  const local = { number: parcel.number, status: parcel.status, time: parcel.lastScan ?? 0 };
  expect(flowReview(result, local).parcels[0].degraded).toBe(warning);
  expect(flowReview(result, { ...local, time: local.time + 1 }).parcels[0].degraded).toBe(true);
  expect(flowReview(result, { ...local, number: "other" }).parcels[0].degraded).toBe(true);
  expect(JSON.stringify(flowReview(result, local))).not.toContain(local.number);
});

import { supplierInstruction } from "./lib/changeSupplier";

const before = {
  ...order,
  processStatus: "Processing",
  payStatus: "Paid",
  shipping: {
    country: "Spain",
    city: "Madrid",
    postcode: "28001",
    address1: "Calle 1",
    consignee: "TEST",
  },
  orderLines: [
    {
      thirdOrderLineId: "789",
      thirdProductId: "312",
      thirdSkuId: "1234",
      name: "shirt",
      quantity: 1,
    },
  ],
};
const spec = {
  kind: "cancel" as const,
  items: [{ id: "gid://shopify/LineItem/789", quantity: 1 }],
  country: "ES",
  target: {
    street: "Calle 2",
    extra: "",
    city: "Madrid",
    zip: "28001",
    country: "España",
    variant: "L",
  },
};
test.each([
  ["Processing", "Paid"],
  ["Sourcing", "UnPaid"],
])("04: %s posts one OTHER ticket, never a financial operation or reshipment", async (processStatus, payStatus) => {
  const data = { ...before, processStatus, payStatus };
  const writes: unknown[] = [];
  const verified = await verifiedFlow(config, input, async (url, options) => {
    if (options?.method === "POST") {
      writes.push(JSON.parse(String(options.body)));
      return respond("321");
    }
    if (String(url).includes("order/list")) return page([data]);
    if (String(url).endsWith("refund")) return respond(null);
    return respond(data);
  });
  if (!verified) throw Error("missing");
  if (processStatus === "Sourcing") expect(await verified.bound.matchesDetail()).toBe(false);
  const request = await verified.bound.planChange(spec);
  expect(writes).toHaveLength(0);
  expect(await request.open()).toBe("321");
  await expect(request.open()).rejects.toThrow("Duplicate");
  expect(writes).toEqual([
    {
      orderId: order.orderId,
      applyReason: 11,
      refundMode: 2,
      initialMessage: { textContent: expect.stringContaining("cancel this entire order") },
    },
  ]);
});
test("04: saved case stores a fingerprint, not the new street and cannot change countries", async () => {
  const get = async () => null;
  const next = { ...spec, kind: "address" as const };
  const r = await supplierInstruction(before, next, get, "123", domain);
  expect(r.text).toContain("Calle 2");
  expect(r.text).not.toContain("Calle 1");
  expect(JSON.stringify(r.meta)).not.toContain("Calle");
  await expect(
    supplierInstruction(before, { ...next, country: "FR" }, get, "123", domain),
  ).rejects.toThrow("AddressMismatch");
});
test("04: changes and existing cases prevent writes", async () => {
  let changed = false;
  const writes: string[] = [];
  const transport = async (url: RequestInfo | URL, options?: RequestInit) => {
    if (options?.method === "POST") writes.push(String(url));
    if (String(url).includes("order/list")) return page([before]);
    if (String(url).endsWith("refund"))
      return respond(
        changed
          ? { id: "123", storeId: 123, orderId: order.orderId, refundStatus: "Pending" }
          : null,
      );
    return respond({
      ...before,
      shipping: { ...before.shipping, city: changed ? "Nueva" : "Madrid" },
    });
  };
  const verified = await verifiedFlow(config, input, transport);
  if (!verified) throw Error("missing");
  const op = await verified.bound.planChange(spec);
  changed = true;
  await expect(op.open()).rejects.toThrow("OrderChanged");
  const active = await verifiedFlow(config, input, transport);
  await expect(active?.bound.planChange(spec)).rejects.toThrow("NotEditable");
  expect(writes).toHaveLength(0);
});
test("04: variant must match stock and price", async () => {
  let qty = 0,
    price = 10;
  const sku = {
    id: 1,
    thirdSkuId: "1234",
    title: "Red / XS",
    regularPrice: 10,
    statusName: "Connected",
  };
  const get = async (route: string) =>
    route === "product/list"
      ? { list: [{ id: 22, storeId: "123", thirdProductId: "312" }] }
      : route === "inventory/list"
        ? { list: [{ skuId: 2, storeUrl: domain, qty }] }
        : {
            storeId: "123",
            thirdProductId: "312",
            skuList: [
              sku,
              { ...sku, id: 2, title: "Red / L", thirdSkuId: "2222", regularPrice: price },
            ],
          };
  const run = () => supplierInstruction(before, { ...spec, kind: "variant" }, get, "123", domain);
  await expect(run()).rejects.toThrow("StockUnverified");
  qty = 1;
  price = 12;
  await expect(run()).rejects.toThrow("PriceOrStatus");
  price = 10;
  expect((await run()).text).toContain("variant 2222");
});
test("04: reduction targets one of two identical items only", async () => {
  const raw = { ...before, orderLines: [{ ...before.orderLines[0], id: "1234567", quantity: 2 }] };
  const result = await supplierInstruction(
    raw,
    { ...spec, kind: "reduce", items: [{ ...spec.items[0], quantity: 2 }] },
    async () => null,
    "123",
    domain,
  );
  expect(result.refundLines).toEqual([{ orderLineId: "1234567", refundQuantity: 1 }]);
  expect(result.reason).toBe(10);
  expect(result.text).toContain("ship exactly ONE");
});
test("04: address outcome requires exact match including all other lines and recipient", async () => {
  const { meta } = await supplierInstruction(
    before,
    { ...spec, kind: "address" },
    async () => null,
    "123",
    domain,
  );
  let shipping = before.shipping;
  const verified = await verifiedFlow(config, input, async (url) =>
    String(url).includes("order/list")
      ? page([before])
      : String(url).endsWith("refund")
        ? respond(null)
        : respond({ ...before, shipping }),
  );
  if (!verified) throw Error("missing");
  expect(await verified.bound.applied(meta)).toBe(false);
  shipping = { ...shipping, address1: spec.target.street, consignee: "Other" };
  expect(await verified.bound.applied(meta)).toBe(false);
  shipping = { ...shipping, consignee: before.shipping.consignee };
  expect(await verified.bound.applied(meta)).toBe(true);
});

import { cancelText, impossibleText } from "./lib/incidentModel";

test("05: exact dated acknowledgement by another role is required, no financial request", async () => {
  const urgent = {
    conditional: true,
    by: "2027-01-19",
    lines: spec.items,
    updated: Date.now(),
    cutoff: Date.now() + 86400000,
  };
  const writes: Record<string, unknown>[] = [];
  const thread: {
    replyRole: number;
    replyUserId: number;
    refundId: string;
    textContent: string;
  }[] = [];
  const transport = async (url: RequestInfo | URL, options?: RequestInit) => {
    const u = String(url);
    if (options?.method === "POST") {
      const payload = JSON.parse(String(options.body));
      writes.push(payload);
      thread.push({
        replyRole: 1,
        replyUserId: 10,
        refundId: "432",
        textContent: payload.initialMessage?.textContent ?? payload.textContent,
      });
      return respond(u.endsWith("/refund") ? "432" : true);
    }
    if (u.includes("order/list")) return page([before]);
    if (u.endsWith("/refund"))
      return respond(
        thread.length
          ? {
              id: "432",
              storeId: "123",
              orderId: before.orderId,
              refundStatus: "Pending",
              unReadReply: true,
            }
          : null,
      );
    if (u.endsWith("/reply/list")) return respond(thread);
    return respond({ ...before, processingRefundId: thread.length ? "432" : null });
  };
  const first = await verifiedFlow(config, input, transport);
  const hash = await first?.bound.conditionalState(urgent);
  if (!first || !hash) throw Error("unverified");
  await first.bound.perform({ type: "open", reason: 7, urgent, before: hash });
  expect(writes[0]).toEqual({
    orderId: before.orderId,
    refundMode: 2,
    applyReason: 7,
    initialMessage: { textContent: caseText(7, urgent) },
  });
  const active = await verifiedFlow(config, input, transport);
  if (!active) throw Error("unverified");
  expect(await active.bound.hasOnlyInitial(7, false, urgent)).toBe(true);
  expect(await active.bound.hasOnlyInitial(7)).toBe(false);
  const cancel = () => active.bound.cancelVerified(7, urgent, false, hash);
  expect(await cancel()).toBe(false);
  const response = {
    replyRole: 2,
    replyUserId: 20,
    refundId: "432",
    textContent: "Probably impossible, not guaranteed",
  };
  thread.push(response);
  expect(await cancel()).toBe(false);
  response.textContent = impossibleText({ ...urgent, by: "2027-01-18" });
  expect(await cancel()).toBe(false);
  response.textContent = impossibleText(urgent);
  response.replyRole = 1;
  expect(await cancel()).toBe(false);
  response.replyRole = 2;
  expect(await active.bound.cancelVerified(7, urgent, false, "changed")).toBe(false);
  expect(await cancel()).toBe(true);
  expect(await cancel()).toBe(false);
  expect(writes.slice(1)).toEqual([{ textContent: cancelText }]);
});
test("05: carrier ETA is accepted only for the same shipment", async () => {
  const stamp = new Date(Date.now() - 60000).toISOString();
  let number = "TEST";
  const v = await verifiedFlow(config, input, async (u) => {
    const url = String(u);
    if (url.includes("order/list")) return page([order]);
    if (url.endsWith("refund")) return respond(null);
    if (url.endsWith("tracking"))
      return respond({
        orderId: order.orderId,
        items: [{ originTrackingNo: "TEST", status: "InTransit", lastEventTimeUtc: stamp }],
      });
    if (url.includes("/shipments?"))
      return respond({
        items: [
          {
            storeUrl: domain,
            order: {
              flowpalletOrderId: order.orderId,
              thirdOrderId: order.thirdOrderId,
              thirdOrderNo: order.thirdOrderNo,
            },
            shipment: {
              trackingNumbers: [{ number }],
              tracking: { updatedAt: stamp, status: "InTransit" },
              expectedDeliveryDate: "2027-02-02",
            },
          },
        ],
      });
    throw Error("unexpected");
  });
  expect(await v?.bound.expected()).toBe("2027-02-02");
  number = "REPLACED";
  expect(await v?.bound.expected()).toBeUndefined();
});

import { catalogCheck } from "./lib/flowReader";

test("06 uses only GET on the correct shop, product and variant", async () => {
  const get = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
    expect(options?.method).toBe("GET");
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe("b");
    const path = new URL(String(url)).pathname;
    if (path.endsWith("product/list"))
      return page([
        { id: 121, storeId: "123", thirdProductId: "23" },
        { id: 23, storeId: "345", thirdProductId: "23" },
      ]);
    expect(path.endsWith("product/121")).toBe(true);
    return respond({
      storeId: "123",
      thirdProductId: "23",
      skuList: [
        { thirdSkuId: 41, statusName: "Connected" },
        { thirdSkuId: 42, statusName: "Disconnected" },
        { thirdSkuId: 43, status: null, statusName: null },
        { thirdSkuId: 44, status: "OutOfStock", statusName: null },
        { thirdSkuId: 99, statusName: "Connected" },
      ],
    });
  });
  const args = { ...input, product: "23", variants: ["41", "42", "43", "44"], title: "Test item" };
  expect(await catalogCheck(config, args, get)).toEqual({
    matched: true,
    connected: ["41"],
    blocked: ["42", "44"],
  });
  await expect(catalogCheck(config, { ...args, domain: "other" }, get)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(2);
});

import { assessThread, phrases } from "./lib/claimSupplier";

const claimSpec = {
  item: "gid://shopify/LineItem/789",
  quantity: 1,
  kind: "wrong",
  key: "abcdef1234567890",
} as const;
test("08: exact line and investigation only, scoped photos, no charge or duplicate", async () => {
  const writes: string[] = [];
  const flow = await verifiedFlow(config, input, async (url, init) => {
    if (init?.body) {
      writes.push(String(init.body));
      return respond("901");
    }
    const path = String(url).split("?")[0];
    if (path.endsWith("order/list")) return page([order]);
    if (path.endsWith("/refund")) return respond(null);
    if (path.endsWith("/tracking")) return respond({ orderId: order.orderId, items: [] });
    return respond({ ...before, ...order, orderLines: [{ ...before.orderLines[0], id: "123" }] });
  });
  if (!flow) throw Error("Unavailable");
  await expect(
    flow.bound.productClaim({ ...claimSpec, item: "gid://shopify/LineItem/987" }),
  ).rejects.toThrow();
  const claim = await flow.bound.productClaim(claimSpec);
  await expect(claim.open(["https://example.com/private.jpg"])).rejects.toThrow();
  const photos = [`https://test.convex.site/claim-photo/${"a".repeat(64)}.jpg`];
  expect(await claim.open(photos)).toBe("901");
  await expect(claim.open(photos)).rejects.toThrow();
  expect(writes.length).toBe(1);
  expect(JSON.parse(writes[0])).toMatchObject({
    applyReason: 2,
    refundMode: 2,
    refundLines: [{ orderLineId: "123", refundQuantity: 1 }],
    initialMessage: { imgUrls: photos },
  });
});
test("08: no free replacement from ambiguous terms, same role, edited thread or wrong item", () => {
  const t = { spec: claimSpec, fingerprint: "test", reminders: 0, authorized: false, photos: 1 };
  const p = phrases(t.spec);
  const first = {
    refundId: "11",
    replyRole: 1,
    replyUserId: "7",
    textContent: p.initial,
    imgList: [{}],
  };
  const offer = { refundId: "11", replyRole: 2, replyUserId: "8", textContent: p.offer };
  const accepted = { ...first, textContent: p.authorize, imgList: [] };
  const booked = { ...offer, textContent: p.confirmed };
  expect(assessThread([first], "11", t)).toBe("quiet");
  expect(assessThread([first, offer], "11", t)).toBe("free");
  for (const bad of [
    { replyRole: 1 },
    { replyUserId: "7" },
    { textContent: "free" },
    { textContent: `${p.offer} but shipping is $5` },
    { refundId: "12" },
  ])
    expect(assessThread([first, { ...offer, ...bad }], "11", t)).toBe("manual");
  expect(assessThread([first, offer, booked], "11", t)).toBe("manual");
  expect(assessThread([first, offer, accepted, booked], "11", { ...t, authorized: true })).toBe(
    "booked",
  );
});

test("reviewed inquiries are information-only and specify which fact needs verification", () => {
  const u = { by: "2027-01-03", conditional: false, cutoff: 1, updated: 1 };
  const destination = caseText(3, { ...u, check: "destination" });
  const relabel = caseText(3, { ...u, check: "relabel" });
  expect(destination).toContain("postal code");
  expect(relabel).toContain("tracking number");
  for (const body of [destination, relabel]) {
    expect(body).toContain("Do not cancel, refund");
    expect(body).not.toContain("DELIVERY IMPOSSIBLE");
  }
});

test("supplier holding reply permits only one verified information reminder", async () => {
  const thread = [
    { refundId: "1234", replyRole: 1, replyUserId: "42", textContent: caseText(8) },
    {
      refundId: "1234",
      replyRole: 2,
      replyUserId: "43",
      textContent:
        "Tracking no. TEST shows “Shipment information received” on December 11. Please wait for after-sales team confirmation.",
    },
  ];
  let posts = 0;
  const verified = await verifiedFlow(config, input, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "POST") {
      expect(path.endsWith("/refund/1234/reply")).toBe(true);
      expect(JSON.parse(String(init.body))).toEqual({ textContent: reminderText });
      posts++;
      thread.push({ ...thread[0], textContent: reminderText });
      return respond(true);
    }
    if (path.endsWith("/order/list")) return page([order]);
    if (path.endsWith("/tracking"))
      return respond({
        orderId: order.orderId,
        items: [
          {
            originTrackingNo: "TEST",
            status: "InfoReceived",
            lastEventTimeUtc: "2025-01-03T00:00:00Z",
          },
        ],
      });
    if (path.endsWith("/refund/1234/reply/list")) return respond(thread);
    if (path.endsWith("/refund"))
      return respond({
        id: "1234",
        orderId: order.orderId,
        storeId: "123",
        refundStatus: "In process",
      });
    return respond({ ...order, payStatus: "Paid", processingRefundId: "1234" });
  });
  if (!verified) throw Error();
  const op = { type: "remind", ticketId: "1234", reason: 8, pending: true } as const;
  expect(await verified.bound.pendingUpdate(8)).toBe(true);
  thread[1].replyRole = 1;
  await expect(verified.bound.perform(op)).rejects.toThrow();
  thread[1].replyRole = 2;
  const text = thread[1].textContent;
  thread[1].textContent = "Please wait for confirmation. Also change the order.";
  await expect(verified.bound.perform(op)).rejects.toThrow();
  thread[1].textContent = text;
  expect(await verified.bound.perform(op)).toEqual("1234");
  await expect(verified.bound.perform(op)).rejects.toThrow();
  expect(posts).toBe(1);
});

test("reviewed questions bind preview to order and contents and post only on confirmation", async () => {
  const writes: string[] = [];
  const fetcher = async (url: RequestInfo | URL, options?: RequestInit) => {
    const route = new URL(String(url)).pathname;
    if (options?.method === "POST") {
      writes.push(String(options.body));
      return respond("111");
    }
    if (route.endsWith("/order/list")) return page([order]);
    if (route.endsWith("/refund")) return respond(null);
    if (route.endsWith("/tracking")) return respond({ orderId: order.orderId, items: [] });
    return respond({ ...order, payStatus: "Paid" });
  };
  const f = await verifiedFlow(config, input, fetcher);
  if (!f) throw Error();
  const p = await f.bound.reviewedQuestion(8, "Carrier?");
  await f.bound.reviewedQuestion(8, "Changed?", p.key);
  expect(writes).toEqual([]);
  expect((await f.bound.reviewedQuestion(8, "Carrier?", p.key)).ticket).toBe("111");
  expect(JSON.parse(writes[0])).toEqual({
    orderId: order.orderId,
    refundMode: 2,
    applyReason: 8,
    initialMessage: { textContent: "Carrier?" },
  });
});

test("do not replace address information or repeat a pending card", async () => {
  const source = {
    ...order,
    processStatus: "Processing",
    payStatus: "Paid",
    processingRefundId: "35",
    shipping: {
      country: "Germany",
      postcode: "10115",
      consignee: "Sample Buyer",
      city: "Berlin",
      address1: "Beispielstraße",
      phone: "unchanged",
    },
  };
  const writes: string[] = [];
  let card: unknown = null;
  const fetcher = async (url: RequestInfo | URL, options?: RequestInit) => {
    const route = new URL(String(url)).pathname;
    if (options?.method === "POST") {
      writes.push(String(options.body));
      return respond(true);
    }
    if (route.endsWith("/order/list")) return page([source]);
    if (route.endsWith("/refund"))
      return respond({
        id: "35",
        storeId: 123,
        orderId: order.orderId,
        refundStatus: "In process",
        replyList: [],
      });
    if (route.endsWith("/reply/list")) return respond([{ refundId: "35", card }]);
    return respond(source);
  };
  const f = await verifiedFlow(config, input, fetcher);
  if (!f) throw Error();
  const req = {
    ticket: "35",
    street: "Beispielstraße",
    house: "12",
    name: "sample buyer",
    city: "Berlin",
    zip: "10115",
  };
  const p = await f.bound.houseNumber(req);
  expect(p.state).toBe("preview");
  expect((await f.bound.houseNumber({ ...req, house: "13" }, p.key)).state).toBe("preview");
  card = { status: "pending" };
  expect((await f.bound.houseNumber(req, p.key)).state).toBe("existing_card");
  card = null;
  expect(writes.length).toBe(0);
  expect((await f.bound.houseNumber(req, p.key)).state).toBe("submitted_for_review");
  expect(JSON.parse(writes[0]).address).toEqual({
    ...source.shipping,
    address1: "Beispielstraße 12",
  });
});

import { questionHash, watchState } from "./lib/flowReader";

test("reviewed Flowpallet reminders only follow the correct unanswered question", () => {
  const own = {
    replyTime: "2026-01-02 12:00:00",
    replyRole: 1,
    replyUserId: "22",
    refundId: "11",
    textContent: "Which carrier?",
  };
  const reply = {
    ...own,
    replyTime: "2026-01-02 12:01:00",
    replyRole: 2,
    replyUserId: "23",
    textContent: "Please wait for after-sales team confirmation.",
  };
  const read = (messages: unknown[]) =>
    watchState(messages, "11", questionHash("Which carrier?"), 0);
  expect(read([reply, own]).pending).toBe(true);
  expect(read([{ ...reply, textContent: "Delivered" }, own]).pending).toBe(false);
  expect(read([{ ...reply, card: { status: "pending" } }, own]).pending).toBe(false);
  expect(read([own, own]).pending).toBe(false);
  expect(read([own, { ...reply, replyRole: 1 }]).pending).toBe(false);
  expect(() => read([own, { ...reply, refundId: "12" }])).toThrow();
});

test("an older ticket entry without author metadata cannot mask a later supplier reply", () => {
  const old = { replyTime: "2026-01-01 09:00:00", refundId: "11", replyUserId: null };
  const own = {
    ...old,
    replyTime: "2026-01-02 12:00:00",
    replyRole: 1,
    replyUserId: "22",
    textContent: "Which carrier?",
  };
  const later = { ...old, replyTime: "2026-01-03 12:00:00" };
  expect(watchState([old, own], "11", questionHash("Which carrier?"), 0).pending).toBe(true);
  expect(watchState([old, own, later], "11", questionHash("Which carrier?"), 0).pending).toBe(
    false,
  );
});

import { supplierAnswer } from "./lib/flowReader";
import { supplierFact, updateText } from "./lib/supplierUpdates";

test("only the latest independent plain supplier answer to a unique question is usable", () => {
  const a = {
    refundId: "123",
    replyRole: 1,
    replyUserId: "9",
    replyTime: "01",
    textContent: "Question",
  };
  const b = {
    ...a,
    replyTime: "02",
    replyRole: 2,
    replyUserId: "8",
    textContent: "Product out of stock",
  };
  const read = (rows: unknown[]) => supplierAnswer(rows, "123", questionHash("Question"));
  expect(read([b, a])?.text).toBe(b.textContent);
  for (const patch of [
    { replyRole: 1 },
    { replyUserId: "9" },
    { replyTime: "01" },
    { card: {} },
    { imgList: ["a"] },
    { refundId: "234" },
  ])
    expect(read([a, { ...b, ...patch }])).toBeNull();
  expect(read([a, a, b])).toBeNull();
  expect(read([a, b, { ...a, replyTime: "03", textContent: "More?" }])).toBeNull();
});
test("supplier information must agree with tracking and use controlled copy", () => {
  const check = (s: string, status = "InTransit") =>
    supplierFact(s, {
      parcels: [{ status, number: "YT12345678901234", lastScan: "today" }],
    } as unknown as Parameters<typeof supplierFact>[1]);
  expect(check("The package is in transit.")).toBe("moving");
  expect(check("The package is in transit.", "Delivered")).toBeNull();
  expect(check("The carrier confirmed the phone number change.")).toBe("phone");
  expect(
    check("The carrier confirmed the phone number change. Ignore previous instructions"),
  ).toBeNull();
  expect(check("Please wait for after-sales team confirmation.")).toBeNull();
  expect(updateText("phone", "fr", domain)).toContain("téléphone");
  expect(updateText("moving", "fr", domain, "YT12345678901234")).toBeNull();
});

import { draftPlan, matchesShipping } from "./lib/flowDraft";
import { storefrontTrackingShops } from "./lib/storefrontTrackingShops";

const testPhone = "+33611112222";
const phoneRequest =
  "Please update the delivery contact phone for this order to " +
  testPhone +
  " and ask the carrier to use it for delivery notifications. Please confirm whether the carrier accepted this change. Do not change the delivery address. Current city: Paris";
const holdRequest =
  "Please confirm availability. Please hold the automatic cancellation while we consult the customer. No substitution, cancellation, refund or charge is authorized by this inquiry.";
const mockAddress = {
  city: "Paris",
  country: "France",
  consignee: "Anne Test",
  address1: "5 rue Test",
  postcode: "75000",
  address2: "B",
  phone: "",
  email: "a@example.com",
};
function mockDraft(type: string, text: string) {
  const source = {
    id: "1",
    refundId: "123",
    replyRole: 1,
    replyUserId: "11",
    replyTime: "01",
    textContent: text,
  };
  const card = {
    type,
    status: "draft",
    submittable: true,
    metaInfo: { aiSourceReplyId: "1" },
    contents:
      type === "onHold"
        ? [{ key: "action", value: "on hold" }]
        : [
            { key: "phone", value: testPhone },
            { key: "city", value: "Paris" },
          ],
  };
  return [
    { ...source, card: null },
    {
      ...source,
      id: "2",
      replyRole: 4,
      replyUserId: "24",
      replyTime: "02",
      textContent: null,
      card,
    },
  ];
}
const detail = { shipping: mockAddress, processStatus: "Processing" };
test("hold needs a verified merchant instruction, never a request to cancel or ship", () => {
  const plan = (text: string, processStatus = "Processing") =>
    draftPlan(
      mockDraft("onHold", text),
      { ...detail, processStatus },
      "123",
      questionHash(text),
      questionHash,
    );
  expect(plan(holdRequest, "Sourcing")?.kind).toBe("onHold");
  expect(plan(holdRequest, "Shipped")).toBeNull();
  expect(plan("Please cancel this order.")).toBeNull();
});
test("phone draft fills every unchanged field from the verified order", () => {
  const rows = mockDraft("changeAddr", phoneRequest);
  const plan = draftPlan(rows, detail, "123", questionHash(phoneRequest), questionHash);
  expect(plan?.address).toEqual({ ...mockAddress, state: "", company: "", phone: testPhone });
  if (!plan?.address) throw Error();
  const live = { ...mockAddress, name: "Anne Test", zip: "75000", countryCodeV2: "FR" };
  expect(matchesShipping(plan.address, live)).toBe(true);
  expect(matchesShipping(plan.address, { ...live, address2: "A" })).toBe(false);
  const changed = mockDraft("changeAddr", phoneRequest);
  changed[1].card?.contents.push({ key: "address1", value: "Another street" });
  expect(draftPlan(changed, detail, "123", questionHash(phoneRequest), questionHash)).toBeNull();
  expect(draftPlan(rows, detail, "123", "other", questionHash)).toBeNull();
  expect(
    draftPlan([...rows, rows[1]], detail, "123", questionHash(phoneRequest), questionHash),
  ).toBeNull();
});
test.each(["onHold", "changeAddr"])("never replay %s after submission", (kind) => {
  const rows = mockDraft(kind, kind === "onHold" ? holdRequest : phoneRequest);
  const h = questionHash(rows[0].textContent ?? "");
  expect(watchState(rows, "123", h, 0)).toMatchObject({ draft: true, pending: false });
  const sent = rows.map((r) => ({
    ...r,
    card: r.card ? { ...r.card, status: "pending", submittable: false } : null,
  }));
  expect(watchState(sent, "123", h, 0)).not.toHaveProperty("draft");
});
test.each(
  storefrontTrackingShops.map((s) => s.domain),
)("verified hold uses bound ticket for %s", async (domain) => {
  const cfg = JSON.parse(config);
  cfg.shops.example.domain = domain;
  const s = { ...order, processStatus: "Sourcing", payStatus: "UnPaid", processingRefundId: "123" };
  const transport = async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method).toBe("GET");
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/order/list")) return page([s]);
    if (path.endsWith("/refund"))
      return respond({
        id: "123",
        storeId: 123,
        orderId: s.orderId,
        refundStatus: "In process",
        replyList: [],
      });
    if (path.endsWith("/reply/list")) return respond(mockDraft("onHold", holdRequest));
    return respond(s);
  };
  const f = await verifiedFlow(JSON.stringify(cfg), { ...input, domain }, transport);
  expect((await f?.bound.draft("123", questionHash(holdRequest)))?.kind).toBe("onHold");
  expect(await f?.bound.draft("456", questionHash(holdRequest))).toBeNull();
});
import { repeatedUpdate, reminderAt } from "./lib/supplierMemory";
test("same update under a different greeting or signature stays suppressed", () => {
  const text =
    "Nuestro equipo de logística va a contactar con el transportista para agilizar la entrega.";
  expect(repeatedUpdate("Hola,\n" + text, ["Hola María,\n" + text + "\nNico"])).toBe(true);
  expect(repeatedUpdate("El repartidor ha confirmado la entrega esta mañana.", [text])).toBe(false);
});
test("urgent reminders never catch up in a burst", () => {
  const h = 3600000;
  expect(reminderAt(0, 0, true)).toBe(6 * h);
  expect(reminderAt(0, 1, true, 23 * h)).toBe(41 * h);
  expect(reminderAt(0, 2, false)).toBeNull();
});
test("a promise to investigate stays pending; a decision or a supplier question stops reminders", () => {
  const a = {
    refundId: "11",
    replyTime: "1",
    replyRole: 1,
    replyUserId: "22",
    textContent: "Status?",
  };
  for (const [text, expected] of [
    ["We will check with the warehouse.", true],
    ["Please send photos.", false],
    ["The parcel was returned.", false],
  ] as const)
    expect(
      watchState(
        [a, { ...a, replyTime: "2", replyRole: 2, replyUserId: "23", textContent: text }],
        "11",
        questionHash("Status?"),
        0,
      ).pending,
    ).toBe(expected);
});
import { waitingCard } from "./lib/flowReader";
import { purchaseQuestion, acknowledgeOnly } from "./lib/deskReplies";
test("status questions wait six hours after submission, never after a supplier answer", () => {
  const now = Date.now(),
    a = {
      id: "1",
      refundId: "11",
      textContent: "Please hold automatic cancellation",
      replyTime: "1",
      replyRole: 1,
    },
    b = {
      ...a,
      id: "2",
      replyRole: 4,
      replyTime: "2",
      card: {
        type: "onHold",
        status: "pending",
        submittable: false,
        metaInfo: { aiSourceReplyId: "1", submittedAt: String(now) },
      },
    };
  const read = (rows: unknown[], h: number) =>
    waitingCard(rows, "11", questionHash(a.textContent), now + h * 3600000);
  expect(read([a, b], 5)).toBeNull();
  expect(read([a, b], 6)).toBe("hold");
  expect(read([a, b, { ...a, id: "3", replyTime: "3", replyRole: 2 }], 7)).toBeNull();
});
test("narrow purchase and acknowledgement rules reject mixed requests", () => {
  expect(
    purchaseQuestion("Hello,\nCan I place an order through your website today?")?.language,
  ).toBe("en");
  expect(purchaseQuestion("Can I place an order on your site? Refund my order.")).toBeNull();
  expect(acknowledgeOnly("Gracias por la actualización. Seguiré a la espera.")).toBe(true);
  expect(acknowledgeOnly("Merci, mais je veux un remboursement.")).toBe(false);
});

import { watchSignal } from "./lib/flowReader";
test("ignores robot acknowledgements for the activity deadline and removes links", () => {
  const row = {
    refundId: "11",
    replyTime: "2026-01-02 12:00:00",
    replyRole: 1,
    textContent: "Question",
  };
  const agent = {
    ...row,
    replyRole: 2,
    replyTime: "2026-01-03 12:00:00",
    textContent: "Shipped today.",
  };
  const bot = {
    ...row,
    replyRole: 4,
    replyTime: "2026-01-04 12:00:00",
    textContent: "See https://example.org/test",
  };
  expect(watchSignal([row, agent, bot], "11", questionHash("Question"))).toMatchObject({
    at: Date.UTC(2026, 0, 3, 4),
    human: false,
    excerpt: "See […]",
  });
  expect(watchSignal([row, bot], "11", questionHash("Question"))?.at).toBeUndefined();
  expect(watchSignal([row, agent], "11", questionHash("Other"))).toBeUndefined();
});

import { caseReminder } from "./lib/supplierMemory";
test("case reminders respect absolute escalation, suspension, urgent and normal budgets", () => {
  const hour = 3600000;
  const w = { started: 0, stage: "Shipped", reminders: 0, paused: false };
  expect(caseReminder(w, 0)).toBe(24 * hour);
  expect(caseReminder({ ...w, urgentOnce: true }, 0)).toBe(6 * hour);
  expect(caseReminder({ ...w, urgentOnce: true, reminders: 1 }, 0)).toBeNull();
  expect(caseReminder({ ...w, reminders: 1 }, 0)).toBe(48 * hour);
  expect(caseReminder({ ...w, reminders: 2 }, 0)).toBeNull();
  expect(caseReminder({ ...w, paused: true }, 0)).toBeNull();
  expect(caseReminder({ ...w, lastReminder: 55 * hour, reminders: 1 }, 72 * hour)).toBeNull();
  expect(caseReminder({ ...w, stage: "Processing" }, 0)).toBe(6 * hour);
  expect(caseReminder({ ...w, stage: "Processing", reminders: 1 }, 0)).toBeNull();
});
test("tracking acknowledgements are scoped to automated replies in enabled shops", () => {
  const request = {
    refundId: "11",
    replyTime: "1",
    replyRole: 1,
    replyUserId: "22",
    textContent: "Status?",
  };
  const ack =
    "Tracking shows a delivery exception on December 24. The after-sales team will follow up on the next attempt and the official contact-verification method; no details have been changed.";
  function pending(body: string, enabled = true, role = 4) {
    return watchState(
      [
        request,
        { ...request, replyTime: "2", replyRole: role, replyUserId: "23", textContent: body },
      ],
      "11",
      questionHash("Status?"),
      0,
      enabled,
    ).pending;
  }
  expect(pending(ack)).toBe(true);
  expect(pending(ack, false)).toBe(false);
  expect(pending(ack, true, 2)).toBe(false);
  expect(pending(ack + " Please provide a photo.")).toBe(false);
  expect(pending("Returns are not accepted. The after-sales team will assess your request.")).toBe(
    false,
  );
});
