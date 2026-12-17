import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { deliveryReasons, noticeStatuses } from "../../convex/lib/deliveryPolicy";
import type { trackingScenario } from "../../convex/lib/trackingScenario";
import { AttributionBadge } from "./attribution-badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

type Notice = FunctionReturnType<typeof api.trackingNotices.list>[number];

export function TrackingNoticeList({
  shopId,
  scenario,
}: {
  shopId: Id<"shops">;
  scenario: typeof trackingScenario.type;
}) {
  const rows = useQuery(api.trackingNotices.list, { shopId, scenario });
  const approve = useMutation(api.deliveryMonitoring.approve);
  const cancel = useMutation(api.deliveryMonitoring.cancel);
  const [selectedId, setSelectedId] = useState<Notice["id"] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = rows?.find((row) => row.id === selectedId);

  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      setSelectedId(null);
    } catch {
      setError("La notification a changé ou n’est plus disponible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 sm:p-5">
      <h2 className="font-semibold">Notifications récentes</h2>
      {rows?.length === 0 && (
        <p className="text-sm text-muted-foreground">Aucun événement enregistré.</p>
      )}
      {rows && rows.length > 0 && (
        <ul className="divide-y">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <p className="text-sm font-medium">{row.orderName}</p>
                {row.text && <AttributionBadge actor={{ type: "ai" }} kind="generated" />}
                {row.sentBy && <AttributionBadge actor={row.sentBy} />}
                <p className="text-xs text-muted-foreground">
                  {row.status === "none" || row.status === "failed"
                    ? deliveryReasons[row.reason]
                    : noticeStatuses[row.status]}
                </p>
              </div>
              {row.text && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSelectedId(row.id);
                    setError("");
                  }}
                >
                  Ouvrir
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !busy) setSelectedId(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{selected?.subject || "Notification de suivi"}</DialogTitle>
            <DialogDescription className="break-all">À {selected?.to}</DialogDescription>
          </DialogHeader>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">
            {selected?.text}
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            {selected?.canCancel && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void perform(() => cancel({ id: selected.id }))}
              >
                {selected.status === "none" ? "Ignorer la notification" : "Annuler l’envoi"}
              </Button>
            )}
            {selected?.canApprove && (
              <Button
                disabled={busy}
                onClick={() => {
                  const { id, to, text } = selected;
                  if (to && text) void perform(() => approve({ id, to, text }));
                }}
              >
                Confirmer et envoyer
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
