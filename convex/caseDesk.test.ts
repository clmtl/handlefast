import { expect, test } from "vitest";
import { buyer, untouched } from "./lib/caseDesk";
import type { Doc } from "./_generated/dataModel";

test("a case link requires an authenticated sender matching the header domain", () => {
  const message = (domain: string) =>
    ({
      from: { address: "buyer@example.org" },
      headers: [
        {
          name: "authentication-results",
          value: "mx.google.com; dmarc=pass header.from=" + domain,
        },
      ],
    }) as Doc<"supportMessages">;
  expect(buyer(message("example.org"))).toBe("buyer@example.org");
  expect(buyer(message("other.org"))).toBeNull();
});
test("manual drafts and active reviews cannot be consolidated", () => {
  const r = { humanReview: { status: "open" } } as Doc<"emailReceipts">;
  expect(untouched(r)).toBe(true);
  expect(untouched({ ...r, humanReview: { ...r.humanReview!, editedDraft: "" } })).toBe(false);
  expect(untouched({ ...r, automationBlock: "human_takeover" })).toBe(false);
});
