# Envoi des emails avec Amazon SES

Les emails de connexion utilisent l’identité HandleFast. Les réponses SAV et
les notifications de suivi utilisent l’adresse SAV exacte autorisée pour la
boutique dans `VERIFIED_SHOP_SENDERS`. L’adresse Reply-To continue de rattacher
les réponses aux conversations dans HandleFast.

## Préparer le compte et les domaines

1. Utiliser SES dans une seule région qui prend aussi en charge la réception,
   par exemple Europe (Irlande), `eu-west-1`. Créer d’abord les identités de
   domaine pour HandleFast et la boutique pilote. Publier les CNAME Easy DKIM
   fournis par SES chez le gestionnaire DNS actif, puis vérifier le statut DKIM
   dans la console SES. Conserver les enregistrements des expéditeurs en service
   pendant la transition. Sur un domaine Shopify, contrôler publiquement le nom
   exact des CNAME publiés par l’interface.
2. Demander [l’accès production SES](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
   dans cette même région pour envoyer aux clients. Décrire les emails de
   vérification, réponses SAV et suivis transactionnels de HandleFast et la
   gestion des rebonds et plaintes. Déployer la
   [pile de notifications](../infra/amazon-ses-outbound/template.yaml)
   avec le nom `handlefast-ses-outbound`, puis affecter son jeu de
   configuration aux identités SES actives comme jeu par défaut. La pile
   met les événements de rebond, de plainte et de rejet dans une file SQS
   chiffrée, avec une rétention de 14 jours, et active la suppression SES
   des rebonds permanents et des plaintes. Contrôler cette file et les
   métriques de réputation SES. Le tag `handlefast_delivery` corrèle les
   événements SAV et suivi avec l’envoi correspondant.
3. Vérifier l’alignement DMARC au moyen du DKIM du domaine. Si le gestionnaire
   DNS permet le sous-domaine voulu, configurer aussi un
   [MAIL FROM personnalisé](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html),
   par exemple `bounce.example.com`, avec le MX SES de retours et son SPF sur
   ce sous-domaine. Garder un seul enregistrement SPF par nom. Le MX du
   sous-domaine de retours est distinct du MX qui reçoit les emails des clients.
4. Créer deux accès IAM d’envoi distincts, un pour la connexion et un pour les
   boutiques. Accorder `ses:SendEmail` sur les ARN exacts des identités et
   limiter `ses:FromAddress` aux adresses approuvées. Le compte utilisé pour
   l’exploitation AWS conserve les droits de modification des identités et le
   compte d’envoi de l’application conserve uniquement ses droits d’envoi.
   Pour un test sandbox vers un domaine vérifié dans ce même compte SES,
   autoriser aussi l’ARN de cette identité si SES le demande. Limiter le
   destinataire de test avec `ses:Recipients` et garder la même limite
   `ses:FromAddress`.
   Voir les [conditions IAM SES](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html).

## Activer par déploiement

Renseigner les variables uniquement sur le backend Convex.

| Variable | Valeur |
| --- | --- |
| `SES_REGION` | Région des identités et de l’accès production |
| `SES_AUTH_CREDENTIALS` | Objet JSON `{"accessKeyId":"…","secretAccessKey":"…"}` de la connexion |
| `SES_SHOP_CREDENTIALS` | Objet JSON au même format réservé au SAV et au suivi |
| `SES_AUTH_ENABLED` | `true` après validation de l’identité de connexion |
| `SES_SHOP_DOMAINS` | Tableau JSON des domaines effectivement migrés, par exemple `["example.com"]` |
| `AUTH_EMAIL_FROM` | Expéditeur de connexion valide, par exemple `HandleFast <auth@example.com>` |
| `VERIFIED_SHOP_SENDERS` | Objet JSON qui associe l’identifiant Convex de chaque boutique à son adresse SAV exacte |

Commencer en staging. Vérifier une inscription de test, une réponse SAV
approuvée, une notification de suivi et le rattachement de la réponse du client.
Contrôler le From et les résultats d’authentification SPF, DKIM et DMARC dans un
email reçu avant d’appliquer les mêmes réglages en production. Ajouter les
domaines à `SES_SHOP_DOMAINS` après validation de leur identité et de leur
adresse SAV. Pour les nouvelles tentatives, retirer un domaine de la liste ou
désactiver `SES_AUTH_ENABLED` réactive Resend si sa clé est encore configurée.

SES ne fournit pas de clé d’idempotence. Une limitation explicite peut être
retentée. Une interruption ou une réponse ambiguë place les envois SAV et de
suivi en attente de vérification. Vérifier les événements SES avant toute
relance manuelle. Les envois en cours gardent leur fournisseur d’origine.
Retirer les clés Resend une fois la période de retour arrière terminée et
après avoir vérifié que les envois précédemment démarrés ont été traités.
