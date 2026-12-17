# Catégories SAV

Le tri initial sépare les emails SAV des messages hors SAV. Le classement porte sur chaque email SAV traité. Dans la liste des tickets regroupés, le filtre utilise la catégorie de l’email visible. Les messages antérieurs conservent leur propre catégorie.

Le modèle choisit la demande principale du dernier message. Une demande explicite d’annulation après une relance de suivi relève de l’annulation. Le contexte est limité aux messages de la même boutique et du même expéditeur. Le classement seul ne consulte ni Shopify ni 17TRACK.

| Identifiant | Catégorie |
| --- | --- |
| order_status | Où est ma commande ? |
| tracking_issue | Suivi bloqué ou inaccessible |
| delivery_issue | Retard important ou incident de livraison |
| cancellation | Annulation de commande |
| product_question | Question produit avant achat |
| order_change | Modification de commande ou d’adresse |
| return_exchange | Retour ou échange |
| presales | Question générale avant achat |
| delivery_deadline | Livraison avant une date précise |
| refund | Remboursement, paiement ou remise |
| product_issue | Article défectueux, incorrect ou manquant |
| order_confirmation | Commande introuvable ou confirmation absente |
| other | Autre |

Si le texte manque, si le modèle échoue ou si sa confiance est inférieure à 80 %, la catégorie est Autre avec la mention À vérifier. Une correction manuelle reste prioritaire sur toute analyse en cours. Les lecteurs peuvent consulter les catégories. Les agents et administrateurs peuvent les corriger.

La migration interne des anciens classements accepte au plus 80 étiquettes par boutique et par appel. Elle ignore les corrections manuelles, les analyses en cours et les classements déjà migrés. Elle ne modifie ni le tri, ni les brouillons, ni le statut des tickets et ne programme aucun envoi.
