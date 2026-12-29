import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { caseInputs } from "./lib/caseInputs";

export const inputs = internalQuery({
  args: { id: v.id("emailReceipts"), historical: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({
      key: v.union(v.null(), v.string()),
      caseKey: v.union(v.null(), v.string()),
      raw: v.optional(v.id("_storage")),
      facts: v.object({
        language: v.string(),
        category: v.string(),
        body: v.string(),
        files: v.number(),
        verified: v.boolean(),
        status: v.string(),
        event: v.number(),
        progress: v.optional(v.boolean()),
        survey: v.optional(v.boolean()),
        detail: v.optional(v.string()),
        at: v.number(),
        url: v.string(),
        late: v.boolean(),
        investigation: v.boolean(),
        outstanding: v.boolean(),
        prior: v.array(v.string()),
      }),
    }),
  ),
  handler: (ctx, { id, historical }) => caseInputs(ctx, id, historical),
});
