import { Buffer } from "node:buffer";
import PostalMime from "postal-mime";
import { afterEach, expect, test, vi } from "vitest";
import { changes } from "./gmailSync";
import { checkSender, gmailMime } from "./lib/gmailApi";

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

test("Gmail sends UTF-8 replies to the customer in the original thread, using the shop address", async () => {
  const payload = {
    from: "sav@example.net",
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

test("verified Gmail aliases still using SES require migration first", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      sendAs: [
        {
          sendAsEmail: "sav@example.net",
          verificationStatus: "accepted",
          smtpMsa: { host: "email-smtp.eu-west-1.amazonaws.com" },
        },
      ],
    }),
  );
  await expect(checkSender("access", "fixture@gmail.com", "sav@example.net")).rejects.toThrow(
    "relay",
  );
});
