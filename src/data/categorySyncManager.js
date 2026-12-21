const { PermissionFlagsBits, PermissionsBitField, ChannelType } = require('discord.js');
const { getTemporaryRole } = require('./temporaryRoleManager');
const { isTicketChannel } = require('./ticketAccessManager');

const activeSyncs = new Map();
const lastSyncTimestamps = new Map();
const SYNC_DEBOUNCE_MS = 2500;

/**
 * Construit la liste des permissionOverwrites synchronisés avec la catégorie cible
 * tout en préservant les accès critiques du ticket (propriétaire, bot, co-acheteurs).
 *
 * @param {Guild} guild - Le serveur Discord
 * @param {Channel} channel - Le salon concerné
 * @param {CategoryChannel|object} category - La catégorie cible
 * @returns {Array<object>} - Tableau des overwrites prêts pour Discord
 */
function buildSynchronizedOverwrites(guild, channel, category) {
  const newOverwrites = [];
  const everyoneId = guild.roles?.everyone?.id || guild.id;
  const botId = channel?.client?.user?.id || guild.client?.user?.id;

  // 1. Overwrites de la catégorie cible
  const categoryOverwrites = category?.permissionOverwrites?.cache;
  const catOverwritesList = categoryOverwrites?.values
    ? [...categoryOverwrites.values()]
    : (Array.isArray(categoryOverwrites) ? categoryOverwrites : []);

  let categoryEveryone = null;
  if (catOverwritesList.length > 0) {
    categoryEveryone = catOverwritesList.find(ow => ow.id === everyoneId);
  }

  // @everyone : Toujours interdire ViewChannel pour garantir la confidentialité des tickets
  if (categoryEveryone) {
    let deny = categoryEveryone.deny;
    try {
      deny = new PermissionsBitField(categoryEveryone.deny).add(PermissionFlagsBits.ViewChannel);
    } catch (_) {
      deny = [PermissionFlagsBits.ViewChannel];
    }
    newOverwrites.push({
      id: everyoneId,
      type: 0,
      allow: categoryEveryone.allow,
      deny
    });
  } else {
    newOverwrites.push({
      id: everyoneId,
      type: 0,
      deny: [PermissionFlagsBits.ViewChannel],
      allow: []
    });
  }

  // Rôles configurés sur la catégorie cible
  for (const ow of catOverwritesList) {
    if (ow.id === everyoneId) continue;
    newOverwrites.push({
      id: ow.id,
      type: ow.type ?? 0,
      allow: ow.allow,
      deny: ow.deny
    });
  }

  // 2. Rôle vendeur de secours si non présent dans la catégorie
  const sellerRoleId = process.env.SELLER_ROLE_ID?.trim();
  if (sellerRoleId && !newOverwrites.some(o => o.id === sellerRoleId)) {
    newOverwrites.push({
      id: sellerRoleId,
      type: 0,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      deny: []
    });
  } else if (!sellerRoleId && guild.roles?.cache) {
    const sellerRole = guild.roles.cache.find?.(r => (r.name || '').toLowerCase() === 'vendeur');
    if (sellerRole && !newOverwrites.some(o => o.id === sellerRole.id)) {
      newOverwrites.push({
        id: sellerRole.id,
        type: 0,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
        deny: []
      });
    }
  }

  // 3. Propriétaire du ticket (owner)
  let ownerId = null;
  const match = channel?.topic?.match(/owner:\s*([a-zA-Z0-9_-]+)/);
  if (match) {
    ownerId = match[1];
  } else if (channel?.permissionOverwrites?.cache?.values) {
    for (const ow of channel.permissionOverwrites.cache.values()) {
      if ((ow.type === 1 || ow.type === 'member') && ow.id !== botId) {
        ownerId = ow.id;
        break;
      }
    }
  }

  if (ownerId) {
    const existingOwner = channel?.permissionOverwrites?.cache?.get
      ? channel.permissionOverwrites.cache.get(ownerId)
      : null;

    let allow = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory];
    let deny = [];
    if (existingOwner) {
      try {
        allow = new PermissionsBitField(existingOwner.allow).add([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
        deny = existingOwner.deny;
      } catch (_) {
        allow = existingOwner.allow;
        deny = existingOwner.deny;
      }
    }

    // Retirer si déjà présent par mégarde
    const ownerIdx = newOverwrites.findIndex(o => o.id === ownerId);
    const ownerOw = { id: ownerId, type: 1, allow, deny };
    if (ownerIdx >= 0) {
      newOverwrites[ownerIdx] = ownerOw;
    } else {
      newOverwrites.push(ownerOw);
    }
  }

  // 4. Bot (accès complet)
  if (botId) {
    const botIdx = newOverwrites.findIndex(o => o.id === botId);
    const botOw = {
      id: botId,
      type: 1,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles
      ],
      deny: []
    };
    if (botIdx >= 0) {
      newOverwrites[botIdx] = botOw;
    } else {
      newOverwrites.push(botOw);
    }
  }

  // 5. Rôle temporaire des co-acheteurs (spécifique au ticket)
  const tempRole = getTemporaryRole(guild, channel?.id);
  if (tempRole && !newOverwrites.some(o => o.id === tempRole.id)) {
    newOverwrites.push({
      id: tempRole.id,
      type: 0,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory
      ],
      deny: []
    });
  }

  // 6. Préserver les membres individuels déjà présents sur le salon (co-acheteurs directs)
  if (channel?.permissionOverwrites?.cache?.values) {
    for (const ow of channel.permissionOverwrites.cache.values()) {
      if ((ow.type === 1 || ow.type === 'member') &&
          ow.id !== botId &&
          ow.id !== ownerId &&
          !newOverwrites.some(o => o.id === ow.id)) {
        newOverwrites.push({
          id: ow.id,
          type: 1,
          allow: ow.allow,
          deny: ow.deny
        });
      }
    }
  }

  return newOverwrites;
}

/**
 * Synchronise les rôles du salon avec la catégorie cible tout en préservant
 * les accès spécifiques au ticket (propriétaire, bot, co-acheteurs).
 *
 * @param {Channel} channel - Le salon Discord
 * @param {string|CategoryChannel} targetCategoryInput - ID de la catégorie cible ou objet catégorie
 * @returns {Promise<boolean>} - true si succès
 */
async function syncCategoryRoles(channel, targetCategoryInput = null) {
  if (!channel || !channel.guild) return false;

  const channelId = channel.id;
  const guild = channel.guild;

  // Détection catégorie cible
  let category = targetCategoryInput;
  if (!category && channel.parentId) {
    category = channel.parent || guild.channels.cache?.get(channel.parentId);
  } else if (typeof category === 'string') {
    category = guild.channels.cache?.get(category)
      || (guild.channels.fetch ? await guild.channels.fetch(category).catch(() => null) : null);
  }

  if (!category) {
    console.warn(`[category-sync] ⚠️ Catégorie introuvable pour le salon ${channelId}`);
    return false;
  }

  // Si une synchronisation est déjà en cours sur ce salon, attendre son résultat
  if (activeSyncs.has(channelId)) {
    return await activeSyncs.get(channelId);
  }

  // Anti-rebond : éviter les re-synchronisations inutiles dans la même fenêtre
  const now = Date.now();
  const lastSync = lastSyncTimestamps.get(channelId);
  if (lastSync && (now - lastSync.timestamp) < SYNC_DEBOUNCE_MS && lastSync.parentId === category.id) {
    return true;
  }

  // Si le channel ne gère pas les permissions (ex: mock incomplet en test)
  if (!channel.permissionOverwrites && typeof channel.edit !== 'function') {
    return false;
  }

  const syncPromise = (async () => {
    try {
      // Recharger la catégorie depuis Discord pour avoir ses permissions les plus fraîches
      if (typeof category.fetch === 'function') {
        try {
          const fetched = await category.fetch(true);
          if (fetched) category = fetched;
        } catch (_) {}
      }

      const newOverwrites = buildSynchronizedOverwrites(guild, channel, category);
      const reason = `Synchronisation des rôles avec la catégorie « ${category.name || category.id} »`;

      if (typeof channel.permissionOverwrites?.set === 'function') {
        await channel.permissionOverwrites.set(newOverwrites, reason);
      } else if (typeof channel.edit === 'function') {
        await channel.edit({ permissionOverwrites: newOverwrites, reason });
      }

      lastSyncTimestamps.set(channelId, { timestamp: Date.now(), parentId: category.id });
      console.log(`[category-sync] ✅ Rôles synchronisés pour #${channel.name || channelId} avec « ${category.name || category.id} » (${newOverwrites.length} permissions)`);
      return true;
    } catch (err) {
      console.error(`[category-sync] ❌ Erreur lors de la synchronisation des rôles pour ${channelId}:`, err.message);
      return false;
    }
  })();

  activeSyncs.set(channelId, syncPromise);
  try {
    return await syncPromise;
  } finally {
    activeSyncs.delete(channelId);
  }
}

/**
 * Gère l'événement Discord de changement de salon (Events.ChannelUpdate).
 * Si le salon est un ticket et que son parent (catégorie) a changé, déclenche la synchronisation.
 *
 * @param {Channel} oldChannel
 * @param {Channel} newChannel
 */
async function handleChannelCategoryUpdate(oldChannel, newChannel) {
  if (!newChannel || !newChannel.guild) return;
  if (!oldChannel) return;

  // Détecter un vrai changement de catégorie parente
  if (oldChannel.parentId === newChannel.parentId) return;
  if (!newChannel.parentId) return;

  // Vérifier si c'est un salon de ticket
  if (!isTicketChannel(newChannel)) return;

  console.log(`[category-sync] 🔄 Déplacement détecté pour #${newChannel.name || newChannel.id} (${oldChannel.parentId} -> ${newChannel.parentId})`);
  await syncCategoryRoles(newChannel, newChannel.parentId);
}

module.exports = {
  syncCategoryRoles,
  buildSynchronizedOverwrites,
  handleChannelCategoryUpdate
};
