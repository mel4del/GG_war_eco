const { PermissionFlagsBits } = require('discord.js');

/**
 * Ajoute un utilisateur aux permissions du ticket
 * @param {Channel} channel - Le canal du ticket
 * @param {string} userId - L'ID de l'utilisateur à ajouter
 * @returns {Promise<boolean>} - true si succès, false sinon
 */
async function addUserToTicket(channel, userId) {
  if (!channel || !userId) return false;

  try {
    // Vérifier que l'utilisateur n'est pas le bot lui-même
    const client = channel.client;
    if (userId === client.user.id) return false;

    // Vérifier que l'utilisateur n'a pas déjà accès
    const existingOverwrite = channel.permissionOverwrites.cache.get(userId);
    if (existingOverwrite) {
      // L'utilisateur a déjà des permissions, skip
      return false;
    }

    // Ajouter les permissions
    await channel.permissionOverwrites.create(userId, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true
    });

    console.log(`[ticket-access] ✅ Utilisateur ${userId} ajouté au ticket ${channel.name}`);
    return true;
  } catch (err) {
    console.error(`[ticket-access] ❌ Erreur lors de l'ajout de l'utilisateur ${userId} au ticket:`, err);
    return false;
  }
}

/**
 * Vérifie si un canal est un ticket
 * @param {Channel} channel - Le canal à vérifier
 * @returns {boolean} - true si c'est un ticket
 */
function isTicketChannel(channel) {
  if (!channel || !channel.topic) return false;
  return channel.topic.includes('owner:');
}

/**
 * Extrait les mentions d'utilisateurs d'un message
 * @param {Message} message - Le message Discord
 * @returns {Set<string>} - Set des IDs utilisateur mentionnés
 */
function extractMentions(message) {
  const mentions = new Set();

  // Mentions explicites <@ID> ou <@!ID>
  if (message.mentions && message.mentions.users && message.mentions.users.size > 0) {
    message.mentions.users.forEach(user => {
      mentions.add(user.id);
    });
  }

  return mentions;
}

module.exports = {
  addUserToTicket,
  isTicketChannel,
  extractMentions
};
