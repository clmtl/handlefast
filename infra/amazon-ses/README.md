# Réception des emails avec Amazon SES

Les fournisseurs des boutiques transfèrent les emails SAV vers un
sous-domaine dédié, par exemple `inbound.handlefast.io`. SES dépose le MIME
original dans S3 puis notifie une file SQS via SNS. Lambda transmet le message
à Convex selon le destinataire SMTP. Les alias et l’historique des boutiques
restent rattachés aux routes HandleFast existantes.

## Déployer le relais

1. Créer et vérifier l’identité SES du domaine entrant dans la région choisie,
   par exemple `eu-west-1`. Créer deux secrets HMAC aléatoires, un pour chaque
   déploiement Convex. Configurer `INBOUND_SES_WEBHOOK_SECRET` sur chacun.
   Enregistrer les mêmes valeurs dans AWS Secrets Manager, sous les clés JSON
   `production` et `staging` d’un secret accessible à CloudFormation. En cas
   de rotation, mettre à jour de façon coordonnée Convex et la configuration
   de Lambda. Un changement du secret dans Secrets Manager seul ne redéploie
   pas la fonction.
2. Déployer l’action HTTP Convex vers les deux environnements, puis préparer
   l’archive Lambda et la pile AWS SAM. Remplacer les paramètres ci-dessous
   par les valeurs du compte. Utiliser un profil AWS autorisé à préparer le
   change set et à accéder au secret.

   ```bash
   ./infra/amazon-ses/build.sh
   sam deploy --template-file infra/amazon-ses/template.yaml \
     --stack-name handlefast-ses-inbound --region eu-west-1 --resolve-s3 \
     --capabilities CAPABILITY_IAM --confirm-changeset \
     --parameter-overrides \
       ConvexProductionSite=https://production-example.convex.site \
       ConvexStagingSite=https://staging-example.convex.site \
       WebhookSecretId=handlefast/ses-inbound-webhook
   ```
3. Consulter le jeu de règles de réception actif dans SES. Pour un compte neuf,
   activer celui produit par la pile. Si le compte utilise déjà un jeu actif,
   intégrer et vérifier ses règles avant de changer de jeu. Publier le MX du
   sous-domaine entrant vers l’endpoint de la région, par exemple
   `10 inbound-smtp.eu-west-1.amazonaws.com.`. Voir les
   [endpoints de réception SES](https://docs.aws.amazon.com/general/latest/gr/ses.html).
4. Faire les tests de bout en bout avec une adresse de staging et une adresse
   pilote. Après validation, définir `INBOUND_SES_FORWARDING_DOMAIN` et
   `INBOUND_SES_SHOP_IDS` sur Convex. Cette liste JSON contient les identifiants
   Convex des boutiques migrées. Pour chaque boutique incluse, HandleFast
   affiche le sous-domaine dans **Réception email** et l’utilise pour les
   nouveaux Reply-To. La valeur de `INBOUND_EMAIL_DOMAIN` continue de servir
   de domaine canonique aux routes existantes et aux anciens Reply-To. La
   pile reconnaît le préfixe `hf_prod_` pour la production et `hf_` pour le
   staging, y compris les alias de réponse.

## Configurer les boutiques

- **Redirection Shopify.** Dans Paramètres → Domaines, relever la destination
  actuelle de l’alias SAV. Shopify accepte une seule destination par alias.
  Si l’alias doit continuer à alimenter une boîte, configurer la redirection
  à partir de cette boîte ou de son gestionnaire de messagerie. Sinon, mettre
  l’adresse SES de la boutique comme destination après le test du relais.
  [Aide Shopify sur la redirection](https://help.shopify.com/en/manual/domains/email-forwarding-and-hosting/email-forwarding).
- **Hostinger et ImprovMX.** Hostinger peut gérer le DNS alors qu’ImprovMX gère
  le transfert. Modifier la destination de l’alias dans ImprovMX. Celui-ci
  permet de conserver une seconde destination, par exemple une boîte Gmail.
  [Aide ImprovMX](https://improvmx.com/guides/redirecting-alias-to-multiple-addresses/).
- **Google Workspace.** Conserver la boîte et les MX Google. Ajouter une
  redirection de l’adresse SAV vers SES, au niveau de la boîte ou du routage
  Workspace. Vérifier la validation de la destination si Gmail la demande.
  [Aide Google Workspace](https://support.google.com/a/answer/2685650).

Enregistrer dans HandleFast l’adresse SAV publique exacte et conserver la
destination précédente pour le retour arrière. Vérifier avec un nouveau
message envoyé à l’adresse publique depuis une boîte de test, y compris une
pièce jointe. Contrôler la boutique de réception, le contenu, le téléchargement
du fichier et le rattachement d’une réponse envoyée depuis HandleFast. Éviter
de laisser deux transferts HandleFast actifs pour le même message.

Le MX du domaine principal HandleFast peut être migré séparément après
inventaire de tous ses usages. Ajouter alors le domaine principal à
`ReceivingDomains`, valider avec le même jeu de règles et préserver les
destinations des autres adresses avant de basculer le MX. Les alias Reply-To
historiques doivent rester joignables pendant la propagation et un retour
arrière doit pouvoir restaurer les anciens MX.

## Surveiller la réception

SES peut accepter par SMTP un message avant que HandleFast confirme sa
réception. Les originaux S3 expirent sous 15 jours. Consulter les logs Lambda
pour les résultats `rejected`, `unrouted`, `oversize` et `quarantined`.
HandleFast accepte les MIME de 25 Mio au maximum. SQS retente les erreurs
temporaires. L’alarme CloudWatch signale les messages en file d’échec
`DeadLetterQueue`. Examiner l’erreur et corriger la destination ou le service
avant de relancer la file. Le même MIME envoyé plusieurs fois à la même route
est dédupliqué à l’ingestion.
