import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
export function OrderInquiries({
  organizationId,
  openEmail,
}: {
  organizationId: Id<"organizations">;
  openEmail: (id: Id<"emailReceipts">, shop: Id<"shops">) => void;
}) {
  const rows = useQuery(api.orderInquiries.list, { organizationId });
  const confirmCorrection = useMutation(api.orderInquiries.confirmCorrection);
  const stop = useMutation(api.automaticReplies.cancel);
  const [info, setInfo] = useState("");
  const [pending, setPending] = useState(false);
  if (!rows) return <Skeleton className="h-36 w-full" />;
  const groups = [
    { title: "À vérifier par l’équipe", rows: rows.filter((r) => r.state === "review") },
    {
      title: "Vérifications et envois prévus",
      rows: rows.filter((r) => r.canStop || ["new", "scheduled", "ready"].includes(r.state)),
    },
    { title: "En attente du client", rows: rows.filter((r) => r.state === "waiting") },
  ];
  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Toutes vos boutiques · Les 50 derniers dossiers par statut. Vérifiez l’identité du client
        avant d’ajouter ou de modifier une adresse e-mail dans Shopify. Le renvoi du message
        original se fait depuis la chronologie de la commande.
      </p>
      {info && <p role="status">{info}</p>}
      {!rows.length && (
        <Card className="p-8 text-center text-sm">
          Aucune commande à identifier pour le moment.
        </Card>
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
                    <strong>{r.shop}</strong>
                    <span>{date.format(r.at)}</span>
                  </div>
                  <p className="text-sm">{r.note}</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button size="sm" onClick={() => openEmail(r.receiptId, r.shopId)}>
                      Ouvrir le ticket
                    </Button>
                    {r.url && (
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sm underline underline-offset-4"
                      >
                        Vérifier dans Shopify
                      </a>
                    )}
                    {r.canConfirm && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={async () => {
                          if (
                            !window.confirm(
                              "Avez-vous vérifié l’identité du client et corrigé son adresse dans Shopify ? Après une nouvelle vérification, HandleFast pourra envoyer un récapitulatif à l’adresse qui a écrit, au plus tôt 15 minutes après son message.",
                            )
                          )
                            return;
                          setPending(true);
                          try {
                            await confirmCorrection({ id: r.id });
                            setInfo(
                              "Validation enregistrée. HandleFast revérifie la commande dans Shopify.",
                            );
                          } catch {
                            setInfo(
                              "La correction ou l’identité n’est pas encore vérifiable. Contrôlez la synchronisation et le ticket avant de réessayer.",
                            );
                          } finally {
                            setPending(false);
                          }
                        }}
                      >
                        Valider la correction et confirmer au client
                      </Button>
                    )}
                    {r.canStop && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={async () => {
                          setPending(true);
                          try {
                            await stop({ receiptId: r.receiptId });
                            setInfo("Dossier transmis à l’équipe.");
                          } catch {
                            setInfo("Vérifiez le ticket, l’envoi peut avoir commencé.");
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
