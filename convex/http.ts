import type { FunctionArgs } from "convex/server";
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { type ActionCtx, env, httpAction } from "./_generated/server";
import { authComponent, createAuth } from "./auth";
import { shopifyWebhook, trackingWebhook } from "./commerceHttp";
import { normalizedEmail } from "./lib/commerceModel";
import { refreshStandaloneParcel } from "./lib/standaloneParcel";
import { deliveryMap } from "./lib/storefrontDeliveryMap";
import { storefrontLanguage } from "./lib/storefrontTrackingLanguage";
import { trackingMessage, trackingPage, trackingResult } from "./lib/storefrontTrackingPage";
import {
  enabledTrackingDomains,
  type StorefrontTrackingShop,
  storefrontTrackingShops,
  trackingNumberPattern,
} from "./lib/storefrontTrackingShops";
import { verifyWebhookSignature } from "./lib/webhookSignatures";
import { takeoutMessage } from "./takeoutHttp";

const http = httpRouter();
const maxWebhookBytes = 16_384;

authComponent.registerRoutes(http, createAuth);
http.route({ path: "/takeout/message", method: "POST", handler: takeoutMessage });
http.route({ path: "/webhooks/shopify", method: "POST", handler: shopifyWebhook });
http.route({ path: "/webhooks/17track", method: "POST", handler: trackingWebhook });

async function renderStorefrontTracking(
  ctx: ActionCtx,
  shop: StorefrontTrackingShop,
  params: URLSearchParams,
  search?: FunctionArgs<typeof internal.storefrontTracking.lookup>["search"],
  invalid?: "choose" | "invalidTracking" | "invalidOrder",
) {
  const language = storefrontLanguage(params.get("lang") ?? shop.locale);
  const accent = params.get("accent");
  const { text } = language;
  const message = (content: keyof typeof text, status = 200) =>
    trackingPage(
      shop,
      language,
      trackingMessage(text[content], status >= 400),
      status,
      accent,
      null,
    );
  if (invalid) return message(invalid, 400);
  if (!search) return trackingPage(shop, language, "", 200, accent);

  const result = await ctx.runMutation(internal.storefrontTracking.lookup, {
    domain: shop.domain,
    search,
  });
  switch (result.kind) {
    case "limited":
      return message("limited", 429);
    case "missing":
      return message(search.mode === "order" ? "missingOrder" : "missingTracking", 404);
    case "standalone": {
      const parcel = await refreshStandaloneParcel(ctx, result.parcel, result.claim);
      return trackingPage(
        shop,
        language,
        trackingResult(language, [parcel]),
        200,
        accent,
        parcel.number,
      );
    }
    case "pending":
    case "noTracking":
    case "cancelled":
      return message(result.kind);
    case "parcels":
      return trackingPage(
        shop,
        language,
        trackingResult(language, result.parcels, await deliveryMap(ctx, result.destination)),
        200,
        accent,
        result.parcels.find(({ number }) => trackingNumberPattern.test(number))?.number ?? null,
      );
  }
}
for (const shop of storefrontTrackingShops) {
  http.route({
    path: shop.path,
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      if (!enabledTrackingDomains(env.STOREFRONT_TRACKING_PILOT).includes(shop.domain))
        return new Response(null, { status: 404 });
      const params = new URL(req.url).searchParams;
      const number = params.get("nums")?.trim();
      if (!number) return renderStorefrontTracking(ctx, shop, params);
      if (!trackingNumberPattern.test(number))
        return renderStorefrontTracking(ctx, shop, params, undefined, "invalidTracking");
      const prefetch = ["Sec-Purpose", "Purpose", "X-Purpose", "X-Moz"].some((header) =>
        /\b(?:prefetch|prerender|preview)\b/i.test(req.headers.get(header) ?? ""),
      );
      if (prefetch) return renderStorefrontTracking(ctx, shop, params);
      return renderStorefrontTracking(ctx, shop, params, { mode: "tracking", number });
    }),
  });
  http.route({
    path: shop.path,
    method: "POST",
    handler: httpAction(async (ctx, req) => {
      if (!enabledTrackingDomains(env.STOREFRONT_TRACKING_PILOT).includes(shop.domain))
        return new Response(null, { status: 404 });
      if (req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
        return new Response(null, { status: 415 });

      const body = await readWebhookBody(req);
      if (body === null) return new Response(null, { status: 413 });
      const form = new URLSearchParams(body);
      const params = new URL(req.url).searchParams;
      const mode = form.get("mode");
      const number = form.get("number")?.trim() ?? "";
      const email = normalizedEmail(form.get("email"));
      if (mode !== "tracking" && mode !== "order")
        return renderStorefrontTracking(ctx, shop, params, undefined, "choose");
      if (mode === "tracking" && !trackingNumberPattern.test(number))
        return renderStorefrontTracking(ctx, shop, params, undefined, "invalidTracking");
      if (
        mode === "order" &&
        (!number.replace(/^#/, "") ||
          number.length > 64 ||
          /\p{Cc}/u.test(number) ||
          !email ||
          email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      )
        return renderStorefrontTracking(ctx, shop, params, undefined, "invalidOrder");

      const search =
        mode === "order" && email
          ? ({ mode, number, email } as const)
          : ({ mode: "tracking", number } as const);
      return renderStorefrontTracking(ctx, shop, params, search);
    }),
  });
}

http.route({
  path: "/webhooks/cloudflare/email-routing",
  method: "POST",
  handler: emailUploadWebhook(() => env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET),
});
http.route({
  path: "/webhooks/amazon-ses/email-routing",
  method: "POST",
  handler: emailUploadWebhook(() => env.INBOUND_SES_WEBHOOK_SECRET),
});

function emailUploadWebhook(secret: () => string | undefined) {
  return httpAction(async (ctx, req) => {
    if (Number(req.headers.get("content-length")) > maxWebhookBytes)
      return jsonResponse({ error: "PayloadTooLarge" }, 413);
    const body = await readWebhookBody(req);
    if (body === null) return jsonResponse({ error: "PayloadTooLarge" }, 413);
    const verification = await verifyWebhookSignature(req.headers, body, secret());

    if (!verification.ok) {
      const status = verification.reason === "WebhookSecretMissing" ? 500 : 401;
      return jsonResponse({ error: verification.reason }, status);
    }

    let payload: unknown;

    try {
      payload = JSON.parse(body);
    } catch {
      return jsonResponse({ error: "InvalidJsonPayload" }, 400);
    }

    if (!payload || typeof payload !== "object" || !("operation" in payload))
      return jsonResponse({ error: "InvalidOperation" }, 400);
    const { operation, ...args } = payload as Record<string, unknown>;
    if (operation === "reserve") {
      if (!isReservation(args)) return jsonResponse({ error: "InvalidReservation" }, 400);
      const result = await ctx.runMutation(internal.emailReceipts.reserve, args);
      return jsonResponse(result, 200);
    }
    if (operation === "complete") {
      if (
        typeof args.receiptId !== "string" ||
        typeof args.storageId !== "string" ||
        Object.keys(args).length !== 2
      )
        return jsonResponse({ error: "InvalidCompletion" }, 400);
      const result = await ctx.runMutation(
        internal.emailReceipts.completeUpload,
        args as FunctionArgs<typeof internal.emailReceipts.completeUpload>,
      );
      return jsonResponse(result, 202);
    }
    return jsonResponse({ error: "InvalidOperation" }, 400);
  });
}

async function readWebhookBody(req: Request): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > maxWebhookBytes) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json",
    },
    status,
  });
}

http.route({
  pathPrefix: "/claim-photo/",
  method: "GET",
  handler: httpAction(async (ctx, req) => {
    const key = new URL(req.url).pathname.match(
      /^\/claim-photo\/([a-f0-9]{64})\.(?:jpg|png)$/,
    )?.[1];
    if (!key) return new Response(null, { status: 404 });
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
    const id = await ctx.runQuery(internal.claimCases.photo, { hash });
    const photo = id ? await ctx.storage.get(id) : null;
    if (!photo) return new Response(null, { status: 404 });
    return new Response(photo, {
      headers: {
        "Content-Type": photo.type === "image/png" ? "image/png" : "image/jpeg",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Referrer-Policy": "no-referrer",
      },
    });
  }),
});
export default http;

function isReservation(
  value: Record<string, unknown>,
): value is FunctionArgs<typeof internal.emailReceipts.reserve> {
  return (
    Object.keys(value).length === 4 &&
    typeof value.envelopeFrom === "string" &&
    typeof value.envelopeTo === "string" &&
    typeof value.sha256 === "string" &&
    typeof value.rawSize === "number"
  );
}
