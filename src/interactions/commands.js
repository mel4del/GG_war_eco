const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const fs = require('fs').promises;
const path = require('path');
const { ARTICLES_DB, getArticlePrice, formatArticlePrice, parseArticlePrice, setArticlePrice } = require('../data/articleCatalog');
const { getConfig, updateConfig, getConfigValue } = require('../data/configManager');
const { ORDER_SUMMARY_CATEGORY_ID, COMPLETED_ORDER_CATEGORY_ID, getCategoryFamilyIds } = require('../data/orderCategories');

// Map globale stockant les ressources bloquées par serveur
const blockedResources = new Map();
// Map globale stockant les categories de vente desactivees par serveur
const disabledSaleCategories = new Map();
const DISABLED_CATEGORIES_FILE = path.join(__dirname, '..', 'data', 'disabled_categories.json');

// Charge les catégories désactivées depuis le fichier au démarrage
(async () => {
  try {
    const txt = await fs.readFile(DISABLED_CATEGORIES_FILE, 'utf8');
    const data = JSON.parse(txt);
    for (const [guildId, cats] of Object.entries(data)) {
      disabledSaleCategories.set(guildId, new Set(Array.isArray(cats) ? cats : []));
    }
    console.log('[categories] Catégories désactivées chargées depuis le fichier.');
  } catch (e) {
    // Fichier absent = première utilisation, on ignore
  }
})();

async function saveDisabledCategories() {
  try {
    const data = {};
    for (const [guildId, cats] of disabledSaleCategories.entries()) {
      data[guildId] = Array.from(cats);
    }
    await fs.mkdir(path.dirname(DISABLED_CATEGORIES_FILE), { recursive: true });
    await fs.writeFile(DISABLED_CATEGORIES_FILE, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('[categories] Erreur sauvegarde catégories désactivées:', e);
    return false;
  }
}

// Ressources disponibles
const AVAILABLE_RESOURCES = ['composants', 'souffre', 'rare_metal'];
const ALL_SALE_CATEGORIES = ['tank', 'ship', 'plane', 'wagon', 'structure']; // Liste complète des catégories de vente 
const PAID_TICKETS_FILE = path.join(__dirname, '..', 'data', 'paid_tickets.json');
const WAR_ECO_SUMMARY_CATEGORY_ID = process.env.WAR_ECO_SUMMARY_CATEGORY_ID || ORDER_SUMMARY_CATEGORY_ID;

const formatNumber = (n) => (Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const parseNumber = (v) => {
  const digits = String(v || '').replace(/[^\d]/g, '');
  if (!digits) return 0;
  const n = Number.parseInt(digits, 10);
  return Number.isNaN(n) ? 0 : n;
};

function isSellerMember(member) {
  const sellerRoleId = process.env.SELLER_ROLE_ID;
  return sellerRoleId
    ? (member && member.roles && member.roles.cache.has(sellerRoleId))
    : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));
}

async function readPaidTickets() {
  try {
    const txt = await fs.readFile(PAID_TICKETS_FILE, 'utf8');
    const parsed = JSON.parse(txt);
    if (!Array.isArray(parsed)) throw new Error('Invalid paid tickets data');
    return parsed;
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function extractResourcesFromSummaryText(content) {
  const totals = {
    composants: 0,
    souffre: 0,
    pcmat: 0,
    rmat: 0,
    hemat: 0,
    rare_metal: 0
  };

  const lines = String(content || '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.toLowerCase();
    if (!/\((?:added|ajouté(?:e)?s?)\)/i.test(line)) continue;
    const match = rawLine.match(/:\*{0,2}[ \t]*([\d \u00a0\u202f]+)/);
    const value = match ? parseNumber(match[1]) : 0;

    if (line.includes('composant') || line.includes('component')) totals.composants += value;
    if (line.includes('souffre') || line.includes('soufre') || line.includes('sulfur')) totals.souffre += value;
    if (line.includes('pcmat')) totals.pcmat += value;
    if (line.includes('rmat')) totals.rmat += value;
    if (line.includes('hemat')) totals.hemat += value;
    if (line.includes('rare') && line.includes('metal')) totals.rare_metal += value;
  }

  return totals;
}

function extractArticlesFromSummaryText(content) {
  const articles = {};
  const blockMatch = String(content || '').match(/\*\*(?:Achat r\u00e9alis\u00e9|Purchased items):\*\*([\s\S]*?)(?:\*\*(?:Paiement fourni|Payment provided):\*\*|$)/i);
  if (!blockMatch) return articles;
  for (const line of blockMatch[1].split('\n')) {
    const match = line.match(/•\s+(.+?)\s+x(\d+)/);
    if (match) {
      const article = match[1].trim();
      const qty = parseInt(match[2], 10);
      if (article && !isNaN(qty) && qty > 0) {
        articles[article] = (articles[article] || 0) + qty;
      }
    }
  }
  return articles;
}

function parseSummaryMessage(content, fallbackTimestamp) {
  const text = String(content || '');
  // Utilisation de regex plus souples pour ignorer les emojis en début de ligne
  const totalMatch = text.match(/Total:\*\*\s*([\d\s]+)/i);
  const ticketMatch = text.match(/Ticket:\*\*\s*(\d+)/i);
  const clientMatch = text.match(/Client:\*\*\s*([^\n]+)/i);

  const providedSum = parseNumber(totalMatch ? totalMatch[1] : '0');
  const ticketRaw = ticketMatch ? ticketMatch[1] : '';
  const ticketNumber = ticketRaw ? Number.parseInt(ticketRaw, 10) : null;
  const payerUsername = clientMatch ? clientMatch[1].trim() : 'Unknown';

  const paymentBlockMatch = text.match(/\*\*(?:Paiement fourni|Payment provided):\*\*([\s\S]*?)\*\*Total:\*\*/i);
  const paymentBlock = paymentBlockMatch ? paymentBlockMatch[1] : '';

  return {
    guildId: null,
    channelId: null,
    ticketNumber,
    ownerId: null,
    payerUsername,
    regiment: null,
    requiredSum: providedSum,
    providedSum,
    resources: extractResourcesFromSummaryText(paymentBlock),
    hasRecordedAdditions: /\((?:added|ajouté(?:e)?s?)\)/i.test(paymentBlock),
    articles: extractArticlesFromSummaryText(text),
    confirmedBy: null,
    confirmedAt: fallbackTimestamp || null
  };
}

async function readSummaryCategoryTickets(guild) {
  if (!guild || !WAR_ECO_SUMMARY_CATEGORY_ID) return [];

  try {
    await guild.channels.fetch();
  } catch (e) {
    return [];
  }

  const categoryIds = new Set((await Promise.all([
    getCategoryFamilyIds(guild, WAR_ECO_SUMMARY_CATEGORY_ID),
    getCategoryFamilyIds(guild, COMPLETED_ORDER_CATEGORY_ID)
  ])).flat());
  const channels = guild.channels.cache.filter(
    ch => ch && categoryIds.has(ch.parentId)
      && typeof ch.messages?.fetch === 'function'
  );

  const tickets = [];
  for (const channel of channels.values()) {
    try {
      const messages = await channel.messages.fetch({ limit: 100 });
      const summaryMessage = messages.find(
        msg => msg.author?.id === guild.client.user.id
          && typeof msg.content === 'string'
          && (msg.content.includes('📋 **Résumé de transaction**') || msg.content.includes('📋 **Transaction Summary**'))
      );

      if (!summaryMessage) continue;

      const parsed = parseSummaryMessage(summaryMessage.content, new Date(summaryMessage.createdTimestamp).toISOString());
      parsed.guildId = guild.id;
      parsed.channelId = channel.id;

      tickets.push(parsed);
    } catch (e) {
      // ignore unreadable channels/messages
    }
  }

  return tickets;
}

/**
 * Récupère la liste des ressources bloquées pour un serveur
 * @param {string} guildId - ID du serveur Discord
 * @returns {Set} Ensemble des ressources bloquées
 */
function getBlockedResources(guildId) {
  if (!blockedResources.has(guildId)) {
    blockedResources.set(guildId, new Set());
  }
  return blockedResources.get(guildId);
}

/**
 * Recupere la liste des categories de vente desactivees pour un serveur
 * @param {string} guildId - ID du serveur Discord
 * @returns {Set} Ensemble des categories desactivees
 */
function getDisabledSaleCategories(guildId) {
  if (!disabledSaleCategories.has(guildId)) {
    disabledSaleCategories.set(guildId, new Set());
  }
  return disabledSaleCategories.get(guildId);
}

/**
 * Formate la liste des ressources bloquées pour l'affichage
 * @param {Set} blocked - Ensemble des ressources bloquées
 * @returns {string} Format lisible
 */
function formatBlockedList(blocked) {
  if (blocked.size === 0) return 'No blocked resource';
  return Array.from(blocked).map(r => `\`${r}\``).join(', ');
}

function formatSaleCategoryStatus(disabled) {
  return ALL_SALE_CATEGORIES
    .map(category => `${disabled.has(category) ? '❌' : '✅'} \`${category}\``)
    .join('\n');
}

async function refreshWarEcoMenu(guild) {
  const menuChannelId = process.env.ID_SALON_MENU;
  if (!guild || !menuChannelId) return;

  try {
    const channel = await guild.channels.fetch(menuChannelId);
    if (channel && typeof channel.messages?.fetch === 'function') {
      const menu = require('../messages/menu');
      await menu.renderMenu(channel);
    }
  } catch (e) {
    console.error('[categories] Error updating War Eco menu:', e);
  }
}

module.exports = (client) => {
  // Commande slash pour bloquer/débloquer les ressources
  client.slashCommands = new Map();

  const blockResourceCommand = new SlashCommandBuilder()
    .setName('blocker_ressource')
    .setDescription('Block or unblock a resource (sellers only)')
    .addStringOption(option =>
      option
        .setName('action')
        .setDescription('Block or unblock?')
        .setRequired(true)
        .addChoices(
          { name: 'Block', value: 'block' },
          { name: 'Unblock', value: 'unblock' },
          { name: 'View status', value: 'list' }
        )
    )
    .addStringOption(option =>
      option
        .setName('ressource')
        .setDescription('Resource to block/unblock')
        .setRequired(false)
        .addChoices(
          { name: 'Components', value: 'composants' },
          { name: 'Sulfur', value: 'souffre' },
          { name: 'PCmat', value: 'pcmat' },
          { name: 'Rare metal', value: 'rare_metal' },

          { name: 'Rmat', value: 'rmat' },
          { name: 'Hemat', value: 'hemat' }
        )
    );

  const warEcoReportCommand = new SlashCommandBuilder()
    .setName('war_eco_recu')
    .setDescription('Show total received during War Eco (paid tickets)');

  const saleCategoryCommand = new SlashCommandBuilder()
    .setName('categorie_vente')
    .setDescription('Add/remove a sale category (sellers only)')
    .addStringOption(option =>
      option
        .setName('action')
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(
          { name: 'Add', value: 'add' },
          { name: 'Remove', value: 'remove' },
          { name: 'View status', value: 'list' }
        )
    )
    .addStringOption(option =>
      option
        .setName('categorie')
        .setDescription('Category tank/ship/plane/wagon/structure')
        .setRequired(false)
        .addChoices(
          { name: 'tank', value: 'tank' },
          { name: 'ship', value: 'ship' },
          { name: 'plane', value: 'plane' },
          { name: 'wagon', value: 'wagon' },
          { name: 'structure', value: 'structure' }
        )
    );

  const warEcoCommand = new SlashCommandBuilder()
    .setName('war_eco')
    .setDescription('Add or remove a War Eco from menu (sellers only)')
    .addStringOption(option =>
      option
        .setName('action')
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(
          { name: 'Add', value: 'add' },
          { name: 'Remove', value: 'remove' },
          { name: 'View status', value: 'list' }
        )
    )
    .addStringOption(option =>
      option
        .setName('war_eco')
        .setDescription('War Eco to display or remove')
        .setRequired(false)
        .addChoices(
          { name: 'Tank', value: 'tank' },
          { name: 'Ship', value: 'ship' },
          { name: 'Plane', value: 'plane' },
          { name: 'Wagon', value: 'wagon' },
          { name: 'Structure', value: 'structure' }
        )
    );

  const priceCommand = new SlashCommandBuilder()
    .setName('prix')
    .setDescription('View or edit item prices (sellers only)')
    .addStringOption(option =>
      option
        .setName('action')
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(
          { name: 'Edit a price', value: 'set' },
          { name: 'View all prices', value: 'list' }
        )
    )
    .addStringOption(option =>
      option
        .setName('article')
        .setDescription('Item whose price should be modified')
        .setRequired(false)
        .setAutocomplete(true)
    )
    .addStringOption(option =>
      option
        .setName('montant')
        .setDescription('Example: 2000 comp + 40 rare metal')
        .setMaxLength(100)
        .setRequired(false)
    );

  const warEcoConfigCommand = new SlashCommandBuilder()
    .setName('war_eco_config')
    .setDescription('Configure War Eco settings (administrators only)')
    .addStringOption(option =>
      option
        .setName('action')
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(
          { name: 'View config', value: 'view' },
          { name: 'Modify item limit', value: 'set_max_vehicles' },
          { name: 'Modify max special payment price', value: 'set_max_special_price' },
          { name: 'Modify max validators', value: 'set_max_validators' },
          { name: 'Modify parking slots', value: 'set_max_parking_slots' }
        )
    )
    .addIntegerOption(option =>
      option
        .setName('valeur')
        .setDescription('New value')
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(false)
    );

  const commands = [
    blockResourceCommand.toJSON(),
    warEcoReportCommand.toJSON(),
    saleCategoryCommand.toJSON(),
    warEcoCommand.toJSON(),
    priceCommand.toJSON(),
    warEcoConfigCommand.toJSON()
  ];
  client.slashCommands.set('blocker_ressource', blockResourceCommand.toJSON());
  client.slashCommands.set('war_eco_recu', warEcoReportCommand.toJSON());
  client.slashCommands.set('categorie_vente', saleCategoryCommand.toJSON());
  client.slashCommands.set('war_eco', warEcoCommand.toJSON());
  client.slashCommands.set('prix', priceCommand.toJSON());
  client.slashCommands.set('war_eco_config', warEcoConfigCommand.toJSON());

  // Enregistrer les commandes slash auprès de Discord
  try {
    client.rest.put(
      require('discord.js').Routes.applicationGuildCommands(client.user.id, process.env.GUILD_ID || ''),
      { body: commands }
    ).then(() => {
      console.log('✅ Commandes slash enregistrées avec succès');
    }).catch(() => {
      // Fallback: enregistrer globalement si GUILD_ID n'est pas défini
      client.rest.put(
        require('discord.js').Routes.applicationCommands(client.user.id),
        { body: commands }
      ).then(() => {
        console.log('✅ Commandes slash enregistrées globalement');
      }).catch((err) => {
        console.error('❌ Erreur lors de l\'enregistrement des commandes slash:', err);
      });
    });
  } catch (err) {
    console.error('❌ Erreur lors de l\'enregistrement des commandes:', err);
  }

  // Gestionnaire de la commande
  client.on('interactionCreate', async (interaction) => {
    if (interaction.isAutocomplete()) {
      if (interaction.commandName !== 'prix' || interaction.options.getFocused(true).name !== 'article') return;

      const query = interaction.options.getFocused().toLocaleLowerCase('fr');
      const choices = Object.keys(ARTICLES_DB)
        .filter(article => article.toLocaleLowerCase('fr').includes(query)
          || ARTICLES_DB[article].label.toLocaleLowerCase('fr').includes(query))
        .slice(0, 25)
        .map(article => ({
          name: ARTICLES_DB[article].label,
          value: article
        }));

      await interaction.respond(choices);
      return;
    }

    if (!interaction.isCommand && !interaction.isChatInputCommand) return;

    if (interaction.commandName === 'blocker_ressource') {
      // Vérifier que c'est un vendeur
      const member = interaction.member;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const isSeller = isSellerMember(member);

      if (!isSeller) {
        return await interaction.editReply({
          content: '❌ Only the seller role can use this command.',
        });
      }

      const action = interaction.options.getString('action');
      const resource = interaction.options.getString('ressource');
      const guildId = interaction.guildId;
      const blocked = getBlockedResources(guildId);

      if (action === 'list') {
        return await interaction.editReply({
          content: `📋 **Blocked resources on this server:**\n${formatBlockedList(blocked)}`,
        });
      }

      if (!resource) {
        return await interaction.editReply({
          content: '❌ Please specify a resource to block/unblock.',
        });
      }

      if (action === 'block') {
        if (blocked.has(resource)) {
          return await interaction.editReply({
            content: `⚠️ Resource \`${resource}\` is already blocked.`,
          });
        }
        blocked.add(resource);
        blockedResources.set(guildId, blocked);
        return await interaction.editReply({
          content: `✅ Resource \`${resource}\` blocked successfully.\n\n📋 Blocked resources: ${formatBlockedList(blocked)}`,
        });
      }

      if (action === 'unblock') {
        if (!blocked.has(resource)) {
          return await interaction.editReply({
            content: `⚠️ Resource \`${resource}\` is not blocked.`,
          });
        }
        blocked.delete(resource);
        blockedResources.set(guildId, blocked);
        return await interaction.editReply({
          content: `✅ Resource \`${resource}\` unblocked successfully.\n\n📋 Blocked resources: ${formatBlockedList(blocked)}`,
        });
      }
    }

    if (interaction.commandName === 'categorie_vente') {
      const member = interaction.member;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (!isSellerMember(member)) {
        return await interaction.editReply({
          content: '❌ Only the seller role can use this command.',
        });
      }

      const action = interaction.options.getString('action');
      const category = interaction.options.getString('categorie');
      const guildId = interaction.guildId;
      const disabled = getDisabledSaleCategories(guildId);

      if (action === 'list') {
        return await interaction.editReply({
          content: `📋 **Sale category status:**\n${formatSaleCategoryStatus(disabled)}\n\n💡 ✅ = active, ❌ = disabled`,
        });
      }

      if (!category) {
        return await interaction.editReply({
          content: '❌ Please specify a category (tank/ship/plane/wagon/structure).',
        });
      }

      if (!ALL_SALE_CATEGORIES.includes(category)) {
        return await interaction.editReply({
          content: `❌ Invalid category: \`${category}\`.`,
        });
      }

      if (action === 'remove') {
        if (disabled.has(category)) {
          return await interaction.editReply({
            content: `⚠️ Category \`${category}\` is already removed.`,
          });
        }
        disabled.add(category);
        disabledSaleCategories.set(guildId, disabled);
        if (!await saveDisabledCategories()) {
          disabled.delete(category);
          return await interaction.editReply({
            content: '❌ Could not save this state. Category was not permanently modified.'
          });
        }
        await refreshWarEcoMenu(interaction.guild);
        return await interaction.editReply({
          content: `✅ Category \`${category}\` removed from sale.\n\n📋 Current status:\n${formatSaleCategoryStatus(disabled)}`,
        });
      }

      if (action === 'add') {
        if (!disabled.has(category)) {
          return await interaction.editReply({
            content: `⚠️ Category \`${category}\` is already active.`,
          });
        }
        disabled.delete(category);
        disabledSaleCategories.set(guildId, disabled);
        if (!await saveDisabledCategories()) {
          disabled.add(category);
          return await interaction.editReply({
            content: '❌ Could not save this state. Category was not permanently modified.'
          });
        }
        await refreshWarEcoMenu(interaction.guild);
        return await interaction.editReply({
          content: `✅ Category \`${category}\` added to sale.\n\n📋 Current status:\n${formatSaleCategoryStatus(disabled)}`,
        });
      }
    }

    if (interaction.commandName === 'prix') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (!isSellerMember(interaction.member)) {
        return await interaction.editReply({
          content: '❌ Only the seller role can use this command.'
        });
      }

      const action = interaction.options.getString('action');
      const article = interaction.options.getString('article');

      if (action === 'list') {
        const pages = ['💰 **Current item prices**'];
        for (const id of Object.keys(ARTICLES_DB)) {
          const line = `• **${ARTICLES_DB[id].label}**: ${formatArticlePrice(getArticlePrice(id))}`;
          if (pages[pages.length - 1].length + line.length + 1 > 1900) pages.push('💰 **Current prices (continued)**');
          pages[pages.length - 1] += `\n${line}`;
        }
        await interaction.editReply({ content: pages[0] });
        for (const content of pages.slice(1)) {
          await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        }
        return;
      }

      if (action !== 'set' || !article) {
        return await interaction.editReply({
          content: '❌ To edit a price, please choose an item and use the `Edit a price` action.'
        });
      }

      const amount = interaction.options.getString('montant');
      if (!parseArticlePrice(amount)) {
        return await interaction.editReply({
          content: '❌ Invalid price. Example: `2000 comp + 40 rare metal` or `500 GG coins`.'
        });
      }

      if (!Object.prototype.hasOwnProperty.call(ARTICLES_DB, article)) {
        return await interaction.editReply({
          content: '❌ Invalid item.'
        });
      }

      const previousPrice = getArticlePrice(article);
      if (!setArticlePrice(article, amount)) {
        return await interaction.editReply({
          content: '❌ Could not save this price. The previous price was kept.'
        });
      }

      return await interaction.editReply({
        content: `✅ Price updated for **${ARTICLES_DB[article].label}**:\n${formatArticlePrice(previousPrice)} → **${formatArticlePrice(getArticlePrice(article))}**.`
      });
    }

    if (interaction.commandName === 'war_eco') {
      const member = interaction.member;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      if (!isSellerMember(member)) {
        return await interaction.editReply({
          content: '❌ Only the seller role can use this command.'
        });
      }

      const action = interaction.options.getString('action');
      const category = interaction.options.getString('war_eco');
      const guildId = interaction.guildId;
      const disabled = getDisabledSaleCategories(guildId);

      if (action === 'list') {
        return await interaction.editReply({
          content: `📋 **War Eco status in menu:**\n${formatSaleCategoryStatus(disabled)}\n\n💡 ✅ = button shown, ❌ = button hidden`
        });
      }

      if (!category || !ALL_SALE_CATEGORIES.includes(category)) {
        return await interaction.editReply({
          content: '❌ Please choose a valid War Eco (tank/ship/plane/wagon/structure).'
        });
      }

      const isDisabled = disabled.has(category);
      if (action === 'remove' && isDisabled) {
        return await interaction.editReply({
          content: `⚠️ War Eco \`${category}\` is already removed from menu.`
        });
      }
      if (action === 'add' && !isDisabled) {
        return await interaction.editReply({
          content: `⚠️ War Eco \`${category}\` is already shown in menu.`
        });
      }

      if (action === 'remove') disabled.add(category);
      if (action === 'add') disabled.delete(category);
      disabledSaleCategories.set(guildId, disabled);

      if (!await saveDisabledCategories()) {
        if (action === 'remove') disabled.delete(category);
        if (action === 'add') disabled.add(category);
        return await interaction.editReply({
          content: '❌ Could not save this state. War Eco was not permanently modified.'
        });
      }

      await refreshWarEcoMenu(interaction.guild);
      return await interaction.editReply({
        content: `✅ War Eco \`${category}\` ${action === 'remove' ? 'removed from' : 'added to'} menu.\n\n📋 **Current status:**\n${formatSaleCategoryStatus(disabled)}`
      });
    }

    if (interaction.commandName === 'war_eco_config') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const member = interaction.member;
      
      // Vérifier que c'est un administrateur
      if (!member.permissions.has('ADMINISTRATOR') && !member.permissions.has('ManageGuild')) {
        return await interaction.editReply({
          content: '❌ Only administrators can use this command.',
        });
      }

      const action = interaction.options.getString('action');
      const value = interaction.options.getInteger('valeur');

      if (action === 'view') {
        const config = getConfig();
        return await interaction.editReply({
          content: `⚙️ **Current War Eco Configuration:**\n\n` +
            `📦 Max items per order: **${config.limits.max_vehicles_per_order}**\n` +
            `💰 Max special payment price: **${formatNumber(config.limits.max_special_price)}** GG\n` +
            `✅ Max payment validators: **${config.limits.max_payment_validators}**\n` +
            `🅿️ Parking slots: **${config.parking.max_slots}**\n` +
            `🔒 Special payment allowed: **${config.payment.allow_special_payment ? 'YES' : 'NO'}**\n` +
            `🔄 Payment duplicate prevention: **ALWAYS ACTIVE**`
        });
      }

      if (!value || value < 1) {
        return await interaction.editReply({
          content: '❌ Please provide a valid value greater than 0.'
        });
      }

      if (action === 'set_max_vehicles') {
        if (value > 100) {
          return await interaction.editReply({
            content: '❌ Number of items cannot exceed 100.'
          });
        }
        const success = await updateConfig('limits.max_vehicles_per_order', value);
        if (!success) {
          return await interaction.editReply({
            content: '❌ Could not save configuration.'
          });
        }
        return await interaction.editReply({
          content: `✅ Item limit updated: **${value}**`
        });
      }

      if (action === 'set_max_special_price') {
        const success = await updateConfig('limits.max_special_price', value);
        if (!success) {
          return await interaction.editReply({
            content: '❌ Could not save configuration.'
          });
        }
        return await interaction.editReply({
          content: `✅ Max special payment price updated: **${formatNumber(value)}** GG`
        });
      }

      if (action === 'set_max_validators') {
        if (value > 10) {
          return await interaction.editReply({
            content: '❌ Number of validators cannot exceed 10.'
          });
        }
        const success = await updateConfig('limits.max_payment_validators', value);
        if (!success) {
          return await interaction.editReply({
            content: '❌ Could not save configuration.'
          });
        }
        return await interaction.editReply({
          content: `✅ Number of validators updated: **${value}**`
        });
      }

      if (action === 'set_max_parking_slots') {
        if (value > 1000) {
          return await interaction.editReply({
            content: '❌ Number of slots cannot exceed 1000.'
          });
        }
        const success = await updateConfig('parking.max_slots', value);
        if (!success) {
          return await interaction.editReply({
            content: '❌ Could not save configuration.'
          });
        }
        return await interaction.editReply({
          content: `✅ Parking slots updated: **${value}**`
        });
      }
    }

    if (interaction.commandName === 'war_eco_recu') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const member = interaction.member;
      if (!isSellerMember(member)) {
        return await interaction.editReply({
          content: '❌ Only the seller role can use this command.',
        });
      }

      // Lire les résumés en attente et terminés sans compter deux fois le même salon.
      const guildPaid = await readSummaryCategoryTickets(interaction.guild);

      if (guildPaid.length === 0) {
        return await interaction.editReply({
          content: '📊 No paid ticket recorded yet.',
        });
      }

      const resourceTotals = {
        composants: 0,
        souffre: 0,
        pcmat: 0,
        rmat: 0,
        hemat: 0,
        rare_metal: 0
      };

      let paidTickets;
      try {
        paidTickets = await readPaidTickets();
      } catch (error) {
        console.error('[reports] Impossible de lire les ressources enregistrées :', error);
        return await interaction.editReply({ content: '❌ Could not read recorded payment resources. Please contact an administrator.' });
      }
      const recordedByChannel = new Map(
        paidTickets.filter(ticket => ticket.guildId === interaction.guild.id && ticket.channelId)
          .map(ticket => [ticket.channelId, ticket])
      );
      const articleTotals = {};
      let unknownAdditions = 0;

      for (const ticket of guildPaid) {
        const recorded = recordedByChannel.get(ticket.channelId);
        const resources = recorded?.addedResources || ticket.resources || {};
        if (!recorded?.addedResources && !ticket.hasRecordedAdditions) unknownAdditions++;
        for (const key of Object.keys(resourceTotals)) {
          resourceTotals[key] += Number(resources[key]) || 0;
        }

        for (const [article, qty] of Object.entries(ticket.articles || {})) {
          articleTotals[article] = (articleTotals[article] || 0) + (Number(qty) || 0);
        }
      }

      const paidCount = guildPaid.length;

      const firstAt = guildPaid
        .map(t => t.confirmedAt)
        .filter(Boolean)
        .sort()[0];
      const lastAt = guildPaid
        .map(t => t.confirmedAt)
        .filter(Boolean)
        .sort()
        .slice(-1)[0];

      const periodTxt = (firstAt && lastAt)
        ? `From ${new Date(firstAt).toLocaleString('en-US')} to ${new Date(lastAt).toLocaleString('en-US')}`
        : 'Period not available';

      const contentLines = [
        '📊 **War Eco Report (paid tickets)**',
        '',
        `🎫 Paid tickets: **${formatNumber(paidCount)}**`,
        '📦 **Resources added manually**',
        `• Components: **${formatNumber(resourceTotals.composants)}**`,
        `• Sulfur: **${formatNumber(resourceTotals.souffre)}**`,
        `• PCmat: **${formatNumber(resourceTotals.pcmat)}**`,
        `• Rmat: **${formatNumber(resourceTotals.rmat)}**`,
        `• Hemat: **${formatNumber(resourceTotals.hemat)}**`,
        `• Rare metal: **${formatNumber(resourceTotals.rare_metal)}**`,
      ];
      if (unknownAdditions > 0) {
        contentLines.push(`⚠️ Manual additions could not be verified for ${formatNumber(unknownAdditions)} older ticket(s).`);
      }

      const articleEntries = Object.entries(articleTotals)
        .filter(([_, qty]) => qty > 0)
        .sort(([a], [b]) => a.localeCompare(b));

      if (articleEntries.length > 0) {
        contentLines.push('');
        contentLines.push('🛒 **Items sold**');
        for (const [article, qty] of articleEntries) {
          contentLines.push(`• ${article}: **${formatNumber(qty)}**`);
        }
      }

      contentLines.push('');
      contentLines.push(`🕒 ${periodTxt}`);

      const content = contentLines.join('\n');

      return await interaction.editReply({
        content,
      });
    }
  });
};

// Export des fonctions et de la Map pour utilisation dans buttons.js
module.exports.getBlockedResources = getBlockedResources;
module.exports.blockedResources = blockedResources;
module.exports.getDisabledSaleCategories = getDisabledSaleCategories;
module.exports.disabledSaleCategories = disabledSaleCategories;
