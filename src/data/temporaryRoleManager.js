const { isTicketChannel } = require('./ticketAccessManager');
const roleCreations = new Map();

/**
 * Crée un rôle temporaire pour les co-acheteurs d'un ticket
 * @param {Guild} guild - Le serveur
 * @param {string} channelId - L'identifiant du salon du ticket
 * @returns {Promise<Role|null>} - Le rôle créé ou null en cas d'erreur
 */
async function createTemporaryRole(guild, channelId) {
  if (!guild || !channelId) return null;
  const key = `${guild.id}:${channelId}`;
  if (roleCreations.has(key)) return roleCreations.get(key);

  const creation = (async () => {
    try {
      const roleName = `co-buyer-channel-${channelId}`;
      const existingRole = guild.roles.cache.find(r => r.name === roleName);
      if (existingRole) {
        console.log(`[temp-role] ℹ️ Rôle temporaire ${roleName} existe déjà`);
        return existingRole;
      }

      const role = await guild.roles.create({
        name: roleName,
        color: '#5865F2',
        reason: `Rôle temporaire pour co-acheteurs du salon ${channelId}`
      });

      console.log(`[temp-role] ✅ Rôle temporaire créé: ${roleName} (ID: ${role.id})`);
      return role;
    } catch (err) {
      console.error(`[temp-role] ❌ Erreur lors de la création du rôle temporaire:`, err);
      return null;
    }
  })();
  roleCreations.set(key, creation);
  try {
    return await creation;
  } finally {
    roleCreations.delete(key);
  }
}

/**
 * Ajoute un utilisateur au rôle temporaire du ticket
 * @param {Channel} channel - Le canal du ticket
 * @param {string} userId - L'ID de l'utilisateur
 * @returns {Promise<boolean>} - true si succès
 */
async function addUserToTemporaryRole(channel, userId) {
  if (!channel?.guild || !channel.id || !userId) return false;

  try {
    const member = await channel.guild.members.fetch(userId);
    if (!member) {
      console.warn(`[temp-role] ⚠️ Utilisateur ${userId} introuvable`);
      return false;
    }
    const role = await createTemporaryRole(channel.guild, channel.id);
    if (!role || !await grantRoleAccessToChannel(channel, role)) return false;

    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role);
      console.log(`[temp-role] ✅ Utilisateur ${userId} ajouté au rôle ${role.name}`);
    } else {
      console.log(`[temp-role] ℹ️ Utilisateur ${userId} a déjà le rôle ${role.name}`);
    }

    return true;
  } catch (err) {
    console.error(`[temp-role] ❌ Erreur lors de l'ajout de l'utilisateur au rôle:`, err);
    return false;
  }
}

/**
 * Accorde l'accès au ticket (canal) au rôle temporaire
 * @param {Channel} channel - Le canal du ticket
 * @param {Role} role - Le rôle temporaire
 * @returns {Promise<boolean>} - true si succès
 */
async function grantRoleAccessToChannel(channel, role) {
  if (!channel || !role) return false;

  try {
    // Vérifier si le rôle a déjà des permissions sur le canal
    await channel.permissionOverwrites.edit(role, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true
    });

    console.log(`[temp-role] ✅ Rôle ${role.name} a accès au canal ${channel.name}`);
    return true;
  } catch (err) {
    console.error(`[temp-role] ❌ Erreur lors de l'attribution d'accès au rôle:`, err);
    return false;
  }
}

/**
 * Supprime le rôle temporaire (nettoyage)
 * @param {Guild} guild - Le serveur
 * @param {string} channelId - L'identifiant du salon du ticket
 * @returns {Promise<boolean>} - true si succès
 */
async function deleteTemporaryRole(guild, channelId) {
  if (!guild || !channelId) return false;

  try {
    const roleName = `co-buyer-channel-${channelId}`;
    const role = guild.roles.cache.find(r => r.name === roleName);

    if (!role) {
      console.log(`[temp-role] ℹ️ Rôle temporaire ${roleName} introuvable (déjà supprimé?)`);
      return true;
    }

    await role.delete(`Nettoyage du salon ${channelId}`);
    console.log(`[temp-role] ✅ Rôle temporaire ${roleName} supprimé`);
    return true;
  } catch (err) {
    console.error(`[temp-role] ❌ Erreur lors de la suppression du rôle temporaire:`, err);
    return false;
  }
}

/**
 * Vérifie si un rôle temporaire existe
 * @param {Guild} guild - Le serveur
 * @param {string} channelId - L'identifiant du salon du ticket
 * @returns {Role|null} - Le rôle s'il existe
 */
function getTemporaryRole(guild, channelId) {
  if (!guild || !channelId) return null;
  const roleName = `co-buyer-channel-${channelId}`;
  return guild.roles.cache.find(r => r.name === roleName) || null;
}

async function removeLegacyTicketAccess(guild) {
  try {
    const [roles, channels] = await Promise.all([guild.roles.fetch(), guild.channels.fetch()]);
    let failed = false;
    for (const channel of channels.values()) {
      if (!isTicketChannel(channel) || !channel.permissionOverwrites) continue;
      const legacyRoles = [...channel.permissionOverwrites.cache.keys()]
        .map(id => roles.get(id))
        .filter(role => role && /^co-buyer-ticket-\d+$/.test(role.name));
      if (!legacyRoles.length) continue;
      let removed = false;
      for (const role of legacyRoles) {
        try {
          await channel.permissionOverwrites.delete(role.id, 'Isolation des co-acheteurs par ticket');
          removed = true;
        } catch (error) {
          failed = true;
          console.error(`[temp-role] Impossible de retirer l'ancien accès ${role.name} du salon ${channel.id}:`, error);
        }
      }
      if (removed) {
        try {
          await channel.send("🔒 Les anciens accès co-acheteurs partagés retirés de ce ticket doivent être réattribués. Mentionnez à nouveau les co-acheteurs pour leur donner accès.");
        } catch (error) {
          console.error(`[temp-role] Impossible de notifier le salon ${channel.id}:`, error);
        }
      }
    }
    return !failed;
  } catch (error) {
    console.error(`[temp-role] Impossible de vérifier les anciens accès du serveur ${guild.id}:`, error);
    return false;
  }
}

module.exports = {
  createTemporaryRole,
  addUserToTemporaryRole,
  grantRoleAccessToChannel,
  deleteTemporaryRole,
  getTemporaryRole,
  removeLegacyTicketAccess
};
