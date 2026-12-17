"use node";
import { z } from "zod";
import { stateHash } from "./changeSupplier";

const id = z
  .union([z.number().int().safe().positive(), z.string().regex(/^\d+$/)])
  .transform(String);
export const specSchema = z.object({
  item: z.string().regex(/^gid:\/\/shopify\/LineItem\/\d+$/),
  quantity: z.literal(1),
  kind: z.enum(["defect", "wrong", "missing", "description"]),
  key: z.string().regex(/^[a-f0-9]{16}$/),
});
export type ClaimSpec = z.infer<typeof specSchema>;
export const reasons = { defect: 0, wrong: 2, missing: 1, description: 10 } as const;
export function claimDetail(raw: unknown, spec: ClaimSpec) {
  const s = specSchema.parse(spec);
  const detail = z
    .object({
      orderLines: z.array(
        z.object({
          id,
          thirdOrderLineId: id,
          quantity: z.number(),
          refundQuantity: z.number().nullish(),
          cancelledByFba: z.boolean().nullish(),
        }),
      ),
    })
    .parse(raw);
  const lines = detail.orderLines.filter(
    (l) => `gid://shopify/LineItem/${l.thirdOrderLineId}` === s.item,
  );
  if (
    lines.length !== 1 ||
    lines[0].quantity !== 1 ||
    lines[0].cancelledByFba ||
    lines[0].refundQuantity
  )
    throw Error("LineChanged");
  return { fingerprint: stateHash(raw), line: lines[0].id };
}
export function phrases(s: ClaimSpec) {
  const ref = `HF-${specSchema.parse(s).key}`;
  const offer = `FREE ${ref} same item and shipping included, no fees or return required`;
  const confirmed = `BOOKED ${ref} same item and shipping included, no fees or return required`;
  const reason = {
    defect: "damaged or defective item",
    wrong: "wrong variant or item received",
    missing: "item missing from the delivered parcel",
    description: "possible product description discrepancy",
  }[s.kind];
  return {
    initial: `${ref} | Please investigate: ${reason}. Check the selected order line and any attached product evidence. This is an inquiry only. Do not charge, refund or dispatch anything. ${s.kind === "description" ? "Please verify the actual specifications." : `If you can replace this one item at the original address entirely free to both merchant and buyer, reply exactly "${offer}". Otherwise explain the issue.`}`,
    offer,
    confirmed,
    authorize: `${ref} | Customer accepts. Please send ONE replacement for the selected item only to the original address under your confirmed terms. No fees, no return, no substitution or refund. Do not dispatch if any terms changed. Once arranged, reply exactly "${confirmed}".`,
    six: `${ref} | 6h follow-up. Please update us on this case. No duplicate shipment, charge or refund.`,
    day: `${ref} | 24h follow-up. We need a status update. No duplicate shipment, charge or refund.`,
  };
}
export type Thread = {
  spec: ClaimSpec;
  fingerprint: string;
  photos: number;
  reminders: number;
  authorized: boolean;
};
export function assessThread(raw: unknown, ticketId: string, t: Thread) {
  const msgs = z
    .array(
      z.object({
        refundId: id,
        replyRole: z.number().int(),
        replyUserId: id,
        textContent: z.string(),
        imgList: z.array(z.unknown()).nullish(),
        card: z.unknown().optional(),
        video: z.unknown().optional(),
      }),
    )
    .max(8)
    .parse(raw);
  const p = phrases(t.spec);
  const first = msgs.find((m) => m.textContent.trim() === p.initial);
  if (
    !first ||
    msgs.some(
      (m) => m.refundId !== ticketId || m.card || m.video || (m !== first && m.imgList?.length),
    ) ||
    (first.imgList?.length ?? 0) !== t.photos
  )
    return "manual";
  const own = msgs.filter(
    (m) => m.replyRole === first.replyRole && m.replyUserId === first.replyUserId,
  );
  const expected = new Set([
    p.initial,
    ...(t.reminders >= 1 ? [p.six] : []),
    ...(t.reminders >= 2 ? [p.day] : []),
    ...(t.authorized ? [p.authorize] : []),
  ]);
  if (!own.every((m) => expected.delete(m.textContent.trim())) || expected.size) return "manual";
  const other = msgs.filter((m) => !own.includes(m));
  if (other.some((m) => m.replyRole === first.replyRole || m.replyUserId === first.replyUserId))
    return "manual";
  if (!other.length && !t.authorized) return "quiet";
  if (
    t.spec.kind === "description" ||
    other.filter((m) => m.textContent.trim() === p.offer).length !== 1
  )
    return "manual";
  if (other.length === 1) return t.authorized ? "pending" : "free";
  if (
    t.authorized &&
    other.length === 2 &&
    other[0].replyUserId === other[1].replyUserId &&
    other.some((m) => m.textContent.trim() === p.confirmed)
  )
    return "booked";
  return "manual";
}
export type ClaimStatus = ReturnType<typeof assessThread>;
