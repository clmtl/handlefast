import { useMutation, useQuery } from "convex/react";
import { ArrowUpRight, PackageOpen, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const labels = [
  ["review", "Justificatif à vérifier"],
  ["delivered", "Colis livré à contrôler"],
  ["refund", "Remboursement à effectuer"],
  ["transit", "En transit"],
  ["waiting", "En attente d’expédition"],
  ["done", "Retour terminé"],
];
const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" });
const euros = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
export function ReturnParcels({
  organizationId,
  openEmail,
  refundOnly = false,
}: {
  organizationId: Id<"organizations">;
  openEmail: (id: Id<"emailReceipts">, shop: Id<"shops">) => void;
  refundOnly?: boolean;
}) {
  const data = useQuery(api.returnParcels.list, { organizationId, refundOnly });
  const update = useMutation(api.returnParcels.update);
  const [filter, setFilter] = useState("active");
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  if (!data) return <Skeleton className="h-36 w-full" />;
  if (refundOnly && !data.items.length) return null;
  const active = data.items.filter((x) => x.stage !== "done");
  const filters = [["active", "En cours"], ["alerts", "Alertes"], ...labels];
  const rows = (key: string) =>
    key === "active"
      ? active
      : key === "alerts"
        ? active.filter((x) => x.alert)
        : data.items.filter((x) => x.stage === key);
  const visible = rows(filter).sort(
    (a, b) => Number(!!b.alert) - Number(!!a.alert) || b.updated - a.updated,
  );
  return (
    <div className="space-y-5">
      {refundOnly ? (
        <h2 className="font-semibold">Retours à rembourser · {active.length}</h2>
      ) : (
        <>
          <p className="max-w-3xl text-sm text-muted-foreground">
            Toutes les boutiques · Le suivi signale les retours sans mouvement depuis 7 jours et les
            colis livrés depuis 24 h sans contrôle. Seule l’équipe peut valider et effectuer un
            remboursement.
          </p>
          <div className="flex flex-wrap gap-2">
            {filters.map(([key, label]) => (
              <Button
                key={key}
                size="sm"
                variant={filter === key ? "default" : "outline"}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label} <span className="ml-1 tabular-nums opacity-75">{rows(key).length}</span>
              </Button>
            ))}
          </div>
        </>
      )}
      {data.limited && <p>Les 50 derniers dossiers de chaque statut sont affichés.</p>}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
      {!visible.length && (
        <Card className="items-center gap-3 p-10 text-center text-sm">
          <PackageOpen className="size-7 text-muted-foreground" />
          {filter === "active"
            ? "Aucun retour en cours."
            : filter === "alerts"
              ? "Aucune alerte en cours."
              : "Aucun retour dans cette sélection."}
        </Card>
      )}
      {visible.map((x) => {
        const sum = x.amount ? euros.format(x.amount / 100) : undefined;
        async function act(action: "check" | "approve" | "refresh" | "close") {
          const confirmText =
            action === "check"
              ? "Confirmer la réception et le contrôle physique du colis ? Le remboursement restera à valider."
              : action === "approve"
                ? "Avez-vous vérifié le retour, le justificatif et le montant de " +
                  sum +
                  " pour " +
                  x.shop +
                  " " +
                  x.order +
                  " ? Aucun paiement ne sera effectué."
                : action === "close"
                  ? "Terminer le suivi de ce retour sans effectuer de paiement ?"
                  : "";
          if (confirmText && !window.confirm(confirmText)) return;
          setPending(true);
          setStatus("");
          try {
            await update({ id: x.id, action, amount: x.amount, updated: x.updated });
            setStatus(
              action === "approve"
                ? "Accord enregistré. Effectuez le remboursement dans Shopify après vérification."
                : "Mise à jour enregistrée.",
            );
          } catch {
            setStatus(
              "Action indisponible. Vérifiez le dossier et les opérations Shopify avant de réessayer.",
            );
          } finally {
            setPending(false);
          }
        }
        return (
          <Card key={x.id} className="gap-3 p-5 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">
                {x.shop} {x.order} · {labels.find(([k]) => k === x.stage)?.[1]}
              </h3>
              <span className="text-muted-foreground">{date.format(x.updated)}</span>
            </div>
            {x.alert && (
              <p className="flex gap-2 font-medium text-amber-700 dark:text-amber-300">
                <TriangleAlert className="size-4" />
                {x.alert}
              </p>
            )}
            <p>{x.note}</p>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-muted-foreground">
              <span>
                {x.destination === "CN"
                  ? "Chine"
                  : x.destination === "FR"
                    ? "France"
                    : x.destination === "ES"
                      ? "Espagne"
                      : "Destination à vérifier"}
              </span>
              {x.number && <span className="font-mono">{x.number}</span>}
              {x.movement && <span>Dernier mouvement le {date.format(x.movement)}</span>}
              {sum && x.stage === "refund" && (
                <strong>
                  {x.approved ? "Validé" : "Montant à vérifier"} · {sum}
                </strong>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => openEmail(x.receiptId, x.shopId)}>
                {x.proof === x.receiptId ? "Ticket et justificatif" : "Ouvrir le ticket"}
              </Button>
              {x.proof && x.proof !== x.receiptId && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openEmail(x.proof ?? x.receiptId, x.shopId)}
                >
                  Voir le justificatif
                </Button>
              )}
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
              {data.manage &&
                x.stage !== "done" &&
                (x.busy ? (
                  <span>Vérification en cours · voir le ticket</span>
                ) : (
                  <>
                    {x.canCheck && (
                      <Button disabled={pending} size="sm" onClick={() => void act("check")}>
                        Colis reçu et contrôlé
                      </Button>
                    )}
                    {x.canApprove && (
                      <Button disabled={pending} size="sm" onClick={() => void act("approve")}>
                        Valider {sum}
                      </Button>
                    )}
                    {["refund", "transit", "delivered"].includes(x.stage) && (
                      <Button
                        disabled={pending}
                        variant="outline"
                        size="sm"
                        onClick={() => void act("refresh")}
                      >
                        Actualiser
                      </Button>
                    )}
                    <Button
                      disabled={pending}
                      variant="ghost"
                      size="sm"
                      onClick={() => void act("close")}
                    >
                      Terminer le suivi
                    </Button>
                  </>
                ))}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
