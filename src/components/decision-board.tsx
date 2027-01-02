import { useMutation, useQuery } from "convex/react";
import { ArrowUpRight, Check, Clock3, Paperclip, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const labels = {
  action: "À traiter",
  proposal: "Propositions",
  reply: "Réponses",
  review: "À examiner",
  follow: "Suivi automatique",
  done: "Avis donnés",
};
const tabs = Object.keys(labels) as (keyof typeof labels)[];
const time = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const money = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
export function DecisionBoard({
  organizationId,
  openEmail,
}: {
  organizationId: Id<"organizations">;
  openEmail: (id: Id<"emailReceipts">, shop: Id<"shops">) => void;
}) {
  const data = useQuery(api.decisionDesk.list, { organizationId });
  const review = useMutation(api.decisionDesk.review);
  const [tab, setTab] = useState<keyof typeof labels>("action");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  if (!data) return <Skeleton className="h-52 w-full" />;
  const select = (key: keyof typeof labels) =>
    data.items.filter((row) => {
      const stage = row.reviewed ? "done" : row.plan.group;
      return key === "action" ? stage !== "follow" && stage !== "done" : stage === key;
    });
  const rows = select(tab).sort(
    (a, b) =>
      Number(a.answered) - Number(b.answered) ||
      (a.plan.deadline ?? Infinity) - (b.plan.deadline ?? Infinity) ||
      Number(b.escalated) - Number(a.escalated) ||
      a.shop.localeCompare(b.shop),
  );
  return (
    <section className="mx-auto max-w-5xl space-y-5">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Décisions SAV</h1>
        <p className="text-sm text-muted-foreground">
          Dossiers signalés par les boutiques activées. Valider une proposition enregistre un avis
          interne. Les paiements, renvois et messages restent séparés.
        </p>
      </header>
      <nav aria-label="Filtrer les décisions" className="flex flex-wrap gap-2">
        {tabs.map((k) => (
          <Button
            key={k}
            size="sm"
            variant={k === tab ? "default" : "outline"}
            aria-pressed={k === tab}
            onClick={() => setTab(k)}
          >
            {labels[k]} <span className="font-semibold tabular-nums">{select(k).length}</span>
          </Button>
        ))}
      </nav>
      {data.limited && (
        <p className="text-sm">
          Vue limitée aux 100 derniers tickets ouverts. Consultez les tickets SAV pour les dossiers
          plus anciens.
        </p>
      )}
      {feedback && (
        <p className="text-sm" role="status">
          {feedback}
        </p>
      )}
      {!rows.length && (
        <Card className="p-8 text-center text-sm">Aucun dossier dans cette sélection.</Card>
      )}
      {rows.map((x) => (
        <Card key={x.id} className="gap-3 p-5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">
              {x.shop} {x.name}
            </h2>
            <span className="rounded-md bg-secondary px-2 py-1 text-xs">
              {x.reviewed ? labels.done : labels[x.plan.group]}
            </span>
            {!!x.checked && !x.answered && (
              <span className="font-medium text-destructive">Réponse à vérifier</span>
            )}
            {x.escalated && (
              <span className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
                <TriangleAlert className="size-4" />
                Alerte 72 h
              </span>
            )}
            {x.monitored && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Clock3 className="size-4" />
                Enquête surveillée
              </span>
            )}
            {x.plan.deadline && (
              <span className="ml-auto text-xs">
                Échéance à confirmer le{" "}
                {new Date(x.plan.deadline).toLocaleDateString("fr-FR", { timeZone: "UTC" })}
              </span>
            )}
          </div>
          <div className="space-y-1 leading-relaxed">
            <p>{x.plan.summary}</p>
            <p className="font-medium">{x.plan.next}</p>
          </div>
          <div className="space-y-1 text-sm text-muted-foreground">
            {x.plan.stock && <p>{x.plan.stock}</p>}
            {x.plan.proof && <p>{x.plan.proof}</p>}
            {x.plan.payment && (
              <p>
                {x.plan.payment}
                {x.plan.cents !== undefined && (
                  <strong className="text-foreground">
                    {" "}
                    · Montant indicatif {money.format(x.plan.cents / 100)}
                  </strong>
                )}
              </p>
            )}
          </div>
          {x.plan.draft && (
            <details className="rounded-lg bg-muted p-3">
              <summary className="cursor-pointer font-medium">Brouillon à relire</summary>
              <p className="mt-2 whitespace-pre-wrap">{x.plan.draft}</p>
            </details>
          )}
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <Button size="sm" variant="outline" onClick={() => openEmail(x.id, x.shopId)}>
              Ouvrir le fil <ArrowUpRight />
            </Button>
            {x.files.map((file, i) => (
              <Button
                key={file}
                variant="ghost"
                size="sm"
                onClick={() => openEmail(file, x.shopId)}
              >
                <Paperclip />
                Message joint {i + 1}
              </Button>
            ))}
            {x.links.map((id, i) => (
              <Button key={id} size="sm" variant="ghost" onClick={() => openEmail(id, x.shopId)}>
                Fil lié {i + 1}
              </Button>
            ))}
            {x.checked > 0 && (
              <span className="text-xs text-muted-foreground">
                Vérifié le {time.format(x.checked)}
              </span>
            )}
            {data.manage && x.plan.group === "proposal" && (
              <Button
                className="ml-auto"
                size="sm"
                disabled={busy}
                variant={x.reviewed ? "outline" : "default"}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await review({ id: x.id, checked: x.checked, accept: !x.reviewed });
                    setFeedback(
                      x.reviewed
                        ? "Avis retiré."
                        : "Avis enregistré. Aucun envoi ni paiement effectué.",
                    );
                  } catch {
                    setFeedback(
                      "Le dossier a changé ou l’accès est limité. Vérifiez le fil avant de poursuivre.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Check />
                {x.reviewed ? "Retirer l’avis" : "Valider la proposition"}
              </Button>
            )}
          </div>
        </Card>
      ))}
    </section>
  );
}
