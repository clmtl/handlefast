import { createFileRoute } from "@tanstack/react-router";
import { Brand } from "@/components/brand";

export const Route = createFileRoute("/privacy")({
  head: () => ({ meta: [{ title: "Politique de confidentialité · HandleFast" }] }),
  component: Privacy,
});

function Privacy() {
  return (
    <main lang="fr" className="hf-dashboard min-h-dvh bg-background text-foreground">
      <div className="mx-auto max-w-3xl px-5 py-8 sm:px-8 sm:py-12">
        <Brand />
        <article className="mt-12 space-y-8 leading-7 text-muted-foreground [&_a]:underline [&_a]:underline-offset-4 [&_h2]:mb-2 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-foreground [&_p+p]:mt-3">
          <header>
            <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
              Politique de confidentialité
            </h1>
            <p className="mt-3 text-sm">Mise à jour le 16 décembre 2026</p>
          </header>
          <section>
            <h2>Le service après-vente de la boutique</h2>
            <p>
              HandleFast regroupe les demandes clients, les commandes Shopify et le suivi des
              livraisons. Le service utilise les coordonnées et les droits des membres de l’équipe
              pour gérer leur accès aux boutiques. Les cookies de session maintiennent la connexion.
            </p>
          </section>
          <section>
            <h2>Ce que la connexion à Gmail autorise</h2>
            <p>
              Utilise une boîte dédiée au service client. Google permet à HandleFast de vérifier son
              adresse et de lire les messages reçus, archivés et envoyés, y compris les
              correspondants, les dates, les identifiants de conversation, le contenu et les pièces
              jointes. Des messages sans rapport avec le SAV peuvent donc être synchronisés.
            </p>
            <p>
              La synchronisation courante exclut les brouillons, les spams et la corbeille.
              HandleFast rapproche les messages des commandes, regroupe les échanges et évite les
              doublons. L’autorisation d’envoi permet de répondre aux clients et d’envoyer les
              notifications de livraison depuis la boîte connectée, selon les réglages de la
              boutique.
            </p>
          </section>
          <section>
            <h2>Qui traite les données</h2>
            <p>
              Les membres autorisés de la boutique peuvent consulter les demandes dans HandleFast.
              Cloudflare héberge l’application et Convex assure le traitement et le stockage. Google
              assure la synchronisation et l’envoi Gmail. Les anciens transferts de courrier peuvent
              aussi passer par Amazon Web Services.
            </p>
            <p>
              Pour trier, traduire ou préparer une réponse, HandleFast peut transmettre à l’API
              d’OpenAI des extraits de messages et des informations sur la commande. Ces traitements
              servent à assister le SAV. HandleFast n’utilise pas les données Gmail pour la
              publicité, la revente ou l’entraînement de modèles généralistes.
            </p>
            <p>
              L’utilisation et le transfert des données reçues des API Google sont limités aux
              fonctionnalités décrites ici, suivant les{" "}
              <a href="https://developers.google.com/terms/api-services-user-data-policy">
                règles de Google sur les données utilisateur
              </a>
              , y compris les exigences d’utilisation limitée.
            </p>
          </section>
          <section>
            <h2>Conservation et suppression</h2>
            <p>
              Les échanges avec Google passent par HTTPS. HandleFast chiffre le jeton de
              renouvellement avant de le stocker. La suppression des copies de messages et des
              pièces jointes dans HandleFast est programmée un an après la date du message. Les
              originaux restent sous le contrôle du titulaire de la boîte Gmail.
            </p>
            <p>
              Un administrateur peut choisir « Déconnecter » dans les paramètres de réception de la
              boutique. Cette opération supprime la connexion et son jeton enregistré. Elle conserve
              les copies déjà importées jusqu’à leur échéance. Les éventuels transferts externes se
              règlent séparément.
            </p>
          </section>
          <section>
            <h2>Accès et demandes de suppression</h2>
            <p>
              Tu peux retirer l’accès de HandleFast dans les{" "}
              <a href="https://myaccount.google.com/connections">connexions de ton compte Google</a>
              . Pour demander l’accès à tes données, leur correction ou leur suppression anticipée,
              contacte l’administrateur de ton espace ou l’adresse d’assistance indiquée sur l’écran
              d’autorisation Google. Si tu es client d’une boutique, adresse ta demande à son
              service client.
            </p>
          </section>
        </article>
      </div>
    </main>
  );
}
