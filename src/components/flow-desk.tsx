import { useQuery } from "convex/react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";

const groups = [
  "Décision requise",
  "Incident de livraison",
  "Attente fournisseur",
  "Attente client",
  "Automatisation",
  "Traité",
];
const date = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
export function FlowDesk({
  organizationId,
  shopId,
  openEmail,
}: {
  organizationId: Id<"organizations">;
  shopId?: Id<"shops">;
  openEmail: (id: Id<"emailReceipts">, s: Id<"shops">) => void;
}) {
  const rows = useQuery(api.flowWatch.desk, { organizationId, shopId });
  const [filter, setFilter] = useState("");
  if (!rows?.length) return null;
  const matches = rows.filter((r) => !filter || r.group === filter);
  return (
    <details className="border-b bg-muted/20 px-4 py-3 text-sm sm:px-6">
      <summary className="cursor-pointer font-medium">
        Suivi Flowpallet · {rows.length} dossiers{" "}
        <span className="ml-2 text-muted-foreground">
          {rows.filter((r) => r.group === groups[0]).length} à vérifier
        </span>
      </summary>
      <div className="my-3 flex flex-wrap gap-1">
        {["", ...groups].map((g) => (
          <Button
            key={g}
            aria-pressed={filter === g}
            variant={filter === g ? "default" : "outline"}
            size="sm"
            onClick={() => setFilter(g)}
          >
            {g || "Tous"} · {rows.filter((r) => !g || r.group === g).length}
          </Button>
        ))}
      </div>
      <div className="max-h-96 overflow-auto divide-y">
        {matches.map((r) => (
          <div className="grid items-center gap-2 py-3 md:grid-cols-[1fr_2fr_1fr_auto]" key={r.id}>
            <div>
              <strong>{r.order}</strong> · {r.shop}
              <div className="text-xs text-muted-foreground">{r.group}</div>
            </div>
            <div>
              {r.reason}
              {r.excerpt && (
                <p className="my-1 text-xs break-words">
                  <strong>{r.human ? "Fournisseur" : "Assistant Flowpallet"}</strong> · {r.excerpt}
                </p>
              )}
              <div className="text-xs text-muted-foreground">
                {r.checked
                  ? "Dernier contrôle le " + date.format(r.checked)
                  : "Premier contrôle en attente"}
              </div>
            </div>
            <div>
              {r.next}
              {r.at && <div className="text-xs tabular-nums">{date.format(r.at)}</div>}
            </div>
            <div className="flex items-center gap-3">
              {r.receipt && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => r.receipt && openEmail(r.receipt, r.shopId)}
                >
                  Ticket
                </Button>
              )}
              <a
                className="underline underline-offset-4"
                href={
                  "https://app.flowpallet.com/after-sale-detail/edit/" +
                  encodeURIComponent(r.ticket)
                }
                target="_blank"
                rel="noreferrer"
              >
                Fournisseur
              </a>
            </div>
          </div>
        ))}
        {matches.length === 0 && (
          <p className="py-3 text-muted-foreground">Aucun dossier dans cette catégorie.</p>
        )}
      </div>
    </details>
  );
}
