import { useMutation, useQuery } from "convex/react";
import { Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { signSupportReply, statusAfterManualReply } from "../../convex/lib/automaticReplyPolicy";
import { REVIEW_VERSION, reviewStatuses, reviewWarnings } from "../../convex/lib/humanReviewPolicy";
import { AttributionBadge } from "./attribution-badge";
import { Button } from "./ui/button";

export function HumanReviewPanel({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
  const value = useQuery(api.humanReviews.get, { receiptId });
  const request = useMutation(api.humanReviews.request);
  const refresh = useMutation(api.humanReviews.refreshIfNeeded);
  const saveDraft = useMutation(api.humanReviews.saveDraft);
  const approve = useMutation(api.automaticReplies.approveManual);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const refreshed = useRef(false);
  const review = value?.review;
  const needsRefresh = Boolean(
    value?.canManage &&
      !review?.job &&
      review?.status !== "resolved" &&
      review?.status !== "waiting_customer" &&
      (value.stale || (review?.proposal?.version ?? 0) < REVIEW_VERSION),
  );

  useEffect(() => {
    if (!needsRefresh || refreshed.current) return;
    refreshed.current = true;
    void refresh({ receiptId }).catch(() => {
      setError("Impossible de préparer la réponse proposée.");
    });
  }, [needsRefresh, receiptId, refresh]);

  async function perform(action: () => Promise<unknown>, failure: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  if (!value) {
    return notice ? (
      <p role="status" className="text-sm text-muted-foreground">
        {notice}
      </p>
    ) : null;
  }

  const {
    canManage,
    sendTarget,
    draftLanguageMatches,
    suggestedDraft,
    stepRequiresConfirmation,
    signatureName,
    workflowRevision,
    stale,
  } = value;
  const proposal = !stale && !review?.job ? review?.proposal : undefined;
  const recommendation = proposal?.recommendation;
  const generatedDraft =
    draftLanguageMatches && !stepRequiresConfirmation
      ? proposal?.draftReply || undefined
      : undefined;
  const draft = text ?? review?.editedDraft ?? generatedDraft ?? suggestedDraft ?? "";
  const settled = review?.status === "resolved" || review?.status === "waiting_customer";
  const preparing = Boolean(review?.job || (!review?.proposal && needsRefresh && !error));
  const canCompose =
    !settled &&
    !preparing &&
    !stepRequiresConfirmation &&
    (!recommendation || recommendation.action === "reply" || Boolean(text ?? review?.editedDraft));
  const showComposer = canCompose && (canManage || Boolean(draft));
  const afterReply = statusAfterManualReply(
    draft,
    signatureName,
    generatedDraft,
    recommendation?.afterReply,
    suggestedDraft,
  );
  const signed = signSupportReply(draft, signatureName);
  const canRegenerate = canManage && !settled && !preparing && !stepRequiresConfirmation;
  const regenerate = () =>
    void perform(() => request({ receiptId }), "Impossible de préparer un brouillon.");

  return (
    <section
      aria-label="Réponse au client"
      className="space-y-3 rounded-xl border bg-card p-4 sm:p-5"
    >
      {preparing && (
        <p role="status" className="text-sm text-muted-foreground">
          Préparation du brouillon…
        </p>
      )}
      {!settled && !preparing && stepRequiresConfirmation && (
        <p className="text-sm">
          Confirme l’action effectuée dans{" "}
          <a className="font-medium underline" href="#sav-ticket-process">
            Process SAV
          </a>{" "}
          pour préparer la réponse.
        </p>
      )}
      {!settled &&
        !preparing &&
        !stepRequiresConfirmation &&
        recommendation &&
        recommendation.action !== "reply" &&
        !showComposer && (
          <p className="text-sm text-muted-foreground">
            {recommendation.action === "team"
              ? "Une vérification ou une action de l’équipe est nécessaire."
              : "Consulte la proposition avant de poursuivre le traitement."}
          </p>
        )}
      {stale && !preparing && !settled && (
        <p className="text-sm text-muted-foreground">Actualise la proposition avant l’envoi.</p>
      )}
      {showComposer && (
        <div className="space-y-3">
          <label className="block text-sm font-medium">
            {generatedDraft && draft === generatedDraft ? (
              <>
                Réponse proposée <AttributionBadge actor={{ type: "ai" }} kind="generated" />
              </>
            ) : (
              "Brouillon de réponse"
            )}
            <textarea
              className="mt-2 min-h-36 w-full rounded-lg border bg-background p-3 text-sm leading-6 font-normal focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              value={draft}
              placeholder="Écrire une réponse…"
              maxLength={6000}
              readOnly={!canManage}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {canManage && (
            <>
              {sendTarget && (
                <p className="break-all text-xs text-muted-foreground">
                  À {sendTarget.to}
                  {draft.trim() && (
                    <> · Après l’envoi, {reviewStatuses[afterReply].toLowerCase()}</>
                  )}
                </p>
              )}
              {review && !sendTarget && (
                <p className="text-xs text-muted-foreground">
                  L’envoi est actuellement indisponible.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {sendTarget && (
                  <Button
                    type="button"
                    disabled={busy || !review || stale || !draft.trim()}
                    onClick={() => {
                      if (!review) return;
                      if (signed.length > 6000) {
                        setError("Raccourcis ta réponse pour laisser la place à la signature.");
                        return;
                      }
                      void perform(async () => {
                        await approve({
                          receiptId,
                          ...sendTarget,
                          text: signed,
                          workflowRevision,
                          expectedReply: {
                            generatedAt: review.generatedAt,
                            draftUpdatedAt: review.draftUpdatedAt,
                          },
                        });
                        setText(null);
                        setNotice("Envoi validé.");
                      }, "La réponse a changé ou l’envoi est indisponible. Vérifie le ticket.");
                    }}
                  >
                    <Send aria-hidden="true" /> Valider et envoyer
                  </Button>
                )}
                {text !== null && review && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await saveDraft({ receiptId, draft });
                        setText(null);
                        setNotice("Brouillon enregistré.");
                      }, "Impossible d’enregistrer le brouillon.")
                    }
                  >
                    Enregistrer le brouillon
                  </Button>
                )}
                {generatedDraft && draft !== generatedDraft && (
                  <Button type="button" variant="ghost" onClick={() => setText(generatedDraft)}>
                    Utiliser la proposition
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {proposal && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Aide au traitement</summary>
          <div className="mt-2 space-y-2 text-muted-foreground">
            <p>{proposal.summary}</p>
            <p className="whitespace-pre-wrap">{proposal.solution}</p>
            {Boolean(proposal.missingInformation.length || proposal.warnings.length) && (
              <ul className="list-disc space-y-1 pl-5">
                {[
                  ...new Set([
                    ...proposal.missingInformation,
                    ...proposal.warnings.map((warning) => reviewWarnings[warning]),
                  ]),
                ].map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {canRegenerate && (
              <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={regenerate}>
                Régénérer la proposition
              </Button>
            )}
          </div>
        </details>
      )}
      {canRegenerate && !proposal && (
        <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={regenerate}>
          {stale ? "Actualiser la proposition" : "Relancer la préparation"}
        </Button>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
