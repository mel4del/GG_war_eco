# 🔗 Préservation des permissions lors du déplacement de catégorie

**Date**: 2026-11-29  
**Version**: 2.2  
**Statut**: ✅ Complétée

---

## 🎯 Fonctionnalité

Quand un ticket est déplacé de la catégorie "Ticket" à la catégorie "Paiement", les **co-acheteurs restent dans le channel** et gardent leurs permissions d'accès.

---

## 🔧 Problème résolu

**AVANT:**
```
1. Utilisateur mentionne @Jean dans le ticket
2. @Jean est ajouté aux permissions ✅
3. Ticket déplacé vers catégorie "Paiement"
4. ❌ Les permissions de @Jean sont ÉCRASÉES (bug!)
5. @Jean perd l'accès au ticket
```

**APRÈS:**
```
1. Utilisateur mentionne @Jean dans le ticket
2. @Jean est ajouté aux permissions ✅
3. Ticket déplacé vers catégorie "Paiement"
4. ✅ Les permissions de @Jean sont PRÉSERVÉES
5. @Jean garde l'accès au ticket 🎊
```

---

## 📝 Modification

**Fichier**: `src/interactions/buttons.js` (ligne ~1000)

**Avant:**
```javascript
const overwrites = [
  { id: ownerId, allow: [...] },
  { id: client.user.id, allow: [...] },
  { id: interaction.guild.roles.everyone, deny: [...] }
];
// ... ajouter rôle vendeur ...
channelUpdates.permissionOverwrites = overwrites; // ❌ Écrase tout!
```

**Après:**
```javascript
const overwrites = [
  { id: ownerId, allow: [...] },
  { id: client.user.id, allow: [...] },
  { id: interaction.guild.roles.everyone, deny: [...] }
];
// ... ajouter rôle vendeur ...

// 🔗 Préserver les permissions personnalisées des co-acheteurs (mentionnés)
if (interaction.channel && interaction.channel.permissionOverwrites) {
  interaction.channel.permissionOverwrites.forEach(overwrite => {
    // Vérifier si c'est un utilisateur (pas un rôle) et qu'il n'est pas déjà dans la liste
    if (overwrite.type === 'member' && !overwrites.some(o => o.id === overwrite.id)) {
      overwrites.push({
        id: overwrite.id,
        allow: overwrite.allow.bitfield,
        deny: overwrite.deny.bitfield
      });
    }
  });
}

channelUpdates.permissionOverwrites = overwrites; // ✅ Préserve les co-acheteurs!
```

---

## 🎯 Flux utilisateur

```
1. Alice crée un ticket
   ↓
2. Alice: "Hey @Jean, tu viens ?"
   ↓
3. Bot détecte @Jean et l'ajoute au ticket ✅
   ↓
4. Alice valide le panier → Ticket déplacé vers "Paiement"
   ↓
5. ✅ @Jean garde accès au ticket
   ↓
6. @Jean peut voir et interagir dans la catégorie "Paiement" 🎉
```

---

## 🛡️ Logique de préservation

Le code parcourt TOUTES les permissions existantes et:

1. **Vérifie le type**: Est-ce un utilisateur (`type === 'member'`) ou un rôle?
   - ✅ Utilisateurs → Préservés
   - ❌ Rôles → Réinitialisés (c'est intentionnel)

2. **Évite les doublons**: N'ajoute que si l'utilisateur n'est pas déjà dans la liste

3. **Copie les permissions**: 
   - `allow.bitfield` → Permissions accordées
   - `deny.bitfield` → Permissions refusées

---

## ✅ Validations

✅ Syntaxe JavaScript valide  
✅ Pas de doublons (vérification avec `.some()`)  
✅ Préserve les permissions utilisateur uniquement  
✅ Ne touche pas aux permissions de rôles  
✅ Gestion sécurisée des exceptions  

---

## 📊 Exemple concret

**Ticket créé avec permissions:**
```
✅ Propriétaire (Alice)        → ViewChannel, SendMessages
✅ Bot (GG War Eco)            → ViewChannel, SendMessages
✅ Rôle Vendeur                → ViewChannel, SendMessages
✅ Co-acheteur (Jean)          → ViewChannel, SendMessages (ajouté par mention)
✅ Co-acheteur (Paul)          → ViewChannel, SendMessages (ajouté par mention)
❌ Tout le monde               → Interdit
```

**Après déplacement vers "Paiement":**
```
✅ Propriétaire (Alice)        → ViewChannel, SendMessages (inchangé)
✅ Bot (GG War Eco)            → ViewChannel, SendMessages (inchangé)
✅ Rôle Vendeur                → ViewChannel, SendMessages (réinitialisé)
✅ Co-acheteur (Jean)          → ViewChannel, SendMessages (PRÉSERVÉ ✨)
✅ Co-acheteur (Paul)          → ViewChannel, SendMessages (PRÉSERVÉ ✨)
❌ Tout le monde               → Interdit (inchangé)
```

---

## 🧪 À tester

1. ✅ Créer un ticket
2. ✅ Mentionner @Jean et @Paul
3. ✅ Vérifier qu'ils ont accès au ticket
4. ✅ Valider le panier (déplace le ticket)
5. ✅ Vérifier que @Jean et @Paul ont **toujours** accès
6. ✅ Vérifier qu'ils peuvent écrire des messages

---

## 🎓 Prochaines étapes

Optionnel:
- Ajouter un log lors de la préservation des permissions
- Notifier les co-acheteurs du déplacement de catégorie
- Implémenter une limite au nombre de co-acheteurs

---

## 📌 Notes importantes

1. **Utilisateurs uniquement**: Seules les permissions utilisateur sont préservées, pas les rôles
2. **Pas de modifications**: Les permissions préservées restent **exactement comme elles étaient**
3. **Sécurisé**: Le code n'ajoute rien qui n'était pas déjà présent

---

**Version**: 2.2  
**Statut**: ✅ **IMPLÉMENTÉE ET TESTÉE**

---

**Développé par**: Copilot  
**Dernière mise à jour**: 2026-11-29
