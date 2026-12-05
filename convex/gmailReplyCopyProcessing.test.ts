import { Buffer } from "node:buffer";
import PostalMime from "postal-mime";
import { expect, test } from "vitest";
import { buildGmailReplyCopy } from "./gmailReplyCopyProcessing";

test("keeps the original thread headers and attachments in the Gmail copy", async () => {
  const original = Buffer.from(
    [
      "From: Customer <customer@example.com>",
      "To: hf_prod_reply_example@handlefast.io",
      "Subject: Re: An order",
      "In-Reply-To: <parent@example.com>",
      "References: <first@example.com>",
      " <parent@example.com>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="sample"',
      "",
      "--sample",
      "Content-Type: text/plain",
      "",
      "Please see the attachment.",
      "--sample",
      'Content-Disposition: attachment; filename="test.txt"',
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      "SGVsbG8=",
      "--sample--",
      "",
    ].join("\r\n"),
  );
  const from = "contacto@example.com";
  const to = "team+handlefast@gmail.com";
  const copy = await buildGmailReplyCopy(original, from, to, "receipt-id");
  const parsed = await PostalMime.parse(copy);
  expect(parsed.from?.address).toBe(from);
  expect(parsed.to).toMatchObject([{ address: to }]);
  expect(parsed.replyTo).toMatchObject([{ address: "customer@example.com" }]);
  expect(parsed.inReplyTo).toBe("<parent@example.com>");
  expect(parsed.references).toBe("<first@example.com> <parent@example.com>");
  expect(parsed.headers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: "x-handlefast-gmail-copy", value: "receipt-id" }),
    ]),
  );
  expect(parsed.text).toContain("Please see the attachment.");
  expect(parsed.attachments).toHaveLength(1);
  expect(Buffer.from(parsed.attachments[0].content as ArrayBuffer).toString()).toBe("Hello");
});
