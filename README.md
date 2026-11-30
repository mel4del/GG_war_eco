# GG_war_eco

## Images des articles

Placez les images PNG dans `assets/` ou `assets/vehicles/`, avec le nom affiché de l'article suivi de `.png` (par exemple `Chasseur.png` ou `Frégate.png`). Si un fichier existe dans les deux dossiers, celui de `assets/` est prioritaire. Remplacez les caractères interdits dans les noms de fichiers (`< > : " / \ | ? *`) par `_` : par exemple `Battle Tank_Flood.png`.

Pour l'article **LH / Bowhead**, placez deux fichiers séparés, `LH.png` et `Bowhead.png`. Les deux images sont envoyées ensemble dans le même message ; leur disposition dépend de Discord et de la taille de l'écran. L'ancien fichier `LH _ Bowhead.png` reste utilisable si aucune des deux images séparées n'est présente.

À l'ouverture d'un ticket, le catalogue correspondant s'affiche au-dessus du menu de sélection. Les images absentes sont signalées ; le menu reste utilisable. Le bot doit avoir les permissions d'intégrer des liens et de joindre des fichiers. Les images ajoutées seront utilisées dans les nouveaux tickets.

## Paiement spécial

Après une proposition, le ticket affiche que le paiement est en attente de validation ; l'acheteur peut l'annuler. Le bouton « Validation vendeur » ouvre les boutons Accepter et Refuser en privé pour un vendeur. La décision est ensuite affichée dans le ticket.

Un paiement ne peut être validé qu'une fois par ticket. Les marqueurs de validation dans `src/data/payment_claims/` doivent être conservés et partagés entre les instances du bot. En cas d'échec pendant la validation, un administrateur doit vérifier la transaction avant toute nouvelle tentative.

Après validation du paiement (« Confirmer réception »), le ticket lui-même devient le récépissé : le bot y envoie le résumé de transaction, le renomme (`résumé-…`, le même nom que celui transmis à la base dans `receipt_name`) et le déplace dans la catégorie `1479503110270619679`, en conservant ses permissions. Aucun salon de résumé séparé n'est créé. Si le déplacement échoue, un avertissement est affiché dans le ticket pour le déplacer manuellement.

Discord limite une catégorie à 50 salons. Quand la catégorie est pleine, le bot utilise la catégorie de secours « <nom> 2 », « <nom> 3 », etc., ou la crée avec les mêmes permissions que la catégorie d'origine (le bot doit pouvoir gérer les salons). Ne renommez pas ces catégories de secours : le bot les reconnaît à ce nom. Ce fonctionnement s'applique aussi à la catégorie « commande terminée ».

Le résumé contient le bouton « Commande produite et réceptionnée ». Seul un vendeur peut l'utiliser, après réception des articles par le client, pour déplacer ce récépissé vers la catégorie « commande terminée » (`1576891109714559167`). Les récépissés créés avant cette mise à jour ne sont pas modifiés.

La commande `/war_eco_recu` inclut les résumés des deux catégories.

## Co-acheteurs

Mentionner un utilisateur dans un ticket lui donne accès à ce seul ticket, même avant sa numérotation. Le rôle d'accès est lié à l'identifiant du salon, et non au numéro affiché. À la fermeture du ticket, son rôle est supprimé.

Au démarrage, les anciens accès basés sur le numéro sont retirés des tickets ouverts : leurs co-acheteurs doivent être mentionnés à nouveau. Les anciens rôles ne sont pas supprimés automatiquement. Si la sécurisation échoue, l'erreur est journalisée et l'ajout de co-acheteurs est bloqué sur le serveur jusqu'au redémarrage après correction.