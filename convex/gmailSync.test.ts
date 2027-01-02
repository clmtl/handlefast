import { Buffer } from "node:buffer";
import PostalMime from "postal-mime";
import { afterEach, expect, test, vi } from "vitest";
import { changes } from "./gmailSync";
import { gmailMime } from "./lib/gmailApi";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("Gmail history advances only after the final page and de-duplicates label changes", async () => {
  const fetch = vi.fn(async (url: string) =>
    url.includes("pageToken=second")
      ? Response.json({ historyId: "102" })
      : Response.json({
          historyId: "101",
          nextPageToken: "second",
          history: [
            {
              messagesAdded: [{ message: { id: "a" } }],
              labelsAdded: [
                { message: { id: "a" }, labelIds: ["INBOX"] },
                { message: { id: "b" }, labelIds: ["SENT"] },
                { message: { id: "c" }, labelIds: ["STARRED"] },
              ],
            },
          ],
        }),
  );
  vi.stubGlobal("fetch", fetch);
  expect(await changes("access", { historyId: "99" })).toEqual({
    ids: ["a", "b"],
    page: "second",
    historyId: undefined,
  });
  expect(await changes("access", { historyId: "99", page: "second" })).toMatchObject({
    ids: [],
    historyId: "102",
  });
  expect(fetch.mock.calls[1][0]).toContain("startHistoryId=99");
});

test("Gmail sends UTF-8 replies to the customer in the original thread, using the primary mailbox", async () => {
  const payload = {
    from: "fixture@gmail.com",
    to: ["buyer@example.org"],
    reply_to: "alias@handlefast.io",
    subject: "Re: Où est passé mon colis ? 📦",
    text: "Bonjour Élodie,\nVoici votre suivi.",
    headers: {
      "In-Reply-To": "<parent@example.org>",
      References: "<parent@example.org>",
      Bcc: "another@example.com",
    },
  };
  const parsed = await PostalMime.parse(Buffer.from(gmailMime(payload), "base64url"));
  expect(parsed.subject).toBe(payload.subject);
  expect(parsed.text?.trim()).toBe(payload.text.replaceAll("\n", "\r\n"));
  expect(parsed.replyTo?.[0]).toMatchObject({ address: payload.from });
  expect(parsed.inReplyTo).toBe(payload.headers["In-Reply-To"]);
  expect(parsed.bcc).toBeUndefined();
  expect(() => gmailMime({ ...payload, subject: "Test\r\nBcc: other@example.org" })).toThrow(
    "payload",
  );
});

import { verifiedSpam } from "./gmailSync";

test("only recover first-party authenticated customer mail with one referenced order", async () => {
  const raw = (extra: string, subject = "Aw: Re: Bestellung #1009", auth = "dmarc=pass") =>
    Buffer.from(
      "From: Test <client@example.org>\r\nMessage-Id: <test@example.org>\r\nSubject: " +
        subject +
        "\r\nAuthentication-Results: mx.google.com; " +
        auth +
        " header.from=example.org;\r\n" +
        extra +
        "\r\nHello",
    ).toString("base64url");
  expect((await verifiedSpam(raw("")))?.ref).toBe("1009");
  expect((await verifiedSpam(raw("", "Rückgabe: M&C1007")))?.ref).toBe("M&C1007");
  expect(await verifiedSpam(raw("", "M&C1007 and #1010"))).toBeNull();
  expect(await verifiedSpam(raw("", "xM&C1007"))).toBeNull();
  expect(await verifiedSpam(raw("", "M&C1007-2"))).toBeNull();
  for (const data of [
    raw("List-Id: list\r\n"),
    raw("Reply-To: other@example.org\r\n"),
    raw("", "Hello"),
    raw("", "Order #1009 and #1010"),
    raw("", undefined, "dmarc=fail"),
  ])
    expect(await verifiedSpam(data)).toBeNull();
});

import { legacyMirror } from "./lib/gmailApi";

test("skip only a verified SES copy of the exact inbound receipt", () => {
  const m = {
    internalDate: "123",
    payload: {
      headers: [
        { name: "X-HandleFast-Gmail-Copy", value: "receipt" },
        { name: "Message-Id", value: "<abc@eu-west-1.amazonses.com>" },
      ],
    },
  };
  const mirror = { receipt: "receipt", ses: "abc" };
  expect(legacyMirror(m, mirror)).toBe(true);
  expect(legacyMirror(m, { ...mirror, ses: "other" })).toBe(false);
  expect(legacyMirror(m, { ...mirror, receipt: "other" })).toBe(false);
  expect(legacyMirror({ ...m, labelIds: ["SENT"] }, mirror)).toBe(false);
  expect(legacyMirror({ ...m, payload: { headers: m.payload.headers.slice(1) } }, mirror)).toBe(
    false,
  );
});
