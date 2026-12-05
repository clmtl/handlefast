import { AwsClient } from "aws4fetch";
import { env } from "../_generated/server";
import { validMailbox, validMessageId } from "./automaticReplyPolicy";
import { containsPrivateOrderLink } from "./savDelivery";

type SesScope = "auth" | "shop";

export function sesCredentials(scope: SesScope) {
  const region = env.SES_REGION;
  const raw = scope === "auth" ? env.SES_AUTH_CREDENTIALS : env.SES_SHOP_CREDENTIALS;
  if (!region || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) || !raw) return null;
  try {
    const { accessKeyId, secretAccessKey, sessionToken } = JSON.parse(raw);
    if (
      typeof accessKeyId !== "string" ||
      !accessKeyId ||
      typeof secretAccessKey !== "string" ||
      !secretAccessKey ||
      (sessionToken !== undefined && typeof sessionToken !== "string")
    )
      return null;
    return { region, accessKeyId, secretAccessKey, sessionToken };
  } catch {
    return null;
  }
}

export function sesShopAddressAllowed(address: string) {
  if (!validMailbox(address)) return false;
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  try {
    const domains: unknown = JSON.parse(env.SES_SHOP_DOMAINS ?? "[]");
    return Array.isArray(domains) && domains.includes(domain);
  } catch {
    return false;
  }
}

export type EmailDelivery = { id: string } | { retryable: boolean; definite: boolean };

export async function sendWithSes(
  scope: SesScope,
  message: {
    from: string;
    to: string[];
    replyTo?: string;
    subject: string;
    text: string;
    html?: string;
    headers?: Record<string, string>;
    deliveryKey?: string;
  },
): Promise<EmailDelivery> {
  if (
    scope === "shop" &&
    [message.subject, message.text, message.html ?? ""].some(containsPrivateOrderLink)
  )
    return { retryable: false, definite: true };
  const content = (Data: string) => ({ Data, Charset: "UTF-8" });
  return sendSesRequest(scope, {
    FromEmailAddress: message.from,
    Destination: { ToAddresses: message.to },
    ReplyToAddresses: message.replyTo ? [message.replyTo] : undefined,
    Content: {
      Simple: {
        Subject: content(message.subject),
        Body: {
          Text: content(message.text),
          Html: message.html ? content(message.html) : undefined,
        },
        Headers: sesHeaders(message.headers ?? {}),
      },
    },
    EmailTags: message.deliveryKey
      ? [{ Name: "handlefast_delivery", Value: message.deliveryKey.replaceAll("/", "_") }]
      : undefined,
  });
}

export function sendShopInboxCopy(copy: {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  attachments: Array<{
    filename: string;
    contentType: string;
    base64: string;
    contentId?: string;
    inline: boolean;
  }>;
}): Promise<EmailDelivery> {
  if (!sesShopAddressAllowed(copy.from) || !validMailbox(copy.to))
    return Promise.resolve({ retryable: false, definite: true });
  const content = (Data: string) => ({ Data, Charset: "UTF-8" });
  return sendSesRequest("shop", {
    FromEmailAddress: copy.from,
    Destination: { ToAddresses: [copy.to] },
    ReplyToAddresses: copy.replyTo ? [copy.replyTo] : undefined,
    Content: {
      Simple: {
        Subject: content(copy.subject),
        Body: {
          Text: copy.text ? content(copy.text) : undefined,
          Html: copy.html ? content(copy.html) : undefined,
        },
        Headers: sesHeaders(copy.headers),
        Attachments: copy.attachments.map((attachment) => ({
          FileName: attachment.filename,
          ContentType: attachment.contentType,
          ContentId: attachment.contentId,
          RawContent: attachment.base64,
          ContentTransferEncoding: "BASE64",
          ContentDisposition: attachment.inline ? "INLINE" : "ATTACHMENT",
        })),
      },
    },
  });
}

async function sendSesRequest(scope: SesScope, payload: object): Promise<EmailDelivery> {
  const credentials = sesCredentials(scope);
  if (!credentials) return { retryable: false, definite: true };
  const aws = new AwsClient({ ...credentials, service: "ses" });
  const url = `https://email.${credentials.region}.amazonaws.com/v2/email/outbound-emails`;
  // SES has no idempotency token. Once a send has started, an ambiguous outcome needs review.
  const unknown = { retryable: false, definite: false };
  try {
    const request = await aws.sign(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    const response = await fetch(request);
    if (response.ok) {
      const result = (await response.json()) as { MessageId?: unknown };
      return typeof result.MessageId === "string" && result.MessageId
        ? { id: result.MessageId }
        : unknown;
    }
    if (response.status === 429) return { retryable: true, definite: true };
    return response.status >= 400 && response.status < 500 && response.status !== 408
      ? { retryable: false, definite: true }
      : unknown;
  } catch {
    return unknown;
  }
}

function sesHeaders(headers: Record<string, string>) {
  const safeHeaders = [];
  for (const [Name, value] of Object.entries(headers)) {
    let Value = value;
    if (Name === "References") {
      const references = value.split(/\s+/).filter(validMessageId);
      Value = "";
      // SES caps custom header length. Keep the most recent references, including the parent.
      for (const reference of references.reverse()) {
        const candidate = Value ? `${reference} ${Value}` : reference;
        if (candidate.length + Name.length > 996) break;
        Value = candidate;
      }
    }
    if (Name === "In-Reply-To" && !validMessageId(Value)) continue;
    if (Value && /^[ -~]+$/.test(Value) && Value.length + Name.length <= 996)
      safeHeaders.push({ Name, Value });
  }
  return safeHeaders;
}
