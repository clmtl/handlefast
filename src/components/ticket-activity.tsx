import { useQuery } from "convex/react";
import { History } from "lucide-react";
import type { ComponentProps } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { activityActions } from "../../convex/lib/ticketActivityPolicy";
import { AttributionBadge } from "./attribution-badge";

const attributionByAction: Partial<
  Record<keyof typeof activityActions, ComponentProps<typeof AttributionBadge>["kind"]>
> = {
  triage: "triaged",
  classification: "classified",
  reply_sent: "reply",
  draft_generated: "generated",
  notification_generated: "generated",
  translation: "generated",
};

export function TicketActivity({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
  const events = useQuery(api.ticketActivity.list, { receiptId });
  if (!events?.length) return null;
  return (
    <details className="rounded-xl border bg-card p-4">
      <summary className="flex cursor-pointer items-center gap-2 text-sm font-semibold">
        <History aria-hidden="true" className="size-4 text-muted-foreground" />
        Activité du ticket
      </summary>
      <ol className="mt-3 divide-y">
        {events.map((event) => (
          <li key={event.key} className="space-y-1.5 py-2.5">
            <p className="text-sm font-medium">{activityActions[event.action]}</p>
            {event.detail && (
              <p className="break-words text-xs text-muted-foreground">{event.detail}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <AttributionBadge actor={event.actor} kind={attributionByAction[event.action]} />
              <time
                className="text-xs text-muted-foreground"
                dateTime={new Date(event.at).toISOString()}
              >
                {new Date(event.at).toLocaleString("fr-FR", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}
