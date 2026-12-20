# Gmail direct

La connexion est facultative et s’applique à une boutique. Elle remplace le transport des réponses SAV et des notifications de suivi. Les règles SAV restent celles de la boutique. Les emails de connexion à HandleFast conservent leur fournisseur actuel.

## Préparer la boîte

Utiliser une boîte dédiée à la boutique. HandleFast lit les messages reçus et envoyés, y compris les archives et pièces jointes. Les brouillons et la corbeille sont exclus. Lors de la synchronisation courante, un message en spam peut être récupéré si Gmail authentifie son expéditeur par DMARC et qu’une seule commande de la boutique correspond au numéro dans l’objet et à son adresse. Les copies de relais restent exclues des réponses. Le déplacement dans la boîte de réception nécessite une autorisation gmail.modify déjà accordée. En lecture seule le message peut être importé, le libellé reste inchangé. Un message brut dépassant 25 Mo reste dans Gmail et déclenche un avertissement dans les réglages.

- Vérifier que l’adresse SAV reçoit les originaux directement dans Gmail, même sans HandleFast. Les copies envoyées par le relais ne suffisent pas.
- Le compte Google principal est à la fois l’expéditeur et l’adresse de réponse. Aucun alias SMTP n’est nécessaire. Conserver la livraison des anciennes adresses SAV vers ce compte pour les clients qui leur écrivent encore.
- Dans le projet Google Cloud, activer Gmail API et configurer un client Web avec l’origine JavaScript exacte de l’application. Le flux utilise la [fenêtre Google Identity Services](https://developers.google.com/identity/oauth2/web/guides/use-code-model) et les droits gmail.readonly et gmail.send. Vérifier les autorisations de l’écran de consentement pour les comptes concernés.
- Configurer dans Convex GMAIL_OAUTH_CLIENT_ID et GMAIL_OAUTH_CLIENT_SECRET pour le même client. SITE_URL doit correspondre à l’origine du site. COMMERCE_ENCRYPTION_KEY doit déjà être une clé AES de 32 octets en base64. Conserver la clé existante qui protège aussi les connexions Shopify. Garder les secrets hors du dépôt, des variables VITE et des journaux.
- GMAIL_SHOP_MAILBOXES associe les identifiants de boutique aux adresses Gmail principales. Par exemple, `{"shopId":"boutique@gmail.com"}`. En l’absence de correspondance, le compte principal doit être l’adresse SAV. Ne pas réutiliser une boîte pour deux boutiques.

## Valider une première boutique

1. Dans les paramètres SAV, ouvrir **Réception email**. Vérifier l’adresse SAV et la boîte attendue. Un administrateur ou propriétaire clique sur **Connecter Gmail** et autorise ce compte. La connexion active le transport Gmail pour cette boutique. Attendre la première synchronisation avant d’envoyer.
2. Contrôler les dernières 24 heures dans le journal. Ce rattrapage est exclu des réponses automatiques. Utiliser l’import historique séparé pour les messages antérieurs.
3. Avec deux adresses de test, vérifier une réception avec pièce jointe, une réponse HandleFast et une relance client. Vérifier dans Gmail l’expéditeur, le fil et la présence d’un seul message envoyé. Répondre ensuite depuis Gmail et vérifier le passage du ticket en attente du client.
4. Mettre la réception en pause puis la reprendre sur la boîte de test. Vérifier le rattrapage sans doublon. Contrôler que les autres boutiques continuent à fonctionner.
5. Conserver les anciens alias de réponse pour les conversations déjà engagées. Après comparaison des deux flux, désactiver uniquement le transfert de Gmail vers HandleFast. Conserver la livraison du domaine professionnel vers Gmail.

## Exploitation

Le serveur interroge [l’historique Gmail](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list) chaque minute. Il reprend les pages interrompues et relit les messages depuis la dernière synchronisation avec une heure de recouvrement si le curseur expire. La déduplication utilise l’identifiant Gmail dans la boîte et le Message-ID avec l’expéditeur et la boutique pendant la transition.

Le tableau de bord signale les erreurs et les synchronisations en retard de plus de cinq minutes. En cas d’incident, vérifier Gmail directement. HandleFast suspend les envois si la synchronisation échoue. Un envoi dont le résultat est incertain nécessite une vérification dans les messages envoyés avant toute nouvelle tentative. Il n’y a pas de bascule automatique vers SES.

Pour revenir à l’ancien circuit, rétablir et tester le transfert et l’expéditeur SES avant de cliquer sur **Déconnecter**. Cette action supprime le jeton chiffré dans HandleFast. L’autorisation Google peut être retirée séparément depuis le compte Google.
