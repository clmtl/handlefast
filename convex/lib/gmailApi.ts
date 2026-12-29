import { type Infer, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import {
  type EmailPayload,
  emailPayload,
  validMailbox,
  validMessageId,
} from "./automaticReplyPolicy";
import { decrypt } from "./commerceSecrets";
import { containsPrivateOrderLink } from "./savDelivery";
import type { EmailDelivery } from "./sesEmail";

export const gmailApi = "https://gmail.googleapis.com/gmail/v1/users/me/";
export const gmailScopes = ["gmail.readonly", "gmail.send"].map(
  (s) => `https://www.googleapis.com/auth/${s}`,
);
export class GmailError extends Error {
  constructor(
    public reason: string,
    public status?: number,
  ) {
    super(reason);
  }
}

export async function googleToken(grant: Record<string, string>) {
  if (!env.GMAIL_OAUTH_CLIENT_ID || !env.GMAIL_OAUTH_CLIENT_SECRET) throw new GmailError("config");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: env.GMAIL_OAUTH_CLIENT_ID,
      client_secret: env.GMAIL_OAUTH_CLIENT_SECRET,
      ...grant,
    }),
  });
  const result = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    error?: string;
  };
  if (!response.ok || !result.access_token)
    throw new GmailError(result.error === "invalid_grant" ? "authorization" : "token");
  if (result.scope && !gmailScopes.every((scope) => result.scope?.split(" ").includes(scope)))
    throw new GmailError("permissions");
  return {
    access: result.access_token,
    refresh: result.refresh_token,
    canMove:
      result.scope?.split(" ").includes("https://www.googleapis.com/auth/gmail.modify") === true,
  };
}

export async function mailboxGrant(connection: Doc<"gmailConnections">) {
  const refresh_token = await decrypt(
    connection.encryptedRefresh,
    `gmail:${connection.shopId}:${connection.mailbox}`,
  );
  return googleToken({ grant_type: "refresh_token", refresh_token });
}
export async function accessToken(connection: Doc<"gmailConnections">) {
  return (await mailboxGrant(connection)).access;
}

export async function gmailGet<T>(access: string, path: string): Promise<T> {
  const response = await fetch(gmailApi + path, {
    headers: { Authorization: `Bearer ${access}` },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok)
    throw new GmailError(
      response.status === 401 ? "authorization" : response.status === 403 ? "permissions" : "api",
      response.status,
    );
  return (await response.json()) as T;
}

export const gmailTarget = v.object({
  mirror: v.optional(v.object({ receipt: v.string(), ses: v.string() })),
  id: v.id("gmailConnections"),
  threadId: v.optional(v.string()),
  after: v.optional(v.number()),
  ignoreSentId: v.optional(v.string()),
  requirePrior: v.optional(v.boolean()),
  earlier: v.optional(v.array(v.string())),
  strictThread: v.optional(v.boolean()),
  directIntake: v.optional(v.boolean()),
});
export const sendClaim = v.object({
  token: v.string(),
  payload: emailPayload,
  gmail: v.optional(gmailTarget),
});
type Target = Infer<typeof gmailTarget>;

export async function replyTarget(
  ctx: QueryCtx,
  row: Doc<"automaticReplies">,
  connection: Doc<"gmailConnections">,
): Promise<Target> {
  const parent = await ctx.db
    .query("supportMessages")
    .withIndex("by_receiptId", (q) => q.eq("receiptId", row.receiptId))
    .first();
  const copy = (await ctx.db.get(row.receiptId))?.gmailCopy;
  const continuation = row.reassessment?.pending ?? row.reassessment?.supplier;
  return {
    mirror:
      copy?.status === "sent" && copy.sentMessageId
        ? { receipt: row.receiptId, ses: copy.sentMessageId }
        : undefined,
    id: connection._id,
    threadId: parent?.gmailThreadId ?? continuation?.priorThread,
    requirePrior: !parent?.gmailThreadId && continuation?.priorThread ? true : undefined,
    after: parent?.receivedAt,
    earlier: continuation?.earlier ?? row.claim?.earlier,
    ignoreSentId: row.reassessment?.prior ?? row.claim?.ignoreId ?? row.refund?.ignoreId,
    directIntake:
      row.reassessment &&
      !row.reassessment.prior &&
      !parent?.gmailThreadId &&
      parent?.from.address.toLowerCase() === row.payload?.to[0]
        ? true
        : undefined,
    strictThread:
      row.reassessment || row.closure || row.identification || row.claim || row.refund
        ? true
        : undefined,
  };
}

function base64(value: string) {
  return btoa(Array.from(new TextEncoder().encode(value), (b) => String.fromCharCode(b)).join(""));
}

export function gmailMime(payload: EmailPayload) {
  const { from, to, headers, subject, text } = payload;
  if (
    to.length !== 1 ||
    !validMailbox(to[0]) ||
    !validMailbox(from) ||
    /[\r\n]/.test(subject) ||
    containsPrivateOrderLink(text) ||
    containsPrivateOrderLink(subject)
  )
    throw new GmailError("payload");
  const encoded =
    subject
      .match(/.{1,10}/gu)
      ?.map((part) => `=?UTF-8?B?${base64(part)}?=`)
      .join("\r\n ") ?? "";
  const lines = [
    `From: ${from}`,
    `To: ${to[0]}`,
    `Reply-To: ${from}`,
    `Subject: ${encoded}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "X-HandleFast-Direct: 1",
  ];
  if (validMessageId(headers["In-Reply-To"])) lines.push(`In-Reply-To: ${headers["In-Reply-To"]}`);
  const refs = headers.References?.split(/\s+/).filter(validMessageId).slice(-20);
  if (refs?.length) lines.push(`References: ${refs.join("\r\n ")}`);
  for (const name of ["Auto-Submitted", "X-Auto-Response-Suppress", "X-HandleFast-Auto-Reply"]) {
    if (headers[name] && /^[ -~]{1,200}$/.test(headers[name]))
      lines.push(`${name}: ${headers[name]}`);
  }
  lines.push(
    "",
    base64(text.replace(/\r?\n/g, "\r\n"))
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? "",
    "",
  );
  return base64(lines.join("\r\n")).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

type ThreadItem = {
  id?: string;
  internalDate: string;
  labelIds?: string[];
  payload?: { headers?: { name: string; value: string }[] };
};
export function legacyMirror(m: ThreadItem, mirror: Target["mirror"]) {
  if (!mirror || !mirror.ses || !mirror.receipt || m.labelIds?.includes("SENT")) return false;
  const find = (k: string) => m.payload?.headers?.filter((h) => h.name.toLowerCase() === k);
  const ids = find("message-id"),
    markers = find("x-handlefast-gmail-copy");
  if (ids?.length !== 1 || markers?.length !== 1 || markers[0].value.trim() !== mirror.receipt)
    return false;
  const [local, domain] = ids[0].value.trim().split("@");
  return local === "<" + mirror.ses && /^(?:[a-z0-9-]+[.])?amazonses[.]com>$/i.test(domain ?? "");
}
export async function currentThread(access: string, target: Target, payload: EmailPayload) {
  let threadId = target.threadId;
  const parent = payload.headers["In-Reply-To"];
  if (!threadId && validMessageId(parent)) {
    const params = new URLSearchParams({
      q: `rfc822msgid:${parent.slice(1, -1)}`,
      maxResults: "2",
      includeSpamTrash: "true",
    });
    const found = await gmailGet<{ messages?: { threadId: string }[] }>(
      access,
      `messages?${params}`,
    );
    if (found.messages?.length === 1) threadId = found.messages[0].threadId;
    // Some original Cloudflare deliveries never had a Gmail mirror. Require
    // an independent mailbox-wide check for both inbound and outbound traffic.
    if (
      !found.messages?.length &&
      target.directIntake &&
      target.after &&
      !target.ignoreSentId &&
      payload.to.length === 1
    ) {
      const address = payload.to[0];
      if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+$/i.test(address)) throw new GmailError("thread_changed");
      const check = new URLSearchParams({
        q: `in:anywhere after:${Math.floor(target.after / 1000) - 1} {from:${address} to:${address}}`,
        includeSpamTrash: "true",
        maxResults: "1",
      });
      const later = await gmailGet<{
        messages?: unknown[];
        resultSizeEstimate?: number;
        nextPageToken?: string;
      }>(access, `messages?${check}`);
      if (later.resultSizeEstimate === 0 && !later.nextPageToken && !later.messages?.length)
        return undefined;
    }
  }
  if (target.strictThread && !threadId) throw new GmailError("thread_changed");
  if (threadId && target.after) {
    const thread = await gmailGet<{
      messages: ThreadItem[];
    }>(
      access,
      "threads/" +
        encodeURIComponent(threadId) +
        (target.mirror
          ? "?format=full&fields=messages(id,internalDate,labelIds,payload(headers))"
          : "?format=full&fields=messages(id,internalDate,labelIds)"),
    );
    if (
      target.requirePrior &&
      (!target.ignoreSentId ||
        !thread.messages.some((m) => m.id === target.ignoreSentId && m.labelIds?.includes("SENT")))
    )
      throw new GmailError("thread_changed");
    if (
      thread.messages.some(
        (m) =>
          !(
            m.id &&
            (m.id === target.ignoreSentId || target.earlier?.includes(m.id)) &&
            m.labelIds?.includes("SENT")
          ) &&
          !legacyMirror(m, target.mirror) &&
          !m.labelIds?.includes("DRAFT") &&
          (!Number.isFinite(Number(m.internalDate)) ||
            Number(m.internalDate) > Number(target.after)),
      )
    )
      throw new GmailError("thread_changed");
  }
  return threadId;
}

export type DeliveryResult = EmailDelivery & { gmailThreadId?: string; problem?: string };

export async function sendGmail(
  ctx: ActionCtx,
  target: Target,
  payload: EmailPayload,
): Promise<DeliveryResult> {
  let attempted = false;
  try {
    const row = await ctx.runQuery(internal.gmailConnections.credentials, { id: target.id });
    if (!row || row.mailbox !== payload.from || row.mailbox !== payload.reply_to)
      throw new GmailError("paused");
    const access = await accessToken(row);
    const threadId = await currentThread(access, target, payload);
    const body = JSON.stringify({ raw: gmailMime(payload), threadId });
    attempted = true;
    const response = await fetch(`${gmailApi}messages/send`, {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    });
    if (!response.ok)
      return {
        retryable: response.status === 429,
        definite: response.status >= 400 && response.status < 500 && response.status !== 408,
        problem: "send",
      };
    const sent = (await response.json()) as { id?: string; threadId?: string };
    if (!sent.id) throw new GmailError("send");
    return { id: sent.id, gmailThreadId: sent.threadId };
  } catch (error) {
    return {
      retryable: !attempted && !(error instanceof GmailError),
      definite: !attempted,
      problem: error instanceof GmailError ? error.reason : "send",
    };
  }
}
