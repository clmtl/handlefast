import { expect, test } from "vitest";
import { resolveDeadline } from "./deadlinePolicy";
import { isSignatureLogo, platformNotice, readableText } from "./mailSignals";

test("small capitals and typographic dates are recognized without guessing an ambiguous date", () => {
  const msg = "ᴄᴀɴ ʏᴏᴜ ᴅᴇʟɪᴠᴇʀ ʙᴇꜰᴏʀᴇ ᴄʜʀɪꜱᴛᴍᴀꜱ?";
  expect(readableText(msg)).toBe("can you deliver before christmas?");
  expect(
    resolveDeadline(msg, "before Christmas", true, Date.UTC(2026, 11, 18), "Europe/Berlin", "en")
      ?.by,
  ).toBe("2026-12-24");
  expect(
    resolveDeadline(msg, "by Friday", false, Date.UTC(2026, 11, 18), "Europe/Berlin", "en"),
  ).toBeNull();
});
test("platform account operations require signed mail and matching sender", () => {
  const x = {
    from: { address: "support@google.com" },
    subject: "Transferencia de facturación",
    text: "Google Ads",
    headers: [
      { name: "authentication-results", value: "amazonses.com; dkim=pass header.i=@google.com" },
    ],
  };
  expect(platformNotice(x)).toBe(true);
  expect(platformNotice({ ...x, headers: [] })).toBe(false);
  expect(platformNotice({ ...x, from: { address: "buyer@gmail.com" } })).toBe(false);
  expect(platformNotice({ ...x, text: "Mi pedido" })).toBe(false);
});
test("only small, named logos referenced inline are decorative", () => {
  const file = {
    contentType: "image/png",
    filename: "Brand_Logo.png",
    disposition: "inline" as const,
    contentId: "<abc>",
    size: 13000,
  };
  const html = '<img src="cid:abc">';
  expect(isSignatureLogo(file, html)).toBe(true);
  expect(isSignatureLogo(file, "")).toBe(false);
  expect(isSignatureLogo({ ...file, filename: "photo.png" }, html)).toBe(false);
  expect(isSignatureLogo({ ...file, disposition: "attachment" }, html)).toBe(false);
  expect(isSignatureLogo({ ...file, size: 110000 }, html)).toBe(false);
});
