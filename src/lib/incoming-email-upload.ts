import { MAX_EMAIL_BYTES, RAW_EMAIL_CONTENT_TYPE } from "../../convex/lib/emailPolicy";
import { signEmailWebhookBody } from "./email-webhook-signature";

type EmailUploadTarget = { site: string; path: string; secret: string };

export async function uploadRawEmail(
  target: EmailUploadTarget,
  raw: ArrayBuffer,
  envelopeFrom: string,
  envelopeTo: string,
) {
  if (raw.byteLength > MAX_EMAIL_BYTES) {
    return "oversize";
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  const sha256 = btoa(String.fromCharCode(...hash));
  const reserved = await signedRequest(target, "reserve", {
    envelopeFrom,
    envelopeTo,
    rawSize: raw.byteLength,
    sha256,
  });
  if (reserved.status === "rejected" || reserved.status === "accepted") return reserved.status;
  if (
    reserved.status !== "upload" ||
    typeof reserved.uploadUrl !== "string" ||
    typeof reserved.receiptId !== "string"
  )
    throw new Error("Invalid email upload reservation");
  const upload = await fetch(reserved.uploadUrl, {
    method: "POST",
    headers: { "Content-Type": RAW_EMAIL_CONTENT_TYPE },
    body: raw,
    signal: AbortSignal.timeout(110_000),
    redirect: "error",
  });
  if (!upload.ok) throw new Error(`Email upload failed: ${upload.status}`);
  const result: unknown = await upload.json();
  if (
    !result ||
    typeof result !== "object" ||
    !("storageId" in result) ||
    typeof result.storageId !== "string"
  )
    throw new Error("Invalid email upload result");
  const completed = await signedRequest(target, "complete", {
    receiptId: reserved.receiptId,
    storageId: result.storageId,
  });
  if (completed.status !== "accepted") throw new Error("Email upload was not committed");
  return "accepted";
}

async function signedRequest(
  target: EmailUploadTarget,
  operation: "reserve" | "complete",
  payload: unknown,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({ operation, ...(payload as Record<string, unknown>) });
  const timestamp = String(Date.now());
  const response = await fetch(new URL(target.path, target.site), {
    method: "POST",
    body,
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "x-handlefast-timestamp": timestamp,
      "x-handlefast-signature": await signEmailWebhookBody(target.secret, timestamp, body),
    },
  });
  if (!response.ok) throw new Error(`Convex email ingestion failed: ${response.status}`);
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("status" in result))
    throw new Error("Invalid Convex email ingestion response");
  return result as Record<string, unknown>;
}
