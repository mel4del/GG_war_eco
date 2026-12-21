# GG_war_eco

## Images des articles

Placez les images PNG dans `assets/` ou `assets/vehicles/`, avec le nom affiché de l'article suivi de `.png` (par exemple `Chasseur.png` ou `Frégate.png`). Si un fichier existe dans les deux dossiers, celui de `assets/` est prioritaire. Remplacez les caractères interdits dans les noms de fichiers (`< > : " / \ | ? *`) par `_` : par exemple `Battle Tank_Flood.png`.

Pour l'article **LH / Bowhead**, placez deux fichiers séparés, `LH.png` et `Bowhead.png`. Les deux images apparaissent sur la même ligne. L'ancien fichier `LH _ Bowhead.png` reste utilisable si aucune des deux images séparées n'est présente.

À l'ouverture d'un ticket, le catalogue correspondant s'affiche au-dessus du menu de sélection sous forme de tableaux en niveaux de gris, avec les images, noms et prix actuels. Les tableaux contiennent au maximum huit articles chacun. Les images absentes sont signalées ; le menu reste utilisable. Le bot doit avoir la permission de joindre des fichiers pour afficher les tableaux ; sinon, les articles et prix sont affichés en texte. Les images et prix modifiés seront utilisés dans les nouveaux tickets.

Après une mise à jour, exécutez `npm install` sur la machine qui héberge le bot pour installer la bibliothèque de génération des images, puis redémarrez le bot.

## Prix des articles

Les vendeurs peuvent consulter ou modifier les prix avec `/prix`. Pour modifier un prix, choisissez l'article et saisissez par exemple `2000 comp + 40 rare metal` ou `500 GG coins` dans `montant`. Un nombre seul représente des GG coins. Les prix sont enregistrés dans `src/data/article_prices.json`, appliqués au champ `price` au démarrage et utilisés pour les nouveaux tickets et les calculs du panier. Conservez ce fichier lors des mises à jour.

Le paiement normal reprend les ressources du prix, notamment le sulfur. Le vendeur suit les quantités reçues dans la demande de confirmation.

## Paiement spécial

Après une proposition, le ticket affiche que le paiement est en attente de validation ; l'acheteur peut l'annuler. Le bouton « Validation vendeur » ouvre les boutons Accepter et Refuser en privé pour un vendeur. La décision est ensuite affichée dans le ticket.

Un paiement ne peut être validé qu'une fois par ticket. Les marqueurs de validation dans `src/data/payment_claims/` doivent être conservés et partagés entre les instances du bot. En cas d'échec pendant la validation, un administrateur doit vérifier la transaction avant toute nouvelle tentative.

Après validation du paiement (« Confirmer réception »), le ticket lui-même devient le récépissé : le bot y envoie le résumé de transaction, le renomme (`résumé-…`, le même nom que celui transmis à la base dans `receipt_name`) et le déplace dans la catégorie des résumés (`1479503110270619679` par défaut, ou personnalisable via `ORDER_SUMMARY_CATEGORY_IDS`), en conservant ses permissions. Aucun salon de résumé séparé n'est créé. Si le déplacement échoue, un avertissement est affiché dans le ticket pour le déplacer manuellement.

Discord limite une catégorie à 50 salons. Vous pouvez renseigner plusieurs catégories (séparées par des virgules dans `COMPLETED_ORDER_CATEGORY_IDS` ou `ORDER_SUMMARY_CATEGORY_IDS` dans le `.env`) : le bot les remplit successivement. Quand les catégories configurées sont pleines, le bot utilise automatiquement la catégorie de secours « <nom> 2 », « <nom> 3 », etc., ou la crée avec les mêmes permissions que la catégorie d'origine (le bot doit pouvoir gérer les salons). Ne renommez pas ces catégories de secours : le bot les reconnaît à ce nom.

Le résumé contient le bouton « Commande produite et réceptionnée ». Seul un vendeur peut l'utiliser, après réception des articles par le client, pour déplacer ce récépissé vers la catégorie « commande terminée » (`1576891109714559167` par défaut, ou configurable via `COMPLETED_ORDER_CATEGORY_IDS` dans le `.env`). Les récépissés créés avant cette mise à jour ne sont pas modifiés.

La commande `/war_eco_recu` inclut les résumés de toutes les catégories configurées et de leurs catégories de secours. Elle additionne uniquement les ressources ajoutées manuellement par un vendeur avec « Add resources », sans les quantités préremplies ou saisies dans le paiement. Ces ajouts sont enregistrés dans `src/data/paid_tickets.json` : conservez ce fichier lors des mises à jour. Pour les anciens tickets, le bilan utilise uniquement les ajouts explicitement indiqués dans le résumé et signale ceux dont les ajouts ne peuvent pas être vérifiés.

## Co-acheteurs

Mentionner un utilisateur dans un ticket lui donne accès à ce seul ticket, même avant sa numérotation. Le rôle d'accès est lié à l'identifiant du salon, et non au numéro affiché. À la fermeture du ticket, son rôle est supprimé.

Au démarrage, les anciens accès basés sur le numéro sont retirés des tickets ouverts : leurs co-acheteurs doivent être mentionnés à nouveau. Les anciens rôles ne sont pas supprimés automatiquement. Si la sécurisation échoue, l'erreur est journalisée et l'ajout de co-acheteurs est bloqué sur le serveur jusqu'au redémarrage après correction.