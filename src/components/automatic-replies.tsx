import { useMutation, useQuery } from "convex/react";
import { Bot } from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { autoReplyStatuses } from "../../convex/lib/automaticReplyPolicy";
import { PROCESS_VERSION } from "../../convex/lib/savProcess";
import { AttributionBadge } from "./attribution-badge";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import { Skeleton } from "./ui/skeleton";

const button =
  "rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";

export function AutomaticReplySettings({ shopId }: { shopId: Id<"shops"> }) {
  const settings = useQuery(api.automaticReplySettings.get, { shopId });
  const setMode = useMutation(api.automaticReplySettings.save);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const saveSignature = useMutation(api.automaticReplySettings.saveSignature);
  const [signature, setSignature] = useState<string | null>(null);
  const [signatureStatus, setSignatureStatus] = useState("");
  const [savingSignature, setSavingSignature] = useState(false);
  if (!settings) return <Skeleton className="h-48 w-full" />;
  const { enabled, configured, canManage, approvalRequired, hasRules } = settings;
  const active = hasRules && !approvalRequired && enabled && configured;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <h2 className="font-semibold">Signature SAV</h2>
        </CardHeader>
        <CardContent>
          <form
            className="grid max-w-lg gap-3"
            onSubmit={async (event) => {
              event.preventDefault();
              if (signature === null) return;
              setSavingSignature(true);
              setSignatureStatus("");
              try {
                await saveSignature({ shopId, name: signature });
                setSignature(null);
                setSignatureStatus("Signature enregistrée.");
              } catch {
                setSignatureStatus("Impossible d’enregistrer la signature.");
              } finally {
                setSavingSignature(false);
              }
            }}
          >
            <label className="grid gap-1.5 text-sm font-medium">
              Nom de la personne du SAV
              <input
                className="h-9 rounded-md border bg-background px-3 text-sm font-normal focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                type="text"
                maxLength={100}
                value={signature ?? settings.signatureName ?? ""}
                disabled={!canManage || savingSignature}
                onChange={(event) => {
                  setSignature(event.target.value);
                  setSignatureStatus("");
                }}
              />
            </label>
            {canManage && (
              <Button
                className="w-fit"
                type="submit"
                disabled={
                  savingSignature ||
                  signature === null ||
                  signature.trim() === (settings.signatureName ?? "")
                }
              >
                Enregistrer la signature
              </Button>
            )}
            {signatureStatus && (
              <p role="status" className="text-sm text-muted-foreground">
                {signatureStatus}
              </p>
            )}
          </form>
        </CardContent>
      </Card>
      <Card className="gap-4">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-lg bg-primary/10 text-primary">
              <Bot className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="font-semibold">Réponses automatiques</h2>
              <p className="text-sm text-muted-foreground">
                {active
                  ? settings.parcelsEnabled
                    ? "Process 01 à 11 · Réponse après 15 min. Les retours sont suivis dans Retours en cours. Alertes après 7 jours sans mouvement ou 24 h sans contrôle après livraison. Remboursements et échanges de taille manuels."
                    : settings.closuresEnabled
                      ? "Process 01 à 10 · Après 15 min, les remerciements simples sont clôturés sans réponse. Les actions en cours restent à traiter. Les changements d’adresse e-mail et les remboursements restent manuels."
                      : settings.identificationEnabled
                        ? "Process 01 à 09 · Réponse après 15 min. Recherche de commande et récapitulatif par Gmail. L’équipe vérifie les changements d’adresse e-mail et les remboursements."
                        : settings.claimsEnabled
                          ? "Process 01 à 08 · Réponse après 15 min. Réclamations produits, relances à 6 h et 24 h et remplacements gratuits confirmés. Remboursements manuels."
                          : settings.refundsEnabled
                            ? "Process 01 à 07 · Réponse après 15 min. Les remboursements restent à valider et à effectuer par l’équipe. HandleFast confirme les opérations vérifiées dans Shopify."
                            : settings.productsEnabled
                              ? "Process 01 à 06 · Envoi après 15 min. Suivi, retours, incidents, modifications, dates de livraison et conseils avant achat. L’équipe vérifie les questions sensibles et les informations produit manquantes. Remboursements manuels."
                              : settings.deadlinesEnabled
                                ? "Process 01 à 05 · Réponse après 15 min. Livraison avant une date précise, suivi, retours, incidents et modifications. Relance Flowpallet après 6 h pour les urgences et modifications, 48 h ouvrées pour les enquêtes ordinaires. Annulation conditionnelle sur confirmation. Remboursements manuels."
                                : settings.changesEnabled
                                  ? "Suivi, retours, incidents et demandes de modification ou d’annulation. Flowpallet reçoit les demandes vérifiées sans attendre. Une relance après 6 h pour les modifications et annulations, 48 h ouvrées pour les enquêtes. Réponse au client après 15 min. Remboursements manuels."
                                  : settings.incidentsEnabled
                                    ? "Suivi, retours et incidents de livraison · Envoi après 15 minutes. Flowpallet reçoit les demandes de vérification et une relance après 48 h ouvrées sans réponse. Remboursements et échanges restent manuels."
                                    : settings.returnsEnabled
                                      ? "Suivi de commande et retours · Envoi 15 minutes après réception. Les échanges de taille, remboursements et avoirs sont à traiter par l’équipe."
                                      : "Process 01 · Où est ma commande ? Les réponses couvertes partent 15 minutes après réception. Tu peux reprendre la main avant l’envoi."
                  : !hasRules
                    ? "Aucune règle validée. Les réponses restent manuelles. Le délai de 15 minutes s’appliquera uniquement aux demandes couvertes par une règle active."
                    : "L’équipe doit valider chaque réponse avant l’envoi."}
              </p>
            </div>
          </div>
          <Badge variant="secondary">{active ? "Actif" : "Envoi manuel"}</Badge>
          {canManage && hasRules && (enabled || (!approvalRequired && configured)) && (
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setFailed(false);
                try {
                  await setMode({ shopId, enabled: !enabled, version: PROCESS_VERSION });
                } catch {
                  setFailed(true);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {enabled
                ? "Mettre en pause"
                : settings.returnsEnabled
                  ? "Activer le suivi et les retours"
                  : "Activer le process de suivi"}
            </Button>
          )}
          {failed && <p role="alert">Impossible de modifier le mode d’envoi.</p>}
        </CardHeader>
      </Card>
    </div>
  );
}

export function AutomaticReplyPanel({
  receiptId,
  showSent = true,
}: {
  receiptId: Id<"emailReceipts">;
  showSent?: boolean;
}) {
  const reply = useQuery(api.automaticReplies.forEmail, { receiptId });
  const cancel = useMutation(api.automaticReplies.cancel);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  if (!reply || (!showSent && reply.status === "sent")) return null;
  async function takeOver() {
    setBusy(true);
    setError("");
    try {
      await cancel({ receiptId });
    } catch {
      setError("L’envoi a peut-être déjà démarré. Vérifiez son statut avant de répondre.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="mt-4 rounded-lg border border-blue-600 bg-blue-50/30 p-4"
      aria-label="Réponse automatique"
    >
      <h3 className="font-semibold">
        {reply.reason === "closure_check"
          ? "Vérification de fin de conversation"
          : reply.manual
            ? "Réponse validée"
            : "Réponse automatique"}
      </h3>
      <p role="status" className="mt-2 text-sm">
        {reply.reason === "closure_check"
          ? "Clôture uniquement si tout est réglé"
          : autoReplyStatuses[reply.status]}
        {reply.scheduledAt ? (
          <>
            {" "}
            · {reply.reason === "closure_check" ? "Vérification prévue à" : "Envoi prévu à"}{" "}
            <time dateTime={new Date(reply.scheduledAt).toISOString()}>
              {new Date(reply.scheduledAt).toLocaleTimeString("fr-FR")}
            </time>
          </>
        ) : null}
        {reply.sentAt ? ` · ${new Date(reply.sentAt).toLocaleString("fr-FR")}` : ""}
      </p>
      {reply.status === "sent" && <AttributionBadge actor={reply.actor} kind="reply" />}
      {reply.status === "sent" && (
        <p className="mt-2 text-xs text-muted-foreground">
          Le service d’envoi a accepté la réponse. La réception dans la boîte du destinataire n’est
          pas confirmée ici.
        </p>
      )}
      {reply.status === "uncertain" && (
        <p className="mt-2 text-sm font-medium">
          Vérifiez votre messagerie avant un nouvel envoi pour éviter une réponse en double.
        </p>
      )}
      {reply.text && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm font-medium">
            Voir la réponse{reply.to ? ` à ${reply.to}` : ""}
          </summary>
          <p className="mt-3 whitespace-pre-wrap break-words text-sm">{reply.text}</p>
        </details>
      )}
      {reply.canCancel && (
        <button
          type="button"
          className={`${button} mt-3`}
          disabled={busy}
          onClick={() => void takeOver()}
        >
          Annuler et traiter manuellement
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
