import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

// Normalize only text used for classification and dates, never mailbox identities or keys.
const smallCaps = new Map(
  Array.from("ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡxʏᴢ", (c, i) => [c, String.fromCharCode(97 + i)]),
);
export function readableText(text: string) {
  return Array.from(
    text.normalize("NFKC").replace(/[\u200b\u200e\u200f\ufeff]/g, ""),
    (c) => smallCaps.get(c) ?? c,
  ).join("");
}

export function platformNotice(m: {
  from: { address: string };
  subject?: string;
  text?: string;
  headers: { name: string; value: string }[];
}) {
  const auth =
    m.headers.find((h) => h.name.toLowerCase() === "authentication-results")?.value.trim() ?? "";
  const domain = m.from.address.toLowerCase().split("@")[1];
  if (!domain || !/^(?:mx\.google\.com|amazonses\.com);/i.test(auth)) return false;
  const provider = ["google.com", "facebookmail.com", "shopify.com", "meta.com"].find(
    (d) => domain === d || domain.endsWith("." + d),
  );
  if (!provider || /^mailer@shopify\.com$/i.test(m.from.address)) return false;
  const signed = auth
    .split(";")
    .some(
      (part) =>
        /\bdkim=pass\b/i.test(part) &&
        Array.from(part.matchAll(/header\.[di]=@?([\w.-]+)/gi)).some(
          ([, d]) => d === provider || d.endsWith("." + provider),
        ),
    );
  if (!signed) return false;
  const text = readableText([m.subject, m.text?.slice(0, 1200)].join(" "))
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  return (
    /google ads|merchant center|business manager|meta ads|google workspace|ads manager|google analytics|google payments|shopify payments/.test(
      text,
    ) &&
    /factura|billing|facturac|facturazione|abrechnung|invoice|account (?:access|transfer|suspension)|payout|payment profile|profil de paiement|policy violation/.test(
      text,
    )
  );
}

type FileInfo = Pick<
  Doc<"emailAttachments">,
  "filename" | "contentType" | "size" | "disposition" | "contentId"
>;
export function isSignatureLogo(a: FileInfo, html: string) {
  const cid = a.contentId?.replace(/^<|>$/g, "");
  if (
    !cid ||
    a.disposition !== "inline" ||
    !/^image\/(?:png|jpeg|gif|webp)$/i.test(a.contentType) ||
    a.size <= 0 ||
    a.size > 32768
  )
    return false;
  const tag = html
    .match(/<img\b[^>]{0,1500}>/gi)
    ?.find((t) => t.includes('src="cid:' + cid + '"') || t.includes("src='cid:" + cid + "'"));
  return (
    !!tag &&
    /logo|signature|signatur|spacer|social[-_]icon/i.test(
      [a.filename, tag.match(/\balt=["']([^"']*)/i)?.[1]].join(" "),
    ) &&
    !/photo|proof|factur|receipt|reçu|return|preuve|beleg|invoice/i.test(a.filename ?? "")
  );
}

export async function signatureOnly(ctx: QueryCtx, m: Doc<"supportMessages">) {
  if (
    !m.attachmentCount ||
    m.attachmentCount > 4 ||
    !m.html ||
    !m.text?.trim() ||
    /pi[eè]ce jointe|ci-joint|attach|adjunt|anhang|anbei|screenshot|photo|foto|capture|justificatif|preuve|beleg/i.test(
      m.text.split(/\n>|-----/)[0],
    )
  )
    return false;
  const files = await ctx.db
    .query("emailAttachments")
    .withIndex("by_messageId", (q) => q.eq("messageId", m._id))
    .take(5);
  return (
    files.length === m.attachmentCount &&
    files.every((a) => a.shopId === m.shopId && isSignatureLogo(a, m.html ?? ""))
  );
}
