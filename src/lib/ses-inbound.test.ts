import { afterEach, expect, test, vi } from "vitest";
import { verifyWebhookSignature } from "../../convex/lib/webhookSignatures";
import { receiveSesEmail } from "./ses-inbound";

const settings = {
  bucket: "mail-fixtures",
  receivingDomains: ["inbound.handlefast.example", "handlefast.example"],
  canonicalDomain: "handlefast.example",
  production: { site: "https://prod.convex.site", secret: "prod-secret" },
  staging: { site: "https://stage.convex.site", secret: "stage-secret" },
};
const envelopeFrom = "smtp-sender@example.net";
const notice = {
  notificationType: "Received",
  receipt: {
    action: { type: "S3", bucketName: settings.bucket, objectKey: "ses123" },
    recipients: [
      "HF_PROD_SHOP@inbound.handlefast.example",
      "hf_prod_shop@handlefast.example",
      "hf_stage@inbound.handlefast.example",
      "hf_prod_wrong@other.example",
    ],
    virusVerdict: { status: "PASS" },
  },
  mail: {
    source: envelopeFrom,
    destination: ["hf_prod_unrelated@inbound.handlefast.example"],
  },
};
afterEach(() => vi.unstubAllGlobals());

test("routes envelope recipients using their environment, with one upload per canonical alias", async () => {
  const smtp = new TextEncoder().encode("From: header-sender@example.net\r\n\r\nHello").buffer;
  const posts: [string, string][] = [];
  vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
    const venue = new URL(url).hostname;
    if (venue === "upload.example") {
      expect(init.body).toBe(smtp);
      return Response.json({ storageId: "mime" });
    }
    const target = venue === "prod.convex.site" ? settings.production : settings.staging;
    expect(new URL(url).pathname).toBe("/webhooks/amazon-ses/email-routing");
    const body = String(init.body);
    expect(await verifyWebhookSignature(new Headers(init.headers), body, target.secret)).toEqual({
      ok: true,
    });
    const data = JSON.parse(body);
    if (data.operation === "complete") return Response.json({ status: "accepted" });
    expect(data.envelopeFrom).toBe(envelopeFrom);
    expect(data.rawSize).toBe(smtp.byteLength);
    posts.push([venue, data.envelopeTo]);
    return Response.json({
      status: "upload",
      uploadUrl: "https://upload.example",
      receiptId: venue,
    });
  });
  const read = vi.fn(async () => smtp);
  await expect(receiveSesEmail(notice, settings, read)).resolves.toEqual(["accepted", "accepted"]);
  expect(posts.sort()).toEqual([
    ["prod.convex.site", "hf_prod_shop@handlefast.example"],
    ["stage.convex.site", "hf_stage@handlefast.example"],
  ]);
  expect(read).toHaveBeenCalledExactlyOnceWith("ses123");
});

test("quarantines mail SES could not clear and lets temporary ingestion errors retry", async () => {
  const read = vi.fn(async () => new TextEncoder().encode("Hello").buffer);
  await expect(
    receiveSesEmail(
      {
        ...notice,
        receipt: { ...notice.receipt, virusVerdict: { status: "FAIL" } },
      },
      settings,
      read,
    ),
  ).resolves.toEqual(["quarantined"]);
  expect(read).not.toHaveBeenCalled();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
  await expect(receiveSesEmail(notice, settings, read)).rejects.toThrow("ingestion failed: 503");
});

test("acknowledges the SES bucket setup probe without fetching or uploading MIME", async () => {
  const read = vi.fn();
  await expect(
    receiveSesEmail(
      {
        notificationType: "Received",
        receipt: {
          action: { ...notice.receipt.action, objectKey: "AMAZON_SES_SETUP_NOTIFICATION" },
        },
      },
      settings,
      read,
    ),
  ).resolves.toEqual(["setup"]);
  expect(read).not.toHaveBeenCalled();
});
