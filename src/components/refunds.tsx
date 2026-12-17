import { useMutation, useQuery } from "convex/react";
import { ArrowUpRight } from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { ReturnParcels } from "./return-parcels";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
export function Refunds({
  organizationId,
  openEmail,
}: {
  organizationId: Id<"organizations">;
  openEmail: (id: Id<"emailReceipts">, shop: Id<"shops">) => void;
}) {
  const data = useQuery(api.refundCases.list, { organizationId });
  const update = useMutation(api.refundCases.decideCase);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  if (!data) return <Skeleton className="h-36 w-full" />;
  const groups = [
    { title: "Suivi dans Shopify", rows: data.items.filter((x) => x.watch) },
    { title: "À examiner", rows: data.items.filter((x) => !x.watch && !x.scheduled) },
    { title: "Réponses programmées", rows: data.items.filter((x) => x.scheduled) },
  ];
  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Toutes vos boutiques. La validation enregistre votre accord. Seule une personne peut
        effectuer le remboursement dans Shopify. Vérifiez les transactions avant de payer.
      </p>
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
      {data.limited && <p>Les 100 dossiers les plus récents par statut sont affichés.</p>}
      <ReturnParcels organizationId={organizationId} openEmail={openEmail} refundOnly />
      {!data.items.length && (
        <Card className="p-8 text-center text-sm">Aucun autre remboursement en attente.</Card>
      )}
      {groups.map(
        (group) =>
          group.rows.length > 0 && (
            <section key={group.title} className="space-y-3">
              <h2 className="font-semibold">
                {group.title} <span className="text-muted-foreground">{group.rows.length}</span>
              </h2>
              {group.rows.map((x) => {
                const sum = x.amount ? euro.format(x.amount / 100) : undefined;
                async function act(action: "approve" | "dismiss" | "check") {
                  if (
                    action === "approve" &&
                    !window.confirm(
                      "Valider " +
                        sum +
                        " pour " +
                        x.shop +
                        " " +
                        x.order +
                        " ? Aucun paiement ne sera déclenché.",
                    )
                  )
                    return;
                  if (
                    action === "dismiss" &&
                    !window.confirm(
                      "Retirer ce dossier du suivi et arrêter les envois programmés ? Le ticket reste accessible.",
                    )
                  )
                    return;
                  setStatus("");
                  setPending(true);
                  try {
                    await update({ id: x.id, action, updated: x.updated, amount: x.amount });
                    setStatus(
                      action === "approve"
                        ? "Accord enregistré. Vérifiez et effectuez le remboursement dans Shopify."
                        : action === "check"
                          ? "Vérification demandée."
                          : "Suivi arrêté.",
                    );
                  } catch {
                    setStatus(
                      "Action indisponible. Vérifiez la dernière transaction et l’état du ticket.",
                    );
                  } finally {
                    setPending(false);
                  }
                }
                return (
                  <Card key={x.id} className="gap-3 p-5 text-sm">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="text-xs text-muted-foreground">
                          {x.shop} · {date.format(x.received)}
                        </div>
                        <h3 className="mt-1 font-semibold">
                          {x.order} {x.reason}
                        </h3>
                      </div>
                      {sum && (
                        <div className="text-right font-medium tabular-nums">
                          {sum}
                          <span className="block text-xs text-muted-foreground">
                            {x.approved
                              ? "Accord enregistré"
                              : x.approve
                                ? "À valider"
                                : x.watch
                                  ? "Montant attendu"
                                  : "Montant indicatif"}
                          </span>
                        </div>
                      )}
                    </div>
                    <p>
                      {x.scheduled ? `Envoi prévu à partir du ${date.format(x.scheduled)}` : x.note}
                    </p>
                    {x.preview && (
                      <details>
                        <summary className="cursor-pointer font-medium">
                          {x.scheduled ? "Voir la réponse" : "Brouillon à valider"}
                        </summary>
                        <p className="mt-2 whitespace-pre-wrap rounded-md bg-muted p-4">
                          {x.preview}
                        </p>
                      </details>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openEmail(x.receiptId, x.shopId)}
                      >
                        Ouvrir le ticket
                      </Button>
                      {x.url && (
                        <a
                          href={x.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 px-2 font-medium hover:underline"
                        >
                          Shopify <ArrowUpRight className="size-4" />
                        </a>
                      )}
                      {data.manage && (
                        <>
                          {x.approve && (
                            <Button
                              size="sm"
                              disabled={pending || x.locked}
                              onClick={() => void act("approve")}
                            >
                              Valider {sum}
                            </Button>
                          )}
                          {x.watch && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={pending || x.locked}
                              onClick={() => void act("check")}
                            >
                              Vérifier Shopify
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={pending || x.locked}
                            onClick={() => void act("dismiss")}
                          >
                            {x.scheduled ? "Annuler l’envoi" : "Arrêter le suivi"}
                          </Button>
                        </>
                      )}
                    </div>
                  </Card>
                );
              })}
            </section>
          ),
      )}
    </div>
  );
}
