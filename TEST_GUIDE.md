# 🧪 Guide de test - War Eco Bot v2.0

## Tests à effectuer

### 1. Test de prévention des validations multiples
**Objectif**: Vérifier qu'on ne peut pas valider le paiement deux fois

**Étapes:**
1. Créer un ticket et ajouter des articles
2. Valider le panier et choisir un paiement
3. Remplir les informations de paiement
4. Cliquer rapidement deux fois sur "✅ Valider le paiement"
5. **Résultat attendu**: Le deuxième clic montre "⏳ Un paiement est déjà en cours..."

---

### 2. Test d'annulation du paiement spécial
**Objectif**: Vérifier qu'on peut annuler un paiement spécial avant acceptation

**Étapes:**
1. Créer un ticket et choisir "Paiement spécial"
2. Proposer une offre alternative
3. Cliquer sur le bouton "↩️ Annuler" 
4. Proposer une nouvelle offre
5. **Résultat attendu**: 
   - Le message montre "⚠️ Paiement spécial annulé par l'acheteur"
   - Peut proposer une nouvelle offre après

---

### 3. Test d'ajout de co-acheteurs
**Objectif**: Vérifier qu'on peut ajouter des co-acheteurs

**Étapes:**
1. Créer un ticket
2. Cliquer sur "➕ Ajouter un co-acheteur"
3. Écrire `@utilisateur2` dans le modal
4. Cliquer sur Confirmer
5. Ajouter un autre co-acheteur: `@utilisateur3`
6. Cliquer sur "✅ Valider le panier"
7. **Résultat attendu**:
   - Message: "✅ Co-acheteur ajouté"
   - Liste des co-acheteurs affichée dans le récapitulatif
   - Format: "👥 **Co-acheteurs:**\n  • @utilisateur2\n  • @utilisateur3"

---

### 4. Test de configuration admin
**Objectif**: Vérifier que les paramètres sont réglables

**Étapes:**
1. Lancer `/war_eco_config action:Voir la config`
2. **Résultat attendu**: Affichage de tous les paramètres:
   - Max véhicules par commande
   - Prix max paiement spécial
   - Nombre max validateurs
   - Nombre de slots parking
   - Paiement spécial autorisé
   - Prévention doublons paiement

3. Modifier: `/war_eco_config action:Modifier limite véhicules valeur:5`
4. **Résultat attendu**: "✅ Limite de véhicules mise à jour: **5**"

5. Vérifier: `/war_eco_config action:Voir la config`
6. **Résultat attendu**: "Max véhicules par commande: **5**"

---

### 5. Test du flux complet de commande
**Objectif**: Vérifier le flux complet end-to-end

**Étapes:**
1. Propriétaire du ticket ajoute des articles
2. Propriétaire ajoute 1-2 co-acheteurs
3. Propriétaire valide le panier
4. Propriétaire confirme
5. Propriétaire choisit type de paiement (normal ou spécial)
6. Propriétaire procède au paiement
7. Vendeur valide le paiement
8. **Résultat attendu**:
   - 1 seul message de confirmation "✅ Paiement validé par..."
   - Pas de doublons même en cas de rechargement
   - Co-acheteurs apparaissent dans le résumé créé

---

### 6. Test des icônes véhicules (préparation)
**Objectif**: Vérifier que la structure est prête pour les PNG

**Étapes:**
1. Vérifier l'existence du dossier: `assets/vehicles/`
2. Vérifier le README: `assets/vehicles/README.md`
3. Placer un fichier PNG test: `assets/vehicles/tank.png`
4. **Résultat attendu**: 
   - Dossier existe et est accessible
   - README contient les spécifications
   - Structure prête pour futur affichage des images

---

## ⚠️ Cas limites à tester

### Test de sécurité - Co-acheteur autoréférence
**Étapes:**
1. Propriétaire ajoute co-acheteur
2. Propriétaire essaie de s'ajouter lui-même: `@propriétaire`
3. **Résultat attendu**: "❌ Tu ne peux pas te ajouter toi-même comme co-acheteur."

### Test de sécurité - Validation des permissions
**Étapes:**
1. Utilisateur normal essaie de configurer: `/war_eco_config action:Voir la config`
2. **Résultat attendu**: "❌ Seul les administrateurs peuvent utiliser cette commande."

### Test de format - Mention invalide
**Étapes:**
1. Propriétaire ajoute co-acheteur
2. Essaie format invalide: `utilisateur2` (sans @)
3. **Résultat attendu**: "❌ Format invalide. Utilise @utilisateur ou l'ID utilisateur."

---

## 🐛 Dépannage

Si un test échoue:

1. **Vérifier les logs du bot** (console/fichier log)
2. **Vérifier la syntaxe** : `node -c src/interactions/buttons.js`
3. **Redémarrer le bot** si modifications du code
4. **Vérifier les permissions Discord** du bot et des utilisateurs
5. **Vérifier la configuration** : `/war_eco_config action:Voir la config`

---

## ✅ Checklist de validation

- [ ] Pas de validation multiple possible
- [ ] Paiement spécial peut être annulé
- [ ] Co-acheteurs ajoutés correctement
- [ ] Configuration modifiable par admin
- [ ] Dossier icônes créé
- [ ] 1 seul message récépissé envoyé
- [ ] Pas de commandes en doublon
- [ ] Tous les paramètres réglables
- [ ] Flux simplifié fonctionne

---

**Version**: 2.0
**Mise à jour**: $(date)
