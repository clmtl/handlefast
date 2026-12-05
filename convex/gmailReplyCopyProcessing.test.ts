import { Buffer } from "node:buffer";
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
  const copy = await buildGmailReplyCopy(
    await new Blob([new Uint8Array(original)]).arrayBuffer(),
    "receipt-id",
  );
  expect(copy.replyTo).toBe("customer@example.com");
  expect(copy.headers).toMatchObject({
    "In-Reply-To": "<parent@example.com>",
    References: "<first@example.com> <parent@example.com>",
    "X-HandleFast-Gmail-Copy": "receipt-id",
  });
  expect(copy.text).toContain("Please see the attachment.");
  expect(copy.attachments).toEqual([
    expect.objectContaining({
      filename: "test.txt",
      contentType: "text/plain",
      base64: Buffer.from("Hello").toString("base64"),
    }),
  ]);
});
