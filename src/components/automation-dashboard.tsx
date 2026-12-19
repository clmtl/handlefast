import { useMutation, usePaginatedQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import {
  ArrowUpRight,
  Bot,
  CheckCheck,
  Clock3,
  MessageSquareWarning,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { categories } from "../../convex/lib/emailClassificationPolicy";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";

type Mail = FunctionReturnType<typeof api.automationMetrics.list>["page"][number];
type Props = {
  organizationId: Id<"organizations">;
  shops: Pick<Doc<"shops">, "name" | "_id">[];
  settings: Doc<"shopSettings">[];
  openEmail: (id: Id<"emailReceipts">, shopId: Id<"shops">) => void;
  canReview: boolean;
};

const reasons: Record<string, string> = {
  duplicate_request: "Doublon probable à rapprocher du fil principal",
  email_unavailable: "Classement incompatible avec la demande",
  protected: "Envoi protégé ou dossier déjà pris en charge",
  specialist: "Dossier spécialisé en cours",
  outside_window: "Hors délai de reprise",
  identity_mismatch: "Identité ou référence à vérifier",
  waiting_update: "En attente d’un nouvel événement",
  supplier_wait: "Suivi de la réponse logistique",
  already_sent: "Réponse déjà envoyée ou en cours",
  review_required: "Aucune réponse sûre pour toute la demande",
  queued: "Réponse préparée après réévaluation",
  sensitive_request: "Demande sensible",
  classification_review: "Catégorie à vérifier",
  classification_or_rule: "Classement incertain ou règle non applicable",
  no_authorized_rule: "Aucune règle applicable à la réception",
  automatic_unavailable: "Vérification humaine nécessaire",
  human_required: "Décision ou action humaine requise",
  human_takeover: "Prise en charge par l’équipe",
  provider_unavailable: "Service d’envoi ou IA indisponible",
  generation_unavailable: "Génération indisponible",
  change_unverified: "Modification non vérifiée",
  policy_changed: "Process modifié",
  unsafe_recipient: "Destinataire à vérifier",
  unsafe_link: "Lien à vérifier",
  invalid_reply_address: "Adresse de réponse non valide",
  cooldown_or_deadline: "Délai dépassé ou réponse trop récente",
  context_or_deadline_changed: "Contexte ou délai modifié",
  context_changed: "Contexte modifié",
  newer_message: "Nouveau message reçu",
  stale_order: "Commande à actualiser",
  return_history: "Historique du retour à vérifier",
  return_unverified: "Retour à vérifier",
  returns_disabled: "Retours non activés à la réception",
  delivery_overdue: "Délai de livraison dépassé",
  delivery_unknown: "Livraison à vérifier",
  incident_changed: "Incident modifié",
  approval_required: "Validation requise",
  tracking_unavailable: "Suivi indisponible",
  product_context: "Informations produit insuffisantes",
  product_supplier: "Produit à confirmer avec le fournisseur",
  product_changed: "Informations produit modifiées",
  supplier_unconfirmed: "Confirmation fournisseur manquante",
  automatic_or_invalid_message: "Message automatique ou non valide",
  incomplete_context: "Contexte incomplet",
  processing_interrupted: "Traitement interrompu",
  failed: "Échec d’envoi",
  uncertain: "Envoi à vérifier",
};
function label(r: Mail) {
  return (
    reasons[r.reason ?? ""] ?? (r.outcome === "manual" ? "Réponse humaine" : "Motif non enregistré")
  );
}
const date = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
function rate(count: number, base: number) {
  return base
    ? new Intl.NumberFormat("fr-FR", { style: "percent", maximumFractionDigits: 1 }).format(
        count / base,
      )
    : "—";
}
function duration(minutes: number) {
  return minutes < 60
    ? `${minutes} min`
    : Math.floor(minutes / 60) +
        " h" +
        (minutes % 60 ? ` ${String(minutes % 60).padStart(2, "0")}` : "");
}
function totals(rows: Mail[]) {
  const ai = rows.filter((r) => r.outcome === "ai");
  const pending = rows.filter((r) => r.outcome === "pending").length;
  const silent = rows.filter((r) => r.outcome === "silent" || r.outcome === "waiting").length;
  const resolved = rows.filter((r) => r.resolution).length;
  const solo = rows.filter((r) => r.resolution === "automatic").length;
  const saved = ai.filter((r) => r.replies.every((a) => a.verdict !== "incorrect")).length;
  return {
    count: rows.length,
    pending,
    ai: ai.length,
    silent,
    automated: ai.length + silent,
    base: rows.length - pending,
    resolved,
    solo,
    saved,
  };
}
function Metric({
  icon: Icon,
  label,
  value,
  detail,
}: {
  icon: typeof Bot;
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <Card className="gap-2 p-4 xl:p-5">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Icon className="size-4 shrink-0 text-primary" aria-hidden />
        {label}
      </div>
      <div className="text-3xl font-semibold tracking-tight tabular-nums">{value}</div>
      <p className="text-xs text-muted-foreground">{detail}</p>
    </Card>
  );
}
function Bar({ n, total }: { n: number; total: number }) {
  return (
    <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full bg-primary"
        style={{ width: `${total ? (100 * n) / total : 0}%` }}
      />
    </div>
  );
}

const day = 86400000;
export function AutomationDashboard({
  organizationId,
  shops,
  settings,
  openEmail,
  canReview,
}: Props) {
  const [period, setPeriod] = useState("14");
  const [shop, setShop] = useState("");
  const [minutes, setMinutes] = useState(3);
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(10);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const selected = shops.filter((s) => !shop || s._id === shop);
  const since = new Map(
    settings.map((s) => [
      s.shopId,
      period === "full" ? s.parcelsActivatedAt : s.autoReplyActivatedAt,
    ]),
  );
  const floor = now - (period === "full" ? 30 : Number(period)) * day;
  const from = Math.max(floor, Math.min(...selected.map((s) => since.get(s._id) ?? floor), now));
  const { results, status, loadMore } = usePaginatedQuery(
    api.automationMetrics.list,
    { organizationId, from: Math.floor(from / 3600000) * 3600000 },
    { initialNumItems: 10 },
  );
  useEffect(() => {
    if (status === "CanLoadMore") loadMore(10);
  }, [status, loadMore]);
  const rows = results.filter(
    (r) =>
      (!shop || r.shopId === shop) &&
      r.receivedAt >= floor &&
      (period !== "full" || r.receivedAt >= (since.get(r.shopId) ?? Infinity)),
  );
  const stats = totals(rows);
  const threads = new Set(rows.map((r) => r.conversationId ?? r.id)).size;
  const groups = [
    ["decision", "Décision ou contrôle humain"],
    ["retry", "Nouvelle vérification prévue"],
    ["improve", "Blocage potentiellement évitable"],
    ["verify", "À examiner"],
    ["duplicate", "Doublon probable"],
  ] as const;
  const buckets = groups.map(([key, title]): [string, string, Mail[]] => [
    key,
    title,
    rows.filter((r) => r.next === key),
  ]);
  const recovered = rows.filter((r) => r.recovered);
  const team = rows.filter((r) => r.outcome === "blocked" || r.outcome === "manual");
  const gaps = team.filter((r) => r.gap);
  const breakdown = new Map<string, number>();
  for (const r of team) breakdown.set(label(r), (breakdown.get(label(r)) ?? 0) + 1);
  const replies = rows.flatMap((r) => r.replies.map((a) => ({ ...a, mail: r })));
  const flagged = replies.filter((a) => a.verdict === "incorrect");
  const checked = replies.filter((a) => a.verdict);
  const followUps = replies.filter((a) => a.followUp && !a.verdict);
  const names = new Map(shops.map((s) => [s._id, s.name]));
  const options: [string, string, Mail[]][] = [
    ["all", "Tous les mails", rows],
    ...buckets,
    ["recovered", "Réponses après réévaluation", recovered],
    ["team", "Sans traitement automatique", team],
    ["gaps", "Hors process à vérifier", gaps],
    ["ai", "Réponses IA", rows.filter((r) => r.replies.length > 0)],
    [
      "follow",
      "Relances à relire",
      rows.filter((r) => r.replies.some((a) => a.followUp && !a.verdict)),
    ],
    [
      "errors",
      "Erreurs confirmées",
      rows.filter((r) => r.replies.some((a) => a.verdict === "incorrect")),
    ],
    ["solo", "Résolutions autonomes", rows.filter((r) => r.resolution === "automatic")],
  ];
  const details = filter.startsWith("reason-")
    ? team.filter((r) => label(r) === filter.slice(7))
    : (options.find(([key]) => key === filter)?.[2] ?? []);
  function show(key: string) {
    setFilter(key);
    setLimit(10);
    document.getElementById("automation-detail")?.scrollIntoView({ block: "start" });
  }
  function reset() {
    setFilter("all");
    setLimit(10);
  }
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label="Boutique à analyser"
            value={shop}
            onChange={(e) => {
              setShop(e.target.value);
              reset();
            }}
          >
            <NativeSelectOption value="">Toutes les boutiques ({shops.length})</NativeSelectOption>
            {shops.map((s) => (
              <NativeSelectOption key={s._id} value={s._id}>
                {s.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Période d’analyse"
            value={period}
            onChange={(e) => {
              setPeriod(e.target.value);
              reset();
            }}
          >
            {["7", "14", "30"].map((d) => (
              <NativeSelectOption key={d} value={d}>
                {d} derniers jours
              </NativeSelectOption>
            ))}
            <NativeSelectOption value="full">Depuis le process 11 (30 j max.)</NativeSelectOption>
          </NativeSelect>
        </div>
        <p className="text-sm text-muted-foreground">
          Depuis le {date.format(from)} · {selected.length} boutique
          {selected.length === 1 ? "" : "s"}
        </p>
      </div>
      {status !== "Exhausted" ? (
        <Card className="p-6" role="status">
          Calcul des indicateurs…
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Metric
              icon={Bot}
              label="Mails automatisés"
              value={rate(stats.automated, stats.base)}
              detail={`${stats.automated} sur ${stats.base} mails évalués`}
            />
            <Metric
              icon={CheckCheck}
              label="Résolus sans humain"
              value={rate(stats.solo, stats.resolved)}
              detail={`${stats.solo} sur ${stats.resolved} tickets résolus`}
            />
            <Metric
              icon={Clock3}
              label="Temps estimé gagné"
              value={duration(stats.saved * minutes)}
              detail={`${stats.saved} mails × ${minutes} min par réponse`}
            />
            <Metric
              icon={ShieldCheck}
              label="Erreurs confirmées"
              value={String(flagged.length)}
              detail={`${checked.length} réponses vérifiées sur ${replies.length} envois IA`}
            />
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 px-1 text-sm text-muted-foreground">
            <strong className="text-foreground">{stats.count} mails SAV reçus</strong>
            <span>{stats.ai} avec réponse IA</span>
            <span>{stats.silent} traités sans envoi</span>
            <span>{stats.pending} en cours</span>
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => show("gaps")}
            >
              {gaps.length} hors process à vérifier
            </button>
          </div>
          <Card className="gap-3 p-5">
            <h2 className="font-semibold">
              {threads} conversations distinctes · {rows.filter((r) => r.next).length} ouvertes à
              suivre
            </h2>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
              {buckets.map(([key, title, items]) => (
                <button
                  type="button"
                  className="rounded-lg border p-3 text-left hover:bg-accent"
                  key={key}
                  onClick={() => show(key)}
                >
                  <span className="block text-xl font-semibold tabular-nums">{items.length}</span>
                  <span className="text-sm">{title}</span>
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Seul le dernier mail ouvert de chaque fil est classé ici, hors envois en préparation.
              Un blocage potentiellement évitable indique une piste à vérifier, sans autoriser un
              envoi.
            </p>
            <button
              type="button"
              className="self-start text-sm font-medium hover:underline"
              onClick={() => show("recovered")}
            >
              {recovered.length} mails avec réponse IA après réévaluation
            </button>
          </Card>
          {stats.count === 0 && (
            <p className="rounded-lg bg-accent p-4 text-sm text-accent-foreground">
              Aucun mail SAV reçu avec l’automatisation active sur cette période. Les taux
              s’afficheront dès que des résultats seront disponibles.
            </p>
          )}
          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
            <Card className="min-w-0 gap-4 py-5">
              <div className="flex flex-wrap items-center justify-between gap-2 px-5">
                <h2 className="font-semibold">Résultats par boutique</h2>
                <label
                  htmlFor="minutes-per-mail"
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                >
                  Estimation par mail
                  <NativeSelect
                    id="minutes-per-mail"
                    size="sm"
                    value={minutes}
                    onChange={(e) => setMinutes(Number(e.target.value))}
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15].map((n) => (
                      <NativeSelectOption value={n} key={n}>
                        {n} min
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </label>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[565px] text-right text-sm tabular-nums">
                  <thead className="bg-muted/60 text-xs text-muted-foreground">
                    <tr>
                      {["Boutique", "Reçus", "Automatisés", "Sans humain¹", "Gain estimé"].map(
                        (t) => (
                          <th
                            key={t}
                            className="px-3 py-3 font-medium first:pl-5 first:text-left last:pr-5"
                          >
                            {t}
                          </th>
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {selected.map((s) => {
                      const t = totals(rows.filter((r) => r.shopId === s._id));
                      return (
                        <tr key={s._id} className="border-b last:border-0">
                          <th className="py-3 pl-5 text-left font-medium">{s.name}</th>
                          <td className="px-3">{t.count}</td>
                          <td className="w-36 px-3">
                            <div className="mb-1 flex justify-between gap-2">
                              <span className="text-xs text-muted-foreground">
                                {t.automated}/{t.base}
                              </span>
                              {rate(t.automated, t.base)}
                            </div>
                            <Bar n={t.automated} total={t.base} />
                          </td>
                          <td className="px-3">{t.resolved ? `${t.solo} / ${t.resolved}` : "—"}</td>
                          <td className="pr-5">{duration(t.saved * minutes)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="px-5 text-xs text-muted-foreground">
                ¹ Tickets résolus sans intervention humaine détectée sur l’ensemble des tickets
                résolus.
              </p>
            </Card>
            <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-1">
              <Card className="gap-4 p-5">
                <h2 className="font-semibold">Pourquoi l’IA n’a pas répondu</h2>
                {team.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Aucun mail passé à l’équipe sur cette période.
                  </p>
                )}
                {[...breakdown]
                  .sort((a, b) => b[1] - a[1])
                  .map(([reason, n]) => (
                    <button
                      type="button"
                      key={reason}
                      className="space-y-2 text-left text-sm hover:text-primary"
                      onClick={() => show(`reason-${reason}`)}
                    >
                      <span className="flex justify-between gap-3">
                        <span>{reason}</span>
                        <strong>{n}</strong>
                      </span>
                      <Bar n={n} total={team.length} />
                    </button>
                  ))}
                <Button variant="outline" size="sm" onClick={() => show("team")}>
                  Voir les mails concernés ({team.length})
                </Button>
              </Card>
              <Card className="gap-3 p-5">
                <h2 className="flex items-center gap-2 font-semibold">
                  <MessageSquareWarning className="size-4 text-primary" />
                  Qualité des réponses
                </h2>
                <p className="text-sm text-muted-foreground">
                  Une relance sous 48 h invite à relire la réponse. Seule l’équipe peut confirmer
                  une erreur.
                </p>
                {(
                  [
                    ["follow", "Relances à relire", followUps.length],
                    ["errors", "Erreurs confirmées", flagged.length],
                    ["ai", "Toutes les réponses IA", replies.length],
                  ] as const
                ).map(([id, title, num]) => (
                  <button
                    key={id}
                    type="button"
                    className="flex justify-between text-sm font-medium text-primary hover:underline"
                    onClick={() => show(id)}
                  >
                    {title}
                    <span>{num}</span>
                  </button>
                ))}
              </Card>
            </div>
          </div>
          <Card id="automation-detail" className="scroll-mt-24 gap-3 py-5">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5">
              <h2 className="font-semibold">Détail des mails</h2>
              <NativeSelect
                aria-label="Filtrer les résultats"
                className="max-w-[65vw]"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setLimit(10);
                }}
              >
                {options.map(([key, title, list]) => (
                  <NativeSelectOption key={key} value={key}>
                    {title} ({list.length})
                  </NativeSelectOption>
                ))}
                {filter.startsWith("reason-") && (
                  <NativeSelectOption value={filter}>{filter.slice(7)}</NativeSelectOption>
                )}
              </NativeSelect>
            </div>
            {filter === "gaps" && (
              <p className="px-5 text-sm text-muted-foreground">
                À vérifier selon les règles disponibles à la réception. Un process ajouté depuis
                peut déjà couvrir la demande.
              </p>
            )}
            {!details.length && (
              <p className="px-5 text-sm text-muted-foreground">Aucun mail dans cette sélection.</p>
            )}
            {details.slice(0, limit).map((r) => (
              <div key={r.id} className="space-y-2 border-t px-5 pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-muted-foreground">
                      {names.get(r.shopId)} · {date.format(r.receivedAt)} ·{" "}
                      {r.category ? categories[r.category] : "Non classé"}
                    </p>
                    <p className="truncate text-sm font-medium">{r.subject}</p>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => openEmail(r.id, r.shopId)}>
                    Voir le ticket <ArrowUpRight />
                  </Button>
                </div>
                {r.reassessed && (
                  <p className="text-xs text-muted-foreground">
                    {r.recovered
                      ? "Réponse après réévaluation"
                      : (reasons[r.reassessed] ?? "Réévalué")}
                    {r.retryAt ? ` · Prochain contrôle le ${date.format(r.retryAt)}` : ""}
                  </p>
                )}
                {r.replies.map((a) => (
                  <Review key={a.id} reply={a} canReview={canReview} />
                ))}
                {!r.replies.length && (
                  <p className="text-xs text-muted-foreground">
                    {
                      {
                        pending: "En cours",
                        silent: "Clôture sans réponse",
                        waiting: "Attente du client sans envoi",
                        blocked: label(r),
                        manual: `Réponse humaine · ${label(r)}`,
                        ai: "Réponse IA",
                      }[r.outcome]
                    }
                  </p>
                )}
              </div>
            ))}
            {details.length > limit && (
              <Button
                variant="outline"
                className="self-center"
                onClick={() => setLimit((n) => n + 10)}
              >
                Voir plus
              </Button>
            )}
          </Card>
          <details className="text-sm leading-6 text-muted-foreground">
            <summary className="cursor-pointer font-medium">Comment lire ces résultats ?</summary>
            <p>
              Les mails SAV reçus pendant l’activation sont comptés une seule fois, hors imports et
              copies sortantes. Les envois en préparation sont exclus du taux. Un mail automatisé a
              reçu une réponse IA ou a été classé sans envoi par le process 10.
            </p>
            <p>
              Seul le dernier mail d’un ticket résolu compte pour les résolutions. Les dossiers en
              attente du client sont exclus. Un historique incomplet ou trop long à vérifier ne
              compte pas comme autonome.
            </p>
            <p>
              Le gain est une estimation brute par mail ayant reçu une réponse IA, hors erreurs
              confirmées et traitements sans envoi. Un tiret indique un taux sans données.
            </p>
          </details>
        </>
      )}
    </div>
  );
}

function Review({ reply, canReview }: { reply: Mail["replies"][number]; canReview: boolean }) {
  const review = useMutation(api.automationMetrics.review);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function save(verdict: typeof reply.verdict | null) {
    setBusy(true);
    setError(false);
    try {
      await review({ id: reply.id, verdict: verdict ?? null });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 p-2 text-xs">
      <span className="mr-auto">
        Réponse IA · {date.format(reply.sentAt)} {reply.followUp ? "· Relance sous 48 h" : ""}
      </span>
      {reply.verdict && (
        <strong className={reply.verdict === "incorrect" ? "text-destructive" : "text-primary"}>
          {reply.verdict === "incorrect" ? "Erreur confirmée" : "Réponse correcte"}
        </strong>
      )}
      {canReview &&
        (reply.verdict ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => save(null)}>
            Annuler l’évaluation
          </Button>
        ) : (
          <>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => save("correct")}>
              Correcte
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => save("incorrect")}>
              Signaler une erreur
            </Button>
          </>
        ))}
      {error && <span role="alert">Évaluation non enregistrée.</span>}
    </div>
  );
}
