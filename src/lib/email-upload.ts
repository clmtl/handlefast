import { MAX_EMAIL_BYTES } from "../../convex/lib/emailPolicy";
import { uploadRawEmail } from "./incoming-email-upload";

export async function uploadIncomingEmail(
  message: {
    from: string;
    to: string;
    raw: ReadableStream<Uint8Array>;
    rawSize: number;
    setReject: (reason: string) => void;
  },
  env: Env,
) {
  if (message.rawSize > MAX_EMAIL_BYTES) {
    message.setReject("Email exceeds the 25 MiB limit, including attachments.");
    return;
  }
  // The shared receiving worker selects the deployment before reading the email.
  const production = message.to.toLowerCase().startsWith("hf_prod_");
  const site = production ? env.PRODUCTION_CONVEX_SITE_URL : env.CONVEX_SITE_URL;
  const secret = production
    ? env.PRODUCTION_EMAIL_WEBHOOK_SECRET
    : env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET;
  if (!site || !secret)
    throw new Error("Cloudflare email routing is missing Convex webhook configuration.");
  const raw = await new Response(message.raw).arrayBuffer();
  const status = await uploadRawEmail(
    { site, secret, path: "/webhooks/cloudflare/email-routing" },
    raw,
    message.from,
    message.to,
  );
  if (status === "oversize") {
    message.setReject("Email exceeds the 25 MiB limit, including attachments.");
  } else if (status === "rejected") {
    message.setReject("This HandleFast address is not accepting email.");
  }
}
