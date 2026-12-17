# E-mails de compte HandleFast

Les liens de vérification et de réinitialisation de mot de passe utilisent le même expéditeur AUTH_EMAIL_FROM. Chaque déploiement Convex utilise sa propre clé RESEND_AUTH_API_KEY, limitée à l’envoi depuis le domaine vérifié de HandleFast. Désactiver le suivi des clics et des ouvertures sur ce domaine. Garder la clé côté serveur et ne jamais journaliser les liens.

Configurer la clé après validation du domaine et contrôle du quota partagé. Tester les deux parcours avec un compte interne. Une même requête génère la même clé d’idempotence. Une erreur Resend interrompt l’envoi pour éviter de transmettre deux fois un lien privé. Si un retour à SES est nécessaire, vérifier les identifiants SES d’authentification puis retirer RESEND_AUTH_API_KEY pour les prochaines demandes.

Les messages SAV et les notifications des boutiques connectées restent sur Gmail. Conserver les routes de réception des anciens fils et les données AWS associées tant qu’elles reçoivent des messages uniques.
