import { useAction, useMutation, useQuery } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import type { FlowResult } from "../../convex/lib/flowLogistics";

const button =
  "rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";
const statuses: Record<string, string> = {
  Unavailable: "Suivi indisponible",
  NotFound: "Pas encore d’information",
  InfoReceived: "Étiquette créée",
  InTransit: "En transit",
  Expired: "Suivi expiré",
  AvailableForPickup: "Disponible au retrait",
  OutForDelivery: "En livraison",
  DeliveryFailure: "Échec de livraison",
  Delivered: "Livré",
  Exception: "Incident transporteur",
  Returning: "Retour en cours",
  Returned: "Retourné",
};
const orderStatuses: Record<string, string> = {
  PAID: "Payée",
  PENDING: "Paiement en attente",
  REFUNDED: "Remboursée",
  PARTIALLY_REFUNDED: "Partiellement remboursée",
  AUTHORIZED: "Paiement autorisé",
  VOIDED: "Paiement annulé",
  FULFILLED: "Expédiée",
  UNFULFILLED: "Non expédiée",
  PARTIALLY_FULFILLED: "Partiellement expédiée",
  IN_PROGRESS: "Préparation en cours",
  ON_HOLD: "En attente",
  SCHEDULED: "Expédition planifiée",
  UNKNOWN: "Information indisponible",
};
export function OrderContext({
  receiptId,
  refreshOnOpen = true,
}: {
  receiptId: Id<"emailReceipts">;
  refreshOnOpen?: boolean;
}) {
  const context = useQuery(api.orderContext.forEmail, { receiptId });
  const lookup = useAction(api.orderContext.lookup);
  const link = useMutation(api.orderContext.link);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [results, setResults] = useState<Doc<"shopifyOrders">[]>([]);
  const [notice, setNotice] = useState("");
  const refreshed = useRef(false);
  const unmatchedReference = context?.unmatchedReference;
  useEffect(() => {
    if ((!refreshOnOpen && !unmatchedReference) || !context?.canEdit || refreshed.current) return;
    refreshed.current = true;
    setBusy(true);
    void lookup({ receiptId, name: unmatchedReference ?? undefined })
      .catch(() =>
        setError("Actualisation indisponible. Les informations affichées peuvent être anciennes."),
      )
      .finally(() => setBusy(false));
  }, [context?.canEdit, lookup, receiptId, refreshOnOpen, unmatchedReference]);
  async function perform(task: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await task();
    } catch {
      setError("Action indisponible. Réessayez dans quelques secondes.");
    } finally {
      setBusy(false);
    }
  }
  if (context === undefined)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Chargement de la commande…
      </p>
    );
  if (!context)
    return <p className="text-sm text-muted-foreground">Aucune connexion Shopify disponible.</p>;
  const selected = context.selected;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!refreshOnOpen && (
          <p className="min-w-0 flex-1 text-sm text-muted-foreground">
            Dernières informations enregistrées.
          </p>
        )}
        {context.canEdit && (
          <button
            className={button}
            type="button"
            disabled={busy}
            onClick={() =>
              void perform(() =>
                lookup({
                  receiptId,
                  name: context.selected?.name ?? context.unmatchedReference ?? undefined,
                }),
              )
            }
          >
            {busy ? "Chargement…" : "Actualiser"}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 text-sm">
          {notice}
        </p>
      )}
      {selected ? (
        <div className="mt-4 space-y-4">
          <div>
            <p className="text-xl font-semibold">{selected.name}</p>
            <p className="text-sm text-muted-foreground">
              {new Date(selected.placedAt).toLocaleDateString()} ·{" "}
              {context.mode === "automatic"
                ? context.matchedBy === "reference"
                  ? "Associée par numéro de commande"
                  : context.matchedBy === "tracking"
                    ? "Associée par numéro de suivi"
                    : context.matchedBy === "email"
                      ? "Associée par adresse email"
                      : context.matchedBy === "name"
                        ? "Associée par nom"
                        : "Associée automatiquement"
                : "Association manuelle"}
            </p>
          </div>
          {!context.identityMatches && (
            <p className="rounded-md border border-amber-600 p-3 text-sm">
              L’adresse de cette commande diffère de l’expéditeur. Vérifiez l’identité du client
              avant de communiquer ses informations.
            </p>
          )}
          {context.canEdit && !selected.cancelled && selected.financialStatus === "PAID" && (
            <PhoneChange
              key={receiptId + selected._id}
              receiptId={receiptId}
              orderId={selected._id}
            />
          )}
          <div className="flex flex-wrap gap-2 text-sm">
            <span className="rounded-full border px-3 py-1">
              {selected.cancelled
                ? "Commande annulée"
                : (orderStatuses[selected.fulfillmentStatus] ?? selected.fulfillmentStatus)}
            </span>
            <span className="rounded-full border px-3 py-1">
              {orderStatuses[selected.financialStatus] ?? selected.financialStatus}
            </span>
          </div>
          <p className="text-sm">
            Montant actuel : {selected.total} {selected.currency} · Remboursé : {selected.refunded}{" "}
            {selected.currency}
          </p>
          {selected.destination && (
            <p className="text-sm">
              Destination :{" "}
              {[selected.destination.city, selected.destination.zip, selected.destination.country]
                .filter(Boolean)
                .join(", ")}
            </p>
          )}
          <ul className="divide-y text-sm">
            {selected.items.map((item) => (
              <li key={item.id} className="py-2">
                {item.quantity} × {item.title}
                {item.variant && ` · ${item.variant}`}
                {item.sku && (
                  <span className="block text-xs text-muted-foreground">SKU : {item.sku}</span>
                )}
              </li>
            ))}
          </ul>
          {selected.detailsTruncated && (
            <p className="text-sm text-muted-foreground">
              Aperçu partiel : consultez Shopify pour tous les articles et expéditions.
            </p>
          )}
          <a
            className="inline-block text-sm text-primary underline"
            href={`https://${context.domain}/admin/orders/${selected.gid.split("/").pop()}`}
            target="_blank"
            rel="noreferrer"
          >
            Ouvrir dans Shopify
          </a>
          <p className="text-xs text-muted-foreground">
            Commande vérifiée le {new Date(selected.syncedAt).toLocaleString()}.
          </p>
          {context.canEdit && context.identityMatches && (
            <FlowPanel
              key={`${receiptId}-${selected._id}`}
              receiptId={receiptId}
              orderId={selected._id}
              numbers={context.shipments.filter((s) => s.active).map((s) => s.number)}
            />
          )}
          <div className="space-y-4">
            {context.shipments.length ? (
              context.shipments.map((shipment) => (
                <Shipment key={shipment._id} shipment={shipment} canEdit={context.canEdit} />
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                Aucun numéro de suivi fourni par Shopify.
              </p>
            )}
          </div>
          {context.canEdit && (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void perform(() => link({ receiptId, orderId: null }))}
            >
              Retirer l’association
            </button>
          )}
        </div>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">
          {context.candidates.length
            ? "Choisissez la commande concernée. Aucune association certaine n’a été trouvée."
            : "Aucune commande identifiée pour cet email."}
        </p>
      )}
      {context.canEdit && (
        <div className="mt-5 border-t pt-4">
          <label className="text-sm font-medium" htmlFor={`order-search-${receiptId}`}>
            Retrouver ou changer la commande
          </label>
          <form
            className="mt-2 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void perform(async () => {
                const result = await lookup({ receiptId, name });
                setResults(result.orders);
                setNotice(
                  result.hasMore
                    ? "Résultats partiels. Précisez le numéro de commande."
                    : result.orders.length
                      ? "Résultats trouvés. Vérifiez le client avant d’associer."
                      : "Aucune commande trouvée dans l’historique autorisé.",
                );
              });
            }}
          >
            <input
              className="min-w-0 flex-1 rounded-md border px-3 py-2 text-sm"
              id={`order-search-${receiptId}`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="#1234"
              required
              maxLength={40}
            />
            <button type="submit" className={button} disabled={busy}>
              Chercher
            </button>
          </form>
          {[...new Map([...results, ...context.candidates].map((o) => [o._id, o])).values()]
            .filter((o) => o._id !== selected?._id)
            .map((order) => (
              <button
                className={`${button} mt-2 w-full text-left`}
                type="button"
                key={order._id}
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    await link({ receiptId, orderId: order._id });
                    setResults([]);
                    setNotice("");
                  })
                }
              >
                {order.name} · {new Date(order.placedAt).toLocaleDateString()} · {order.total}{" "}
                {order.currency}
              </button>
            ))}
          {context.limited && (
            <p className="mt-2 text-xs text-muted-foreground">
              Les 25 commandes en cache sont affichées. Utilisez un numéro pour une recherche
              précise.
            </p>
          )}
          {context.mode === "manual" && (
            <button
              type="button"
              className={`${button} mt-2`}
              disabled={busy}
              onClick={() => void perform(() => link({ receiptId, orderId: null, reset: true }))}
            >
              Rétablir l’association automatique
            </button>
          )}
        </div>
      )}
    </div>
  );
}
function Shipment({ shipment, canEdit }: { shipment: Doc<"orderShipments">; canEdit: boolean }) {
  const refresh = useAction(api.orderTracking.refreshManually);
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState(false);

  async function refreshTracking() {
    setBusy(true);
    setRefreshError(false);
    try {
      setRefreshError(!(await refresh({ shipmentId: shipment._id })));
    } catch {
      setRefreshError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`rounded-md border p-3 ${shipment.active ? "" : "opacity-70"}`}>
      <h4 className="text-sm font-semibold">
        {shipment.company || "Colis"} · {statuses[shipment.status] ?? shipment.status}
        {!shipment.active && " · Ancienne expédition"}
      </h4>
      <a
        className="mt-1 inline-block break-all text-sm text-primary underline"
        href={`https://t.17track.net/en#nums=${encodeURIComponent(shipment.number)}`}
        target="_blank"
        rel="noreferrer"
      >
        {shipment.number}
      </a>
      <p className="mt-1 text-xs text-muted-foreground">
        {shipment.syncedAt
          ? `Suivi vérifié le ${new Date(shipment.syncedAt).toLocaleString()}`
          : "En attente des informations du transporteur."}
      </p>
      {canEdit && shipment.active && (
        <button
          type="button"
          className={`${button} mt-3`}
          disabled={busy}
          onClick={() => void refreshTracking()}
        >
          {busy ? "Actualisation…" : "Actualiser avec 17TRACK"}
        </button>
      )}
      {refreshError && (
        <p className="mt-2 text-xs text-destructive" role="alert">
          Impossible d’actualiser le suivi. Réessayez dans une minute.
        </p>
      )}
      <ol className="mt-3 space-y-3 border-l pl-3">
        {shipment.events.slice(0, 10).map((event) => (
          <li key={JSON.stringify(event)} className="text-sm">
            <p>{event.description || "Mise à jour transporteur"}</p>
            <p className="text-xs text-muted-foreground">
              {event.time ? new Date(event.time).toLocaleString() : "Date non fournie"}
              {event.location && ` · ${event.location}`}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}

const flowStages: Record<string, string> = {
  Shipped: "Expédition enregistrée",
  Processing: "En préparation",
  Cancel: "Annulée",
  Closed: "Clôturée",
  "Contact Support": "Contacter le support",
  Unfulfilled: "À traiter",
  Sourcing: "Approvisionnement",
  Pending: "En attente",
  "In process": "En cours",
  Completed: "Clôturé",
};
function FlowPanel({
  receiptId,
  orderId,
  numbers,
}: {
  receiptId: Id<"emailReceipts">;
  orderId: Id<"shopifyOrders">;
  numbers: string[];
}) {
  const inquiry = useQuery(api.supplierInquiries.status, { orderId });
  const read = useAction(api.flowpallet.forEmail);
  const [data, setData] = useState<FlowResult | null>();
  const [loading, setLoading] = useState(false);
  const query = async () => {
    setLoading(true);
    setData(undefined);
    try {
      setData(await read({ receiptId, orderId }));
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  };
  return (
    <section className="rounded-lg border p-3 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="font-semibold">Flowpallet</h4>
          <p className="text-xs text-muted-foreground">Logistique et dossier SAV · Consultation</p>
        </div>
        <button type="button" className={button} disabled={loading} onClick={() => void query()}>
          {loading ? "Vérification…" : data ? "Actualiser" : "Consulter"}
        </button>
      </div>
      {inquiry && (
        <p role="status">
          {inquiry.note}{" "}
          {inquiry.remindAt && (
            <>Relance au plus tôt le {new Date(inquiry.remindAt).toLocaleString("fr-FR")}.</>
          )}
        </p>
      )}
      {data === null && (
        <p role="status">
          Aucune correspondance certaine ou connexion indisponible. Vérifiez la commande dans
          Flowpallet.
        </p>
      )}
      {data && (
        <div className="space-y-2 break-words">
          <p className="font-medium">{flowStages[data.stage] ?? data.stage}</p>
          {data.trackingUnavailable && <p>Suivi indisponible. Vérifiez auprès du transporteur.</p>}
          {data.parcels.map((p) => (
            <div
              key={`${p.carrier}-${p.number}-${p.localNumber}`}
              className="space-y-1 border-t pt-2"
            >
              <p>{statuses[p.status] ?? (p.status || "Statut inconnu")}</p>
              <p>
                {p.carrier} {p.number}
              </p>
              {(p.localCarrier || p.localNumber) && (
                <p>
                  Livraison locale · {p.localCarrier} {p.localNumber}
                </p>
              )}
              {p.lastScan && (
                <p>Dernier événement le {new Date(p.lastScan).toLocaleString("fr-FR")}</p>
              )}
              {(p.degraded || p.confirmLocally) && (
                <p className="text-amber-700">Suivi en cache ou incomplet, à confirmer.</p>
              )}
              {p.number && numbers.length > 0 && !numbers.includes(p.number) && (
                <p className="text-amber-700">
                  Numéro différent de Shopify, à vérifier avant de répondre.
                </p>
              )}
            </div>
          ))}
          {data.ticketUnavailable ? (
            <p>État du dossier SAV indisponible.</p>
          ) : data.ticket ? (
            <div className="space-y-2 border-t pt-2">
              <p className="font-medium">
                Dossier SAV · {flowStages[data.ticket.status] ?? data.ticket.status}
                {data.ticket.unread ? " · Non lu" : ""}
              </p>
              {data.ticket.messages.length > 0 && (
                <details>
                  <summary className="cursor-pointer">Derniers messages internes</summary>
                  {data.ticket.messages.map((m) => (
                    <div key={`${m.date}-${m.text}`} className="mt-2 border-l-2 pl-2">
                      <p className="text-xs text-muted-foreground">{m.date}</p>
                      <p className="whitespace-pre-line">{m.text}</p>
                    </div>
                  ))}
                </details>
              )}
            </div>
          ) : (
            <p>Aucun dossier SAV actif signalé.</p>
          )}
          <p className="text-xs text-muted-foreground">
            Consulté le {new Date(data.checkedAt).toLocaleString("fr-FR")}
          </p>
        </div>
      )}
    </section>
  );
}

function PhoneChange({
  receiptId,
  orderId,
}: {
  receiptId: Id<"emailReceipts">;
  orderId: Id<"shopifyOrders">;
}) {
  const update = useAction(api.orderContext.updatePhone);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [tracking, setTracking] = useState("");
  return (
    <details className="rounded-md border p-3 text-sm">
      <summary className="cursor-pointer font-medium">Modifier le téléphone de suivi</summary>
      <form
        className="mt-3 grid gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (pending) return;
          const data = new FormData(e.currentTarget);
          setPending(true);
          setNotice("");
          setTracking("");
          try {
            const result = await update({
              receiptId,
              orderId,
              before: String(data.get("before")),
              after: String(data.get("after")),
            });
            setNotice(
              !result.shopify
                ? "Modification non confirmée. Vérifiez le message, la commande et les numéros dans Shopify avant de réessayer."
                : "Téléphone modifié dans Shopify. " +
                    (result.ticket
                      ? "Ticket Flowpallet " +
                        result.ticket +
                        " envoyé. " +
                        (result.watching ? "Suivi actif." : "Suivi à vérifier.")
                      : "Vérifiez le ticket Flowpallet et complétez la demande si nécessaire.") +
                    " Confirmation du transporteur en attente. " +
                    (result.status ? (statuses[result.status] ?? result.status) : ""),
            );
            setTracking(result.tracking ?? "");
          } catch {
            setNotice(
              "Résultat incertain. Vérifiez Shopify et Flowpallet avant toute nouvelle tentative.",
            );
          } finally {
            setPending(false);
          }
        }}
      >
        <p>
          Vérifiez le numéro de commande, le nom complet et les deux téléphones dans le message.
          Utilisez le format international, sans espaces.
        </p>
        {["before", "after"].map((key, i) => (
          <label key={key}>
            {i ? "Nouveau numéro" : "Ancien numéro"}
            <input
              name={key}
              type="tel"
              required
              pattern="[+][1-9][0-9]{7,14}"
              autoComplete="off"
              className="block w-full rounded border p-2"
            />
          </label>
        ))}
        <label>
          <input required type="checkbox" /> J’ai vérifié l’identité et la demande de changement du
          client.
        </label>
        <button disabled={pending} className={button} type="submit">
          {pending
            ? "Vérification…"
            : "Modifier dans Shopify et demander le changement à Flowpallet"}
        </button>
        {notice && <p role="status">{notice}</p>}
        {tracking && (
          <a href={tracking} className="break-all underline" target="_blank" rel="noreferrer">
            {tracking}
          </a>
        )}
      </form>
    </details>
  );
}
