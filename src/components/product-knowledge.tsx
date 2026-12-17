import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { factLifetime } from "../../convex/lib/productPolicy";
import { Button } from "./ui/button";

export function ProductKnowledge({ receiptId }: { receiptId: Id<"emailReceipts"> }) {
  const panel = useQuery(api.productKnowledge.panel, { receiptId });
  const contact = useMutation(api.productKnowledge.contacted);
  const confirm = useMutation(api.productKnowledge.confirm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  async function perform(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await fn();
      setStatus("Enregistré.");
    } catch {
      setError("Vérifiez le contenu et actualisez le ticket. Aucune modification confirmée.");
    } finally {
      setBusy(false);
    }
  }
  if (!panel?.items.length) return null;
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
      <h3 className="font-semibold">Connaissances produit</h3>
      {panel.question && (
        <div className="space-y-2">
          <p>Question à transmettre manuellement avec la référence du modèle</p>
          <blockquote lang="en" className="border-l-2 pl-3">
            {panel.question}
          </blockquote>
          {panel.reminded ? (
            <p role="status">
              Après 6 h, vérifier la conversation et relancer une fois si nécessaire.
            </p>
          ) : panel.askedAt ? (
            <p>
              Question transmise. Rappel interne prévu le{" "}
              {new Date(panel.askedAt + 6 * 3600000).toLocaleString("fr-FR")}.
            </p>
          ) : (
            panel.edit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void perform(() => contact({ receiptId }))}
              >
                J’ai transmis la question
              </Button>
            )
          )}
        </div>
      )}
      {panel.items.map((item) => (
        <details key={`${item.id}-${item.noteAt}`} open={!!panel.question}>
          <summary className="cursor-pointer font-medium">
            {[item.title, item.label].filter(Boolean).join(" · ")}
          </summary>
          <div className="mt-2 space-y-2">
            <a href={item.url} className="underline" target="_blank" rel="noreferrer">
              Fiche Shopify vérifiée le {new Date(item.verifiedAt).toLocaleString("fr-FR")}
            </a>
            {item.evidence.map((e) => (
              <p key={e} className="text-muted-foreground">
                {e}
              </p>
            ))}
            {item.note && (
              <p>
                Confirmation fournisseur du {new Date(item.noteAt).toLocaleDateString("fr-FR")}
                {item.noteAt + factLifetime < Date.now() ? " · À revérifier" : ""}
              </p>
            )}
            {panel.edit ? (
              <form
                className="space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const note = String(new FormData(event.currentTarget).get("fact") ?? "");
                  void perform(() =>
                    confirm({ receiptId, id: item.id, note, expected: item.noteAt }),
                  );
                }}
              >
                <label className="block">
                  Faits confirmés par le fournisseur pour cette référence
                  <textarea
                    className="mt-1 block w-full rounded-md border bg-background p-2"
                    name="fact"
                    defaultValue={item.note}
                    maxLength={800}
                    rows={3}
                  />
                </label>
                <p className="text-xs text-muted-foreground">
                  Informations durables uniquement, sans données client, prix, stock ni délai.
                  Réutilisables 90 jours si la fiche reste identique. Videz le champ pour retirer la
                  confirmation.
                </p>
                <Button type="submit" size="sm" disabled={busy} variant="outline">
                  Enregistrer sans envoyer de mail
                </Button>
              </form>
            ) : (
              <p>{item.note}</p>
            )}
          </div>
        </details>
      ))}
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
    </section>
  );
}
