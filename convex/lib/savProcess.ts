import type { Category, Priority } from "./emailClassificationPolicy";
import type { supportedEmailLanguage } from "./shopLanguage";

export const AUTO_REPLY_DELAY = 15 * 60_000;
// Bump on every change to the approved rules. Enabling a version is per shop.
export const PROCESS_VERSION = 1;

export type ProcessRule = {
  id: string;
  category: Category;
  priority: Priority;
  condition: string;
  render: (
    language: NonNullable<ReturnType<typeof supportedEmailLanguage>>,
    facts: {
      orderName?: string;
      trackingUrls: string[];
      statuses: string[];
      preparing: boolean;
      missingOrder: boolean;
      hasReference: boolean;
    },
  ) => string | null;
};

// Only transcribe validated entries from Process SAV here. No implicit defaults.
export const approvedRules: readonly ProcessRule[] = [];
