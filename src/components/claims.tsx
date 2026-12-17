import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const labels: Record<string, string> = {
  new: "Vérification",
  scheduled: "En attente des 15 min",
  ready: "Réponse programmée",
  photos: "Photos attendues",
  open: "Ticket fournisseur",
  offered: "Accord client attendu",
  authorized: "Renvoi gratuit demandé",
  tracking: "Renvoi confirmé",
  review: "À examiner",
  done: "Remplacement expédié",
};
const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
export function Claims({
  organizationId,
  openEmail,
}: {
  organizationId: Id<"organizations">;
  openEmail: (id: Id<"emailReceipts">, shop: Id<"shops">) => void;
}) {
  const rows = useQuery(api.claimCases.list, { organizationId });
  const stop = useMutation(api.claimCases.takeover);
  const [info, setInfo] = useState("");
  const [pending, setPending] = useState(false);
  if (!rows) return <Skeleton className="h-36 w-full" />;
  const groups = [
    { title: "À traiter par l’équipe", rows: rows.filter((r) => r.state === "review" || r.alert) },
    {
      title: "Suivi automatique",
      rows: rows.filter((r) => !r.alert && r.state !== "review" && r.state !== "done"),
    },
    { title: "Remplacements expédiés", rows: rows.filter((r) => r.state === "done" && !r.alert) },
  ];
  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Toutes vos boutiques · Les 50 derniers dossiers par statut. Sans réponse, relance après 6 h
        puis 24 h et reprise par l’équipe. Les remboursements restent manuels.
      </p>
      {info && <p role="status">{info}</p>}
      {!rows.length && (
        <Card className="p-8 text-center text-sm">Aucune réclamation produit en attente.</Card>
      )}
      {groups.map(
        (g) =>
          g.rows.length > 0 && (
            <section key={g.title} className="space-y-3">
              <h2 className="font-semibold">
                {g.title} <span className="text-muted-foreground">{g.rows.length}</span>
              </h2>
              {g.rows.map((r) => (
                <Card key={r.id} className="gap-2 p-4">
                  <div className="flex flex-wrap justify-between gap-2 text-sm">
                    <strong className={r.urgent ? "text-destructive" : ""}>
                      {r.urgent ? "Urgent · " : ""}
                      {r.reason} · {r.shop}
                    </strong>
                    <span>
                      {labels[r.state] ?? "Vérification"} · {date.format(r.at)}
                    </span>
                  </div>
                  {r.item && <p className="text-sm">{r.item}</p>}
                  <p className="text-sm">{r.note}</p>
                  {r.ticket && (
                    <p className="text-sm text-muted-foreground">
                      Flowpallet #{r.ticket} · {r.reminders} / 2 relances
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => openEmail(r.receiptId, r.shopId)}>
                      Ouvrir le ticket
                    </Button>
                    {r.canStop && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={async () => {
                          setPending(true);
                          try {
                            await stop({ id: r.id });
                            setInfo(
                              "Automatisation suspendue pour ce dossier. Les demandes déjà transmises restent en cours.",
                            );
                          } catch {
                            setInfo(
                              "Impossible de suspendre l’action en cours. Vérifiez le ticket.",
                            );
                          } finally {
                            setPending(false);
                          }
                        }}
                      >
                        Reprendre la main
                      </Button>
                    )}
                  </div>
                </Card>
              ))}
            </section>
          ),
      )}
    </div>
  );
}
