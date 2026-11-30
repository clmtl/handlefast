import type { Attribution } from "../../convex/lib/ticketActivityPolicy";
import { Badge } from "./ui/badge";

const aiLabels = {
  reply: "Répondu par l’IA",
  generated: "Généré par l’IA",
  processed: "Traité par l’IA",
  classified: "Classé par l’IA",
  triaged: "Trié par l’IA",
};

export function AttributionBadge({
  actor,
  kind = "processed",
}: {
  actor: Attribution;
  kind?: keyof typeof aiLabels;
}) {
  if (actor.type === "ai")
    return (
      <Badge variant="secondary" className="bg-primary/10 text-primary">
        {aiLabels[kind]}
      </Badge>
    );
  if (actor.type === "system") return <Badge variant="outline">Automatisation</Badge>;
  return <Badge variant="outline">{actor.name ?? "Membre de l’équipe"}</Badge>;
}
