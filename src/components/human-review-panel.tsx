import { useMutation, useQuery } from "convex/react";
import { Check, Clock3, Reply, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { signSupportReply } from "../../convex/lib/automaticReplyPolicy";
import {
  type PostReplyStatus,
  REVIEW_VERSION,
  reviewStatuses,
  reviewWarnings,
  suggestedStatus,
} from "../../convex/lib/humanReviewPolicy";
import { AttributionBadge } from "./attribution-badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";

export function HumanReviewPanel({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
  const value = useQuery(api.humanReviews.get, { receiptId });
  const setStatus = useMutation(api.humanReviews.setStatus);
  const request = useMutation(api.humanReviews.request);
  const refresh = useMutation(api.humanReviews.refreshIfNeeded);
  const saveDraft = useMutation(api.humanReviews.saveDraft);
  const approve = useMutation(api.automaticReplies.approveManual);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [approval, setApproval] = useState<{
    from: string;
    to: string;
    text: string;
    workflowRevision?: number;
    ticketStatusAfterReply: PostReplyStatus;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const editor = useRef<HTMLTextAreaElement>(null);
  const refreshed = useRef(false);
  const existingReview = value?.review;
  useEffect(() => {
    if (
      !value?.canManage ||
      !existingReview ||
      existingReview.job ||
      refreshed.current ||
      (!value.stale && (existingReview.proposal?.version ?? 0) >= REVIEW_VERSION) ||
      existingReview.status === "resolved"
    )
      return;
    refreshed.current = true;
    void refresh({ receiptId }).catch(() => undefined);
  }, [existingReview, receiptId, refresh, value?.canManage, value?.stale]);

  useEffect(() => {
    if (editing) editor.current?.focus();
  }, [editing]);

  async function perform(action: () => Promise<unknown>, failure: string) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  if (!value?.review)
    return notice ? (
      <p role="status" className="text-sm">
        {notice}
      </p>
    ) : null;
  const {
    review,
    canManage,
    sendTarget,
    draftLanguageMatches,
    suggestedDraft,
    suggestedStepPending,
    signatureName,
    workflowRevision,
    stale,
  } = value;
  const resolved = review.status === "resolved";
  const waiting = review.status === "waiting_customer";
  const proposal =
    draftLanguageMatches && !suggestedStepPending ? review.proposal?.draftReply : undefined;
  const draft = text ?? review.editedDraft ?? proposal ?? suggestedDraft ?? "";
  const recommendation = !stale && !review.job ? review.proposal?.recommendation : undefined;
  const proposedStatus = suggestedStatus(recommendation?.action);
  const statusToValidate =
    proposedStatus && proposedStatus !== review.status ? proposedStatus : undefined;
  const suggestedActions = {
    reply: "Réponse à préparer",
    team: "L’équipe doit agir",
    wait_customer: "Réponse du client attendue",
    resolve: "Clôture suggérée",
  };

  return (
    <section aria-label="Actions sur la conversation" className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        {resolved && (
          <span className="mr-auto text-sm font-medium text-muted-foreground">Traitée</span>
        )}
        {waiting && (
          <span className="mr-auto text-sm font-medium text-muted-foreground">
            En attente du client
          </span>
        )}
        {canManage && !resolved && !waiting && !editing && (
          <Button
            onClick={() => {
              setNotice("");
              setEditing(true);
            }}
          >
            <Reply aria-hidden="true" /> {draft ? "Ouvrir le brouillon" : "Répondre"}
          </Button>
        )}
        {canManage && !resolved && !editing && (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void perform(
                () => setStatus({ receiptId, status: waiting ? "open" : "waiting_customer" }),
                "Impossible de changer le statut.",
              )
            }
          >
            {waiting ? <RotateCcw aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
            {waiting ? "Reprendre" : "Mettre en attente du client"}
          </Button>
        )}
        {canManage && !editing && (
          <Button
            variant={resolved ? "ghost" : "outline"}
            disabled={busy}
            onClick={() => {
              setNotice("");
              void perform(
                () => setStatus({ receiptId, status: resolved ? "open" : "resolved" }),
                "Impossible de changer le statut.",
              );
            }}
          >
            {resolved ? <RotateCcw aria-hidden="true" /> : <Check aria-hidden="true" />}
            {resolved ? "Rouvrir" : "Marquer comme traitée"}
          </Button>
        )}
      </div>
      {recommendation && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm">
          <AttributionBadge actor={{ type: "ai" }} kind="generated" />
          <span className="font-medium">{suggestedActions[recommendation.action]}</span>
          {suggestedStepPending && recommendation.action === "reply" && (
            <span className="text-muted-foreground">Valide l’étape proposée dans Process SAV.</span>
          )}
          {canManage && statusToValidate && review.generatedAt && (
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() =>
                void perform(
                  () =>
                    setStatus({
                      receiptId,
                      status: statusToValidate,
                      expectedProposalAt: review.generatedAt,
                    }),
                  "La proposition a changé. Vérifie le ticket avant de valider.",
                )
              }
            >
              {statusToValidate === "waiting_customer"
                ? "Valider l’attente client"
                : statusToValidate === "resolved"
                  ? "Valider la clôture"
                  : "Valider la prise en charge"}
            </Button>
          )}
        </div>
      )}
      {review.proposal && !stale && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer font-medium">
            Aide au traitement{" "}
            {review.proposal.source === "ai" && (
              <AttributionBadge actor={{ type: "ai" }} kind="generated" />
            )}
          </summary>
          <div className="mt-2 space-y-2 text-muted-foreground">
            <p>{review.proposal.summary}</p>
            <p className="whitespace-pre-wrap">{review.proposal.solution}</p>
            {Boolean(
              review.proposal.missingInformation.length || review.proposal.warnings.length,
            ) && (
              <ul className="list-disc space-y-1 pl-5">
                {[
                  ...new Set([
                    ...review.proposal.missingInformation,
                    ...review.proposal.warnings.map((warning) => reviewWarnings[warning]),
                  ]),
                ].map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        </details>
      )}
      {review.job && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          Préparation du brouillon…
        </p>
      )}
      {editing && (
        <div className="space-y-3">
          <label className="block text-sm font-medium">
            Réponse{" "}
            {proposal && draft === proposal && (
              <AttributionBadge actor={{ type: "ai" }} kind="generated" />
            )}
            <textarea
              ref={editor}
              className="mt-2 min-h-36 w-full rounded-lg border bg-background p-3 text-sm leading-6 font-normal focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              value={draft}
              maxLength={6000}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {review.draftLocale && draftLanguageMatches && (
            <p className="text-xs text-muted-foreground">
              Langue du brouillon : {review.draftLocale}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {proposal && draft !== proposal && (
              <Button variant="outline" onClick={() => setText(proposal)}>
                Utiliser le brouillon proposé
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={busy || Boolean(review.job)}
              onClick={() =>
                void perform(() => request({ receiptId }), "Impossible de préparer un brouillon.")
              }
            >
              Régénérer la proposition
            </Button>
            {sendTarget && (
              <Button
                disabled={busy || !draft.trim()}
                onClick={() => {
                  const signed = signSupportReply(draft, signatureName);
                  if (signed.length > 6000) {
                    setError("Raccourcis ta réponse pour laisser la place à la signature.");
                    return;
                  }
                  setError("");
                  setApproval({
                    ...sendTarget,
                    text: signed,
                    workflowRevision,
                    ticketStatusAfterReply: recommendation?.afterReply ?? "in_progress",
                  });
                }}
              >
                Vérifier l’envoi
              </Button>
            )}
            <Button
              variant="outline"
              disabled={busy || text === null}
              onClick={() =>
                void perform(async () => {
                  await saveDraft({ receiptId, draft });
                  setEditing(false);
                  setNotice("Brouillon enregistré.");
                }, "Impossible d’enregistrer le brouillon.")
              }
            >
              Enregistrer le brouillon
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              Fermer le brouillon
            </Button>
          </div>
        </div>
      )}
      {notice && (
        <p role="status" className="mt-2 text-sm">
          {notice}
        </p>
      )}
      {error && !approval && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={approval !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setApproval(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Confirmer l’envoi</DialogTitle>
            <DialogDescription className="break-all">
              De {approval?.from}
              <br />À {approval?.to}
            </DialogDescription>
          </DialogHeader>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">
            {approval?.text}
          </p>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          {approval && (
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Statut après l’envoi</p>
              <NativeSelect
                aria-label="Statut après l’envoi"
                value={approval.ticketStatusAfterReply}
                disabled={busy}
                onChange={(event) => {
                  const status = event.target.value as PostReplyStatus;
                  setApproval({ ...approval, ticketStatusAfterReply: status });
                }}
              >
                {(["waiting_customer", "in_progress", "resolved"] as const).map((status) => (
                  <NativeSelectOption key={status} value={status}>
                    {reviewStatuses[status]}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setApproval(null);
                setError("");
              }}
            >
              Annuler
            </Button>
            <Button
              disabled={busy || !approval}
              onClick={() => {
                if (!approval) return;
                void perform(async () => {
                  await approve({ receiptId, ...approval });
                  setApproval(null);
                  setEditing(false);
                  setText(null);
                  setNotice("Envoi validé.");
                }, "L’envoi est indisponible ou a déjà été validé.");
              }}
            >
              Confirmer et envoyer
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
