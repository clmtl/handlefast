import { z } from "zod";
import { normalizedRecipientName } from "./commerceModel";

const field = z
  .string()
  .max(250)
  .nullish()
  .transform((s) => s ?? "");
const required = z
  .string()
  .min(1)
  .max(250)
  .refine((s) => !!s.trim());
const shipping = z.object({
  consignee: required,
  country: required,
  city: required,
  address1: required,
  postcode: required,
  address2: field,
  state: field,
  company: field,
  email: field,
  phone: field,
});
const draft = z.object({
  type: z.enum(["onHold", "changeAddr"]),
  status: z.literal("draft"),
  submittable: z.literal(true),
  contents: z.array(z.object({ key: z.string(), value: field })).max(15),
  metaInfo: z.object({
    aiSourceReplyId: z.string().regex(/^\d+$/),
    submittedAt: z.unknown().optional(),
    submissionHash: field,
  }),
});
const reply = z.object({
  id: z.string().regex(/^\d+$/),
  refundId: z.string(),
  replyRole: z.number(),
  textContent: field.or(z.string().max(1500)),
  card: z.unknown().optional(),
  replyTime: z.string(),
  replyUserId: z.union([z.number(), z.string()]).transform(String),
});
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export function draftPlan(
  raw: unknown,
  detail: unknown,
  ticket: string,
  anchor: string,
  hash: (s: string) => string,
) {
  const rows = z
    .array(reply)
    .min(2)
    .max(100)
    .parse(raw)
    .sort((a, b) => a.replyTime.localeCompare(b.replyTime));
  const cards = rows.filter((r) => r.card);
  if (cards.length !== 1 || rows.some((r) => r.refundId !== ticket) || cards[0].replyRole !== 4)
    return null;
  const c = draft.parse(cards[0].card);
  if (c.metaInfo.submittedAt != null || c.metaInfo.submissionHash) return null;
  const own = rows.filter((r) => r.replyRole === 1);
  const source = own.at(-1);
  if (
    !source ||
    source.id !== c.metaInfo.aiSourceReplyId ||
    hash(source.textContent) !== anchor ||
    source.replyTime > cards[0].replyTime ||
    source.replyUserId === cards[0].replyUserId ||
    rows.some((r) => r.replyTime >= source.replyTime && r.replyRole !== 4 && r.id !== source.id)
  )
    return null;
  const text = source.textContent;
  const order = z
    .object({ shipping: z.unknown().optional(), processStatus: z.string() })
    .parse(detail);
  if (c.type === "onHold") {
    if (
      !["Sourcing", "Processing"].includes(order.processStatus) ||
      !/(?:^|[.!?]\s+)please (?:put (?:this|the) order on hold|hold (?:the )?automatic cancellation) while we (?:consult|contact|wait for) the customer\./i.test(
        text,
      ) ||
      !/no substitution, cancellation, refund or (?:additional )?charge (?:is )?authorized/i.test(
        text,
      ) ||
      c.contents.some((x) => !["action", "reason"].includes(x.key))
    )
      return null;
    return { kind: c.type, id: cards[0].id };
  }
  const m =
    /^Please update the delivery contact phone for this order to (\+[1-9]\d{7,14}) and ask the carrier to use it for delivery notifications\. Please confirm whether the carrier accepted this change\. Do not change the delivery address\.(?: Current city: [^\r\n]{1,120})?$/.exec(
      text,
    );
  if (!m) return null;
  const address = { ...shipping.parse(order.shipping), phone: m[1] };
  const seen = new Set<string>();
  for (const { key, value } of c.contents) {
    if (
      !Object.hasOwn(address, key) ||
      seen.has(key) ||
      (value && !same(value, address[key as keyof typeof address]))
    )
      return null;
    seen.add(key);
  }
  if (!seen.has("phone")) return null;
  return { kind: c.type, id: cards[0].id, address };
}
export function matchesShipping(address: z.infer<typeof shipping>, live: unknown) {
  const a = z
    .object({
      name: required,
      address1: required,
      address2: field,
      city: required,
      zip: required,
      country: required,
      countryCodeV2: required,
    })
    .parse(live);
  return (
    normalizedRecipientName(a.name) === normalizedRecipientName(address.consignee) &&
    same(a.address1, address.address1) &&
    same(a.address2, address.address2) &&
    same(a.city, address.city) &&
    same(a.zip, address.postcode) &&
    [a.country, a.countryCodeV2].some((v) => same(v, address.country))
  );
}
