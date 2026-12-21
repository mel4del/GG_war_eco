# ⚙️ Documentation - Configuration War Eco

## Accès à la configuration

**Commande slash**: `/war_eco_config`

**Permissions requises**: Administrateur ou ManageGuild

---

## Paramètres configurables

### 📦 Limite de véhicules par commande
**Paramètre**: `limits.max_vehicles_per_order`  
**Défaut**: 3  
**Plage**: 1-100  
**Commande**: `/war_eco_config action:Modifier limite véhicules valeur:X`

**Description**: Nombre maximum total de véhicules qu'un client peut commander en une seule commande.

**Exemples:**
- Valeur 3: Un client peut commander 3x Tank + 2x Plane (total: 5) ❌ REFUSÉ
- Valeur 5: Un client peut commander 3x Tank + 2x Plane (total: 5) ✅ ACCEPTÉ
- Valeur 1: Un client ne peut commander qu'un seul véhicule

---

### 💰 Prix maximum du paiement spécial
**Paramètre**: `limits.max_special_price`  
**Défaut**: 200000  
**Plage**: Illimitée (recommandé max 1000000)  
**Commande**: `/war_eco_config action:Modifier prix max paiement spécial valeur:X`

**Description**: Montant maximal en composants qu'un client peut proposer comme paiement spécial alternatif.

**Exemples:**
- Valeur 200000: Les clients peuvent proposer jusqu'à 200000 GG
- Valeur 150000: Limite à 150000 GG (moins flexible)
- Valeur 500000: Limite à 500000 GG (plus flexible)

**Note**: Le vendeur doit toujours accepter/refuser la proposition

---

### ✅ Nombre maximum de validateurs
**Paramètre**: `limits.max_payment_validators`  
**Défaut**: 2  
**Plage**: 1-10  
**Commande**: `/war_eco_config action:Modifier nombre validateurs valeur:X`

**Description**: Nombre de vendeurs autorisés à valider un paiement.

**Exemples:**
- Valeur 1: Seul 1 vendeur peut valider les paiements (critère strict)
- Valeur 2: 2 validateurs autorisés (validation par consensus possible)
- Valeur 5: Jusqu'à 5 vendeurs peuvent valider

---

### 🅿️ Nombre de slots parking
**Paramètre**: `parking.max_slots`  
**Défaut**: 15  
**Plage**: 1-1000  
**Commande**: `/war_eco_config action:Modifier nombre de slots parking valeur:X`

**Description**: Nombre de places disponibles au parking/point de livraison.

**Exemples:**
- Valeur 10: 10 places maximum au parking
- Valeur 50: Augmente la capacité pour plus de livraisons en parallèle
- Valeur 100: Très grande capacité, peu de limitation

---

### 🔒 Paiement spécial autorisé
**Paramètre**: `payment.allow_special_payment`  
**Défaut**: true  
**Valeurs**: true (autorisé) / false (désactivé)  
**Accès**: Modification manuelle dans `wareco_config.json`

**Description**: Active/désactive la possibilité pour les clients de proposer des paiements alternatifs.

**Configuration manuelle** (si nécessaire):
```json
"payment": {
  "allow_special_payment": true  // ← Modifier ici
}
```

---

### 🔄 Prévention des doublons paiement
La prévention des doublons est toujours active, quelle que soit la valeur historique de `payment.prevent_duplicate_validation`. Un ticket ne peut être validé qu'une fois, même après redémarrage.

Les marqueurs sont conservés dans `src/data/payment_claims/` ; ce dossier doit être persistant et partagé si plusieurs instances du bot sont utilisées. Si une validation échoue après son démarrage, un administrateur doit vérifier la transaction dans l'API avant toute intervention : une tentative automatique pourrait créer un doublon.

---

### 📂 Configuration des catégories (Récépissés et Commandes terminées)
Vous pouvez configurer une ou plusieurs catégories Discord pour les récépissés et les commandes terminées dans `.env` (séparées par des virgules) :

```env
# Récépissés / résumés de commande (un ou plusieurs IDs séparés par des virgules)
ORDER_SUMMARY_CATEGORY_IDS=1479503110270619679

# Commandes terminées (un ou plusieurs IDs séparés par des virgules)
COMPLETED_ORDER_CATEGORY_IDS=1576891109714559167,1576891109714559168
```

Le bot remplira successivement les catégories spécifiées (limite Discord de 50 salons par catégorie), puis créera ou réutilisera automatiquement des catégories de débordement si toutes sont pleines.

---

## Fichier de configuration

**Localisation**: `src/data/wareco_config.json`

**Structure complète:**
```json
{
  "prices": {
    "override_enabled": false,
    "default_multiplier": 1.0
  },
  "limits": {
    "max_vehicles_per_order": 3,
    "max_special_price": 200000,
    "max_payment_validators": 2
  },
  "parking": {
    "image_path": "assets/delivery_point.png",
    "max_slots": 15
  },
  "payment": {
    "allow_special_payment": true,
    "payment_message_count": 1,
    "prevent_duplicate_validation": true
  }
}
```

---

## Modification de la configuration

### Via commande slash (recommandé)
```
/war_eco_config action:Voir la config
/war_eco_config action:Modifier limite véhicules valeur:5
/war_eco_config action:Modifier prix max paiement spécial valeur:150000
/war_eco_config action:Modifier nombre validateurs valeur:3
/war_eco_config action:Modifier nombre de slots parking valeur:20
```

### Modification manuelle (avancé)
1. Arrêter le bot
2. Ouvrir `src/data/wareco_config.json` avec un éditeur texte
3. Modifier les valeurs
4. Sauvegarder
5. Redémarrer le bot

**⚠️ Attention**: 
- Respecter le format JSON (pas de virgules manquantes)
- Redémarrer le bot après modification manuelle
- Faire une sauvegarde avant de modifier

---

## Affichage de la configuration

**Commande**: `/war_eco_config action:Voir la config`

**Affichage:**
```
⚙️ Configuration War Eco actuelle:

📦 Max véhicules par commande: 3
💰 Prix max paiement spécial: 200 000 GG
✅ Nombre max validateurs: 2
🅿️ Nombre de slots parking: 15
🔒 Paiement spécial autorisé: OUI
🔄 Prévention doublons paiement: OUI
```

---

## Recommandations de configuration

### Pour une économie restrictive
```
max_vehicles_per_order: 2
max_special_price: 100000
max_payment_validators: 1
max_slots: 10
```

### Pour une économie équilibrée (défaut)
```
max_vehicles_per_order: 3
max_special_price: 200000
max_payment_validators: 2
max_slots: 15
```

### Pour une économie flexible
```
max_vehicles_per_order: 5
max_special_price: 500000
max_payment_validators: 3
max_slots: 30
```

---

## Troubleshooting

**Q: La commande `/war_eco_config` n'apparaît pas**  
A: Vérifier que vous avez la permission Administrateur ou ManageGuild

**Q: Les modifications ne s'appliquent pas**  
A: 
1. Vérifier que la commande a retourné "✅"
2. Faire `/war_eco_config action:Voir la config` pour confirmer
3. Pas de redémarrage nécessaire (mise à jour en direct)

**Q: Message d'erreur "Impossible de sauvegarder la configuration"**  
A:
1. Vérifier que le bot a accès en écriture à `src/data/`
2. Vérifier l'espace disque disponible
3. Redémarrer le bot

**Q: Une valeur élevée pour max_vehicles_per_order?**  
A: Les véhicules s'ajoutent individuellement. max=3 signifie 3 véhicules TOTAL (pas par type)

---

## Notes importantes

1. **Cache de configuration**: Les modifications sont en mémoire ET sauvegardées au fichier
2. **Pas de redémarrage nécessaire**: Les changements via `/war_eco_config` s'appliquent instantanément
3. **Validation**: Les valeurs sont vérifiées avant sauvegarde
4. **Sécurité**: Seuls les admins peuvent modifier la configuration

---

**Version**: 2.0  
**Mise à jour**: $(date)  
**Statut**: ✅ Toutes les configurations implémentées et testables
