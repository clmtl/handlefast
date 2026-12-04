import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { AuthPage, FieldError } from "@/components/auth-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/forgot-password")({ component: ForgotPassword });

function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSent, setIsSent] = useState(false);

  return (
    <AuthPage
      title={isSent ? "Vérifie ta boîte mail" : "Mot de passe oublié"}
      subtitle={
        isSent
          ? "Si un compte correspond à cette adresse, tu vas recevoir un lien pour choisir un nouveau mot de passe."
          : "Indique l’adresse email de ton compte HandleFast."
      }
    >
      <div className="grid gap-4">
        {!isSent && (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <div className="grid gap-2">
              <label className="text-sm font-medium" htmlFor="email">
                Email
              </label>
              <Input
                autoComplete="email"
                className="h-11"
                id="email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </div>
            <FieldError>{error}</FieldError>
            <Button className="h-11" disabled={isSubmitting} type="submit">
              {isSubmitting ? "Envoi en cours…" : "Envoyer le lien"}
            </Button>
          </form>
        )}
        <Link
          className="text-center text-sm font-medium text-primary hover:underline"
          to="/sign-in"
        >
          Revenir à la connexion
        </Link>
      </div>
    </AuthPage>
  );

  async function handleSubmit() {
    setError("");
    setIsSubmitting(true);
    try {
      const { error } = await authClient.requestPasswordReset({
        email: email.trim(),
        redirectTo: "/reset-password",
      });
      if (error) {
        setError("Impossible de faire la demande pour le moment. Réessaie dans quelques instants.");
      } else {
        setIsSent(true);
      }
    } catch {
      setError("La connexion a échoué. Réessaie dans quelques instants.");
    } finally {
      setIsSubmitting(false);
    }
  }
}
