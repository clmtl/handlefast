import { useAction, useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { gmailReadScope, loadGoogleAuthorization } from "@/lib/gmail-history";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";

const errors: Record<string, string> = {
  mailbox: "Le compte sélectionné ne correspond pas à la boîte de cette boutique.",
  authorization: "Accès Google expiré ou refusé. Reconnectez la boîte.",
  permissions:
    "Google n’a pas autorisé la lecture et l’envoi. Vérifiez les autorisations du compte.",
  linked: "Cette boîte est déjà associée à une autre boutique.",
  offline:
    "Google n’a pas fourni l’accès hors connexion. Retirez l’accès de HandleFast dans votre compte Google puis reconnectez la boîte.",
  paused: "Vérifiez l’adresse SAV et réactivez la réception pour reprendre.",
  send: "Le dernier envoi a rencontré une erreur. Vérifiez les messages envoyés dans Gmail avant de réessayer.",
  popup:
    "La fenêtre Google a été fermée ou bloquée. Autorisez les fenêtres pop-up, puis réessayez.",
  unavailable: "Gmail indisponible. Réessayez ou reconnectez la boîte.",
};
type Connection = FunctionReturnType<typeof api.emailInbox.connection>;
export function GmailDirect({
  shopId,
  connection,
}: {
  shopId: Id<"shops">;
  connection: Connection;
}) {
  const {
    gmailClientId,
    gmailReady,
    gmailMailbox,
    canManage,
    enabled,
    supportEmail,
    gmailDirect: direct,
  } = connection;
  const [oauth, setOauth] = useState<Awaited<ReturnType<typeof loadGoogleAuthorization>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connect = useAction(api.gmailConnections.connect);
  const disconnect = useMutation(api.gmailConnections.disconnect);
  const retry = useMutation(api.gmailConnections.retry);
  useEffect(() => {
    if (gmailClientId && gmailReady)
      void loadGoogleAuthorization().then(setOauth, () => setError("unavailable"));
  }, [gmailClientId, gmailReady]);
  async function perform(task: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try {
      await task();
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "unavailable");
    } finally {
      setBusy(false);
    }
  }
  function authorize() {
    if (!oauth || !gmailClientId) return;
    const failed = () => {
      setBusy(false);
      setError("popup");
    };
    setError("");
    setBusy(true);
    try {
      oauth
        .initCodeClient({
          client_id: gmailClientId,
          scope: `${gmailReadScope} https://www.googleapis.com/auth/gmail.send`,
          include_granted_scopes: false,
          select_account: true,
          ux_mode: "popup",
          callback: ({ code }) =>
            code
              ? void perform(() => connect({ shopId, code, origin: window.location.origin }))
              : failed(),
          error_callback: failed,
        })
        .requestCode();
    } catch {
      failed();
    }
  }
  const problem = error || direct?.problem || direct?.sendProblem;
  return (
    <Card className="gap-3">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">Gmail direct</CardTitle>
        {direct && (
          <Badge variant={problem ? "destructive" : "secondary"}>
            {!enabled
              ? "En pause"
              : problem
                ? "À vérifier"
                : direct.lastSync
                  ? "Connecté"
                  : "Synchronisation…"}
          </Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {canManage && supportEmail && (
          <p className="break-all">
            Compte Google et adresse d’envoi · <strong>{gmailMailbox ?? supportEmail}</strong>
          </p>
        )}
        {direct ? (
          <>
            <p>
              Les messages reçus et envoyés sont synchronisés en arrière-plan. Les réponses partent
              du compte Gmail connecté et les clients répondent directement à cette boîte.
            </p>
            <p className="text-muted-foreground" role="status">
              {direct.lastSync
                ? `Dernière synchronisation le ${new Date(direct.lastSync).toLocaleString("fr-FR")}`
                : "Récupération des dernières 24 heures…"}
            </p>
            {direct.lastSkipped && (
              <p role="alert">
                Un message de plus de 25 Mo reste à consulter dans Gmail depuis le{" "}
                {new Date(direct.lastSkipped).toLocaleDateString("fr-FR")}.
              </p>
            )}
          </>
        ) : !supportEmail || !enabled ? (
          <p>Enregistrez l’adresse SAV et activez la réception ci-dessous.</p>
        ) : (
          <p>
            Connectez la boîte dédiée à cette boutique pour recevoir et envoyer depuis Gmail.
            HandleFast récupérera les dernières 24 heures sans réponse automatique sur cet
            historique. Vérifiez d’abord que les messages clients arrivent directement dans Gmail.
          </p>
        )}
        {canManage && (
          <p className="text-muted-foreground">
            Des extraits de messages et des données de commande peuvent être transmis à OpenAI pour
            le tri, la traduction et la rédaction.{" "}
            <a
              href="/privacy"
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-4"
            >
              Politique de confidentialité
            </a>
          </p>
        )}
        {problem && (
          <p role="alert" className="text-destructive">
            {errors[problem] ?? errors.unavailable}
          </p>
        )}
        {canManage && !gmailReady && (
          <p className="text-muted-foreground">
            La connexion permanente nécessite la configuration OAuth Google sur le serveur.
          </p>
        )}
        {canManage && (
          <div className="flex flex-wrap gap-2">
            {gmailReady && enabled && supportEmail && (
              <Button size="sm" disabled={busy || !oauth} onClick={authorize}>
                {direct ? "Reconnecter Gmail" : "Connecter Gmail"}
              </Button>
            )}
            {direct && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !enabled}
                  onClick={() => void perform(() => retry({ shopId }))}
                >
                  <RefreshCw />
                  Synchroniser
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        "Déconnecter Gmail et revenir à la configuration de transfert précédente ? Assurez-vous que le transfert et l’envoi sont opérationnels.",
                      )
                    )
                      void perform(() => disconnect({ shopId }));
                  }}
                >
                  Déconnecter
                </Button>
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
