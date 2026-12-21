const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  ChannelType,
  StringSelectMenuBuilder
} = require("discord.js");
const fs = require('fs').promises;
const path = require('path');
const { getDisabledSaleCategories } = require("../interactions/commands");
const { ARTICLES_DB, getArticlePrice, formatArticlePrice, parseArticlePrice } = require("../data/articleCatalog");
const { renderArticleCatalog } = require("../messages/articleCatalog");
const { syncCategoryRoles } = require("../data/categorySyncManager");

// Helper: format number with spaces (e.g. 10000 -> "10 000")
const formatNumber = (n) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");

class TicketManager {
  constructor(client, cartManager) {
    this.client = client;
    this.cartManager = cartManager;
    this.creating = new Set();
    this.counterOperation = Promise.resolve();
  }

  getPrice = (id) => getArticlePrice(id);
  getPriceLabel = (id) => formatArticlePrice(getArticlePrice(id));
  getCat = (id) => ARTICLES_DB[id]?.cat || null;
  getTankArticles = () => Object.entries(ARTICLES_DB).filter(([_, v]) => v.cat === 'tank').map(([id, v]) => ({ id, label: v.label }));
  getPlaneArticles = () => Object.entries(ARTICLES_DB).filter(([_, v]) => v.cat === 'plane').map(([id, v]) => ({ id, label: v.label }));
  getArticles = () => Object.entries(ARTICLES_DB).map(([id, v]) => ({ id, label: v.label }));
  getArticlesByCategories = (categories) => Object.entries(ARTICLES_DB)
    .filter(([_, v]) => categories.has(v.cat))
    .map(([id, v]) => ({ id, label: v.label }));
  getAvailableArticles = (guildId) => {
    const disabledCategories = getDisabledSaleCategories(guildId);
    return this.getArticles().filter(a => !disabledCategories.has(ARTICLES_DB[a.id]?.cat));
  };

  async sendArticleCatalog(channel, articles) {
    const imageDirectory = path.join(__dirname, '..', '..', 'assets');
    const findImage = async (filename) => {
      for (const directory of [imageDirectory, path.join(imageDirectory, 'vehicles')]) {
        const imagePath = path.join(directory, filename);
        console.log(`[catalogue] Recherche de ${filename} : ${imagePath}`);
        try {
          const info = await fs.stat(imagePath);
          if (info.isFile()) {
            console.log(`[catalogue] Image trouvée : ${imagePath}`);
            return imagePath;
          }
          console.error(`[catalogue] Image non valide : ${imagePath}`);
        } catch (error) {
          if (error.code !== 'ENOENT') console.error(`[catalogue] Impossible de lire ${imagePath}:`, error);
        }
      }
      return null;
    };
    const images = await Promise.all(articles.map(async (article) => {
      if (article.id === 'LH / Bowhead') {
        const [lh, bowhead] = await Promise.all([findImage('LH.png'), findImage('Bowhead.png')]);
        if (lh || bowhead) return [{ label: 'LH', path: lh }, { label: 'Bowhead', path: bowhead }];
        const combined = await findImage('LH _ Bowhead.png');
        return combined ? [{ label: article.label, path: combined }] : [{ label: 'LH', path: null }, { label: 'Bowhead', path: null }];
      }
      const filename = `${article.label.replace(/[<>:"/\\|?*]/g, '_')}.png`;
      return [{ label: article.label, path: await findImage(filename) }];
    }));
    let permissions = channel.permissionsFor(this.client.user.id);
    if (!permissions) {
      try {
        const member = await channel.guild.members.fetch(this.client.user.id);
        permissions = channel.permissionsFor(member);
      } catch (error) {
        console.error('[catalogue] Impossible de vérifier les permissions du bot :', error);
      }
    }
    const canAttach = Boolean(permissions?.has(PermissionFlagsBits.AttachFiles));
    if (!canAttach) console.error('[catalogue] Le bot ne peut pas joindre les images dans ce salon.');

    const regularArticles = articles.filter(article => ARTICLES_DB[article.id]?.type !== 'part');
    const partArticles = articles.filter(article => ARTICLES_DB[article.id]?.type === 'part');
    const pages = [];
    for (let i = 0; i < regularArticles.length; i += 8) {
      pages.push(regularArticles.slice(i, i + 8));
    }
    if (partArticles.length) {
      if (pages.length) pages[pages.length - 1].push(...partArticles);
      else pages.push(partArticles);
    }

    const imagesByArticleId = new Map(articles.map((article, index) => [article.id, images[index]]));
    for (const [pageIndex, pageArticles] of pages.entries()) {
      const page = pageArticles.map(article => ({
        type: ARTICLES_DB[article.id]?.type,
        label: article.label,
        price: this.getPriceLabel(article.id),
        images: imagesByArticleId.get(article.id)
      }));
      const missing = page.flatMap(article => article.images.filter(image => !image.path).map(image => image.label));
      if (canAttach) {
        const attachment = await renderArticleCatalog(page);
        await channel.send({
          content: `📷 **Item Catalog**${missing.length ? `\n⚠️ Image not available: ${missing.join(', ')}.` : ''}`,
          files: [{ attachment, name: `catalogue-${pageIndex + 1}.png` }]
        });
      } else {
        await channel.send({
          content: `📷 **Item Catalog**\n⚠️ The bot cannot attach images.\n\n${page.map(article =>
            `**${article.label}** — ${article.price}`
          ).join('\n')}${missing.length ? `\n⚠️ Image not available: ${missing.join(', ')}.` : ''}`
        });
      }
    }
  }

  async renderCart(userId) {
    const cart = await this.cartManager.getCart(userId);
    const total = { gg: 0, resources: {} };
    let txt = '🛒 **Your cart**\n\n';
    let hasItems = false;
    const unpricedParts = [];
    for (let a of this.getArticles()) {
      const item = cart.find(i => i.article === a.id);
      let qty = item ? item.quantity : 0;
      if (qty > 0) {
        const price = getArticlePrice(a.id);
        const breakdown = parseArticlePrice(price);
        if (!breakdown && ARTICLES_DB[a.id]?.type === 'part') {
          txt += `• **${a.id}** x${formatNumber(qty)} (${this.getPriceLabel(a.id)})\n`;
          unpricedParts.push(a.id);
          hasItems = true;
          continue;
        }
        if (!breakdown) throw new Error(`Invalid price for item ${a.id}: ${price}`);

        total.gg += breakdown.gg * qty;
        for (const [resource, quantity] of Object.entries(breakdown.resources)) {
          total.resources[resource] = (total.resources[resource] || 0) + quantity * qty;
        }
        txt += `• **${a.id}** x${formatNumber(qty)} (${this.getPriceLabel(a.id)})\n`;
        hasItems = true;
      }
    }

    if (!hasItems) return '🛒 **Your cart is empty.**\nClick ➕ to add items.';

    const totalParts = [];
    if (total.gg > 0) totalParts.push(`${formatNumber(total.gg)} GG coins`);
    for (const [resource, quantity] of Object.entries(total.resources)) {
      totalParts.push(`${formatNumber(quantity)} ${resource}`);
    }
    if (totalParts.length || unpricedParts.length === 0) {
      txt += `\n💰 **Total: ${totalParts.join(' + ')}**`;
    }
    if (unpricedParts.length) {
      txt += `\n⚠️ Price to be set for: ${unpricedParts.join(', ')}. These parts are not included in the total.`;
    }
    return txt;
  }

  buildActionRows(articles) {
    const rows = [];

    // group 2 articles per row, each article gets an Add and Remove button (2 buttons)
    for (let i = 0; i < articles.length; i += 2) {
      const row = new ActionRowBuilder();
      const pair = articles.slice(i, i + 2);

      for (const a of pair) {
        const addBtn = new ButtonBuilder()
          .setCustomId(`add_${encodeURIComponent(a.id)}`)
          .setLabel(a.label)
          .setEmoji("➕")
          .setStyle(ButtonStyle.Success);

        const removeBtn = new ButtonBuilder()
          .setCustomId(`remove_${encodeURIComponent(a.id)}`)
          .setEmoji("➖")
          .setStyle(ButtonStyle.Danger);

        row.addComponents(addBtn, removeBtn);
      }

      rows.push(row);
    }

    return rows;
  }

  async createTicket(interaction, category = null) {
    const categoryId = process.env.ID_CATEGORY_TICKETS || process.env.ID_SALON_MENU;
    const guild = interaction.guild;
    const user = interaction.user;

    // prevent concurrent creations by the same user
    if (this.creating.has(user.id)) {
      return { created: false, inProgress: true };
    }
    this.creating.add(user.id);

    // Force le rafraîchissement des salons pour éviter les problèmes de cache et les doublons
    await guild.channels.fetch();

    // Check existing tickets for this user (allow only 1)
    const existingChannels = guild.channels.cache.filter(ch =>
      ch.parentId === (categoryId || null) &&
      ch.topic?.includes(`owner:${user.id}`)
    );

    if (existingChannels.size >= 1) {
      this.creating.delete(user.id);
      return { created: false, existingChannel: existingChannels.first() };
    }

    const availableArticles = this.getAvailableArticles(guild.id)
      .filter(article => !category || ARTICLES_DB[article.id]?.cat === category);

    if (availableArticles.length === 0) {
      this.creating.delete(user.id);
      return { created: false, noCategories: true };
    }

    const permissionOverwrites = [
      {
        id: guild.roles.everyone,
        deny: [PermissionFlagsBits.ViewChannel],
      },
      {
        id: user.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ManageChannels
        ],
      },
      {
        id: this.client.user.id,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels],
      }
    ];

    const sellerRoleId = process.env.SELLER_ROLE_ID;
    if (sellerRoleId) {
      permissionOverwrites.push({
        id: sellerRoleId,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      });
    }

    let channel;
    try {
      channel = await guild.channels.create({
        name: `ticket-${user.username.toLowerCase()}`,
        type: ChannelType.GuildText,
        parent: categoryId,
        topic: `owner:${user.id}${category ? ` war-eco:${category}` : ''}`,
        permissionOverwrites
      });
    } catch (err) {
      console.error(`[tickets] ❌ Erreur création du canal :`, err.message);
      this.creating.delete(user.id);
      return { created: false, error: err.message };
    }

    // Ensure the cart is empty for this new channel
    await this.cartManager.clearCart(channel.id);

    // Synchroniser les rôles avec la catégorie initiale si configurée
    if (categoryId) {
      try {
        await syncCategoryRoles(channel, categoryId);
      } catch (syncErr) {
        console.warn(`[tickets] ⚠️ Avertissement lors de la synchronisation initiale des rôles:`, syncErr.message);
      }
    }

    try {
      const cart = await this.cartManager.getCart(channel.id);
      if (Array.isArray(cart) && cart.length > 0) {
        cart.length = 0;
      }
    } catch (e) { }

    if (!sellerRoleId) { 
      try {
        const sellerRole = guild.roles.cache.find(r => (r.name || '').toLowerCase() === 'vendeur');
        if (sellerRole) {
          await channel.permissionOverwrites.create(sellerRole.id, { ViewChannel: true, SendMessages: true });
          console.log(`✅ Seller role '${sellerRole.name}' granted access to ticket ${channel.name}`);
        } else {
          console.log(`ℹ️ No seller role named 'vendeur' found in guild ${guild.id}`);
        }
      } catch (err) {
        console.error('[tickets] error granting seller role permissions', err);
      }
    }

    const allOptions = availableArticles.map(a => ({
      label: a.label,
      value: a.id,
      description: this.getPriceLabel(a.id)
    }));

    const addMenu = new StringSelectMenuBuilder()
      .setCustomId('add_item')
      .setPlaceholder('Add an item')
      .addOptions(allOptions);

    const removeMenu = new StringSelectMenuBuilder()
      .setCustomId('remove_item')
      .setPlaceholder('Remove an item')
      .addOptions(allOptions);

    const checkoutBtn = new ButtonBuilder()
      .setCustomId('checkout')
      .setLabel('✅ Checkout')
      .setStyle(ButtonStyle.Success);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Delete ticket')
      .setStyle(ButtonStyle.Danger);

    const addRow = new ActionRowBuilder().addComponents(addMenu);
    const removeRow = new ActionRowBuilder().addComponents(removeMenu);
    const checkoutRow = new ActionRowBuilder().addComponents(checkoutBtn, closeTicketBtn);

    try {
      let catalogWarning = '';
      try {
        await this.sendArticleCatalog(channel, availableArticles);
      } catch (error) {
        console.error('[catalogue] Impossible d’afficher le catalogue :', error);
        catalogWarning = '\n\n⚠️ The illustrated catalog could not be displayed. Please contact an administrator.';
      }
      await channel.send({
        content: `<@${user.id}> Your ticket has been created — welcome!\n\n🧾 **Item Selection**\n\n${await this.renderCart(channel.id)}${catalogWarning}`,
        components: [addRow, removeRow, checkoutRow]
      });

      return { created: true, channel, existingChannels };
    } finally {
      this.creating.delete(user.id); 
    }
  }

  // Persistence helpers for per-client counters
  get countersFile() {
    return path.join(__dirname, '..', 'data', 'ticket_counters.json');
  }

  async _readCounters() {
    try {
      const txt = await fs.readFile(this.countersFile, 'utf8');
      const counters = JSON.parse(txt);
      if (!counters || typeof counters !== 'object' || Array.isArray(counters)) {
        throw new Error('Invalid ticket counters format');
      }
      return counters;
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
  }

  async _writeCounters(obj) {
    const temporaryFile = `${this.countersFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.countersFile), { recursive: true });
      await fs.writeFile(temporaryFile, JSON.stringify(obj, null, 2), 'utf8');
      await fs.rename(temporaryFile, this.countersFile);
    } catch (e) {
      console.error('[tickets] failed to write counters file', e);
      try {
        await fs.unlink(temporaryFile);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          console.error('[tickets] failed to clean temporary counters file', cleanupError);
        }
      }
      throw e;
    }
  }

  _runCounterOperation(operation) {
    const result = this.counterOperation.then(operation);
    this.counterOperation = result.catch(() => {});
    return result;
  }

  // Reset counter for user+guild
  async resetTicketNumber(userId, guildId) {
    return this._runCounterOperation(async () => {
      const key = `${guildId}:${userId}`;
      const counters = await this._readCounters();
      if (counters[key]) {
        delete counters[key];
        await this._writeCounters(counters);
      }
    });
  }

  // Returns the next incremental ticket number for a given userId+guild (persisted)
  async getNextTicketNumber(userId, guildId, min = 0) {
    return this._runCounterOperation(async () => {
      const key = `${guildId}:${userId}`;
      const counters = await this._readCounters();
      const current = Math.max(counters[key] || 0, min);
      const next = current + 1;
      counters[key] = next;
      await this._writeCounters(counters);
      return next;
    });
  }

  // Ensure the stored counter for user+guild is at least `min` (useful when importing existing tickets)
  async ensureCounterAtLeast(userId, guildId, min) {
    return this._runCounterOperation(async () => {
      const key = `${guildId}:${userId}`;
      const counters = await this._readCounters();
      if (!counters[key] || counters[key] < min) {
        counters[key] = min;
        await this._writeCounters(counters);
      }
    });
  }

  // Return current counter (0 if none)
  async getCurrentTicketNumber(userId, guildId) {
    return this._runCounterOperation(async () => {
      const key = `${guildId}:${userId}`;
      const counters = await this._readCounters();
      return counters[key] || 0;
    });
  }
}

module.exports = TicketManager;
