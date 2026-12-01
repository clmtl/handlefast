import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { reviewStatuses } from "../../convex/lib/humanReviewPolicy";

const tones = {
  open: "bg-accent text-accent-foreground",
  in_progress: "bg-amber-50 text-amber-800",
  waiting_customer: "bg-sky-50 text-sky-800",
  resolved: "bg-emerald-50 text-emerald-800",
} as const;

export function SavTicketStatus({
  status,
  className,
  ...props
}: ComponentProps<"span"> & { status: keyof typeof reviewStatuses }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium",
        tones[status],
        className,
      )}
      {...props}
    >
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {reviewStatuses[status]}
    </span>
  );
}
