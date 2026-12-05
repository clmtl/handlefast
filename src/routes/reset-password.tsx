import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { AuthPage, FieldError } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/reset-password")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { token?: string; error?: "INVALID_TOKEN" } => ({
    token: typeof search.token === "string" ? search.token : undefined,
    error: search.error === "INVALID_TOKEN" ? search.error : undefined,
  }),
  headers: () => ({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }),
  component: ResetPassword,
});

function ResetPassword() {
  const { token, error: linkError } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isComplete, setIsComplete] = useState(false);
  const [isInvalid, setIsInvalid] = useState(false);

  if (isComplete) {
    return (
      <AuthPage
        title="Mot de passe modifié"
        subtitle="Tu peux maintenant te connecter avec ton nouveau mot de passe."
      >
        <Button className="h-11 w-full" asChild>
          <Link to="/sign-in">Se connecter</Link>
        </Button>
      </AuthPage>
    );
  }

  if (!token || linkError || isInvalid) {
    return (
      <AuthPage
        title="Lien invalide ou expiré"
        subtitle="Demande un nouveau lien de réinitialisation pour continuer."
      >
        <Button className="h-11 w-full" asChild>
          <Link to="/forgot-password">Demander un nouveau lien</Link>
        </Button>
      </AuthPage>
    );
  }

  return (
    <AuthPage title="Choisir un nouveau mot de passe" subtitle="Utilise au moins 8 caractères.">
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit(token);
        }}
      >
        <div className="grid gap-2">
          <label className="text-sm font-medium" htmlFor="password">
            Nouveau mot de passe
          </label>
          <Input
            autoComplete="new-password"
            className="h-11"
            id="password"
            type="password"
            minLength={8}
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </div>
        <div className="grid gap-2">
          <label className="text-sm font-medium" htmlFor="password-confirmation">
            Confirmer le mot de passe
          </label>
          <Input
            autoComplete="new-password"
            className="h-11"
            id="password-confirmation"
            type="password"
            minLength={8}
            maxLength={128}
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            required
          />
        </div>
        <FieldError>{error}</FieldError>
        <Button className="h-11" disabled={isSubmitting} type="submit">
          {isSubmitting ? "Enregistrement…" : "Enregistrer le mot de passe"}
        </Button>
      </form>
    </AuthPage>
  );

  async function handleSubmit(token: string) {
    if (password !== confirmation) {
      setError("Les deux mots de passe doivent être identiques.");
      return;
    }

    setError("");
    setIsSubmitting(true);
    try {
      const { error } = await authClient.resetPassword({ token, newPassword: password });
      if (error?.code === "INVALID_TOKEN") {
        setIsInvalid(true);
      } else if (error) {
        setError("Impossible d’enregistrer le mot de passe. Réessaie dans quelques instants.");
      } else {
        setPassword("");
        setConfirmation("");
        setIsComplete(true);
        void navigate({ search: {}, replace: true });
      }
    } catch {
      setError("La connexion a échoué. Réessaie dans quelques instants.");
    } finally {
      setIsSubmitting(false);
    }
  }
}
