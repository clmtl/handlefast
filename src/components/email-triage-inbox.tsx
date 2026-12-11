import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import {
  ChevronRight,
  Ellipsis,
  Inbox,
  Mail,
  SlidersHorizontal,
  Sparkles,
  Store,
} from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  type Category,
  categories,
  type Priority,
  priorities,
} from "../../convex/lib/emailClassificationPolicy";
import { AttributionBadge } from "./attribution-badge";
import { SavTicketStatus } from "./sav-ticket-status";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { Skeleton } from "./ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

const ticketTabs = {
  open: "À traiter",
  waiting_customer: "En attente",
  resolved: "Traités",
  all: "Tous",
} as const;

const otherTabs = { review: "À vérifier", other: "Hors SAV" } as const;
const buckets = { sav: "SAV", ...otherTabs } as const;
type Bucket = keyof typeof buckets;
export type InboxView = keyof typeof ticketTabs | keyof typeof otherTabs;

const emptyState: Record<InboxView, string> = {
  open: "Aucun ticket à traiter",
  waiting_customer: "Aucun ticket en attente du client",
  resolved: "Aucun ticket traité",
  all: "Aucun ticket dans cette vue",
  review: "Aucun email à vérifier",
  other: "Aucun email hors SAV",
};

const timestamp = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

type InboxShop = { _id: Id<"shops">; name: string };
type OpenTicket = (id: Id<"emailReceipts">, shopId: Id<"shops">) => void;

export function EmailTriageInbox({
  shopId,
  shops,
  organizationId,
  canCorrect,
  onShopChange,
  openEmail,
  view,
  onViewChange,
}: {
  shopId?: Id<"shops">;
  shops: InboxShop[];
  organizationId: Id<"organizations">;
  canCorrect: boolean;
  onShopChange: (selection: Id<"shops"> | "all") => void;
  openEmail: OpenTicket;
  view: InboxView;
  onViewChange: (view: InboxView) => void;
}) {
  const [asOf] = useState(Date.now);
  const scope = shopId ? { shopId } : { organizationId };
  const counts = useQuery(api.humanReviews.overview, { ...scope, asOf, ticketsOnly: true });
  const [category, setCategory] = useState<Category | "">("");
  const [priority, setPriority] = useState<Priority | "">("");
  const other = view === "review" || view === "other";
  const tabs = other ? otherTabs : ticketTabs;
  const filters = view === "all";
  const tabCounts = counts
    ? {
        open: `${counts.open}${counts.openMore ? "+" : ""}`,
        waiting_customer: `${counts.waiting}${counts.waitingMore ? "+" : ""}`,
      }
    : undefined;

  return (
    <Card className="overflow-hidden gap-0 py-0">
      <Tabs
        value={view}
        onValueChange={(value) => onViewChange(value as InboxView)}
        className="gap-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b px-4 py-3.5 sm:px-6">
          <TabsList
            aria-label={other ? "Classement des autres emails" : "Statut des tickets"}
            className="h-auto max-w-full flex-wrap justify-start gap-1.5 bg-transparent p-0 group-data-[orientation=horizontal]/tabs:h-auto"
          >
            {Object.entries(tabs).map(([value, label]) => {
              const count = tabCounts?.[value as keyof typeof tabCounts];
              return (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="min-h-9 flex-initial rounded-lg px-2.5 text-foreground/75 data-[state=active]:bg-accent data-[state=active]:text-accent-foreground data-[state=active]:shadow-none sm:px-3"
                >
                  {label}
                  {count !== undefined && (
                    <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[11px] leading-none tabular-nums">
                      {count}
                    </span>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex max-w-full items-center gap-2">
              <Store aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <NativeSelect
                aria-label="Filtrer par boutique"
                value={shopId ?? "all"}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "all") onShopChange("all");
                  else {
                    const shop = shops.find((item) => item._id === value);
                    if (shop) onShopChange(shop._id);
                  }
                }}
                className="max-w-52 bg-card"
              >
                <NativeSelectOption value="all">Toutes les boutiques</NativeSelectOption>
                {shops.map((shop) => (
                  <NativeSelectOption key={shop._id} value={shop._id}>
                    {shop.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <Button
              variant="ghost"
              className="text-muted-foreground"
              size="sm"
              onClick={() => onViewChange(other ? "open" : "review")}
            >
              {other ? <Inbox aria-hidden="true" /> : <Mail aria-hidden="true" />}
              {other ? "Tickets SAV" : "Autres emails"}
            </Button>
          </div>
        </div>
        {filters && (
          <div className="flex flex-wrap items-center gap-2 border-b bg-muted/30 px-4 py-3 sm:px-6">
            <SlidersHorizontal
              aria-hidden="true"
              className="mr-1 hidden size-4 text-muted-foreground sm:block"
            />
            <NativeSelect
              aria-label="Filtrer par catégorie"
              value={category}
              onChange={(event) => setCategory(event.target.value as Category | "")}
              className="max-w-48 bg-card"
            >
              <NativeSelectOption value="">Toutes les catégories</NativeSelectOption>
              {Object.entries(categories).map(([value, label]) => (
                <NativeSelectOption key={value} value={value}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Filtrer par importance"
              value={priority}
              onChange={(event) => setPriority(event.target.value as Priority | "")}
              className="bg-card"
            >
              <NativeSelectOption value="">Toutes les importances</NativeSelectOption>
              {Object.entries(priorities).map(([value, label]) => (
                <NativeSelectOption key={value} value={value}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {(category || priority) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setCategory("");
                  setPriority("");
                }}
              >
                Effacer les filtres
              </Button>
            )}
          </div>
        )}
        <TabsContent value={view}>
          <TriageList
            key={`${shopId ?? organizationId}:${view}:${filters ? category : ""}:${filters ? priority : ""}`}
            scope={scope}
            shops={shopId ? undefined : shops}
            canCorrect={canCorrect}
            asOf={asOf}
            view={view}
            openEmail={openEmail}
            category={filters ? category || undefined : undefined}
            priority={filters ? priority || undefined : undefined}
          />
        </TabsContent>
      </Tabs>
    </Card>
  );
}

function DraftReadyBadge({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
  const ready = useQuery(api.humanReviews.hasDraftToApprove, { receiptId });
  return ready ? (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-xs font-semibold text-accent-foreground">
      <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
      Brouillon IA à valider
    </span>
  ) : null;
}

function TriageList({
  scope,
  shops,
  canCorrect,
  asOf,
  view,
  category,
  priority,
  openEmail,
}: {
  scope: { shopId: Id<"shops"> } | { organizationId: Id<"organizations"> };
  shops?: InboxShop[];
  canCorrect: boolean;
  asOf: number;
  view: InboxView;
  category?: Category;
  priority?: Priority;
  openEmail: OpenTicket;
}) {
  const bucket = view === "review" || view === "other" ? view : "sav";
  const ticketStatus = view === "review" || view === "other" || view === "all" ? undefined : view;
  const { results, status, loadMore } = usePaginatedQuery(
    api.emailTriage.list,
    { ...scope, bucket, asOf, category, priority, ticketStatus, ticketsOnly: true },
    { initialNumItems: 25 },
  );
  const shopNames = new Map(shops?.map(({ _id, name }) => [_id, name]));
  const reclassify = useMutation(api.emailTriage.reclassify);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function move(receiptId: Id<"emailReceipts">, target: Bucket) {
    setBusy(true);
    setError("");
    try {
      await reclassify({ receiptId, bucket: target });
    } catch {
      setError("Le classement n’a pas pu être modifié.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && (
        <p role="alert" className="px-5 pt-4 text-sm text-destructive">
          {error}
        </p>
      )}
      {status === "LoadingFirstPage" ? (
        <div className="space-y-3 p-5" role="status" aria-label="Chargement des tickets">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full" />
          ))}
        </div>
      ) : (
        status === "Exhausted" &&
        !results.length && (
          <div className="grid justify-items-center gap-3 px-5 py-16 text-center">
            <span className="grid size-12 place-items-center rounded-xl bg-accent text-primary">
              <Inbox className="size-5" aria-hidden="true" />
            </span>
            <p className="text-sm font-medium">{emptyState[view]}</p>
          </div>
        )
      )}
      <ul className="divide-y">
        {results.map((email) => (
          <li
            key={bucket === "sav" ? (email.conversationId ?? email.id) : email.id}
            className="group flex items-start gap-1 pr-2 hover:bg-muted/35 sm:items-center sm:pr-4"
          >
            <button
              type="button"
              onClick={() => openEmail(email.id, email.shopId)}
              className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 py-4 pl-4 text-left outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring sm:items-center sm:pl-6 md:grid-cols-[auto_minmax(0,1fr)_auto] md:gap-x-5"
            >
              <span
                className={cn(
                  "grid size-9 shrink-0 place-items-center rounded-lg text-sm font-semibold",
                  bucket === "sav"
                    ? "bg-accent text-accent-foreground"
                    : "bg-muted text-muted-foreground",
                )}
                aria-hidden="true"
              >
                {email.from.trim().charAt(0).toUpperCase() || <Mail className="size-4" />}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[15px] leading-5 font-semibold">
                  {email.subject}
                </span>
                <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  {shopNames.has(email.shopId) && (
                    <span className="inline-flex max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                      <Store aria-hidden="true" className="size-3 shrink-0" />
                      <span className="truncate">{shopNames.get(email.shopId)}</span>
                    </span>
                  )}
                  <span className="min-w-0 truncate">{email.from}</span>
                  {email.classification && (
                    <span className="max-w-full truncate">
                      · {categories[email.classification.category]}
                    </span>
                  )}
                  {email.classificationPending && !email.classification && (
                    <span>· Classement en cours</span>
                  )}
                  {email.classification?.needsReview && (
                    <span className="rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-800">
                      Catégorie à vérifier
                    </span>
                  )}
                  {email.classification &&
                    (email.classification.priority === "high" ||
                      email.classification.priority === "urgent") && (
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 font-medium",
                          email.classification.priority === "urgent"
                            ? "bg-red-50 text-red-800"
                            : "bg-amber-50 text-amber-800",
                        )}
                      >
                        {priorities[email.classification.priority]}
                      </span>
                    )}
                </span>
                {email.snippet && (
                  <span className="mt-1.5 block truncate text-sm text-muted-foreground">
                    {email.snippet}
                  </span>
                )}
              </span>
              <span className="col-start-2 flex min-w-0 flex-wrap items-center gap-2 md:col-start-3 md:flex-col md:items-end md:gap-1.5">
                {email.ticketStatus && <SavTicketStatus status={email.ticketStatus} />}
                {email.draftCandidate && <DraftReadyBadge receiptId={email.id} />}
                {Boolean(email.replyAuthors?.length) && (
                  <span className="flex flex-wrap gap-1 md:max-w-52 md:justify-end">
                    {email.replyAuthors?.map(({ profileId, actor }) => (
                      <AttributionBadge key={profileId} actor={actor} kind="reply" />
                    ))}
                  </span>
                )}
                {email.replyBy &&
                  (email.replyBy.type !== "human" || !email.replyAuthors?.length) && (
                    <AttributionBadge actor={email.replyBy} kind="reply" />
                  )}
                <time
                  className="whitespace-nowrap text-xs text-muted-foreground"
                  dateTime={new Date(email.receivedAt).toISOString()}
                >
                  {timestamp.format(email.receivedAt)}
                </time>
              </span>
            </button>
            {canCorrect ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="mt-2 shrink-0 text-muted-foreground sm:mt-0"
                    aria-label={`Déplacer ${email.subject}`}
                    disabled={busy}
                  >
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {Object.entries(buckets)
                    .filter(([value]) => value !== bucket)
                    .map(([value, label]) => (
                      <DropdownMenuItem
                        key={value}
                        onSelect={() => void move(email.id, value as Bucket)}
                      >
                        Déplacer vers {label}
                      </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <ChevronRight
                className="mt-5 size-4 shrink-0 text-muted-foreground sm:mt-0"
                aria-hidden="true"
              />
            )}
          </li>
        ))}
      </ul>
      {(status === "CanLoadMore" || status === "LoadingMore") && (
        <div className="flex justify-center border-t p-4">
          <Button
            variant="outline"
            disabled={status === "LoadingMore"}
            onClick={() => loadMore(25)}
          >
            Afficher la suite
          </Button>
        </div>
      )}
    </>
  );
}
