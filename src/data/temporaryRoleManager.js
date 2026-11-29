const { PermissionFlagsBits } = require('discord.js');

/**
 * Crée un rôle temporaire pour les co-acheteurs d'un ticket
 * @param {Guild} guild - Le serveur
 * @param {number} ticketNumber - Le numéro du ticket
 * @returns {Promise<Role|null>} - Le rôle créé ou null en cas d'erreur
 */
async function createTemporaryRole(guild, ticketNumber) {
  if (!guild || !ticketNumber) return null;

  try {
    const roleName = `co-buyer-ticket-${ticketNumber}`;
    
    // Vérifier si le rôle existe déjà
    const existingRole = guild.roles.cache.find(r => r.name === roleName);
    if (existingRole) {
      console.log(`[temp-role] ℹ️ Rôle temporaire ${roleName} existe déjà`);
      return existingRole;
    }

    // Créer le rôle
    const role = await guild.roles.create({
      name: roleName,
      color: '#5865F2', // Bleu Discord
      reason: `Rôle temporaire pour co-acheteurs du ticket #${ticketNumber}`
    });

    console.log(`[temp-role] ✅ Rôle temporaire créé: ${roleName} (ID: ${role.id})`);
    return role;
  } catch (err) {
    console.error(`[temp-role] ❌ Erreur lors de la création du rôle temporaire:`, err);
    return null;
  }
}

/**
 * Ajoute un utilisateur au rôle temporaire du ticket
 * @param {Guild} guild - Le serveur
 * @param {string} userId - L'ID de l'utilisateur
 * @param {number} ticketNumber - Le numéro du ticket
 * @returns {Promise<boolean>} - true si succès
 */
async function addUserToTemporaryRole(guild, userId, ticketNumber) {
  if (!guild || !userId || !ticketNumber) return false;

  try {
    const roleName = `co-buyer-ticket-${ticketNumber}`;
    let role = guild.roles.cache.find(r => r.name === roleName);

    // Créer le rôle s'il n'existe pas
    if (!role) {
      role = await createTemporaryRole(guild, ticketNumber);
      if (!role) return false;
    }

    // Ajouter l'utilisateur au rôle
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) {
      console.warn(`[temp-role] ⚠️ Utilisateur ${userId} introuvable`);
      return false;
    }

    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role);
      console.log(`[temp-role] ✅ Utilisateur ${userId} ajouté au rôle ${roleName}`);
    } else {
      console.log(`[temp-role] ℹ️ Utilisateur ${userId} a déjà le rôle ${roleName}`);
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
    const existing = channel.permissionOverwrites.cache.get(role.id);
    if (existing) {
      console.log(`[temp-role] ℹ️ Rôle ${role.name} a déjà accès au canal`);
      return true;
    }

    // Accorder l'accès au rôle
    await channel.permissionOverwrites.create(role, {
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
 * @param {number} ticketNumber - Le numéro du ticket
 * @returns {Promise<boolean>} - true si succès
 */
async function deleteTemporaryRole(guild, ticketNumber) {
  if (!guild || !ticketNumber) return false;

  try {
    const roleName = `co-buyer-ticket-${ticketNumber}`;
    const role = guild.roles.cache.find(r => r.name === roleName);

    if (!role) {
      console.log(`[temp-role] ℹ️ Rôle temporaire ${roleName} introuvable (déjà supprimé?)`);
      return true;
    }

    await role.delete(`Nettoyage du ticket #${ticketNumber}`);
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
 * @param {number} ticketNumber - Le numéro du ticket
 * @returns {Role|null} - Le rôle s'il existe
 */
function getTemporaryRole(guild, ticketNumber) {
  if (!guild || !ticketNumber) return null;
  const roleName = `co-buyer-ticket-${ticketNumber}`;
  return guild.roles.cache.find(r => r.name === roleName) || null;
}

module.exports = {
  createTemporaryRole,
  addUserToTemporaryRole,
  grantRoleAccessToChannel,
  deleteTemporaryRole,
  getTemporaryRole
};
