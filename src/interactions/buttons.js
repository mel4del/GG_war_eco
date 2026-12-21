const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, PermissionFlagsBits, MessageFlags, ChannelType, EmbedBuilder } = require('discord.js');
const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const TicketManager = require("../managers/TicketManager");
const CartManager = require("../managers/CartManager");
const parkingBoard = require("../ui/parkingBoard");
const { getBlockedResources } = require("./commands");
const { ARTICLES_DB, getArticlePriceBreakdown, parseArticlePrice } = require("../data/articleCatalog");
const { getConfigValue } = require("../data/configManager");
const { lockPayment, unlockPayment } = require("../data/paymentLockManager");
const { claimPayment, completePayment } = require("../data/paymentClaimManager");
const { createTemporaryRole, grantRoleAccessToChannel, getTemporaryRole, deleteTemporaryRole } = require("../data/temporaryRoleManager");
const { ORDER_SUMMARY_CATEGORY_ID, COMPLETED_ORDER_CATEGORY_ID, isInCategoryFamily, moveToCategory } = require("../data/orderCategories");
const { syncCategoryRoles } = require("../data/categorySyncManager");

// instance unique pour conserver les paniers entre interactions
const cartManager = new CartManager();
const MAX_VEHICLES_PER_ORDER = () => getConfigValue('limits.max_vehicles_per_order', 3);
const MAX_SPECIAL_PRICE = () => getConfigValue('limits.max_special_price', 200000);
const PART_ARTICLE_IDS = Object.entries(ARTICLES_DB)
  .filter(([, article]) => article.type === 'part')
  .map(([articleId]) => articleId);
const getPartQuantityInputId = (articleId) => `part_quantity_${articleId.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
const PART_SELECTION_MODAL_PREFIX = 'part_selection_quantity:';
const getUnpricedArticleLabels = (cart) => cart
  .filter(item => !parseArticlePrice(ARTICLES_DB[item.article]?.price))
  .map(item => ARTICLES_DB[item.article]?.label || item.article);
// single TicketManager instance shared across interactions to ensure per-user locks work
let ticketManager = null;
// payment sessions per channel while user fills payment steps
const paymentSessions = new Map();
// locks to avoid concurrent sends of the same payment form per channel
const paymentFormLocks = new Set();
const specialPaymentLocks = new Set();
const completedOrderLocks = new Set();

// helper: check whether the channel already has a bot message with the 'open_payment_modal' button
async function hasOpenPaymentButton(channel) {
  try {
    const messages = await channel.messages.fetch({ limit: 20 });
    for (const msg of messages.values()) {
      if (!msg.author || !msg.components) continue;
      if (msg.author.id !== channel.client.user.id) continue;
      for (const row of msg.components) {
        if (!row || !row.components) continue;
        for (const comp of row.components) {
          if (comp.customId === 'open_payment_modal') return true;
        }
      }
    }
  } catch (e) {
    // ignore
  }
  return false;
}

// conversion rates (GG points per unit)
const RATES = {
  composants: 1,
  rare_metal: 0,
  souffre: 0,
  Autre: 0
};

// Helper: format number with spaces (e.g. 10000 -> "10 000")
const formatNumber = (n) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const escapeDiscordText = (text) => String(text)
  .replace(/\\/g, '\\\\')
  .replace(/([`*_~|])/g, '\\$1')
  .replace(/\[/g, '\\[')
  .replace(/\]/g, '\\]')
  .replace(/\(/g, '\\(')
  .replace(/\)/g, '\\)')
  .replace(/</g, '\\<')
  .replace(/>/g, '\\>')
  .replace(/@/g, '@\u200B');
const formatPayableAmount = (ggAmount) => {
  return `${formatNumber(ggAmount)} Components`;
};
const buildPaymentTypeMenu = () => new StringSelectMenuBuilder()
  .setCustomId('select_payment_type')
  .setPlaceholder('Choose payment type')
  .addOptions(
    new StringSelectMenuOptionBuilder()
      .setLabel('Normal payment')
      .setValue('normal')
      .setDescription('Pay in full with components and resources'),
    new StringSelectMenuOptionBuilder()
      .setLabel('Special payment')
      .setValue('special')
      .setDescription('Propose another payment to seller')
  );
const getTicketCategory = (topic = '', cart = [], manager = null) => {
  const topicCategory = topic.match(/(?:^|\s)war-eco:(tank|plane|ship|wagon|structure)(?:\s|$)/)?.[1];
  if (topicCategory) return topicCategory;

  const cartCategories = new Set(
    cart.map(item => manager?.getCat(item.article)).filter(Boolean)
  );
  return cartCategories.size === 1 ? cartCategories.values().next().value : null;
};

// Helper: parse number string with spaces (e.g. "10 000" -> 10000)
const parseNumber = (s) => {
  if (!s) return 0;
  const cleaned = s.replace(/[\u00A0\s,]/g, ''); // remove spaces, NBSP, commas
  const n = parseInt(cleaned, 10);
  return Number.isNaN(n) || n < 0 ? 0 : n;
};
const getCartArticleCount = (cart) => cart.reduce(
  (total, item) => total + (
    ARTICLES_DB[item.article]?.type === 'part'
      ? (Number(item.quantity) > 0 ? 1 : 0)
      : Number(item.quantity) || 0
  ),
  0
);
const wouldExceedArticleLimit = (cart, articleId) => {
  const alreadySelected = cart.some(item => item.article === articleId && Number(item.quantity) > 0);
  const addedCount = ARTICLES_DB[articleId]?.type === 'part' && alreadySelected ? 0 : 1;
  return getCartArticleCount(cart) + addedCount > MAX_VEHICLES_PER_ORDER();
};

// Helper: récupérer les infos du propriétaire du ticket (username + régiment entre crochets)
const getOwnerIdentity = async (guild, ownerId) => {
  let regiment = 'Unknown';
  let payerUsername = 'Unknown';

  if (!guild || !ownerId) return { regiment, payerUsername };

  try {
    const ownerMember = await guild.members.fetch(ownerId).catch(() => null);
    if (ownerMember) {
      payerUsername = ownerMember.displayName || ownerMember.user.username;
      const nameToCheck = ownerMember.nickname || ownerMember.displayName;
      const match = nameToCheck.match(/\[(.*?)\]/);
      if (match) regiment = match[1];
    }
  } catch (e) { }

  return { regiment, payerUsername };
};

const PAYMENT_RESOURCE_CONFIG = {
  composants: { label: 'Components', placeholder: '1 component' },
  rare_metal: { label: 'Rare metal', placeholder: '40 rare metal' },
  souffre: { label: 'Sulfur', placeholder: '1 sulfur' },
  Autre: { label: 'Other', placeholder: 'ASK' }
};

const PAYMENT_RESOURCE_ORDER = ['composants', 'rare_metal', 'souffre', 'Autre'];
const TICKET_LOG_RESOURCES = [
  { key: 'composants', label: 'Components' },
  { key: 'souffre', label: 'Sulfur' },
  { key: 'pcmat', label: 'PCmat' },
  { key: 'rmat', label: 'Rmat' },
  { key: 'hemat', label: 'Hemat' },
  { key: 'rare_metal', label: 'Rare metal' }
];

const getRequiredResourceLabel = (resource) => {
  if (resource === 'comp' || resource === 'compo' || resource === 'composants') return 'composants';
  if (resource === 'rare' || resource === 'rare metal' || resource === 'rare_metal') return 'rare_metal';
  if (resource === 'sulfur' || resource === 'sulphur' || resource === 'soufre' || resource === 'souffre') return 'souffre';
  return resource;
};

const formatRequiredResources = (requiredResources = {}) => Object.entries(requiredResources)
  .map(([resource, quantity]) => {
    const label = PAYMENT_RESOURCE_CONFIG[resource]?.label || TICKET_LOG_RESOURCES.find(item => item.key === resource)?.label || resource;
    return `**${formatNumber(quantity)} ${label}**`;
  })
  .join(' + ');
const formatRequiredResourceLines = (requiredResources = {}) => Object.entries(requiredResources)
  .map(([resource, quantity]) => {
    const label = PAYMENT_RESOURCE_CONFIG[resource]?.label || TICKET_LOG_RESOURCES.find(item => item.key === resource)?.label || resource;
    return `• **${label}:** ${formatNumber(quantity)}`;
  })
  .join('\n');
const PAID_TICKETS_FILE = path.join(__dirname, '..', 'data', 'paid_tickets.json');

const hasSellerRole = (member) => {
  const sellerRoleId = process.env.SELLER_ROLE_ID;
  return sellerRoleId
    ? Boolean(member?.roles?.cache?.has(sellerRoleId))
    : Boolean(member?.roles?.cache?.some(role => (role.name || '').toLowerCase() === 'vendeur'));
};

async function readPaidTicketsLog() {
  try {
    const txt = await fsPromises.readFile(PAID_TICKETS_FILE, 'utf8');
    const data = JSON.parse(txt);
    return Array.isArray(data) ? data : [];
  } catch (e) {
    return [];
  }
}

async function writePaidTicketsLog(entries) {
  try {
    await fsPromises.mkdir(path.dirname(PAID_TICKETS_FILE), { recursive: true });
    await fsPromises.writeFile(PAID_TICKETS_FILE, JSON.stringify(entries, null, 2), 'utf8');
  } catch (e) {
    console.error('[payments] impossible d\'ecrire paid_tickets.json', e);
  }
}

async function logPaidTicket(entry) {
  const entries = await readPaidTicketsLog();
  const key = `${entry.guildId}:${entry.channelId}:${entry.ticketNumber || 'na'}:${entry.ownerId || 'na'}`;
  const idx = entries.findIndex(e => {
    const existingKey = `${e.guildId}:${e.channelId}:${e.ticketNumber || 'na'}:${e.ownerId || 'na'}`;
    return existingKey === key;
  });

  if (idx >= 0) {
    entries[idx] = { ...entries[idx], ...entry };
  } else {
    entries.push(entry);
  }

  await writePaidTicketsLog(entries);
}

// Resolve image path from env (absolute or project-relative) and ensure file exists.
const resolveDeliveryImagePath = () => {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const rawPath = (process.env.DELIVERY_POINT_IMAGE_PATH || '').trim().replace(/^['"]|['"]$/g, '');
  const normalizedRawPath = rawPath.replace(/[\\/]+/g, path.sep);

  const candidates = [
    normalizedRawPath,
    rawPath,
    path.join('assets', 'delivery_point.png'),
    './assets/delivery_point.png'
  ]
    .filter(Boolean)
    .flatMap(candidate => {
      if (path.isAbsolute(candidate)) return [candidate];
      return [
        path.resolve(projectRoot, candidate),
        path.resolve(process.cwd(), candidate)
      ];
    });

  const uniqueCandidates = [...new Set(candidates)];
  const existingPath = uniqueCandidates.find(candidate => fs.existsSync(candidate));
  if (existingPath) return existingPath;

  console.warn('[payments] Aucun fichier image trouve. Chemins testes:', uniqueCandidates);
  return null;
};

const sendDeliveryPointImage = async (channel) => {
  const imagePath = resolveDeliveryImagePath();
  if (!imagePath) {
    console.warn('[payments] DELIVERY_POINT_IMAGE_PATH absent ou fichier introuvable.');
    return { ok: false, reason: 'missing_file' };
  }

  const me = channel.guild?.members?.me || await channel.guild?.members?.fetch(channel.client.user.id).catch(() => null);
  const canAttach = me ? channel.permissionsFor(me).has(PermissionFlagsBits.AttachFiles) : false;
  const canSend = me ? channel.permissionsFor(me).has(PermissionFlagsBits.SendMessages) : false;

  if (!canSend) return { ok: false, reason: 'missing_send_permission' };
  if (!canAttach) return { ok: false, reason: 'missing_attach_permission' };

  await channel.send({
    content: 'Here is the delivery point for your resources:',
    files: [imagePath]
  });

  return { ok: true };
};

const buildDeliveryImageMessageOptions = async (channel, content, components = []) => {
  const imagePath = resolveDeliveryImagePath();
  const me = channel.guild?.members?.me || await channel.guild?.members?.fetch(channel.client.user.id).catch(() => null);
  const canAttach = me ? channel.permissionsFor(me).has(PermissionFlagsBits.AttachFiles) : false;

  if (!imagePath) {
    return {
      content: `${content}\n\n⚠️ Image not found: check DELIVERY_POINT_IMAGE_PATH in .env.`,
      components
    };
  }

  if (!canAttach) {
    return {
      content: `${content}\n\n⚠️ The bot does not have Attach Files permission in this channel.`,
      components
    };
  }

  const fileName = path.basename(imagePath);
  const embed = new EmbedBuilder()
    .setTitle('Delivery point')
    .setImage(`attachment://${fileName}`);

  return {
    content,
    components,
    embeds: [embed],
    files: [{ attachment: imagePath, name: fileName }]
  };
};

const buildReceiptContent = (receipt) => {
  const extras = receipt.extras || {};
  const requiredResources = receipt.requiredResources || {};
  const initialResources = receipt.paymentResources || {};
  const extraEntries = TICKET_LOG_RESOURCES.filter(r => extras[r.key] > 0);
  const extraTotal = extraEntries.reduce((sum, r) => sum + extras[r.key], 0);
  const extraLines = extraEntries.map(r => `• **${r.label} (added):** ${formatNumber(extras[r.key])}`);
  const summary = [Object.keys(requiredResources).length > 0
    ? formatRequiredResourceLines(requiredResources)
    : receipt.paymentSummary, ...extraLines].join('\n');

  let providedText;
  let annotation = receipt.annotation;
  const hasResourceRequirements = Object.keys(requiredResources).length > 0;
  if (hasResourceRequirements) {
    const providedResources = { ...initialResources };
    for (const [key, quantity] of Object.entries(extras)) {
      providedResources[key] = (providedResources[key] || 0) + quantity;
    }
    const resourceLines = Object.entries(requiredResources)
      .map(([key, required]) => {
        const provided = providedResources[key] || 0;
        const label = PAYMENT_RESOURCE_CONFIG[key]?.label || TICKET_LOG_RESOURCES.find(item => item.key === key)?.label || key;
        return `• **${label}:** ${formatNumber(provided)} / ${formatNumber(required)}`;
      });
    const missing = Object.entries(requiredResources)
      .filter(([key, required]) => (providedResources[key] || 0) < required)
      .map(([key, required]) => {
        const label = PAYMENT_RESOURCE_CONFIG[key]?.label || TICKET_LOG_RESOURCES.find(item => item.key === key)?.label || key;
        return `${formatNumber(required - (providedResources[key] || 0))} ${label}`;
      });
    providedText = resourceLines.join('\n') || 'No resource provided';
    annotation = missing.length > 0
      ? `⚠️ Missing resources: ${missing.join(', ')}`
      : '✅ Exact payment';
  } else if (typeof receipt.providedSum === 'number') {
    // Le total fourni démarre à 0 et n'augmente qu'avec les ajouts de ressources
    const total = extraTotal;
    providedText = typeof receipt.required === 'number'
      ? `${formatNumber(total)} / ${formatNumber(receipt.required)} GG`
      : `${formatNumber(total)} GG`;
    if (typeof receipt.required === 'number') {
      const diff = Math.round((total - receipt.required) * 10) / 10;
      if (Math.abs(diff) < 0.0001) annotation = '✅ Exact payment';
      else if (diff > 0) annotation = `✅ Overpayment of ${formatNumber(diff)} GG`;
      else annotation = `⚠️ Underpayment of ${formatNumber(Math.abs(diff))} GG`;
    }
  } else {
    providedText = receipt.providedSum;
  }

  const amountText = hasResourceRequirements
    ? formatRequiredResources(requiredResources)
    : typeof receipt.required === 'number'
      ? `${formatNumber(receipt.required)} GG coins`
      : receipt.required;
  return {
    content: `🔔 **Payment confirmation request**\n**Buyer:** ${receipt.identity.payerUsername} (${receipt.identity.regiment})\n**Amount:** ${amountText}\n\n**Payment to provide:**\n${summary}\n\n**Total provided:** ${providedText}\n${annotation}\n\n👉 A seller must confirm receipt of payment.`,
    summary,
    total: hasResourceRequirements ? null : (typeof receipt.providedSum === 'number' ? extraTotal : null),
    annotation
  };
};

const sendSellerReceiptRequest = async (channel, identity, required, paymentSummary, providedSum, annotation, paymentResources = {}, requiredResources = {}) => {
  const confirmBtn = new ButtonBuilder()
    .setCustomId('confirm_payment')
    .setLabel('✅ Confirm receipt')
    .setStyle(ButtonStyle.Success);

  const rejectBtn = new ButtonBuilder()
    .setCustomId('reject_payment')
    .setLabel('❌ Refuse')
    .setStyle(ButtonStyle.Danger);

  const addResourcesBtn = new ButtonBuilder()
    .setCustomId('add_ticket_resources')
    .setLabel('➕ Add resources')
    .setStyle(ButtonStyle.Secondary);

  const receipt = {
    identity,
    required,
    paymentSummary,
    providedSum,
    annotation,
    paymentResources,
    requiredResources,
    extras: {}
  };
  const confirmationContent = buildReceiptContent(receipt).content;
  const confirmationRow = new ActionRowBuilder().addComponents(confirmBtn, rejectBtn, addResourcesBtn);
  const confirmationPayload = await buildDeliveryImageMessageOptions(
    channel,
    confirmationContent,
    [confirmationRow]
  );

  const session = paymentSessions.get(channel.id);
  
  // Supprimer le message de paiement précédent s'il existe
  if (session?.receipt?.messageId) {
    try {
      const oldMsg = await channel.messages.fetch(session.receipt.messageId);
      if (oldMsg) await oldMsg.delete();
    } catch (err) {
      const code = err?.code || err?.rawError?.code;
      if (code !== 10008 && code !== 50001) {
        console.warn('[payments] failed to delete old receipt message', err);
      }
    }
  }

  const sent = await channel.send(confirmationPayload);
  receipt.messageId = sent.id;
  if (session) {
    session.receipt = receipt;
    session.additionalResources = {};
    paymentSessions.set(channel.id, session);
  }
};

// Helper: build the payment details modal with optional title prefix
const buildPaymentDetailsModal = (session, prefilled = {}, titlePrefix = '', warnInModal = false, guildId = null, fieldKeys = null, customId = 'payment_modal_details') => {
  const titleBase = `À payer : ${formatPayableAmount(session.total)}`;
  const modalTitle = titlePrefix ? `${titlePrefix} — ${titleBase}` : titleBase;
  const modal = new ModalBuilder().setCustomId(customId).setTitle(modalTitle);
  
  // Récupérer les ressources bloquées pour ce serveur
  const blocked = guildId ? getBlockedResources(guildId) : new Set();

  // Ne créer que les champs demandés et non-bloqués (max 5 par modal Discord)
  const requestedFields = Array.isArray(fieldKeys)
    ? fieldKeys
    : PAYMENT_RESOURCE_ORDER.filter(resourceKey => !blocked.has(resourceKey));

  const visibleFields = requestedFields
    .filter(resourceKey => !blocked.has(resourceKey))
    .slice(0, 5);

  const rows = [];

  for (const resourceKey of visibleFields) {
    const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
    if (!config) continue;

    const input = new TextInputBuilder()
      .setCustomId(resourceKey)
      .setLabel(resourceKey === 'composants' && warnInModal ? '⚠️ Invalid payment — Components' : config.label)
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setPlaceholder(config.placeholder)
      .setValue(prefilled[resourceKey] ? formatNumber(prefilled[resourceKey]) : '');

    rows.push(new ActionRowBuilder().addComponents(input));
  }

  modal.addComponents(...rows);
  return modal;
};

const TANK_DURATIONS = {
  //chars
  "Battle Tank/Flood": 18,
  "Fire Battle Tank / Juggernaut": 22,
  "SPG / Flood stain": 24,
  "Super Heavy Tank / Cullen predator": 48,
  "BT AA": 18,
//wagon armé
  "RSC": 72,
  "Warsmith - Wagon arméee": 30,
  "Bloodtender - Wagon medical": 36,
//avion
  "Bombardier": 4,
  "Bombardier avec part": 4,
  "Paratrooper": 2,
  "Paratrooper avec part": 2,
  "Chasseur": 1,
  "Chasseur avec part": 1,
  "Torpilleur": 1,
  "Torpilleur avec part": 1,
  "Sea Fighter": 1,
  "Sea Fighter avec part": 1,
  "Rocket Aircraft": 1,
  "Rocket Aircraft avec part": 1,
//bateaux
  "Frigate": 6,
  "LH / Bowhead": 4,
  "Submarine": 6,
  "Mercy": 10,
  "Battleship": 10,
  "Tümmler": 4,
  "Bluefin": 8,

  //structures
  "Intelligence center": 24,
  "Weather station": 24,
  "SC":48,
  "Saddam": 48,
  "Radar Station": 24



};

// Helper: envoie le message des détails de paiement (menu de sélection, boutons, résumé)
async function _sendPaymentDetailsMessage(interaction, session) {
  const blocked = getBlockedResources(interaction.guildId);
  const availableResources = PAYMENT_RESOURCE_ORDER.filter(resourceKey => !blocked.has(resourceKey));

  // 🔄 Au lieu d'avoir un bouton "Valider", envoyer directement la demande au vendeur
  const sendToVendorBtn = new ButtonBuilder()
    .setCustomId('send_to_vendor')
    .setLabel('📤 Send to seller')
    .setStyle(ButtonStyle.Success);

  const resetResourceBtn = new ButtonBuilder()
    .setCustomId('reset_resources')
    .setLabel('🔄 Reset')
    .setStyle(ButtonStyle.Danger);

  const closeTicketBtn = new ButtonBuilder()
    .setCustomId('close_ticket')
    .setLabel('🗑️ Delete ticket')
    .setStyle(ButtonStyle.Danger);

    const required = Number(session.total) || 0;
    const requiredText = formatRequiredResources(session.requiredResources) || formatPayableAmount(required);

    let blockedInfo = '';
    if (blocked.size > 0) {
      const blockedList = Array.from(blocked).map(r => `\`${r}\``).join(', ');
      blockedInfo = `\n🔒 **Blocked resources:** ${blockedList}`;
    }

    const resourcesSummary = availableResources.map(resourceKey => {
      const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
      const qty = session.paymentResources[resourceKey] || 0;
      const ggValue = qty * RATES[resourceKey];
      const valueText = RATES[resourceKey] > 0 ? ` (${formatNumber(ggValue)} GG)` : '';
      return `**${config.label}:** ${formatNumber(qty)}${valueText}`;
    }).join('\n');

    const paymentPayload = {
      content: `💰 **To pay (in one go):** ${requiredText}\n\nChoose **Normal payment** to provide exactly these resources, or **Special payment** to propose another offer to the seller. Installment payments are not supported.\n\n📦 **Current resources:**\n${resourcesSummary}${blockedInfo}\n\n💡 Click "📤 Send to seller" to confirm payment.`,
      components: [
        new ActionRowBuilder().addComponents(buildPaymentTypeMenu()),
        new ActionRowBuilder().addComponents(resetResourceBtn, sendToVendorBtn, closeTicketBtn),
      ]
    };

    if (interaction.message && (interaction.isButton() || interaction.isStringSelectMenu())) {
      await interaction.update(paymentPayload);
    } else {
      await interaction.channel.send(paymentPayload);
    }
}

const buildSummaryChannelName = (payerUsername, regiment) => {
  const timestamp = Date.now().toString().slice(-6);
  const usernameWithoutRegiment = (payerUsername || 'client')
    .replace(/\[.*?\]/g, '')
    .trim() || 'client';
  return `résumé-${regiment !== 'Unknown' && regiment !== 'Inconnu' ? `${regiment}-` : ''}${usernameWithoutRegiment}-${timestamp}`
    .toLowerCase()
    .replace(/\s+/g, '-')
    .slice(0, 100);
};

const stripHtml = (text) => text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// L'API PHP peut afficher des avertissements HTML avant son JSON : on les journalise sans bloquer.
function parseApiResponse(text) {
  try {
    return { result: JSON.parse(text), phpOutput: '' };
  } catch (error) {
    for (const match of text.matchAll(/\{\s*"/g)) {
      try {
        return { result: JSON.parse(text.slice(match.index)), phpOutput: stripHtml(text.slice(0, match.index)) };
      } catch (_) {
        // continuer avec l'accolade suivante
      }
    }
    throw new Error(`Invalid API response: ${stripHtml(text).slice(0, 500) || '(empty)'}`, { cause: error });
  }
}

// Helper: Enregistre la transaction en base de données via l'API
async function saveTransactionToDatabase(itemsToLog, clientId, username, regiment, receiptName) {
  try {
    const apiUrl = process.env.API_URL;
    for (const [tank, qty] of Object.entries(itemsToLog)) {
      const type = ARTICLES_DB[tank]?.cat;
      if (!type) {
        throw new Error(`Category not found for ${tank}`);
      }
      let duree = TANK_DURATIONS[tank] || 0;
      // Envoi à l'API PHP - On utilise un fetch standard
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
          // Plus besoin de Cookie ni de User-Agent spécifique ici !
        },
        body: JSON.stringify({
          action: 'insert_tank',
          tank, duree, type,
          quantity: qty,
          client_id: clientId,
          username: username,
          regiment: regiment,
          receipt_name: receiptName
        })
      });

      // On récupère la réponse
      const text = await response.text();

      if (!response.ok) {
        throw new Error(`Server error (${response.status}) for ${tank}: ${stripHtml(text).slice(0, 500)}`);
      }

      let parsed;
      try {
        parsed = parseApiResponse(text);
      } catch (error) {
        throw new Error(`${error.message} (item ${tank})`, { cause: error });
      }
      const { result, phpOutput } = parsed;
      if (phpOutput) console.warn(`[database] ⚠️ PHP API warning for ${tank}: ${phpOutput}`);
      if (!result.success) throw new Error(`API error for ${tank}: ${result.error || result.message || 'unsuccessful response'}`);
      console.log(`[database] ✅ Confirmed add for ${tank}: ${result.message}`);
    }
    console.log(`[database] Transaction completed`);
  } catch (err) {
    console.error('[database] Error saving transaction', err);
    throw err;
  }
}

module.exports = async (interaction, client) => {
  if (!ticketManager || ticketManager.client !== client) ticketManager = new TicketManager(client, cartManager);

  // Helper: safely reply/followUp or fallback to channel message
  const safeRespond = async (payload) => {
    try {
      if (interaction._invalid) {
        await interaction.channel?.send(payload.content || payload).catch(() => { });
        return;
      }
      if (!interaction.deferred && !interaction.replied) {
        return await interaction.reply(payload);
      }
      return await interaction.followUp(payload);
    } catch (err) {
      const code = err?.code || err?.rawError?.code;
      if (code === 10062 || code === 40060) interaction._invalid = true;
      try { await interaction.channel?.send(payload.content || payload); } catch (e) { }
    }
  };
  const respondWithCheckoutConfirmation = async () => {
    const confirmButton = new ButtonBuilder()
      .setCustomId('confirm_checkout')
      .setLabel('Confirm')
      .setStyle(ButtonStyle.Success);
    const returnButton = new ButtonBuilder()
      .setCustomId('cancel_checkout')
      .setLabel('Back')
      .setStyle(ButtonStyle.Secondary);

    await safeRespond({
      content: `🧾 **Order Summary**\n\n${await ticketManager.renderCart(interaction.channel.id)}\n\nConfirm creation of numbered ticket?`,
      components: [new ActionRowBuilder().addComponents(confirmButton, returnButton)],
      flags: MessageFlags.Ephemeral
    });
  };
  const showPartQuantityModal = async (articleId, cart) => {
    if (wouldExceedArticleLimit(cart, articleId)) {
      await safeRespond({
        content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const articleIndex = PART_ARTICLE_IDS.indexOf(articleId);
    if (articleIndex < 0) throw new Error(`Part type item missing from parts catalog: ${articleId}`);
    const currentQuantity = cart.find(item => item.article === articleId)?.quantity || 0;
    const modal = new ModalBuilder()
      .setCustomId(`${PART_SELECTION_MODAL_PREFIX}${articleIndex}`)
      .setTitle(`Quantity of ${articleId}`);
    const quantityInput = new TextInputBuilder()
      .setCustomId(getPartQuantityInputId(articleId))
      .setLabel(`Quantity of ${articleId}`)
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(16)
      .setPlaceholder('0')
      .setValue(String(currentQuantity));
    modal.addComponents(new ActionRowBuilder().addComponents(quantityInput));

    try {
      await interaction.showModal(modal);
    } catch (err) {
      if (err?.code !== 10062 && err?.code !== 40060) throw err;
    }
  };

  // 🎫 Ouvrir un ticket pour une catégorie
  const ticketCategory = interaction.isButton()
    ? interaction.customId.match(/^open_ticket_(tank|plane|ship|wagon|structure)$/)?.[1] || null
    : null;
  if (interaction.isButton() && (interaction.customId === "open_ticket" || ticketCategory)) {
    // 1. On sécurise l'interaction immédiatement. Si ça échoue (ex: double clic traité par une autre instance), on arrête tout.
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (e) {
      return; // STOP : Interaction déjà traitée ailleurs
    }

    try {
      const result = await ticketManager.createTicket(interaction, ticketCategory);

      if (result.created) {
        await interaction.editReply({ content: `✅ Your ticket has been created: ${result.channel}` });
      } else if (result.existingChannel) {
        await interaction.editReply({ content: `❌ You already have an open ticket: ${result.existingChannel}` });
      } else if (result.inProgress) {
        await interaction.editReply({ content: "🚧 A ticket is already being created." });
      } else if (result.noCategories) {
        await interaction.editReply({ content: "❌ No items available in this category." });
      } else if (result.error) {
        console.error(`[open_ticket] Error reported: ${result.error}`);
        await interaction.editReply({ content: `❌ Error: ${result.error}` });
      } else {
        await interaction.editReply({ content: "❌ Error creating ticket." });
      }
    } catch (err) {
      console.error(err);
      await interaction.editReply({ content: "❌ An internal error occurred." });
    }
    return;
  }

  // Parking board interactions
  if (interaction.isButton() && interaction.customId.startsWith('parking_')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ This button is reserved for the parking channel.", flags: MessageFlags.Ephemeral });
      return;
    }

    const id = interaction.customId;
    const vehicleByCustomId = {
      parking_join_bt: 'BT',
      parking_join_fbt: 'FBT',
      parking_join_spg: 'SPG'
    };

    if (vehicleByCustomId[id]) {
      const vehicle = vehicleByCustomId[id];
      let initialRegiment = '';
      try {
        const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
        const mine = mineSlots.length ? mineSlots[mineSlots.length - 1] : null;
        if (mine && mine.regiment) initialRegiment = mine.regiment;
      } catch (e) {
        // ignore prefill failures
      }

      const modal = new ModalBuilder()
        .setCustomId(`parking_join_modal_${vehicle.toLowerCase()}`)
        .setTitle(`${vehicle} Reservation`);

      const regimentInput = new TextInputBuilder()
        .setCustomId('parking_regiment')
        .setLabel('Regiment (optional)')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder('Ex: 82DK')
        .setValue(initialRegiment.slice(0, 30));

      modal.addComponents(new ActionRowBuilder().addComponents(regimentInput));

      try {
        await interaction.showModal(modal);
      } catch (e) {
        await safeRespond({ content: '❌ Cannot open form at the moment.', flags: MessageFlags.Ephemeral });
      }
      return;
    }

    try {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
    } catch (e) {
      return;
    }

    let feedback = null;

    if (id === 'parking_refresh') {
      await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
      feedback = '🔄 Parking board refreshed.';
    }

    if (id === 'parking_refresh_timer') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ You have no active tank to refresh.';
      } else if (mineSlots.length === 1) {
        const state = await parkingBoard.readState();
        const pos = (state.slots || []).findIndex((slot) => slot.slotId === mineSlots[0].slotId);
        const placeTxt = pos >= 0 ? ` (slot ${pos + 1})` : '';
        const result = await parkingBoard.refreshTimer(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        feedback = result.ok
          ? `⏱️ Timer refreshed (48h) for ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}]${placeTxt}.`
          : '❌ Cannot refresh this tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `slot ${pos + 1}` : 'slot ?';
          return {
          label: `${slot.vehicle} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
          value: slot.slotId,
          description: `Tank ${idx + 1} - ${placeTxt} - timer 48h`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_refresh')
          .setPlaceholder('Choose tank to refresh')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choose the tank whose timer you want to refresh (48h).',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_leave') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ You have no tank to remove.';
      } else if (mineSlots.length === 1) {
        const state = await parkingBoard.readState();
        const pos = (state.slots || []).findIndex((slot) => slot.slotId === mineSlots[0].slotId);
        const placeTxt = pos >= 0 ? ` (slot ${pos + 1})` : '';
        const result = await parkingBoard.removeSlot(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        feedback = result.ok
          ? `✅ Tank removed: ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}]${placeTxt}.`
          : '❌ Cannot remove this tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `slot ${pos + 1}` : 'slot ?';
          return {
          label: `${slot.vehicle} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
          value: slot.slotId,
          description: `Tank ${idx + 1} - ${placeTxt}`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_leave')
          .setPlaceholder('Choose tank to remove')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choose the tank to remove.',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_mark_inuse') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ You have no tank to mark.';
      } else if (mineSlots.length === 1) {
        const result = await parkingBoard.markSlotInUse(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        const status = mineSlots[0].inUse ? 'Unmarked from use' : 'Marked in use';
        feedback = result.ok
          ? `🚀 Tank ${status}: ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}].`
          : '❌ Cannot mark this tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `slot ${pos + 1}` : 'slot ?';
          const statusTxt = slot.inUse ? ' (IN USE)' : '';
          return {
            label: `${slot.vehicle}${statusTxt} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
            value: slot.slotId,
            description: `Tank ${idx + 1} - ${placeTxt}`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_mark_inuse')
          .setPlaceholder('Choose tank to mark')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choose the tank to mark/unmark in use.',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_clear_all') {
      const result = await parkingBoard.clearAllSlots();
      await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
      feedback = result.ok
        ? '🗑️ Parking cleared. All tanks have been removed.'
        : '❌ Cannot clear parking.';
    }

    if (!feedback) feedback = '❌ Unknown parking action.';
    try {
      await interaction.editReply({ content: feedback });
    } catch (e) {
      await safeRespond({ content: feedback, flags: MessageFlags.Ephemeral });
    }
    return;
  }

  if (interaction.isStringSelectMenu() && (interaction.customId === 'parking_select_refresh' || interaction.customId === 'parking_select_leave' || interaction.customId === 'parking_select_mark_inuse')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ This menu is reserved for the parking channel.", flags: MessageFlags.Ephemeral });
      return;
    }

    const slotId = interaction.values && interaction.values.length ? interaction.values[0] : null;
    if (!slotId) {
      await safeRespond({ content: '❌ Invalid tank.', flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
    } catch (e) {
      return;
    }

    if (interaction.customId === 'parking_select_refresh') {
      const result = await parkingBoard.refreshTimer(interaction.user.id, slotId);
      await parkingBoard.renderBoard(interaction.channel);
      await interaction.editReply({
        content: result.ok
          ? `⏱️ Timer refreshed (48h) for tank [${slotId.slice(-4)}].`
          : '❌ Tank not found or already expired.',
        components: []
      });
      return;
    }

    if (interaction.customId === 'parking_select_mark_inuse') {
      const result = await parkingBoard.markSlotInUse(interaction.user.id, slotId);
      await parkingBoard.renderBoard(interaction.channel);
      const userSlots = await parkingBoard.listUserSlots(interaction.user.id);
      const marked = userSlots.find(s => s.slotId === slotId);
      const status = marked && marked.inUse ? 'marked in use' : 'unmarked from use';
      await interaction.editReply({
        content: result.ok
          ? `🚀 Tank ${status} [${slotId.slice(-4)}].`
          : '❌ Tank not found or already expired.',
        components: []
      });
      return;
    }

    const result = await parkingBoard.removeSlot(interaction.user.id, slotId);
    await parkingBoard.renderBoard(interaction.channel);
    await interaction.editReply({
      content: result.ok
        ? `✅ Tank removed [${slotId.slice(-4)}].`
        : '❌ Tank not found or already removed.',
      components: []
    });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('parking_join_modal_')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ This form is reserved for the parking channel.", flags: MessageFlags.Ephemeral });
      return;
    }

    const suffix = interaction.customId.replace('parking_join_modal_', '').toUpperCase();
    const vehicle = (suffix === 'BT' || suffix === 'FBT' || suffix === 'SPG') ? suffix : null;
    if (!vehicle) {
      await safeRespond({ content: '❌ Invalid vehicle.', flags: MessageFlags.Ephemeral });
      return;
    }

    const regiment = (interaction.fields.getTextInputValue('parking_regiment') || '').trim();
    const result = await parkingBoard.upsertSlot(interaction.user.id, vehicle, regiment);
    await parkingBoard.renderBoard(interaction.channel);

    if (!result.ok && result.reason === 'full') {
      await safeRespond({ content: '🚫 Parking full (15/15).', flags: MessageFlags.Ephemeral });
      return;
    }

    if (result.ok && result.status === 'added') {
      await safeRespond({ content: `✅ Tank added: ${vehicle} (48h timer).`, flags: MessageFlags.Ephemeral });
      return;
    }

    await safeRespond({ content: '❌ Cannot reserve spot at the moment.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith(PART_SELECTION_MODAL_PREFIX)) {
    const topic = interaction.channel.topic || '';
    let ownerId = topic.match(/owner:\s*(\d+)/)?.[1] || null;
    if (!ownerId) ownerId = paymentSessions.get(interaction.channel.id)?.ownerId || null;
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can edit the cart.", flags: MessageFlags.Ephemeral });
      return;
    }

    const articleIndexText = interaction.customId.slice(PART_SELECTION_MODAL_PREFIX.length);
    const articleId = /^\d+$/.test(articleIndexText) ? PART_ARTICLE_IDS[Number(articleIndexText)] : null;
    if (!articleId || ARTICLES_DB[articleId]?.type !== 'part') {
      await safeRespond({ content: "❌ The quantity form is invalid. Please select the item again.", flags: MessageFlags.Ephemeral });
      return;
    }

    const rawQuantity = interaction.fields.getTextInputValue(getPartQuantityInputId(articleId)).trim();
    if (!/^\d+$/.test(rawQuantity) || !Number.isSafeInteger(Number(rawQuantity))) {
      await safeRespond({ content: "❌ Enter a positive whole number or zero.", flags: MessageFlags.Ephemeral });
      return;
    }
    const quantity = Number(rawQuantity);

    const cart = await cartManager.getCart(interaction.channel.id);
    const proposedCart = cart.filter(item => item.article !== articleId);
    if (quantity > 0) proposedCart.push({ article: articleId, quantity });
    if (getCartArticleCount(proposedCart) > MAX_VEHICLES_PER_ORDER()) {
      await safeRespond({
        content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await cartManager.setItemQuantity(interaction.channel.id, articleId, quantity);
    const cartContent = `🧾 **Item Selection**\n\n${await ticketManager.renderCart(interaction.channel.id)}`;
    try {
      const messages = await interaction.channel.messages.fetch({ limit: 20 });
      const cartMessage = messages.find(message =>
        message.author?.id === client.user.id
        && message.components?.some(row =>
          row.components?.some(component => component.customId === 'add_item')
        )
      );
      if (cartMessage) await cartMessage.edit({ content: cartContent });
      else await interaction.channel.send({ content: cartContent });
    } catch (error) {
      console.error('[cart] Could not update cart after quantity input:', error);
      await safeRespond({
        content: `✅ Quantity saved for ${articleId}, but cart summary could not be refreshed.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await safeRespond({
      content: `✅ Quantity of **${articleId}** updated: ${quantity}.`,
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  // Validation / checkout
  if (interaction.isButton() && (interaction.customId === 'checkout' || interaction.customId === 'confirm_checkout')) {
    // ensure only the ticket owner can validate — robust extraction + session fallback
    const topic = interaction.channel.topic || '';
    let ownerId = null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (ownerMatch) ownerId = ownerMatch[1];
    if (!ownerId) {
      const sess = paymentSessions.get(interaction.channel.id);
      if (sess && sess.ownerId) ownerId = sess.ownerId;
    }
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can checkout the cart.", flags: MessageFlags.Ephemeral });
      return;
    }

    // Fetch cart to verify it's not empty before validating
    const cart = await cartManager.getCart(interaction.channel.id);
    if (!cart || cart.length === 0) {
      await safeRespond({ content: "❌ Your cart is empty. Add items before checking out.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (getCartArticleCount(cart) > MAX_VEHICLES_PER_ORDER()) {
      await safeRespond({
        content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total. Reduce quantities before checking out.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (interaction.customId === 'checkout') {
      const unpricedArticles = getUnpricedArticleLabels(cart);
      if (unpricedArticles.length) {
        await safeRespond({
          content: `❌ Price to be set for: ${unpricedArticles.join(', ')}. Payment cannot be confirmed until unit prices are configured.`,
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      await respondWithCheckoutConfirmation();
      return;
    }

    const unpricedArticles = getUnpricedArticleLabels(cart);
    if (unpricedArticles.length) {
      await safeRespond({
        content: `❌ Price to be set for: ${unpricedArticles.join(', ')}. Payment cannot be confirmed until unit prices are configured.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (err) {
      return; // STOP
    }

    // 1. Calcul du numéro de ticket (avant de toucher au salon)
    let ticketNumber = null;
    try {
      const topic = interaction.channel.topic || '';
      const match = topic.match(/ticket:(\d+)/);
      if (match) {
        ticketNumber = Number(match[1]);
        await ticketManager.ensureCounterAtLeast(ownerId, interaction.guild.id, ticketNumber);
      } else {
        const highestExistingNumber = interaction.guild.channels.cache.reduce((highest, channel) => {
          const channelTopic = channel.topic || '';
          const channelOwnerId = channelTopic.match(/owner:\s*(\d+)/)?.[1];
          const channelNumber = Number(channelTopic.match(/ticket:(\d+)/)?.[1]);
          return channelOwnerId === ownerId && Number.isSafeInteger(channelNumber)
            ? Math.max(highest, channelNumber)
            : highest;
        }, 0);
        ticketNumber = await ticketManager.getNextTicketNumber(ownerId, interaction.guild.id, highestExistingNumber);
      }
    } catch (err) {
      console.error('[tickets] failed to get next ticket number', err);
      await safeRespond({ content: "❌ Could not assign a unique number to this ticket. Please try again later.", flags: MessageFlags.Ephemeral });
      return;
    }

    // 2. Préparation de toutes les mises à jour du salon (Parent, Perms, Nom, Topic)
    const channelUpdates = {};

    // Parent
    channelUpdates.parent = process.env.ID_CATEGORY_PAYMENT || '1458764274305335367';

    // Permissions - Récupérer les permissions existantes et les préserver
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const overwrites = [
      { id: ownerId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] },
      { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] },
      { id: interaction.guild.roles.everyone, deny: [PermissionFlagsBits.ViewChannel] }
    ];
    if (sellerRoleId) {
      overwrites.push({ id: sellerRoleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] });
    } else {
      const sellerRole = interaction.guild.roles.cache.find(r => (r.name || '').toLowerCase() === 'vendeur');
      if (sellerRole) overwrites.push({ id: sellerRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] });
    }
    const existingCoBuyerRole = getTemporaryRole(interaction.guild, interaction.channel.id);
    if (existingCoBuyerRole) {
      overwrites.push({ id: existingCoBuyerRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
    }

    channelUpdates.permissionOverwrites = overwrites;

    // Nom & Topic
    try {
      const ownerMember = await interaction.guild.members.fetch(ownerId).catch(() => null);
      const ownerName = ownerMember ? ownerMember.user.username.toLowerCase() : ownerId;
      const nameHasNum = interaction.channel.name && interaction.channel.name.includes(`-${ticketNumber}`);

      if (ticketNumber !== null && !nameHasNum) {
        channelUpdates.name = `ticket-${ownerName}-${ticketNumber}`;
      }
      const ticketCategory = getTicketCategory(topic, cart, ticketManager);
      channelUpdates.topic = `owner:${ownerId}${ticketNumber ? ` ticket:${ticketNumber}` : ''}${ticketCategory ? ` war-eco:${ticketCategory}` : ''}`;
    } catch (e) {
      console.error('[tickets] failed to prepare name/topic updates', e);
    }

    // 3. Application des mises à jour du parent/nom/topic EN PREMIER
    try {
      const basicUpdates = {
        parent: channelUpdates.parent,
        name: channelUpdates.name,
        topic: channelUpdates.topic
      };
      await interaction.channel.edit(basicUpdates);
      console.log(`[ticket-access] ✅ Ticket déplacé vers catégorie paiement`);
    } catch (err) {
      console.error('[tickets] Erreur lors du déplacement du ticket:', err);
    }

    // 4. Synchroniser les rôles de la catégorie paiement et accorder le rôle temporaire
    try {
      await new Promise(resolve => setTimeout(resolve, 300)); // Petit délai pour que Discord synchronise

      // Créer le rôle temporaire s'il n'existe pas encore
      const tempRole = await createTemporaryRole(interaction.guild, interaction.channel.id);

      // Synchroniser les rôles du ticket avec la catégorie paiement
      await syncCategoryRoles(interaction.channel, channelUpdates.parent);
      console.log(`[ticket-access] ✅ Rôles synchronisés avec la catégorie paiement`);

      if (tempRole && await grantRoleAccessToChannel(interaction.channel, tempRole)) {
        console.log(`[temp-role] ✅ Rôle temporaire ${tempRole.name} accordé au ticket`);
      }
    } catch (err) {
      console.error('[ticket-access] ❌ Erreur lors de l\'application des permissions/rôles:', err);
    }

    // remember ticket number in session map for later steps
    const existingSession = paymentSessions.get(interaction.channel.id) || {};
    paymentSessions.set(interaction.channel.id, { ...existingSession, ownerId, ticketNumber });

    await interaction.channel.send(
      `Ticket #${ticketNumber} is ready: client is awaiting payment instructions.`
    );

    // Keep the cart and payment action together in one message after numbering.
    const openPaymentBtn = new ButtonBuilder()
      .setCustomId('open_payment_modal')
      .setLabel("Complete Purchase 💳")
      .setStyle(ButtonStyle.Primary);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Delete ticket')
      .setStyle(ButtonStyle.Danger);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn, closeTicketBtn);

    const ticketHeader = ticketNumber ? `🎫 **Ticket #${ticketNumber}**\n\n` : '';
    const chId = interaction.channel.id;
    if (paymentFormLocks.has(chId)) {
      await safeRespond({ content: "🚧 A payment form is currently being sent. Wait a second.", flags: MessageFlags.Ephemeral });
      return;
    }

    paymentFormLocks.add(chId);
    try {
      const messages = await interaction.channel.messages.fetch({ limit: 20 });
      const cartMessage = messages.find(message =>
        message.author?.id === client.user.id
        && message.components?.some(row =>
          row.components?.some(component => component.customId === 'checkout')
        )
      );
      const content = `${ticketHeader}${await ticketManager.renderCart(chId)}\n\n✅ Cart confirmed — click the button below to provide payment.`;

      if (cartMessage) {
        await cartMessage.edit({ content, components: [openPaymentRow] });
      } else {
        const already = await hasOpenPaymentButton(interaction.channel);
        if (!already) {
          await interaction.channel.send({ content, components: [openPaymentRow] });
        }
      }
    } finally {
      paymentFormLocks.delete(chId);
    }

    try {
      await interaction.deleteReply();
    } catch (err) {
      console.error('[tickets] impossible de supprimer le récapitulatif privé après confirmation', err);
    }

    return;
  }

  if (interaction.isButton() && interaction.customId === 'cancel_checkout') {
    await safeRespond({
      content: '↩️ Back to cart. You can still modify your order.',
      components: [],
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  // Menu catégorie: Tanks / Avions
  if (interaction.isButton() && (interaction.customId === 'menu_tanks' || interaction.customId === 'menu_planes')) {
    const topic = interaction.channel.topic || '';
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    const ownerId = ownerMatch ? ownerMatch[1] : null;

    if (!ownerId || interaction.user.id !== ownerId) {
      await safeRespond({ content: "❌ Only the ticket owner can choose the category.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (err) {
      // continue even if deferUpdate fails
    }

    const isTanks = interaction.customId === 'menu_tanks';
    const articles = isTanks ? ticketManager.getTankArticles() : ticketManager.getPlaneArticles();

    const header = isTanks ? '🛡️ **Tanks**' : '✈️ **Planes**';

    await interaction.channel.send({
      content: `${header}\n\n${await ticketManager.renderCart(interaction.channel.id)}`,
      components: [...ticketManager.buildActionRows(articles)]
    });

    return;
  }

  if (interaction.isButton() && interaction.customId === 'add_ticket_resources') {
    if (!hasSellerRole(interaction.member)) {
      await safeRespond({ content: "❌ Only a seller can add resources to ticket balance.", flags: MessageFlags.Ephemeral });
      return;
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session) {
      await safeRespond({ content: "❌ No payment session found for this ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resourceMenu = new StringSelectMenuBuilder()
      .setCustomId('select_add_ticket_resource')
      .setPlaceholder('Choose resource to add')
      .addOptions(TICKET_LOG_RESOURCES.map(resource => ({
        label: resource.label,
        value: resource.key
      })));

    await safeRespond({
      content: "Choose the resource to add to the ticket's total provided.",
      components: [new ActionRowBuilder().addComponents(resourceMenu)],
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'select_add_ticket_resource') {
    if (!hasSellerRole(interaction.member)) {
      await safeRespond({ content: "❌ Seul un vendeur peut ajouter des ressources au bilan du ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session) {
      await safeRespond({ content: "❌ No payment session found for this ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resource = TICKET_LOG_RESOURCES.find(item => item.key === interaction.values[0]);
    if (!resource) {
      await safeRespond({ content: "❌ Invalid resource.", flags: MessageFlags.Ephemeral });
      return;
    }

    const modal = new ModalBuilder()
      .setCustomId(`add_ticket_resource_modal_${resource.key}`)
      .setTitle(`Add ${resource.label}`);
    const quantityInput = new TextInputBuilder()
      .setCustomId('quantity')
      .setLabel(`Additional quantity of ${resource.label}`)
      .setPlaceholder('Ex: 1000')
      .setStyle(TextInputStyle.Short)
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(quantityInput));

    try {
      await interaction.showModal(modal);
    } catch (err) {
      if (err?.code !== 40060 && err?.code !== 10062) throw err;
    }
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('add_ticket_resource_modal_')) {
    if (!hasSellerRole(interaction.member)) {
      await safeRespond({ content: "❌ Only a seller can add resources to ticket balance.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resourceKey = interaction.customId.slice('add_ticket_resource_modal_'.length);
    const resource = TICKET_LOG_RESOURCES.find(item => item.key === resourceKey);
    const session = paymentSessions.get(interaction.channel.id);
    if (!resource || !session) {
      await safeRespond({ content: "❌ Resource or ticket session not found.", flags: MessageFlags.Ephemeral });
      return;
    }

    const rawQuantity = interaction.fields.getTextInputValue('quantity').trim();
    const normalizedQuantity = rawQuantity.replace(/[\u00A0\s,]/g, '');
    const quantity = /^\d+$/.test(normalizedQuantity) ? Number(normalizedQuantity) : NaN;
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      await safeRespond({ content: "❌ Enter a positive whole quantity.", flags: MessageFlags.Ephemeral });
      return;
    }

    const additionalResources = { ...(session.additionalResources || {}) };
    const newTotal = (Number(additionalResources[resourceKey]) || 0) + quantity;
    if (!Number.isSafeInteger(newTotal)) {
      await safeRespond({ content: "❌ Total quantity exceeds allowed limit.", flags: MessageFlags.Ephemeral });
      return;
    }
    additionalResources[resourceKey] = newTotal;
    session.additionalResources = additionalResources;

    // Le total fourni du message de confirmation est incrémenté à chaque ajout
    if (session.receipt) {
      session.receipt.extras = additionalResources;
      const updated = buildReceiptContent(session.receipt);
      session.paymentSummary = updated.summary;
      session.annotation = updated.annotation;
      if (updated.total !== null) session.providedSum = updated.total;
      try {
        const receiptMessage = await interaction.channel.messages.fetch(session.receipt.messageId);
        await receiptMessage.edit({ content: updated.content });
      } catch (err) {
        console.warn('[payments] impossible de mettre à jour la demande de confirmation', err);
      }
    }
    paymentSessions.set(interaction.channel.id, session);

    const requiredTotal = session.receipt?.required;
    const receiptRequirements = session.receipt?.requiredResources || {};
    const ratioText = Object.keys(receiptRequirements).length > 0
      ? Object.entries(receiptRequirements)
        .map(([key, required]) => {
          const provided = (session.receipt.paymentResources?.[key] || 0)
            + (additionalResources[key] || 0);
          return `${key}: ${formatNumber(provided)} / ${formatNumber(required)}`;
        })
        .join(', ')
      : typeof requiredTotal === 'number'
        ? (() => {
          const cumulativeTotal = Object.values(additionalResources)
            .reduce((sum, value) => sum + (Number(value) || 0), 0);
          return `**${formatNumber(cumulativeTotal)} / ${formatNumber(requiredTotal)}** GG`;
        })()
        : `**${formatNumber(Object.values(additionalResources)
          .reduce((sum, value) => sum + (Number(value) || 0), 0))}**`;

    await safeRespond({
      content: `✅ +${formatNumber(quantity)} **${resource.label}** — total provided: ${ratioText}`,
      flags: MessageFlags.Ephemeral
    });
    await interaction.channel.send({
      content: `➕ <@${interaction.user.id}> added **${formatNumber(quantity)} ${resource.label}** — total provided: ${ratioText}`
    });
    return;
  }

  // Payer — action réservée au rôle vendeur (SELLER_ROLE_ID env var or role named 'vendeur')
  if (interaction.isButton() && interaction.customId === 'confirm_payment') {
    // Verrouiller le paiement pour éviter les validations multiples
    if (!lockPayment(interaction.channel.id)) {
      await safeRespond({
        content: "⏳ A payment is already in progress for this ticket. Please wait a few seconds.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    let paymentRecorded = false;
    try {
      if (!hasSellerRole(interaction.member)) {
        await safeRespond({ content: "❌ Only the seller role can confirm payment.", flags: MessageFlags.Ephemeral });
        return;
      }

      console.log("[debug] Bouton Payer cliqué par", interaction.user.tag);
      try {
        await interaction.deferUpdate();
      } catch (e) {
        console.warn("[payments] deferUpdate a échoué (timeout ?), on continue quand même...", e.message);
      }

      const session = paymentSessions.get(interaction.channel.id);
      if (!session?.receipt?.messageId || session.receipt.messageId !== interaction.message?.id || !Object.keys(session.quantities || {}).length) {
        await safeRespond({ content: "❌ This payment request is no longer active. Check the ticket before retrying.", flags: MessageFlags.Ephemeral });
        return;
      }
      const topic = interaction.channel.topic || '';
      // robust owner extraction (regex) and session fallback
      let ownerId = session?.ownerId || null;
      const ownerMatch = topic.match(/owner:\s*(\d+)/);
      if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
      // sanitize owner (ensure only digits)
      if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
      const ownerMention = ownerId ? `<@${ownerId}>` : 'the client';

      // Prepare data for logging
      const itemsToLog = session?.quantities || {};
      const warEcoLabelsByCategory = {
        tank: '🛡️ War Eco Tank',
        plane: '✈️ War Eco Plane',
        ship: '🚢 War Eco Ship',
        wagon: '🚃 War Eco Wagon',
        structure: '🏗️ War Eco Structure'
      };
      const orderLabels = [...new Set(
        Object.entries(itemsToLog)
          .filter(([_, quantity]) => quantity > 0)
          .map(([article]) => ticketManager.getCat(article))
          .filter(category => warEcoLabelsByCategory[category])
          .map(category => warEcoLabelsByCategory[category])
      )];
      const orderLabelLine = orderLabels.length
        ? `\n🏷️ **Order:** ${orderLabels.join(', ')}`
        : '';
      
      if (Object.keys(itemsToLog).length === 0) {
        console.warn("[payments] ⚠️ Attention : Session vide ou expirée. Aucune quantité à enregistrer.");
      }

      // 1. Récupération du régiment/username validés à la soumission client (fallback: fetch direct)
      let regiment = session?.regiment || 'Unknown';
      let payerUsername = session?.payerUsername || 'Unknown';
      if (regiment === 'Unknown' || payerUsername === 'Unknown' || regiment === 'Inconnu' || payerUsername === 'Inconnu') {
        const identity = await getOwnerIdentity(interaction.guild, ownerId);
        regiment = identity.regiment;
        payerUsername = identity.payerUsername;
      }

      // Validation : vérifier que le client a un régiment (crochets avec caractères)
      if (regiment === 'Unknown' || regiment === 'Inconnu') {
        await safeRespond({ 
          content: "❌ **Error**: The client must have a name/nickname containing their regiment in brackets (example: `[RegimentName]`). Cannot confirm payment.", 
          flags: MessageFlags.Ephemeral 
        });
        return;
      }

      const claimed = await claimPayment(interaction.guild.id, interaction.channel.id);
      if (!claimed) {
        await safeRespond({
          content: "❌ This payment has already been confirmed or must be verified by an administrator.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      paymentRecorded = true;

      // --- INSERTION BASE DE DONNÉES (API) ---
      // Appel de la méthode extraite pour sauvegarder la transaction
      console.log("[debug] Appel de saveTransactionToDatabase...");
      const summaryChannelName = buildSummaryChannelName(payerUsername, regiment);
      await saveTransactionToDatabase(itemsToLog, ownerId, payerUsername, regiment, summaryChannelName);

      const ticketNum = session?.ticketNumber || (topic.includes('ticket:') ? (topic.match(/ticket:(\d+)/) || [])[1] : null);
      const ticketPart = ticketNum ? ` (Ticket #${ticketNum})` : '';

      // Persister les stats de tickets payés pour la commande de bilan war eco
      try {
        const requiredSum = Number(session?.total) || 0;
        const parsedProvidedSum = Number(session?.providedSum);
        const providedSum = Number.isFinite(parsedProvidedSum) ? parsedProvidedSum : requiredSum;
        const unquantifiedPayment = typeof session?.receipt?.required === 'string';
        const paidResources = unquantifiedPayment ? {} : { ...(session?.paymentResources || {}) };
        for (const [resourceKey, quantity] of Object.entries(session?.additionalResources || {})) {
          paidResources[resourceKey] = (Number(paidResources[resourceKey]) || 0) + (Number(quantity) || 0);
        }
        const paidArticles = { ...itemsToLog };

        await logPaidTicket({
          guildId: interaction.guild.id,
          channelId: interaction.channel.id,
          ticketNumber: ticketNum ? Number(ticketNum) : null,
          ownerId: ownerId || null,
          payerUsername,
          regiment,
          requiredSum,
          providedSum,
          resources: paidResources,
          addedResources: { ...(session.additionalResources || {}) },
          unquantifiedPayment,
          articles: paidArticles,
          confirmedBy: interaction.user.id,
          confirmedAt: new Date().toISOString()
        });
      } catch (logErr) {
        console.error('[payments] Erreur enregistrement stats ticket payé', logErr);
      }

      // sanitize any previously malformed mentions in the original message content (e.g. '<@id ticket:6>')
      let baseContent = interaction.message.content || '';
      baseContent = baseContent.replace(/<@(\d+)\s+ticket:\d+>/g, '<@$1>');
      baseContent = baseContent.replace(/\s*ticket:\d+/g, '');

      const validatedText = baseContent + `${orderLabelLine}\n\n✅ Payment from ${ownerMention}${ticketPart} confirmed by <@${interaction.user.id}> (seller).`;
      try {
        if (interaction.message) {
          await interaction.message.edit({ content: validatedText, components: [] });
        }
      } catch (err) {
        if (err.code === 10008 || err.code === 50005) {
          await interaction.channel.send({ content: validatedText });
        } else {
          console.warn('[payments] failed to update payment message', err);
        }
      }

      // --- CRÉER UN TICKET DE RÉSUMÉ DANS LA CATÉGORIE SPÉCIFIÉE ---
      try {
        // Préparer le résumé de l'achat
        let achatsResume = '';
        if (itemsToLog && Object.keys(itemsToLog).length > 0) {
          achatsResume = Object.entries(itemsToLog)
            .filter(([_, qty]) => qty > 0)
            .map(([article, qty]) => `• ${article} x${qty}`)
            .join('\n');
        } else {
          achatsResume = '• No items';
        }

        // Récupérer le paiement fourni
        const paiementFourni = session?.paymentSummary || 'Not specified';
        const parsedSummaryProvided = Number(session?.providedSum);
        const montantTotal = Number.isFinite(parsedSummaryProvided)
          ? `${formatNumber(parsedSummaryProvided)} GG`
          : (session?.total ? `${formatNumber(session.total)} GG` : 'Not specified');

        // Envoyer le message récapitulatif dans le ticket, qui devient le récépissé
        const summaryMessage = `📋 **Transaction Summary**\n\n` +
          `👤 **Client:** ${payerUsername} [${regiment}]\n` +
          `🎫 **Ticket:** ${ticketNum || 'N/A'}${orderLabels.length ? `\n🏷️ **Order:** ${orderLabels.join(', ')}` : ''}\n\n` +
          `🛒 **Purchased items:**\n${achatsResume}\n\n` +
          `💰 **Payment provided:**\n${paiementFourni}\n` +
          `**Total:** ${montantTotal}\n\n` +
          `✅ Confirmed by <@${interaction.user.id}>`;

        const closeSummaryBtn = new ButtonBuilder()
          .setCustomId('close_ticket')
          .setLabel('🗑️ Delete ticket')
          .setStyle(ButtonStyle.Danger);
        const completeOrderBtn = new ButtonBuilder()
          .setCustomId('complete_order')
          .setLabel('📦 Order produced and received')
          .setStyle(ButtonStyle.Success);
        await interaction.channel.send({
          content: `${summaryMessage}\n\nThe seller can complete the order once items are produced and received by the client.`,
          components: [new ActionRowBuilder().addComponents(completeOrderBtn, closeSummaryBtn)],
          allowedMentions: { parse: [] }
        });
      } catch (err) {
        console.error('[payments] ❌ Error sending transaction summary:', err);
        // On continue malgré l'erreur pour ne pas bloquer le paiement
      }

      // Ajouter un bouton pour fermer le ticket
      const closeTicketBtn = new ButtonBuilder()
        .setCustomId('close_ticket')
        .setLabel('🔒 Close ticket')
        .setStyle(ButtonStyle.Danger);

      const closeTicketRow = new ActionRowBuilder().addComponents(closeTicketBtn);

      await interaction.channel.send({
        content: `✅ Payment confirmed by <@${interaction.user.id}>${ticketPart ? ` — ${ticketPart}` : ''} — thank you!\n\n📩 You will soon be contacted via DM for your order follow-up. If not, please check your Discord privacy settings.`,
        components: [closeTicketRow],
      });

      // Le ticket devient le récépissé : il est renommé et déplacé dans la catégorie des résumés
      try {
        await moveToCategory(interaction.guild, ORDER_SUMMARY_CATEGORY_ID, async (parentId) => {
          await interaction.channel.edit({
            name: summaryChannelName,
            parent: parentId,
            lockPermissions: false,
            reason: `Paiement validé par ${interaction.user.id}`
          });
          await syncCategoryRoles(interaction.channel, parentId);
        });
      } catch (err) {
        console.error('[payments] ❌ Impossible de déplacer le ticket dans la catégorie des résumés:', err);
        await interaction.channel.send({
          content: "⚠️ Payment confirmed, but the ticket could not be moved to the summary category. Verify bot channel permissions and move it manually."
        }).catch(() => {});
      }

      await completePayment(interaction.guild.id, interaction.channel.id);

      // clear session if present
      if (session) paymentSessions.delete(interaction.channel.id);
    } catch (err) {
      console.error('[payments] error confirming payment', err);
      return await safeRespond({
        content: paymentRecorded
          ? "❌ Error confirming payment. An administrator must verify the transaction before retrying."
          : `❌ Error before recording payment (${err.message}). No transaction was created: you can retry.`,
        flags: MessageFlags.Ephemeral
      });
    } finally {
      unlockPayment(interaction.channel.id);
    }

    return;
  }

  if (interaction.isButton() && interaction.customId === 'complete_order') {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Only a seller can complete the order.", flags: MessageFlags.Ephemeral });
    }
    const channel = interaction.channel;
    if (completedOrderLocks.has(channel.id)) {
      return await safeRespond({ content: "⏳ Moving this order is already in progress.", flags: MessageFlags.Ephemeral });
    }
    completedOrderLocks.add(channel.id);
    try {
      if (await isInCategoryFamily(interaction.guild, channel, COMPLETED_ORDER_CATEGORY_ID)) {
        return await safeRespond({ content: "ℹ️ This order is already in the completed orders category.", flags: MessageFlags.Ephemeral });
      }
      if (!await isInCategoryFamily(interaction.guild, channel, ORDER_SUMMARY_CATEGORY_ID)) {
        return await safeRespond({ content: "❌ This button can only be used in a pending summary ticket.", flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await moveToCategory(interaction.guild, COMPLETED_ORDER_CATEGORY_ID, async (parentId) => {
        await channel.setParent(parentId, {
          lockPermissions: false,
          reason: `Commande produite et réceptionnée, confirmée par ${interaction.user.id}`
        });
        await syncCategoryRoles(channel, parentId);
      });
      try {
        const closeSummaryBtn = new ButtonBuilder()
          .setCustomId('close_ticket')
          .setLabel('🗑️ Delete ticket')
          .setStyle(ButtonStyle.Danger);
        await interaction.message.edit({
          content: `${interaction.message.content}\n\n✅ Order produced and received, confirmed by <@${interaction.user.id}>.`,
          components: [new ActionRowBuilder().addComponents(closeSummaryBtn)],
          allowedMentions: { parse: [] }
        });
      } catch (error) {
        console.error('[orders] Commande déplacée, mais impossible de mettre à jour le résumé :', error);
        await interaction.editReply({ content: "⚠️ Order moved, but summary message could not be updated." });
        return;
      }
      await interaction.editReply({ content: "✅ Order moved to completed orders category." });
    } catch (error) {
      console.error('[orders] Impossible de déplacer la commande terminée :', error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: "❌ Cannot move the order. Check category and bot permissions." });
      } else {
        await safeRespond({ content: "❌ Cannot move the order. Check category and bot permissions.", flags: MessageFlags.Ephemeral });
      }
    } finally {
      completedOrderLocks.delete(channel.id);
    }
    return;
  }

  // 🔒 Fermer le ticket
  if (interaction.isButton() && interaction.customId === 'close_ticket') {
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (err) {
      const code = err?.code || err?.rawError?.code;
      if (code === 10062 || code === 40060) {
        console.warn('[tickets] Interaction de fermeture expirée ou déjà acquittée.');
        return;
      }
      throw err;
    }

    const member = interaction.member;
    const ownerMatch = interaction.channel.topic?.match(/owner:(\d+)/);
    const isOwner = ownerMatch?.[1] === interaction.user.id;
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const isSeller = sellerRoleId
      ? (member && member.roles && member.roles.cache.has(sellerRoleId))
      : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));

    if (!isSeller && !isOwner) {
      await interaction.editReply({ content: "❌ Only the ticket creator or a seller can close it." });
      return;
    }

    // 🔗 Nettoyer le rôle temporaire du ticket avant de le supprimer
    try {
      await deleteTemporaryRole(interaction.guild, interaction.channel.id);
    } catch (err) {
      console.warn('[temp-role] ⚠️ Erreur lors du nettoyage du rôle temporaire:', err.message);
    }

    try {
      await interaction.channel.delete();
    } catch (err) {
      console.error('[tickets] Erreur lors de la fermeture du ticket:', err);
      try {
        await interaction.editReply({ content: "❌ Error closing ticket." });
      } catch (replyError) {
        console.error('[tickets] Impossible de signaler l’échec de fermeture du ticket:', replyError);
      }
      return;
    }

    try {
      await interaction.editReply({ content: "🔒 Ticket closed and deleted." });
    } catch (err) {
      console.warn('[tickets] Ticket supprimé, mais impossible de mettre à jour la réponse éphémère:', err);
    }

    return;
  }

  // ✅ Validation du prix inférieur (vendeur seulement)
  if (interaction.isButton() && interaction.customId === 'validate_lower_price') {
    const member = interaction.member;
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const isSeller = sellerRoleId
      ? (member && member.roles && member.roles.cache.has(sellerRoleId))
      : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));

    if (!isSeller) {
      await safeRespond({ content: "❌ Only the seller role can validate the price.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ No pending payment session found.", flags: MessageFlags.Ephemeral });
      return;
    }

    const { providedSum, required, paymentSummary, annotation } = session.pendingPayment;

    // Récupérer les infos du propriétaire
    const topic = interaction.channel.topic || '';
    let ownerId = session?.ownerId || null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
    if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
    const ownerMention = ownerId ? `<@${ownerId}>` : 'the client';

    // Récupération du régiment/username
    let regiment = session?.regiment || 'Unknown';
    let payerUsername = session?.payerUsername || 'Unknown';
    if (regiment === 'Unknown' || payerUsername === 'Unknown' || regiment === 'Inconnu' || payerUsername === 'Inconnu') {
      const identity = await getOwnerIdentity(interaction.guild, ownerId);
      regiment = identity.regiment;
      payerUsername = identity.payerUsername;
    }

    if (regiment === 'Unknown' || regiment === 'Inconnu') {
      await safeRespond({
        content: "❌ **Error**: The client must have a name/nickname containing their regiment in brackets (example: `[RegimentName]`). Cannot confirm payment.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const ticketNum = session?.ticketNumber || (topic.includes('ticket:') ? (topic.match(/ticket:(\d+)/) || [])[1] : null);
    const ticketPart = ticketNum ? ` (Ticket #${ticketNum})` : '';

    // Mettre à jour le message avec la confirmation d'acceptation du prix
    const validatedText = `${interaction.message.content}\n\n✅ **Lower price accepted by <@${interaction.user.id}>** (seller)${ticketPart ? ` — ${ticketPart}` : ''}.`;
    try {
      if (interaction.message) {
        await interaction.message.edit({ content: validatedText, components: [] });
      }
    } catch (err) {
      if (err.code === 10008 || err.code === 50005) {
        await interaction.channel.send({ content: validatedText });
      } else {
        console.warn('[payments] failed to update validation message', err);
      }
    }

    await interaction.channel.send({
      content: `✅ Seller <@${interaction.user.id}> accepted the proposed amount. Receipt confirmation can now proceed.`
    });

    await sendSellerReceiptRequest(
      interaction.channel,
      { payerUsername, regiment },
      required,
      paymentSummary,
      providedSum,
      annotation
    );

    // Nettoyer pendingPayment mais garder la session pour la confirmation finale
    delete session.pendingPayment;
    paymentSessions.set(interaction.channel.id, session);
    return;
  }

  // ❌ Refus du prix inférieur (vendeur seulement)
  if (interaction.isButton() && interaction.customId === 'refuse_lower_price') {
    const member = interaction.member;
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const isSeller = sellerRoleId
      ? (member && member.roles && member.roles.cache.has(sellerRoleId))
      : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));

    if (!isSeller) {
      await safeRespond({ content: "❌ Only the seller role can refuse the price.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ No pending payment session found.", flags: MessageFlags.Ephemeral });
      return;
    }

    const { required } = session.pendingPayment;

    const topic = interaction.channel.topic || '';
    let ownerId = session?.ownerId || null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
    if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
    const ownerMention = ownerId ? `<@${ownerId}>` : 'the client';

    const refusedText = `${interaction.message.content}\n\n❌ **Price refused by <@${interaction.user.id}>** (seller) — ${ownerMention}, please propose a sufficient amount (**${formatNumber(required)}** GG coins required).`;
    try {
      if (interaction.message) {
        await interaction.message.edit({ content: refusedText, components: [] });
      }
    } catch (err) {
      if (err.code === 10008 || err.code === 50005) {
        await interaction.channel.send({ content: refusedText });
      } else {
        console.warn('[payments] failed to update refusal message', err);
      }
    }

    const openPaymentBtn = new ButtonBuilder()
      .setCustomId('open_payment_details')
      .setLabel('Propose a new payment')
      .setStyle(ButtonStyle.Primary);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn);

    await interaction.channel.send({
      content: `${ownerMention} The seller refused your offer. Please fill out a new payment form with the required amount.`,
      components: [openPaymentRow]
    });

    delete session.pendingPayment;
    paymentSessions.set(interaction.channel.id, session);
    return;
  }

  // 🔙 Annuler le paiement (client seulement)
  if (interaction.isButton() && interaction.customId === 'cancel_payment') {
    const topic = interaction.channel.topic || '';
    let ownerId = null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (ownerMatch) ownerId = ownerMatch[1];
    if (!ownerId) {
      const sess = paymentSessions.get(interaction.channel.id);
      if (sess && sess.ownerId) ownerId = sess.ownerId;
    }
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can cancel payment.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ No pending payment session found.", flags: MessageFlags.Ephemeral });
      return;
    }

    // Mettre à jour le message avec l'annulation
    const cancelledText = `${interaction.message.content}\n\n🔙 **Payment cancelled by <@${ownerId}>** (client).`;
    try {
      if (interaction.message) {
        await interaction.message.edit({ content: cancelledText, components: [] });
      }
    } catch (err) {
      if (err.code === 10008 || err.code === 50005) {
        await interaction.channel.send({ content: cancelledText });
      } else {
        console.warn('[payments] failed to update cancellation message', err);
      }
    }

    // Ré-envoyer le bouton de paiement
    const openPaymentBtn = new ButtonBuilder()
      .setCustomId('open_payment_details')
      .setLabel('Fill payment form')
      .setStyle(ButtonStyle.Primary);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn);

    await interaction.channel.send({
      content: `<@${ownerId}> You cancelled the payment. You can fill out a new form when you are ready.`,
      components: [openPaymentRow]
    });

    // Nettoyer pendingPayment mais garder la session pour permettre un nouveau paiement
    delete session.pendingPayment;
    paymentSessions.set(interaction.channel.id, session);
    return;
  }

  // ❌ Refus de réception du paiement (vendeur seulement)
  if (interaction.isButton() && interaction.customId === 'reject_payment') {
    const member = interaction.member;
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const isSeller = sellerRoleId
      ? (member && member.roles && member.roles.cache.has(sellerRoleId))
      : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));

    if (!isSeller) {
      await safeRespond({ content: "❌ Only the seller role can refuse receipt of payment.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    const topic = interaction.channel.topic || '';
    let ownerId = session?.ownerId || null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
    if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
    const ownerMention = ownerId ? `<@${ownerId}>` : 'the client';

    const refusedText = `${interaction.message.content}\n\n❌ **Receipt refused by <@${interaction.user.id}>** (seller). ${ownerMention}, please propose a new payment.`;
    try {
      if (interaction.message) {
        await interaction.message.edit({ content: refusedText, components: [], embeds: [] });
      }
    } catch (err) {
      if (err.code === 10008 || err.code === 50005) {
        await interaction.channel.send({ content: refusedText });
      } else {
        console.warn('[payments] failed to update rejection message', err);
      }
    }

    const openPaymentBtn = new ButtonBuilder()
      .setCustomId('open_payment_details')
      .setLabel('Propose a new payment')
      .setStyle(ButtonStyle.Primary);

    await interaction.channel.send({
      content: `${ownerMention} The seller refused receipt of payment. Please fill out a new form.`,
      components: [new ActionRowBuilder().addComponents(openPaymentBtn)]
    });

    return;
  }

  // ➕ / ➖ pour le panier (handle only add_/remove_ buttons)
  if (interaction.isButton() && (interaction.customId.startsWith('add_') || interaction.customId.startsWith('remove_'))) {
    // Extraire l'ID du propriétaire depuis le topic du salon pour s'assurer de modifier le bon panier
    const topic = interaction.channel.topic || '';
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    const ownerId = ownerMatch ? ownerMatch[1] : null;

    // Seul le propriétaire du ticket peut modifier le panier
    if (!ownerId || interaction.user.id !== ownerId) {
      await safeRespond({ content: "❌ Only the ticket owner can edit the cart.", flags: MessageFlags.Ephemeral });
      return;
    }

    const sepIndex = interaction.customId.indexOf("_");
    const action = interaction.customId.substring(0, sepIndex);
    const encoded = interaction.customId.substring(sepIndex + 1);
    const article = decodeURIComponent(encoded);

    if (action === 'add') {
      const cart = await cartManager.getCart(interaction.channel.id);
      if (ARTICLES_DB[article]?.type === 'part') {
        await showPartQuantityModal(article, cart);
        return;
      }
      if (wouldExceedArticleLimit(cart, article)) {
        await safeRespond({
          content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total.`,
          flags: MessageFlags.Ephemeral
        });
        return;
      }
    }

    try {
      await interaction.deferUpdate();
    } catch (err) {
      // On continue même si deferUpdate échoue (ex: interaction expirée), 
      // car on peut encore modifier le message et le panier.
      if (err.code !== 10062 && err.code !== 40060) console.warn('[interactions] deferUpdate failed', err);
    }

    if (action === "add") await cartManager.addItem(interaction.channel.id, article, 1);
    if (action === "remove") await cartManager.removeItem(interaction.channel.id, article, 1);

    try {
      // Vérifier que le message existe avant de le modifier
      if (interaction.message) {
        await interaction.message.edit({
          content: await ticketManager.renderCart(interaction.channel.id)
        });
      }
    } catch (err) {
      // Si le message n'existe plus ou ne peut pas être modifié, envoyer un nouveau
      if (err.code === 10008 || err.code === 50005) {
        try {
          const cartContent = await ticketManager.renderCart(interaction.channel.id);
          await interaction.channel.send({ content: cartContent });
        } catch (e) {
          console.warn('[interactions] failed to send cart message', e);
        }
      } else {
        console.warn('[interactions] failed to update cart message', err);
      }
    }

    return;
  }

  // Select menus for unified cart (add/remove)
  if (interaction.isStringSelectMenu() && (interaction.customId === 'add_item' || interaction.customId === 'remove_item')) {
    const topic = interaction.channel.topic || '';
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    const ownerId = ownerMatch ? ownerMatch[1] : null;

    if (!ownerId || interaction.user.id !== ownerId) {
      await safeRespond({ content: "❌ Only the ticket owner can edit the cart.", flags: MessageFlags.Ephemeral });
      return;
    }

    const article = interaction.values && interaction.values.length ? interaction.values[0] : null;
    if (!article) {
      await safeRespond({ content: "❌ Invalid selection.", flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.customId === 'add_item') {
      const cart = await cartManager.getCart(interaction.channel.id);
      if (ARTICLES_DB[article]?.type === 'part') {
        await showPartQuantityModal(article, cart);
        return;
      }
      if (wouldExceedArticleLimit(cart, article)) {
        await safeRespond({
          content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total.`,
          flags: MessageFlags.Ephemeral
        });
        return;
      }
    }

    try {
      await interaction.deferUpdate();
    } catch (err) {
      if (err.code !== 10062 && err.code !== 40060) console.warn('[interactions] deferUpdate failed', err);
    }

    if (interaction.customId === 'add_item') await cartManager.addItem(interaction.channel.id, article, 1);
    if (interaction.customId === 'remove_item') await cartManager.removeItem(interaction.channel.id, article, 1);

    try {
      // Vérifier que le message existe avant de le modifier
      if (interaction.message) {
        await interaction.message.edit({
          content: `🧾 **Item Selection**\n\n${await ticketManager.renderCart(interaction.channel.id)}`
        });
      }
    } catch (err) {
      // Si le message n'existe plus ou ne peut pas être modifié, envoyer un nouveau
      if (err.code === 10008 || err.code === 50005) {
        try {
          const cartContent = await ticketManager.renderCart(interaction.channel.id);
          await interaction.channel.send({ content: `🧾 **Item Selection**\n\n${cartContent}` });
        } catch (e) {
          console.warn('[interactions] failed to send cart message', e);
        }
      } else {
        console.warn('[interactions] failed to update cart message', err);
      }
    }

    return;
  }
  // Confirm cart quantities directly without opening a modal.
  if (interaction.isButton() && interaction.customId === 'open_payment_modal') {
    const topic = interaction.channel.topic || '';
    let ownerId = null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (ownerMatch) ownerId = ownerMatch[1];
    if (!ownerId) {
      const sess = paymentSessions.get(interaction.channel.id);
      if (sess && sess.ownerId) ownerId = sess.ownerId;
    }
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can fill the payment form.", flags: MessageFlags.Ephemeral });
      return;
    }

    // fetch current cart
    const cart = await cartManager.getCart(interaction.channel.id);
    if (!cart.length) return await safeRespond({ content: `<@${ownerId}>❌ Your cart is empty.`, flags: MessageFlags.Ephemeral });
    if (getCartArticleCount(cart) > MAX_VEHICLES_PER_ORDER()) {
      return await safeRespond({
        content: `❌ An order is limited to ${MAX_VEHICLES_PER_ORDER()} items in total. Reduce quantities before continuing.`,
        flags: MessageFlags.Ephemeral
      });
    }

    const category = getTicketCategory(topic, cart, ticketManager);
    const availableArticleIds = new Set(
      ticketManager.getAvailableArticles(interaction.guildId)
        .filter(article => !category || ticketManager.getCat(article.id) === category)
        .map(article => article.id)
    );
    const quantities = Object.fromEntries(
      cart
        .filter(item => availableArticleIds.has(item.article) && Number.isSafeInteger(item.quantity) && item.quantity > 0)
        .map(item => [item.article, item.quantity])
    );
    if (Object.keys(quantities).length === 0) {
      return await safeRespond({ content: "❌ No valid items found in the cart.", flags: MessageFlags.Ephemeral });
    }

    // compute total
    let total = 0;
    const requiredResources = {};
    for (const [art, q] of Object.entries(quantities)) {
      const breakdown = getArticlePriceBreakdown(art);
      total += breakdown.gg * q;
      for (const [resource, quantity] of Object.entries(breakdown.resources)) {
        const resourceKey = getRequiredResourceLabel(resource);
        requiredResources[resourceKey] = (requiredResources[resourceKey] || 0) + quantity * q;
      }
    }

    paymentSessions.set(interaction.channel.id, { ownerId, quantities, total, requiredResources });

    const savedTotalText = total > 0
      ? `Calculated total: **${formatNumber(total)}** GG coins`
      : 'Price calculated in resources';
    await safeRespond({ content: `✅ Quantities saved. ${savedTotalText}. Click 'Proceed to payment' to provide payment details.`, flags: MessageFlags.Ephemeral });

    const proceedBtn = new ButtonBuilder()
      .setCustomId('open_payment_details')
      .setLabel('Proceed to payment')
      .setStyle(ButtonStyle.Primary);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Delete ticket')
      .setStyle(ButtonStyle.Danger);

    const row = new ActionRowBuilder().addComponents(proceedBtn, closeTicketBtn);
    const requiredResourceText = Object.entries(requiredResources)
      .map(([resource, quantity]) => `• ${formatRequiredResources({ [resource]: quantity })}`)
      .join('\n');
    const totalText = total > 0 ? `\n💰 **Estimated total: ${formatNumber(total)} GG coins` : '';
    const recapContent = `📄 **Quantity Summary:**\n${Object.entries(quantities).map(([a, q]) => `• **${a}** x${formatNumber(q)}`).join('\n')}${requiredResourceText ? `\n\n📦 **Required resources:**\n${requiredResourceText}` : ''}${totalText}`;
    if (interaction.message) {
      try {
        await interaction.message.edit({ content: recapContent, components: [row] });
      } catch (err) {
        if (err.code === 10008 || err.code === 50005) {
          await interaction.channel.send({ content: recapContent, components: [row] });
        } else {
          console.warn('[payments] failed to advance payment message', err);
        }
      }
    } else {
      await interaction.channel.send({ content: recapContent, components: [row] });
    }

    return;
  }

  // open payment details modal (step 2) — compact modal + conversion rates
  if (interaction.isButton() && interaction.customId === 'open_payment_details') {
    const topic = interaction.channel.topic || '';
    let ownerId = null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (ownerMatch) ownerId = ownerMatch[1];
    if (!ownerId) {
      const sess = paymentSessions.get(interaction.channel.id);
      if (sess && sess.ownerId) ownerId = sess.ownerId;
    }
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can provide payment details.", flags: MessageFlags.Ephemeral });
      return;
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found. Start by confirming quantities.", flags: MessageFlags.Ephemeral });

    // Initialiser les ressources à 0 si pas encore fait
    if (!session.paymentResources) {
      session.paymentResources = {
        composants: 0,
        rare_metal: 0,
        Autre: 0
      };
    }

    const blocked = getBlockedResources(interaction.guildId);
    const availableResources = PAYMENT_RESOURCE_ORDER.filter(resourceKey => !blocked.has(resourceKey));

    const sendToVendorBtn = new ButtonBuilder()
      .setCustomId('send_to_vendor')
      .setLabel('📤 Send to seller')
      .setStyle(ButtonStyle.Success);

    const resetResourceBtn = new ButtonBuilder()
      .setCustomId('reset_resources')
      .setLabel('🔄 Reset')
      .setStyle(ButtonStyle.Danger);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Delete ticket')
      .setStyle(ButtonStyle.Danger);

    const required = Number(session.total) || 0;
    const requiredText = formatRequiredResources(session.requiredResources) || formatPayableAmount(required);

    let blockedInfo = '';
    if (blocked.size > 0) {
      const blockedList = Array.from(blocked).map(r => `\`${r}\``).join(', ');
      blockedInfo = `\n🔒 **Blocked resources:** ${blockedList}`;
    }

    const resourcesSummary = availableResources.map(resourceKey => {
      const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
      const qty = session.paymentResources[resourceKey] || 0;
      const ggValue = qty * RATES[resourceKey];
      const valueText = RATES[resourceKey] > 0 ? ` (${formatNumber(ggValue)} GG)` : '';
      return `**${config.label}:** ${formatNumber(qty)}${valueText}`;
    }).join('\n');

    await safeRespond({
      content: `💰 **To pay (in one go):** ${requiredText}\n\nChoose **Normal payment** to provide exactly these resources, or **Special payment** to propose another offer to the seller. Installment payments are not supported.\n\n📦 **Current resources:**\n${resourcesSummary}${blockedInfo}\n\n💡 Click "📤 Send to seller" to confirm payment.`,
      components: [
        new ActionRowBuilder().addComponents(buildPaymentTypeMenu()),
        new ActionRowBuilder().addComponents(resetResourceBtn, sendToVendorBtn, closeTicketBtn),
      ],
      flags: MessageFlags.Ephemeral
    });

    try {
      await interaction.message?.edit({
        components: [new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('close_ticket')
            .setLabel('🗑️ Delete ticket')
            .setStyle(ButtonStyle.Danger)
        )]
      });
    } catch (err) {
      console.warn('[payments] failed to remove previous payment button', err);
    }

    paymentSessions.set(interaction.channel.id, session);
    return;
  }

  // handle resource selection from select menu
  if (interaction.isStringSelectMenu() && interaction.customId === 'select_payment_resource') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Only the ticket owner can modify resources.", flags: MessageFlags.Ephemeral });
    }

    const resourceKey = interaction.values[0];
    if (!PAYMENT_RESOURCE_ORDER.includes(resourceKey) || getBlockedResources(interaction.guildId).has(resourceKey)) {
      return await safeRespond({ content: "❌ This resource is no longer available as a payment option.", flags: MessageFlags.Ephemeral });
    }

    const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
    const currentQty = session.paymentResources?.[resourceKey] || 0;

    // Créer un modal pour entrer la quantité
    const modal = new ModalBuilder()
      .setCustomId(`resource_qty_modal_${resourceKey}`)
      .setTitle(`${config.label}`);

    const qtyInput = new TextInputBuilder()
      .setCustomId('quantity')
      .setLabel(`Quantity of ${config.label}`)
      .setPlaceholder(config.placeholder)
      .setStyle(TextInputStyle.Short)
      .setValue(currentQty.toString())
      .setRequired(false);

    modal.addComponents(new ActionRowBuilder().addComponents(qtyInput));

    try {
      await interaction.showModal(modal);
    } catch (err) {
      if (err.code !== 40060 && err.code !== 10062) console.error(err);
    }
    return;
  }

  // handle resource quantity modal submission
  if (interaction.isModalSubmit() && interaction.customId.startsWith('resource_qty_modal_')) {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Only the ticket owner can modify resources.", flags: MessageFlags.Ephemeral });
    }

    const resourceKey = interaction.customId.replace('resource_qty_modal_', '');
    if (!PAYMENT_RESOURCE_ORDER.includes(resourceKey) || getBlockedResources(interaction.guildId).has(resourceKey)) {
      return await safeRespond({ content: "❌ This resource is no longer available as a payment option.", flags: MessageFlags.Ephemeral });
    }

    const qtyRaw = interaction.fields.getTextInputValue('quantity').trim();
    const qty = qtyRaw ? parseNumber(qtyRaw) : 0;

    // --- NEW VALIDATION: PCmat limit ---
    if (resourceKey === 'pcmat' && qty > 1440) {
      await safeRespond({
        content: `❌ PCmat quantity cannot exceed 1 train (1440 units). You entered ${formatNumber(qty)}.`,
        flags: MessageFlags.Ephemeral
      });
      // Re-render the payment details message with the *unchanged* session data
      await _sendPaymentDetailsMessage(interaction, session);
      return;
    }

    if (!session.paymentResources) {
      session.paymentResources = {
        composants: 0,
        rare_metal: 0
      };
    }

    session.paymentResources[resourceKey] = qty;
    paymentSessions.set(interaction.channel.id, session);

    // Send ephemeral confirmation for the updated resource
    const config = PAYMENT_RESOURCE_CONFIG[resourceKey]; // Re-fetch config after potential session update
    const ggValue = qty * RATES[resourceKey]; // Re-calculate ggValue
    await safeRespond({
      content: `✅ **${config.label}** updated: ${formatNumber(qty)} (${formatNumber(ggValue)} GG)`,
      flags: MessageFlags.Ephemeral
    });
    // Re-render the payment details message with the updated session data
    await _sendPaymentDetailsMessage(interaction, session);
    return;
  }

  // reset resources button - clears all resource quantities
  if (interaction.isButton() && interaction.customId === 'reset_resources') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Only the ticket owner can reset resources.", flags: MessageFlags.Ephemeral });
    }

    // Reset all resource quantities to 0
    session.paymentResources = {};

    paymentSessions.set(interaction.channel.id, session);
    await _sendPaymentDetailsMessage(interaction, session);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'select_payment_type') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Only the ticket owner can choose payment type.", flags: MessageFlags.Ephemeral });
    }

    session.paymentType = interaction.values[0];
    if (session.paymentType === 'normal') {
      session.paymentResources = {
        ...session.requiredResources,
        composants: session.requiredResources?.composants || Number(session.total) || 0,
      };
    }
    paymentSessions.set(interaction.channel.id, session);
    if (session.paymentType === 'normal') {
      await _sendPaymentDetailsMessage(interaction, session);
      return;
    }
    if (session.paymentType === 'special') {
      const modal = new ModalBuilder()
        .setCustomId('special_payment_modal')
        .setTitle('Special payment');
      const priceInput = new TextInputBuilder()
        .setCustomId('special_price')
        .setLabel('Enter your offer')
        .setPlaceholder('10000 sulfur')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(priceInput));
      try {
        await interaction.showModal(modal);
        await interaction.message?.edit({
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId('close_ticket')
              .setLabel('🗑️ Delete ticket')
              .setStyle(ButtonStyle.Danger)
          )]
        });
      } catch (err) {
        if (err.code !== 40060 && err.code !== 10062) console.error(err);
      }
      return;
    }
  }

  if (interaction.isModalSubmit() && interaction.customId === 'special_payment_modal') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Only the ticket owner can propose a special payment.", flags: MessageFlags.Ephemeral });
    }
    if (session.specialProposal?.status === 'pending') {
      return await safeRespond({ content: "❌ A special payment is already awaiting review.", flags: MessageFlags.Ephemeral });
    }

    const price = interaction.fields.getTextInputValue('special_price').trim();
    if (!price) {
      return await safeRespond({ content: "❌ Special price cannot be empty.", flags: MessageFlags.Ephemeral });
    }
    const numericAmounts = price.match(/\d(?:[\d.,\u00A0 ]*\d)?/g) || [];
    const totalProposedAmount = numericAmounts.reduce(
      (total, amount) => total + Number(amount.replace(/\D/g, '')),
      0
    );
    if (totalProposedAmount > MAX_SPECIAL_PRICE()) {
      return await safeRespond({
        content: `❌ Proposed amount cannot exceed ${formatNumber(MAX_SPECIAL_PRICE())}. Please modify your proposal and retry.`,
        flags: MessageFlags.Ephemeral
      });
    }
    const safePrice = escapeDiscordText(price);

    if (specialPaymentLocks.has(interaction.channel.id)) {
      return await safeRespond({ content: "❌ A special payment is already being processed.", flags: MessageFlags.Ephemeral });
    }
    specialPaymentLocks.add(interaction.channel.id);
    try {
      const identity = await getOwnerIdentity(interaction.guild, interaction.user.id);
      const cancelSpecialPaymentBtn = new ButtonBuilder()
        .setCustomId('cancel_special_payment')
        .setLabel('↩️ Cancel')
        .setStyle(ButtonStyle.Secondary);
      const reviewSpecialPaymentBtn = new ButtonBuilder()
        .setCustomId('review_special_payment')
        .setLabel('🔒 Seller Review')
        .setStyle(ButtonStyle.Primary);
      const proposalMessage = await interaction.channel.send({
        content: `💳 **Special payment proposed**\n**Buyer:** ${identity.payerUsername} (${identity.regiment})\n**Proposed price:** ${safePrice}\n\n⏳ **Awaiting seller review.**`,
        allowedMentions: { parse: [] },
        components: [
          new ActionRowBuilder().addComponents(reviewSpecialPaymentBtn, cancelSpecialPaymentBtn)
        ]
      });
      session.specialPrice = price;
      session.paymentType = 'special';
      session.specialProposal = { messageId: proposalMessage.id, status: 'pending' };
      paymentSessions.set(interaction.channel.id, session);
      await safeRespond({
        content: `✅ Special price saved: **${safePrice}**. Awaiting seller review.`,
        flags: MessageFlags.Ephemeral
      });
    } finally {
      specialPaymentLocks.delete(interaction.channel.id);
    }
    return;
  }

  if (interaction.isButton() && interaction.customId === 'review_special_payment') {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Only a seller can review a special payment.", flags: MessageFlags.Ephemeral });
    }
    const session = paymentSessions.get(interaction.channel?.id);
    if (session?.specialProposal?.status !== 'pending' || session.specialProposal.messageId !== interaction.message.id || !session.specialPrice) {
      return await safeRespond({ content: "❌ No special payment is pending in this ticket.", flags: MessageFlags.Ephemeral });
    }
    const messageId = session.specialProposal.messageId;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`accept_special_payment_${messageId}`).setLabel('✅ Accept').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`refuse_special_payment_${messageId}`).setLabel('❌ Refuse').setStyle(ButtonStyle.Danger)
    );
    return await safeRespond({
      content: `💳 **Special payment to review**\n**Proposed price:** ${escapeDiscordText(session.specialPrice)}`,
      components: [row],
      flags: MessageFlags.Ephemeral
    });
  }

  if (interaction.isButton() && /^(accept|refuse)_special_payment_\d+$/.test(interaction.customId)) {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Only a seller can accept or refuse a special payment.", flags: MessageFlags.Ephemeral });
    }
    const channelId = interaction.channel.id;
    if (specialPaymentLocks.has(channelId)) {
      return await safeRespond({ content: "❌ This special payment is already being processed.", flags: MessageFlags.Ephemeral });
    }
    const messageId = interaction.customId.split('_').at(-1);
    const session = paymentSessions.get(channelId);
    if (session?.specialProposal?.status !== 'pending' || session.specialProposal.messageId !== messageId || !session.specialPrice) {
      return await safeRespond({ content: "❌ This special payment is no longer pending.", flags: MessageFlags.Ephemeral });
    }
    specialPaymentLocks.add(channelId);
    try {
      await interaction.deferUpdate();
      const proposalMessage = await interaction.channel.messages.fetch(messageId);
      const accepted = interaction.customId.startsWith('accept_');
      const decisionText = accepted
        ? '✅ **Special payment accepted by a seller.**'
        : '❌ **Special payment refused by a seller.**';
      if (accepted) {
        const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
        const specialPrice = session.specialPrice.trim();
        await sendSellerReceiptRequest(
          interaction.channel,
          identity,
          specialPrice,
          `• **Special payment:** ${specialPrice}`,
          specialPrice,
          '✅ Special payment accepted'
        );
      }
      await proposalMessage.edit({
        content: proposalMessage.content.replace('⏳ **Awaiting seller review.**', decisionText).replace('⏳ **En attente de validation par un vendeur.**', decisionText),
        components: []
      });
      session.specialProposal.status = accepted ? 'accepted' : 'refused';
      await interaction.editReply({ content: decisionText, components: [] });
    } finally {
      specialPaymentLocks.delete(channelId);
    }
    return;
  }

  if (
    interaction.isButton()
    && ['accept_special_payment', 'refuse_special_payment', 'cancel_special_payment'].includes(interaction.customId)
  ) {
    // Pour cancel_special_payment, seul le propriétaire du ticket peut l'annuler
    if (interaction.customId === 'cancel_special_payment') {
      const session = paymentSessions.get(interaction.channel.id);
      if (!session) {
        return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });
      }

      if (session.ownerId && session.ownerId !== interaction.user.id) {
        return await safeRespond({ content: "❌ Only the ticket owner can cancel their special payment.", flags: MessageFlags.Ephemeral });
      }
      if (specialPaymentLocks.has(interaction.channel.id)) {
        return await safeRespond({ content: "❌ This special payment is already being processed.", flags: MessageFlags.Ephemeral });
      }
      if (session.specialProposal && (session.specialProposal.status !== 'pending' || session.specialProposal.messageId !== interaction.message.id)) {
        return await safeRespond({ content: "❌ This special payment is no longer pending.", flags: MessageFlags.Ephemeral });
      }

      specialPaymentLocks.add(interaction.channel.id);
      try {
        await interaction.update({
          content: interaction.message.content.includes('⏳ **Awaiting seller review.**')
            ? interaction.message.content.replace('⏳ **Awaiting seller review.**', "⚠️ **Special payment cancelled by buyer.**")
            : (interaction.message.content.includes('⏳ **En attente de validation par un vendeur.**')
              ? interaction.message.content.replace('⏳ **En attente de validation par un vendeur.**', "⚠️ **Special payment cancelled by buyer.**")
              : `${interaction.message.content}\n\n⚠️ **Special payment cancelled by buyer.**`),
          components: []
        });
        session.specialPrice = null;
        session.paymentType = null;
        if (session.specialProposal) session.specialProposal.status = 'cancelled';
        paymentSessions.set(interaction.channel.id, session);

        await interaction.channel.send({
          content: `<@${interaction.user.id}> cancelled their special payment. Choose another payment type.`
        });
      } finally {
        specialPaymentLocks.delete(interaction.channel.id);
      }
      return;
    }

    // Pour accept et refuse, seul un vendeur peut les traiter
    const member = interaction.member;
    const sellerRoleId = process.env.SELLER_ROLE_ID;
    const isSeller = sellerRoleId
      ? (member && member.roles && member.roles.cache.has(sellerRoleId))
      : (member && member.roles && member.roles.cache.some(r => (r.name || '').toLowerCase() === 'vendeur'));

    if (!isSeller) {
      return await safeRespond({ content: "❌ Only a seller can accept or refuse a special payment.", flags: MessageFlags.Ephemeral });
    }
    if (paymentSessions.get(interaction.channel.id)?.specialProposal) {
      return await safeRespond({ content: "❌ This special payment is no longer pending.", flags: MessageFlags.Ephemeral });
    }

    const accepted = interaction.customId === 'accept_special_payment';
    const decisionText = accepted
      ? '✅ **Special payment accepted by a seller.**'
      : '❌ **Special payment refused by a seller.**';

    await interaction.update({
      content: `${interaction.message.content}\n\n${decisionText}`,
      components: []
    });
    if (accepted) {
      const session = paymentSessions.get(interaction.channel.id);
      if (!session?.specialPrice) {
        return await safeRespond({ content: "❌ No special price is associated with this payment.", flags: MessageFlags.Ephemeral });
      }

      const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
      const specialPrice = session.specialPrice.trim();
      await sendSellerReceiptRequest(
        interaction.channel,
        identity,
        specialPrice,
        `• **Special payment:** ${specialPrice}`,
        specialPrice,
        '✅ Special payment accepted'
      );
    }
    return;
  }

  // validate payment resources
  if (
    (interaction.isButton() && interaction.customId === 'validate_payment_resources')
    || (interaction.isButton() && interaction.customId === 'send_to_vendor')
    || (interaction.isStringSelectMenu()
      && interaction.customId === 'select_payment_type'
      && interaction.values[0] === 'special')
  ) {
    // 🔒 Verrouiller le canal pour éviter les validations multiples
    const channelId = interaction.channel.id;
    if (paymentFormLocks.has(channelId)) {
      return await safeRespond({ 
        content: "⏳ A payment is already being processed. Please wait a moment...", 
        flags: MessageFlags.Ephemeral 
      });
    }
    paymentFormLocks.add(channelId);

    try {
      const session = paymentSessions.get(interaction.channel.id);
      if (!session) return await safeRespond({ content: "❌ No payment session found.", flags: MessageFlags.Ephemeral });

      if (session.ownerId && session.ownerId !== interaction.user.id) {
        return await safeRespond({ content: "❌ Only the ticket owner can confirm payment.", flags: MessageFlags.Ephemeral });
      }

      const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
      if (identity.regiment === 'Unknown' || identity.regiment === 'Inconnu') {
        return await safeRespond({
          content: "❌ **Error**: You must have a name/nickname containing your regiment in brackets (example: `[RegimentName]`) before confirming payment.",
          flags: MessageFlags.Ephemeral
        });
      }

      session.regiment = identity.regiment;
      session.payerUsername = identity.payerUsername;

      const resourceCounts = session.paymentResources || {
        composants: 0,
        rare_metal: 0
      };

      // Calculer le total GG des ressources
      const resourceGG = PAYMENT_RESOURCE_ORDER.reduce(
        (total, key) => total + (resourceCounts[key] || 0) * RATES[key],
        0
      );

      const resourceGGRounded = Math.round(resourceGG * 10) / 10;
      const providedSum = resourceGGRounded;
      const required = Number(session.total) || 0;
      const resourceDeficits = Object.entries(session.requiredResources || {})
        .filter(([key, quantity]) => (resourceCounts[key] || 0) < quantity)
        .map(([key, quantity]) => {
          const label = PAYMENT_RESOURCE_CONFIG[key]?.label || TICKET_LOG_RESOURCES.find(item => item.key === key)?.label || key;
          return `${formatNumber(quantity - (resourceCounts[key] || 0))} ${label}`;
        });
      const hasResourceRequirements = Object.keys(session.requiredResources || {}).length > 0;
      const diff = resourceDeficits.length > 0
        ? -1
        : hasResourceRequirements && required === 0 ? 0 : Math.round((providedSum - required) * 10) / 10;

      let annotation = '';
      const detail = `📊 Details — Resources provided: ${formatNumber(resourceGGRounded)} GG, Required: ${formatNumber(required)} GG, Diff: ${formatNumber(diff)} GG`;

      const EPS = 0.0001;
      if (resourceDeficits.length > 0) {
        annotation = `⚠️ Insufficient resources: ${resourceDeficits.join(', ')}`;
      } else if (Math.abs(diff) < EPS) {
        annotation = '✅ Exact payment';
      } else if (diff > EPS) {
        annotation = `✅ Overpayment of ${formatNumber(diff)} GG`;
      } else {
        annotation = `⚠️ Underpayment of ${formatNumber(Math.abs(diff))} GG`;
      }

      console.log(`[payments] ${detail}`);

      // Construire le récapitulatif
      const resourceLines = [...new Set([...PAYMENT_RESOURCE_ORDER, ...Object.keys(session.requiredResources || {})])]
        .filter(key => resourceCounts[key] > 0)
        .map(key => {
          const label = PAYMENT_RESOURCE_CONFIG[key]?.label || TICKET_LOG_RESOURCES.find(item => item.key === key)?.label || key;
          return `• **${label}:** ${formatNumber(resourceCounts[key])}`;
        });

      const paymentSummary = resourceLines.length > 0
        ? resourceLines.join('\n')
        : '• No resource provided';
      const requiredSummary = hasResourceRequirements
        ? formatRequiredResources(session.requiredResources)
        : `${formatNumber(required)} GG`;
      const providedTotalLine = hasResourceRequirements ? '' : `\n**Total provided:** ${formatNumber(providedSum)} GG`;

      session.paymentSummary = paymentSummary;
      session.annotation = annotation;
      session.providedSum = providedSum;

      paymentSessions.set(interaction.channel.id, session);

      if (diff < -EPS) {
        session.pendingPayment = {
          providedSum,
          required,
          paymentSummary,
          annotation
        };
        paymentSessions.set(interaction.channel.id, session);

        const approveLowerBtn = new ButtonBuilder()
          .setCustomId('validate_lower_price')
          .setLabel('✅ Accept amount')
          .setStyle(ButtonStyle.Success);

        const refuseLowerBtn = new ButtonBuilder()
          .setCustomId('refuse_lower_price')
        .setLabel('❌ Refuse amount')
        .setStyle(ButtonStyle.Danger);

      await safeRespond({
        content: `${annotation}\n\n**Payment summary:**\n${paymentSummary}\n\n**Required amount:** ${requiredSummary}\n\nThe seller must first accept or refuse this underpayment.`,
        flags: MessageFlags.Ephemeral
      });

      await interaction.channel.send({
        content: `⚠️ **Underpayment detected**\n**Buyer:** ${identity.payerUsername} (${identity.regiment})\n\n**Payment provided:**\n${paymentSummary}${providedTotalLine}\n**Required amount:** ${requiredSummary}\n\n👉 A seller must accept or refuse this amount before receipt confirmation.`,
        components: [new ActionRowBuilder().addComponents(approveLowerBtn, refuseLowerBtn)]
      });

      try {
        await interaction.message?.edit({ components: [] });
      } catch (err) {
        const code = err?.code || err?.rawError?.code;
        if (code !== 10008) {
          console.warn('[payments] failed to remove submitted payment controls', err);
        }
      }

      return;
    }

    await safeRespond({
      content: `${annotation}\n\n**Payment summary:**\n${paymentSummary}\n\n**Required amount:** ${requiredSummary}\n\nA seller will now confirm receipt.`,
      flags: MessageFlags.Ephemeral
    });

    await sendSellerReceiptRequest(
      interaction.channel,
      identity,
      required,
      paymentSummary,
      providedSum,
      annotation,
      {},
      session.requiredResources || {}
    );

    try {
      await interaction.message?.edit({ components: [] });
    } catch (err) {
      const code = err?.code || err?.rawError?.code;
      if (code !== 10008) {
        console.warn('[payments] failed to remove submitted payment controls', err);
      }
    }

    } finally {
      // 🔒 Libérer le verrouillage du paiement
      paymentFormLocks.delete(channelId);
      console.log(`[payments] ✅ Verrouillage libéré pour le canal ${channelId}`);
    }

    return;
  }


  // open calculator modal for available payment resources — owner-only
  if (interaction.isButton() && interaction.customId === 'calc_resources') {
    const topic = interaction.channel.topic || '';
    let ownerId = null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (ownerMatch) ownerId = ownerMatch[1];
    if (!ownerId) {
      const sess = paymentSessions.get(interaction.channel.id);
      if (sess && sess.ownerId) ownerId = sess.ownerId;
    }
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Only the ticket owner can calculate resources.", flags: MessageFlags.Ephemeral });
      return;
    }

    const modal = new ModalBuilder().setCustomId('calc_resources_modal').setTitle('Calculate resource GG');
    
    // Récupérer les ressources bloquées
    const blocked = getBlockedResources(interaction.guildId);

    // Ne créer que les champs non-bloqués
    const rows = [];

    for (const resourceKey of PAYMENT_RESOURCE_ORDER) {
      if (blocked.has(resourceKey)) continue;

      const input = new TextInputBuilder()
        .setCustomId(`${resourceKey}_calc`)
        .setLabel(PAYMENT_RESOURCE_CONFIG[resourceKey].label)
        .setStyle(TextInputStyle.Short)
        .setPlaceholder(PAYMENT_RESOURCE_CONFIG[resourceKey].placeholder)
        .setRequired(false);
      rows.push(new ActionRowBuilder().addComponents(input));
    }

    modal.addComponents(...rows);

    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.showModal(modal);
      }
    } catch (err) {
      if (err.code !== 40060 && err.code !== 10062) console.error(err);
    }
  }

  // handle resource calculator modal submission
  if (interaction.isModalSubmit() && interaction.customId === 'calc_resources_modal') {
    // allow calculation even if no session yet (useful to preview GG value)
    const session = paymentSessions.get(interaction.channel.id) || { ownerId: null, quantities: {}, total: 0 };

    // Récupérer les ressources bloquées pour éviter d'essayer de lire les champs disabled
    const blocked = getBlockedResources(interaction.guildId);

    // Helper pour lire un champ en toute sécurité (renvoie 0 si bloqué ou erreur)
    const safeGetField = (fieldId) => {
      if (blocked.has(fieldId.replace('_calc', ''))) return 0;
      try {
        return parseNumber(interaction.fields.getTextInputValue(fieldId));
      } catch (e) {
        return 0;
      }
    };

    const resourceCounts = Object.fromEntries(
      PAYMENT_RESOURCE_ORDER.map(resourceKey => [
        resourceKey,
        safeGetField(`${resourceKey}_calc`)
      ])
    );
    const resourceGG = PAYMENT_RESOURCE_ORDER.reduce(
      (total, resourceKey) => total + resourceCounts[resourceKey] * RATES[resourceKey],
      0
    );
    const resourceGGRounded = Math.round(resourceGG * 10) / 10;

    // store prefilled resources in session so payment modal can pick them up
    paymentSessions.set(interaction.channel.id, { ...session, prefilledResources: resourceCounts });

    const resourceSummary = PAYMENT_RESOURCE_ORDER
      .map(resourceKey => `• ${PAYMENT_RESOURCE_CONFIG[resourceKey].label}: **${formatNumber(resourceCounts[resourceKey])}**`)
      .join('\n');
    await safeRespond({ content: `📊 **Resource preview:**\n${resourceSummary}\n\n**Total resources:** **${formatNumber(resourceGGRounded)}** GG`, flags: MessageFlags.Ephemeral });

    return;
  }

};
