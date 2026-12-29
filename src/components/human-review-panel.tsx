import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronDown, ClipboardCheck, Send, Sparkles } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { signSupportReply } from "../../convex/lib/automaticReplyPolicy";
import { REVIEW_VERSION, reviewWarnings } from "../../convex/lib/humanReviewPolicy";
import { containsPrivateOrderLink } from "../../convex/lib/savDelivery";
import { AttributionBadge } from "./attribution-badge";
import { ProductKnowledge } from "./product-knowledge";
import { Button } from "./ui/button";

export function HumanReviewPanel({
  receiptId,
  value,
}: {
  receiptId: Id<"emailReceipts">;
  value: FunctionReturnType<typeof api.humanReviews.get> | undefined;
}) {
  const titleId = useId();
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

  const { canManage, sendTarget, draftLanguageMatches, signatureName, stale } = value;
  const proposal = !stale && !review?.job ? review?.proposal : undefined;
  const generatedDraft = draftLanguageMatches ? proposal?.draftReply || undefined : undefined;
  const draft = text ?? review?.editedDraft ?? generatedDraft ?? "";
  const settled = review?.status === "resolved" || review?.status === "waiting_customer";
  const preparing = Boolean(review?.job || (!review?.proposal && needsRefresh && !error));
  const showComposer = canManage || Boolean(draft);
  const signed = signSupportReply(draft, signatureName);
  const appendedSignature = signed !== draft.trim() ? signatureName : null;
  const signatureId = `${titleId}-signature`;
  const canRegenerate = canManage && !settled && !preparing;
  const regenerate = () =>
    void perform(() => request({ receiptId }), "Impossible de préparer un brouillon.");

  const draftTitle = generatedDraft
    ? "Proposition de réponse IA"
    : showComposer
      ? "Réponse au client"
      : "Prochaine action";
  const CardIcon = showComposer || preparing ? Sparkles : ClipboardCheck;

  return (
    <div className="space-y-3">
      {value.dossier && (
        <aside className="space-y-2 rounded-xl border bg-card p-4 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong>{value.dossier.status}</strong>
            {value.dossier.due && (
              <span className="text-muted-foreground">
                Prochain contrôle le {new Date(value.dossier.due).toLocaleString("fr-FR")}
              </span>
            )}
          </div>
          {value.dossier.reason && <p>{value.dossier.reason}</p>}
          {value.dossier.links.length > 0 && (
            <p className="font-medium">Autres fils de la commande</p>
          )}
          {value.dossier.links.map((link) => (
            <a
              key={link.id}
              className="block border-t pt-2 hover:underline"
              href={`/dashboard?view=inbox&ticketShop=${value.dossier?.shop}&email=${link.id}`}
            >
              <span className="text-muted-foreground">
                {new Date(link.at).toLocaleDateString("fr-FR")} ·{" "}
                {link.state === "resolved"
                  ? "Classé"
                  : link.state === "waiting_customer"
                    ? "Attente client"
                    : "Ouvert"}
                {link.files > 0 ? ` · ${link.files} pièce(s) jointe(s)` : ""}
              </span>
              <p>{link.topic}</p>
            </a>
          ))}
        </aside>
      )}
      <ProductKnowledge key={receiptId} receiptId={receiptId} />
      {(!settled || (canManage && sendTarget)) && (
        <section
          aria-labelledby={titleId}
          className={cn(
            "overflow-hidden rounded-2xl border shadow-sm",
            showComposer || preparing ? "border-primary/35 bg-accent/70" : "bg-card",
          )}
        >
          <header className="flex items-center gap-3 border-b border-primary/15 px-4 py-4 sm:px-5">
            <span
              className={cn(
                "grid size-10 shrink-0 place-items-center rounded-xl",
                showComposer || preparing
                  ? "bg-primary text-primary-foreground"
                  : "bg-accent text-primary",
              )}
            >
              <CardIcon className="size-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base leading-snug font-semibold sm:text-lg">
                {draftTitle}
              </h2>
              {generatedDraft && draft === generatedDraft && (
                <AttributionBadge actor={{ type: "ai" }} kind="generated" />
              )}
            </div>
          </header>
          <div className="space-y-3 px-4 py-4 sm:px-5">
            {preparing && (
              <p role="status" className="text-sm text-muted-foreground">
                Préparation du brouillon…
              </p>
            )}
            {proposal?.recommendation?.action === "team" && (
              <p className="text-sm text-muted-foreground">
                Une vérification ou une action de l’équipe est nécessaire.
              </p>
            )}
            {showComposer && (
              <>
                <div className="rounded-xl border border-primary/20 bg-card focus-within:ring-2 focus-within:ring-ring">
                  <label className="block">
                    <span className="sr-only">Message au client</span>
                    <textarea
                      aria-describedby={appendedSignature ? signatureId : undefined}
                      className="block min-h-40 w-full resize-y rounded-xl bg-transparent p-3.5 text-sm leading-6 outline-none sm:min-h-44"
                      value={draft}
                      placeholder="Écrire une réponse…"
                      maxLength={6000}
                      readOnly={!canManage}
                      onChange={(event) => setText(event.target.value)}
                    />
                  </label>
                  {appendedSignature && (
                    <p
                      id={signatureId}
                      className="border-t border-primary/15 px-3.5 py-2 text-sm wrap-break-word"
                    >
                      {appendedSignature}
                    </p>
                  )}
                </div>
                {canManage && (
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    {sendTarget ? (
                      <p className="min-w-0 break-all text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">À</span> {sendTarget.to}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        L’envoi est actuellement indisponible.
                      </p>
                    )}
                    <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                      {generatedDraft && draft !== generatedDraft && (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setText(generatedDraft)}
                        >
                          Utiliser la proposition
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
                      {sendTarget && (
                        <Button
                          className="w-full sm:w-auto"
                          type="button"
                          disabled={busy || !draft.trim()}
                          onClick={() => {
                            if (containsPrivateOrderLink(signed)) {
                              setError("Retire le lien privé de commande avant l’envoi.");
                              return;
                            }
                            if (signed.length > 6000) {
                              setError(
                                "Raccourcis ta réponse pour laisser la place à la signature.",
                              );
                              return;
                            }
                            void perform(async () => {
                              await approve({
                                receiptId,
                                ...sendTarget,
                                text: signed,
                                expectedReply:
                                  generatedDraft && review
                                    ? {
                                        generatedAt: review.generatedAt,
                                        draftUpdatedAt: review.draftUpdatedAt,
                                      }
                                    : undefined,
                              });
                              setText(null);
                              setNotice("Envoi validé.");
                            }, "La réponse a changé ou l’envoi est indisponible. Vérifie le ticket.");
                          }}
                        >
                          <Send aria-hidden="true" />{" "}
                          {generatedDraft ? "Valider et envoyer" : "Envoyer"}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
            {canRegenerate && !proposal && (
              <Button
                size="sm"
                type="button"
                variant="outline"
                disabled={busy}
                onClick={regenerate}
              >
                {stale ? "Actualiser la proposition" : "Relancer la préparation"}
              </Button>
            )}
          </div>
        </section>
      )}
      {proposal && (
        <details className="group rounded-xl border bg-card text-sm">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 font-medium [&::-webkit-details-marker]:hidden">
            Aide au traitement
            <ChevronDown
              className="size-4 text-muted-foreground group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="space-y-2 border-t px-4 py-3 text-muted-foreground">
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
    </div>
  );
}
