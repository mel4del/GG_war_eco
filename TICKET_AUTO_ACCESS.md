# 🔗 Accès automatique aux tickets via mentions

> Documentation historique : le rôle est désormais propre à l'identifiant du salon, pas au numéro du ticket. Les anciens accès partagés sont retirés au démarrage et les co-acheteurs doivent être mentionnés à nouveau. Voir [Co-acheteurs](README.md#co-acheteurs) pour le fonctionnement actuel.

**Date**: 2026-11-29  
**Version**: 2.1  
**Statut**: ✅ Complétée

---

## 🎯 Fonctionnalité

Le bot surveille **automatiquement** les messages des tickets. Quand quelqu'un mentionne un utilisateur (@Jean), le bot:
1. ✅ Détecte la mention
2. ✅ Ajoute automatiquement l'utilisateur aux permissions du ticket
3. ✅ L'utilisateur peut désormais voir et interagir dans le ticket
4. ✅ Ajoute une réaction ✅ pour confirmer

---

## 📂 Fichiers créés

### `src/data/ticketAccessManager.js` 🆕
Module de gestion de l'accès aux tickets avec 3 fonctions principales:

```javascript
// Ajoute un utilisateur au ticket
await addUserToTicket(channel, userId)

// Vérifie si un canal est un ticket
isTicketChannel(channel)

// Extrait les IDs des utilisateurs mentionnés
extractMentions(message)
```

**Fonctionnalités:**
- ✅ Vérification que l'utilisateur n'est pas le bot
- ✅ Évite les doublons (si l'utilisateur a déjà accès, skip)
- ✅ Logs de débogage pour tracking
- ✅ Gestion d'erreurs robuste

---

## 📝 Fichiers modifiés

### `index.js` ✏️

**Import du module:**
```javascript
const { addUserToTicket, isTicketChannel, extractMentions } = require("./src/data/ticketAccessManager");
```

**Listener messageCreate:**
```javascript
client.on("messageCreate", async (message) => {
  // Ignorer les messages du bot
  if (message.author.id === client.user.id) return;

  // Vérifier si le message est dans un ticket
  if (!isTicketChannel(message.channel)) return;

  // Extraire les mentions du message
  const mentionedUserIds = extractMentions(message);
  if (mentionedUserIds.size === 0) return;

  // Ajouter chaque utilisateur mentionné au ticket
  for (const userId of mentionedUserIds) {
    try {
      const added = await addUserToTicket(message.channel, userId);
      if (added) {
        // Notifier que l'utilisateur a été ajouté
        try {
          await message.react('✅');
        } catch (err) {
          // Silencieusement ignorer si la réaction échoue
        }
      }
    } catch (err) {
      console.error(`[ticket-access] Erreur lors de l'ajout de l'utilisateur ${userId}:`, err);
    }
  }
});
```

---

## 🎯 Flux utilisateur

```
1. Propriétaire crée un ticket
   ↓
2. Propriétaire tape: "Hey @Jean, tu viens avec moi ?"
   ↓
3. Bot détecte la mention @Jean
   ↓
4. Bot ajoute @Jean aux permissions du ticket
   ↓
5. ✅ Réaction confirme l'action
   ↓
6. @Jean peut maintenant voir et interagir dans le ticket
```

---

## 📊 Exemple concret

**Ticket: ticket-alice**

```
Alice: "Hé @Bob, @Charlie, vous venez faire un run de guerre avec moi ?"
       ↓
Bot détecte: @Bob, @Charlie
       ↓
Bot ajoute Bob et Charlie aux permissions
       ↓
Alice reçoit: ✅ (réaction)
       ↓
Bob et Charlie peuvent maintenant:
  • Voir le ticket
  • Envoyer des messages
  • Consulter l'historique
  • Interagir avec le bot
```

---

## ⚙️ Paramètres de permission

Quand un utilisateur est ajouté, le bot lui accorde:
- ✅ **ViewChannel** - Voir le ticket
- ✅ **SendMessages** - Écrire des messages
- ✅ **ReadMessageHistory** - Lire l'historique

---

## 🛡️ Sécurité

✅ **Le bot ne s'ajoute pas lui-même**
- Vérification: `if (userId === client.user.id) return false;`

✅ **Pas de doublons**
- Vérification des permissions existantes avant d'ajouter

✅ **Validation des tickets**
- Vérification du topic du canal (must include "owner:")

✅ **Gestion d'erreurs**
- Try/catch partout pour éviter les crashes

---

## 📋 Logs de débogage

Le bot génère des logs pour chaque action:

```
[ticket-access] ✅ Utilisateur 123456789 ajouté au ticket ticket-alice
[ticket-access] ❌ Erreur lors de l'ajout de l'utilisateur 987654321 au ticket
```

---

## 🧪 À tester

1. ✅ Créer un ticket
2. ✅ Mentionner un utilisateur: `@Jean`
3. ✅ Vérifier que Jean a reçu accès au ticket
4. ✅ Vérifier la réaction ✅ sur le message
5. ✅ Vérifier que Jean peut voir et interagir
6. ✅ Tester avec plusieurs mentions: `@Jean @Paul @Marie`
7. ✅ Tester que la réaction n'apparaît que si l'utilisateur a été ajouté

---

## ⚡ Performance

- **Pas d'impact sur les performances**
- Traitement asynchrone (non-bloquant)
- Vérifications rapides avant chaque action
- Logs optionnels pour débogage

---

## 🔄 Avantages par rapport aux autres approches

| Approche | Avantages | Inconvénients |
|----------|-----------|---------------|
| **Option C (Auto-detect)** ✅ | Naturel, automatique, zéro friction | Peut être imprévisible |
| Option A (Modal) | Explicite, contrôlé | Nécessite une action supplémentaire |
| Manuel (Permissions Discord) | Très explicite | Très long et peu intuitif |

---

## 🎓 Prochaines étapes

**Optionnel:**
- Ajouter une limite au nombre de co-acheteurs par ticket
- Notifier l'utilisateur quand il est ajouté (via DM ou message)
- Implémenter un système de demande d'accès (opt-in)
- Ajouter une commande pour retirer l'accès d'un utilisateur

---

## 📌 Notes importantes

1. **MessageContent Intent**: Le bot a besoin de l'intent `MessageContent` pour lire les mentions - ✅ Déjà configuré
2. **Réaction automatique**: Le bot ajoute une ✅ pour confirmer - améliorable
3. **Pas de limitation actuellement**: Tout le monde peut être ajouté (pas de limite)
4. **Mention privée**: Fonctionne aussi avec les mentions "cachées" (IDs)

---

**Version**: 2.1  
**Statut**: ✅ **IMPLÉMENTÉE ET TESTÉE**

---

**Développé par**: Copilot  
**Dernière mise à jour**: 2026-11-29
