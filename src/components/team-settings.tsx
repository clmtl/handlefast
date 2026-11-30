import { useMutation, useQuery } from "convex/react";
import { useId, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import { Input } from "./ui/input";
import { Skeleton } from "./ui/skeleton";

const roles = {
  owner: "Propriétaire",
  admin: "Administrateur",
  agent: "Agent SAV",
  viewer: "Lecture seule",
};

export function TeamSettings({ organizationId }: { organizationId: Id<"organizations"> }) {
  const fieldId = useId();
  const data = useQuery(api.team.list, { organizationId });
  const invite = useMutation(api.team.invite);
  const revoke = useMutation(api.team.revoke);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  if (!data) return <Skeleton className="h-40 max-w-3xl" />;

  async function perform(action: () => Promise<void>, failure: string) {
    setBusy(true);
    setFeedback("");
    try {
      await action();
    } catch {
      setFeedback(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl space-y-4">
      <Card>
        <CardHeader>
          <h2 className="font-semibold">Membres de l’espace</h2>
        </CardHeader>
        <CardContent>
          <ul className="divide-y">
            {data.members.map((member) => (
              <li key={member.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{member.name}</p>
                  {member.email && (
                    <p className="break-all text-muted-foreground">{member.email}</p>
                  )}
                </div>
                <span className="text-right text-muted-foreground">{roles[member.role]}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      {data.canInvite && (
        <Card>
          <CardHeader>
            <h2 className="font-semibold">Ajouter un agent SAV</h2>
            <p className="text-sm text-muted-foreground">
              L’agent rejoint cet espace après avoir vérifié son adresse email et ouvert son compte.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <form
              className="grid items-end gap-3 sm:grid-cols-[1fr_1.5fr_auto]"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  await invite({ organizationId, email, name });
                  setName("");
                  setEmail("");
                  setFeedback("Accès préparé. Le membre peut créer son compte avec cette adresse.");
                }, "L’accès n’a pas pu être préparé. Vérifie l’adresse et les membres existants.");
              }}
            >
              <label htmlFor={`${fieldId}-name`} className="grid gap-1.5 text-sm font-medium">
                Nom affiché
                <Input
                  id={`${fieldId}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={80}
                />
              </label>
              <label htmlFor={`${fieldId}-email`} className="grid gap-1.5 text-sm font-medium">
                Adresse email
                <Input
                  id={`${fieldId}-email`}
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  maxLength={254}
                />
              </label>
              <Button type="submit" disabled={busy}>
                Préparer l’accès
              </Button>
            </form>
            {data.invitations.length > 0 && (
              <ul aria-label="Accès en attente" className="divide-y border-t pt-2">
                {data.invitations.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="break-all font-medium">{item.name || item.email}</p>
                      <p className="break-all text-muted-foreground">
                        {item.name ? `${item.email} · ` : ""}
                        {item.expiresAt <= Date.now() ? "Expiré" : "Activation en attente"}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          await revoke({ invitationId: item.id });
                          setFeedback("Accès en attente révoqué.");
                        }, "Impossible de révoquer cet accès.")
                      }
                    >
                      Révoquer
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {feedback && (
              <p role="status" className="text-sm">
                {feedback}
              </p>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
