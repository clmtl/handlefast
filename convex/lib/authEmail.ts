import { env } from "../_generated/server";
import { sendWithSes, sesCredentials } from "./sesEmail";

export function authMailReady() {
  return Boolean(env.AUTH_EMAIL_FROM && (env.RESEND_AUTH_API_KEY || sesCredentials("auth")));
}

// Only account verification and password reset use this transport. Shop mail
// has a separate sender, credentials and outbox.
export async function sendAuthMail(message: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}) {
  const from = env.AUTH_EMAIL_FROM;
  if (!from) throw new Error("Missing authentication email sender.");
  const payload = { ...message, from, to: [message.to] };
  const key = env.RESEND_AUTH_API_KEY;
  if (!key) {
    const result = await sendWithSes("auth", payload);
    if (!("id" in result)) throw new Error("SES authentication email failed.");
    return;
  }
  const body = JSON.stringify(payload);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  // A timeout may happen after acceptance. Never replay a private link via SES.
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `handlefast-auth/${hash}`,
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Resend authentication email failed (${response.status}).`);
  const result = (await response.json()) as { id?: string };
  if (!result?.id || typeof result.id !== "string") throw new Error("Missing Resend delivery ID.");
}
