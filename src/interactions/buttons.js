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
  return `${formatNumber(ggAmount)} Composants`;
};
const buildPaymentTypeMenu = () => new StringSelectMenuBuilder()
  .setCustomId('select_payment_type')
  .setPlaceholder('Choisir le type de paiement')
  .addOptions(
    new StringSelectMenuOptionBuilder()
      .setLabel('Paiement normal')
      .setValue('normal')
      .setDescription('Payer la totalité en composants et ressources'),
    new StringSelectMenuOptionBuilder()
      .setLabel('Paiement spécial')
      .setValue('special')
      .setDescription('Proposer un autre paiement au responsable')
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
  let regiment = 'Inconnu';
  let payerUsername = 'Inconnu';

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
  composants: { label: 'Composants', placeholder: '1 composant' },
  rare_metal: { label: 'Rare metal', placeholder: '40 rare metal' },
  souffre: { label: 'Sulfur', placeholder: '1 sulfur' },
  Autre: { label: 'Autre', placeholder: 'ASK' }
};

const PAYMENT_RESOURCE_ORDER = ['composants', 'rare_metal', 'souffre', 'Autre'];
const TICKET_LOG_RESOURCES = [
  { key: 'composants', label: 'Composants' },
  { key: 'souffre', label: 'Souffre' },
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
    content: 'Voici le point de livraison pour vos ressources :',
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
      content: `${content}\n\n⚠️ Image introuvable: verifie DELIVERY_POINT_IMAGE_PATH dans .env.`,
      components
    };
  }

  if (!canAttach) {
    return {
      content: `${content}\n\n⚠️ Le bot n'a pas la permission Attach Files dans ce salon.`,
      components
    };
  }

  const fileName = path.basename(imagePath);
  const embed = new EmbedBuilder()
    .setTitle('Point de livraison')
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
  const extraLines = extraEntries.map(r => `• **${r.label} (ajout):** ${formatNumber(extras[r.key])}`);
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
    providedText = resourceLines.join('\n') || 'Aucune ressource fournie';
    annotation = missing.length > 0
      ? `⚠️ Ressources manquantes : ${missing.join(', ')}`
      : '✅ Paiement exact';
  } else if (typeof receipt.providedSum === 'number') {
    // Le total fourni démarre à 0 et n'augmente qu'avec les ajouts de ressources
    const total = extraTotal;
    providedText = typeof receipt.required === 'number'
      ? `${formatNumber(total)} / ${formatNumber(receipt.required)} GG`
      : `${formatNumber(total)} GG`;
    if (typeof receipt.required === 'number') {
      const diff = Math.round((total - receipt.required) * 10) / 10;
      if (Math.abs(diff) < 0.0001) annotation = '✅ Paiement exact';
      else if (diff > 0) annotation = `✅ Surpaiement de ${formatNumber(diff)} GG`;
      else annotation = `⚠️ Sous-paiement de ${formatNumber(Math.abs(diff))} GG`;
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
    content: `🔔 **Demande de confirmation de paiement**\n**Acheteur:** ${receipt.identity.payerUsername} (${receipt.identity.regiment})\n**Montant:** ${amountText}\n\n**Paiement à fournir:**\n${summary}\n\n**Total fourni:** ${providedText}\n${annotation}\n\n👉 Un vendeur doit confirmer la réception du paiement.`,
    summary,
    total: hasResourceRequirements ? null : (typeof receipt.providedSum === 'number' ? extraTotal : null),
    annotation
  };
};

const sendSellerReceiptRequest = async (channel, identity, required, paymentSummary, providedSum, annotation, paymentResources = {}, requiredResources = {}) => {
  const confirmBtn = new ButtonBuilder()
    .setCustomId('confirm_payment')
    .setLabel('✅ Confirmer réception')
    .setStyle(ButtonStyle.Success);

  const rejectBtn = new ButtonBuilder()
    .setCustomId('reject_payment')
    .setLabel('❌ Refuser')
    .setStyle(ButtonStyle.Danger);

  const addResourcesBtn = new ButtonBuilder()
    .setCustomId('add_ticket_resources')
    .setLabel('➕ Ajout ressources')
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
      .setLabel(resourceKey === 'composants' && warnInModal ? '⚠️ Paiement invalide — Composants' : config.label)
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
    .setLabel('📤 Envoyer au vendeur')
    .setStyle(ButtonStyle.Success);

  const resetResourceBtn = new ButtonBuilder()
    .setCustomId('reset_resources')
    .setLabel('🔄 Réinitialiser')
    .setStyle(ButtonStyle.Danger);

  const closeTicketBtn = new ButtonBuilder()
    .setCustomId('close_ticket')
    .setLabel('🗑️ Supprimer le ticket')
    .setStyle(ButtonStyle.Danger);

    const required = Number(session.total) || 0;
    const requiredText = formatRequiredResources(session.requiredResources) || formatPayableAmount(required);

    let blockedInfo = '';
    if (blocked.size > 0) {
      const blockedList = Array.from(blocked).map(r => `\`${r}\``).join(', ');
      blockedInfo = `\n🔒 **Ressources bloquées :** ${blockedList}`;
    }

    const resourcesSummary = availableResources.map(resourceKey => {
      const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
      const qty = session.paymentResources[resourceKey] || 0;
      const ggValue = qty * RATES[resourceKey];
      const valueText = RATES[resourceKey] > 0 ? ` (${formatNumber(ggValue)} GG)` : '';
      return `**${config.label}:** ${formatNumber(qty)}${valueText}`;
    }).join('\n');

    const paymentPayload = {
      content: `💰 **À payer (en une seule fois):** ${requiredText}\n\nChoisis **Paiement normal** pour fournir exactement ces ressources, ou **Paiement spécial** pour proposer une autre offre au responsable. Les paiements en plusieurs fois ne sont pas prévus.\n\n📦 **Ressources actuelles:**\n${resourcesSummary}${blockedInfo}\n\n💡 Clique sur "📤 Envoyer au vendeur" pour confirmer le paiement.`,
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
  return `résumé-${regiment !== 'Inconnu' ? `${regiment}-` : ''}${usernameWithoutRegiment}-${timestamp}`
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
    throw new Error(`Réponse API invalide : ${stripHtml(text).slice(0, 500) || '(vide)'}`, { cause: error });
  }
}

// Helper: Enregistre la transaction en base de données via l'API
async function saveTransactionToDatabase(itemsToLog, clientId, username, regiment, receiptName) {
  try {
    const apiUrl = process.env.API_URL;
    for (const [tank, qty] of Object.entries(itemsToLog)) {
      const type = ARTICLES_DB[tank]?.cat;
      if (!type) {
        throw new Error(`Catégorie introuvable pour ${tank}`);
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
        throw new Error(`Erreur serveur (${response.status}) pour ${tank} : ${stripHtml(text).slice(0, 500)}`);
      }

      let parsed;
      try {
        parsed = parseApiResponse(text);
      } catch (error) {
        throw new Error(`${error.message} (article ${tank})`, { cause: error });
      }
      const { result, phpOutput } = parsed;
      if (phpOutput) console.warn(`[database] ⚠️ L'API PHP a émis un avertissement pour ${tank} : ${phpOutput}`);
      if (!result.success) throw new Error(`Erreur API pour ${tank} : ${result.error || result.message || 'réponse sans succès'}`);
      console.log(`[database] ✅ Ajout confirmé pour ${tank} : ${result.message}`);
    }
    console.log(`[database] Transaction terminée`);
  } catch (err) {
    console.error('[database] Erreur lors de l’enregistrement de la transaction', err);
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
      .setLabel('Confirmer')
      .setStyle(ButtonStyle.Success);
    const returnButton = new ButtonBuilder()
      .setCustomId('cancel_checkout')
      .setLabel('Retour')
      .setStyle(ButtonStyle.Secondary);

    await safeRespond({
      content: `🧾 **Récapitulatif de ta commande**\n\n${await ticketManager.renderCart(interaction.channel.id)}\n\nConfirmer la création du ticket numéroté ?`,
      components: [new ActionRowBuilder().addComponents(confirmButton, returnButton)],
      flags: MessageFlags.Ephemeral
    });
  };
  const showPartQuantityModal = async (articleId, cart) => {
    if (wouldExceedArticleLimit(cart, articleId)) {
      await safeRespond({
        content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const articleIndex = PART_ARTICLE_IDS.indexOf(articleId);
    if (articleIndex < 0) throw new Error(`Article de type part absent du catalogue de pièces : ${articleId}`);
    const currentQuantity = cart.find(item => item.article === articleId)?.quantity || 0;
    const modal = new ModalBuilder()
      .setCustomId(`${PART_SELECTION_MODAL_PREFIX}${articleIndex}`)
      .setTitle(`Quantité de ${articleId}`);
    const quantityInput = new TextInputBuilder()
      .setCustomId(getPartQuantityInputId(articleId))
      .setLabel(`Quantité de ${articleId}`)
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
        await interaction.editReply({ content: `✅ Ton ticket a été créé : ${result.channel}` });
      } else if (result.existingChannel) {
        await interaction.editReply({ content: `❌ Tu as déjà un ticket ouvert : ${result.existingChannel}` });
      } else if (result.inProgress) {
        await interaction.editReply({ content: "🚧 Un ticket est déjà en cours de création." });
      } else if (result.noCategories) {
        await interaction.editReply({ content: "❌ Aucun article disponible dans cette catégorie." });
      } else if (result.error) {
        console.error(`[open_ticket] Erreur signalée : ${result.error}`);
        await interaction.editReply({ content: `❌ Erreur : ${result.error}` });
      } else {
        await interaction.editReply({ content: "❌ Erreur lors de la création du ticket." });
      }
    } catch (err) {
      console.error(err);
      await interaction.editReply({ content: "❌ Une erreur interne est survenue." });
    }
    return;
  }

  // Parking board interactions
  if (interaction.isButton() && interaction.customId.startsWith('parking_')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ Ce bouton est reserve au salon parking.", flags: MessageFlags.Ephemeral });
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
        .setTitle(`Reservation ${vehicle}`);

      const regimentInput = new TextInputBuilder()
        .setCustomId('parking_regiment')
        .setLabel('Regiment (optionnel)')
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder('Ex: 82DK')
        .setValue(initialRegiment.slice(0, 30));

      modal.addComponents(new ActionRowBuilder().addComponents(regimentInput));

      try {
        await interaction.showModal(modal);
      } catch (e) {
        await safeRespond({ content: '❌ Impossible d\'ouvrir le formulaire pour le moment.', flags: MessageFlags.Ephemeral });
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
      feedback = '🔄 Tableau parking actualise.';
    }

    if (id === 'parking_refresh_timer') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ Tu n\'as pas de tank actif a refresh.';
      } else if (mineSlots.length === 1) {
        const state = await parkingBoard.readState();
        const pos = (state.slots || []).findIndex((slot) => slot.slotId === mineSlots[0].slotId);
        const placeTxt = pos >= 0 ? ` (place ${pos + 1})` : '';
        const result = await parkingBoard.refreshTimer(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        feedback = result.ok
          ? `⏱️ Timer refresh (48h) pour ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}]${placeTxt}.`
          : '❌ Impossible de refresh ce tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `place ${pos + 1}` : 'place ?';
          return {
          label: `${slot.vehicle} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
          value: slot.slotId,
          description: `Tank ${idx + 1} - ${placeTxt} - timer 48h`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_refresh')
          .setPlaceholder('Choisis le tank a refresh')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choisis le tank dont tu veux refresh le timer (48h).',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_leave') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ Tu n\'as pas de tank a retirer.';
      } else if (mineSlots.length === 1) {
        const state = await parkingBoard.readState();
        const pos = (state.slots || []).findIndex((slot) => slot.slotId === mineSlots[0].slotId);
        const placeTxt = pos >= 0 ? ` (place ${pos + 1})` : '';
        const result = await parkingBoard.removeSlot(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        feedback = result.ok
          ? `✅ Tank retire: ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}]${placeTxt}.`
          : '❌ Impossible de retirer ce tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `place ${pos + 1}` : 'place ?';
          return {
          label: `${slot.vehicle} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
          value: slot.slotId,
          description: `Tank ${idx + 1} - ${placeTxt}`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_leave')
          .setPlaceholder('Choisis le tank a retirer')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choisis le tank a retirer.',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_mark_inuse') {
      const mineSlots = await parkingBoard.listUserSlots(interaction.user.id);
      if (!mineSlots.length) {
        feedback = 'ℹ️ Tu n\'as pas de tank a marquer.';
      } else if (mineSlots.length === 1) {
        const result = await parkingBoard.markSlotInUse(interaction.user.id, mineSlots[0].slotId);
        await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
        const status = mineSlots[0].inUse ? 'Demarqué de' : 'Marqué';
        feedback = result.ok
          ? `🚀 Tank ${status}: ${mineSlots[0].vehicle} [${mineSlots[0].slotId.slice(-4)}].`
          : '❌ Impossible de marquer ce tank.';
      } else {
        const state = await parkingBoard.readState();
        const options = mineSlots.slice(0, 25).map((slot, idx) => {
          const pos = (state.slots || []).findIndex((s) => s.slotId === slot.slotId);
          const placeTxt = pos >= 0 ? `place ${pos + 1}` : 'place ?';
          const statusTxt = slot.inUse ? ' (EN UTIL)' : '';
          return {
            label: `${slot.vehicle}${statusTxt} [${slot.slotId.slice(-4)}] - ${placeTxt}`,
            value: slot.slotId,
            description: `Tank ${idx + 1} - ${placeTxt}`
          };
        });

        const menu = new StringSelectMenuBuilder()
          .setCustomId('parking_select_mark_inuse')
          .setPlaceholder('Choisis le tank a marquer')
          .addOptions(options);

        await interaction.editReply({
          content: 'Choisis le tank a marquer/demarquer en utilisation.',
          components: [new ActionRowBuilder().addComponents(menu)]
        });
        return;
      }
    }

    if (id === 'parking_clear_all') {
      const result = await parkingBoard.clearAllSlots();
      await parkingBoard.renderBoard(interaction.channel, interaction.message?.id);
      feedback = result.ok
        ? '🗑️ Parking vide. Tous les tanks ont ete supprimés.'
        : '❌ Impossible de vider le parking.';
    }

    if (!feedback) feedback = '❌ Action parking inconnue.';
    try {
      await interaction.editReply({ content: feedback });
    } catch (e) {
      await safeRespond({ content: feedback, flags: MessageFlags.Ephemeral });
    }
    return;
  }

  if (interaction.isStringSelectMenu() && (interaction.customId === 'parking_select_refresh' || interaction.customId === 'parking_select_leave' || interaction.customId === 'parking_select_mark_inuse')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ Ce menu est reserve au salon parking.", flags: MessageFlags.Ephemeral });
      return;
    }

    const slotId = interaction.values && interaction.values.length ? interaction.values[0] : null;
    if (!slotId) {
      await safeRespond({ content: '❌ Tank invalide.', flags: MessageFlags.Ephemeral });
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
          ? `⏱️ Timer refresh (48h) pour le tank [${slotId.slice(-4)}].`
          : '❌ Tank introuvable ou deja expire.',
        components: []
      });
      return;
    }

    if (interaction.customId === 'parking_select_mark_inuse') {
      const result = await parkingBoard.markSlotInUse(interaction.user.id, slotId);
      await parkingBoard.renderBoard(interaction.channel);
      const userSlots = await parkingBoard.listUserSlots(interaction.user.id);
      const marked = userSlots.find(s => s.slotId === slotId);
      const status = marked && marked.inUse ? 'marqué' : 'demarqué';
      await interaction.editReply({
        content: result.ok
          ? `🚀 Tank ${status} en utilisation [${slotId.slice(-4)}].`
          : '❌ Tank introuvable ou deja expire.',
        components: []
      });
      return;
    }

    const result = await parkingBoard.removeSlot(interaction.user.id, slotId);
    await parkingBoard.renderBoard(interaction.channel);
    await interaction.editReply({
      content: result.ok
        ? `✅ Tank retire [${slotId.slice(-4)}].`
        : '❌ Tank introuvable ou deja retire.',
      components: []
    });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('parking_join_modal_')) {
    if (!interaction.channel || interaction.channel.id !== parkingBoard.PARKING_CHANNEL_ID) {
      await safeRespond({ content: "❌ Ce formulaire est reserve au salon parking.", flags: MessageFlags.Ephemeral });
      return;
    }

    const suffix = interaction.customId.replace('parking_join_modal_', '').toUpperCase();
    const vehicle = (suffix === 'BT' || suffix === 'FBT' || suffix === 'SPG') ? suffix : null;
    if (!vehicle) {
      await safeRespond({ content: '❌ Vehicule invalide.', flags: MessageFlags.Ephemeral });
      return;
    }

    const regiment = (interaction.fields.getTextInputValue('parking_regiment') || '').trim();
    const result = await parkingBoard.upsertSlot(interaction.user.id, vehicle, regiment);
    await parkingBoard.renderBoard(interaction.channel);

    if (!result.ok && result.reason === 'full') {
      await safeRespond({ content: '🚫 Parking complet (15/15).', flags: MessageFlags.Ephemeral });
      return;
    }

    if (result.ok && result.status === 'added') {
      await safeRespond({ content: `✅ Tank ajoute: ${vehicle} (timer 48h).`, flags: MessageFlags.Ephemeral });
      return;
    }

    await safeRespond({ content: '❌ Impossible de reserver la place pour le moment.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith(PART_SELECTION_MODAL_PREFIX)) {
    const topic = interaction.channel.topic || '';
    let ownerId = topic.match(/owner:\s*(\d+)/)?.[1] || null;
    if (!ownerId) ownerId = paymentSessions.get(interaction.channel.id)?.ownerId || null;
    if (!ownerId || ownerId !== interaction.user.id) {
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut modifier le panier.", flags: MessageFlags.Ephemeral });
      return;
    }

    const articleIndexText = interaction.customId.slice(PART_SELECTION_MODAL_PREFIX.length);
    const articleId = /^\d+$/.test(articleIndexText) ? PART_ARTICLE_IDS[Number(articleIndexText)] : null;
    if (!articleId || ARTICLES_DB[articleId]?.type !== 'part') {
      await safeRespond({ content: "❌ Le formulaire de quantité n'est pas valide. Sélectionne à nouveau l'article.", flags: MessageFlags.Ephemeral });
      return;
    }

    const rawQuantity = interaction.fields.getTextInputValue(getPartQuantityInputId(articleId)).trim();
    if (!/^\d+$/.test(rawQuantity) || !Number.isSafeInteger(Number(rawQuantity))) {
      await safeRespond({ content: "❌ Saisis une quantité entière positive ou nulle.", flags: MessageFlags.Ephemeral });
      return;
    }
    const quantity = Number(rawQuantity);

    const cart = await cartManager.getCart(interaction.channel.id);
    const proposedCart = cart.filter(item => item.article !== articleId);
    if (quantity > 0) proposedCart.push({ article: articleId, quantity });
    if (getCartArticleCount(proposedCart) > MAX_VEHICLES_PER_ORDER()) {
      await safeRespond({
        content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await cartManager.setItemQuantity(interaction.channel.id, articleId, quantity);
    const cartContent = `🧾 **Selection des articles**\n\n${await ticketManager.renderCart(interaction.channel.id)}`;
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
      console.error('[cart] Impossible de mettre à jour le panier après la saisie de quantité :', error);
      await safeRespond({
        content: `✅ Quantité enregistrée pour ${articleId}, mais le récapitulatif du panier n'a pas pu être actualisé.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await safeRespond({
      content: `✅ Quantité de **${articleId}** mise à jour : ${quantity}.`,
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut valider le panier.", flags: MessageFlags.Ephemeral });
      return;
    }

    // Fetch cart to verify it's not empty before validating
    const cart = await cartManager.getCart(interaction.channel.id);
    if (!cart || cart.length === 0) {
      await safeRespond({ content: "❌ Ton panier est vide. Ajoute des véhicules avant de valider.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (getCartArticleCount(cart) > MAX_VEHICLES_PER_ORDER()) {
      await safeRespond({
        content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total. Réduis les quantités avant de valider.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (interaction.customId === 'checkout') {
      const unpricedArticles = getUnpricedArticleLabels(cart);
      if (unpricedArticles.length) {
        await safeRespond({
          content: `❌ Prix à définir pour : ${unpricedArticles.join(', ')}. Le paiement ne peut pas être confirmé tant que les prix unitaires ne sont pas configurés.`,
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
        content: `❌ Prix à définir pour : ${unpricedArticles.join(', ')}. Le paiement ne peut pas être confirmé tant que les prix unitaires ne sont pas configurés.`,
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
      await safeRespond({ content: "❌ Impossible d'attribuer un numéro unique à ce ticket. Réessaie plus tard.", flags: MessageFlags.Ephemeral });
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

    // 4. CRÉER ET ACCORDER LE RÔLE TEMPORAIRE AU TICKET
    try {
      await new Promise(resolve => setTimeout(resolve, 300)); // Petit délai pour que Discord synchronise
      
      // Appliquer les permissions de base (propriétaire, bot, vendeur, everyone)
      await interaction.channel.edit({ permissionOverwrites: overwrites });
      console.log(`[ticket-access] ✅ Permissions de base appliquées après déplacement`);
      
      // Créer et accorder le rôle temporaire (cela résout le problème des permissions qui s'étreignent)
      await new Promise(resolve => setTimeout(resolve, 200));
      const tempRole = await createTemporaryRole(interaction.guild, interaction.channel.id);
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
      `Le ticket n°${ticketNumber} est prêt : le client attend les instructions de paiement.`
    );

    // Keep the cart and payment action together in one message after numbering.
    const openPaymentBtn = new ButtonBuilder()
      .setCustomId('open_payment_modal')
      .setLabel("Finaliser l'achat 💳")
      .setStyle(ButtonStyle.Primary);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Supprimer le ticket')
      .setStyle(ButtonStyle.Danger);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn, closeTicketBtn);

    const ticketHeader = ticketNumber ? `🎫 **Ticket n°${ticketNumber}**\n\n` : '';
    const chId = interaction.channel.id;
    if (paymentFormLocks.has(chId)) {
      await safeRespond({ content: "🚧 Un formulaire de paiement est en cours d'envoi. Attends une seconde.", flags: MessageFlags.Ephemeral });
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
      const content = `${ticketHeader}${await ticketManager.renderCart(chId)}\n\n✅ Panier validé — clique sur le bouton ci-dessous pour renseigner le paiement.`;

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
      content: '↩️ Retour au panier. Tu peux encore modifier ta commande.',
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut choisir la catégorie.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (err) {
      // continue even if deferUpdate fails
    }

    const isTanks = interaction.customId === 'menu_tanks';
    const articles = isTanks ? ticketManager.getTankArticles() : ticketManager.getPlaneArticles();

    const header = isTanks ? '🛡️ **Tanks**' : '✈️ **Avions**';

    await interaction.channel.send({
      content: `${header}\n\n${await ticketManager.renderCart(interaction.channel.id)}`,
      components: [...ticketManager.buildActionRows(articles)]
    });

    return;
  }

  if (interaction.isButton() && interaction.customId === 'add_ticket_resources') {
    if (!hasSellerRole(interaction.member)) {
      await safeRespond({ content: "❌ Seul un vendeur peut ajouter des ressources au bilan du ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session) {
      await safeRespond({ content: "❌ Aucune session de paiement trouvée pour ce ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resourceMenu = new StringSelectMenuBuilder()
      .setCustomId('select_add_ticket_resource')
      .setPlaceholder('Choisir la ressource à ajouter')
      .addOptions(TICKET_LOG_RESOURCES.map(resource => ({
        label: resource.label,
        value: resource.key
      })));

    await safeRespond({
      content: "Choisis la ressource à ajouter au total fourni du ticket.",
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
      await safeRespond({ content: "❌ Aucune session de paiement trouvée pour ce ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resource = TICKET_LOG_RESOURCES.find(item => item.key === interaction.values[0]);
    if (!resource) {
      await safeRespond({ content: "❌ Ressource invalide.", flags: MessageFlags.Ephemeral });
      return;
    }

    const modal = new ModalBuilder()
      .setCustomId(`add_ticket_resource_modal_${resource.key}`)
      .setTitle(`Ajouter ${resource.label}`);
    const quantityInput = new TextInputBuilder()
      .setCustomId('quantity')
      .setLabel(`Quantité supplémentaire de ${resource.label}`)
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
      await safeRespond({ content: "❌ Seul un vendeur peut ajouter des ressources au bilan du ticket.", flags: MessageFlags.Ephemeral });
      return;
    }

    const resourceKey = interaction.customId.slice('add_ticket_resource_modal_'.length);
    const resource = TICKET_LOG_RESOURCES.find(item => item.key === resourceKey);
    const session = paymentSessions.get(interaction.channel.id);
    if (!resource || !session) {
      await safeRespond({ content: "❌ Ressource ou session de ticket introuvable.", flags: MessageFlags.Ephemeral });
      return;
    }

    const rawQuantity = interaction.fields.getTextInputValue('quantity').trim();
    const normalizedQuantity = rawQuantity.replace(/[\u00A0\s,]/g, '');
    const quantity = /^\d+$/.test(normalizedQuantity) ? Number(normalizedQuantity) : NaN;
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      await safeRespond({ content: "❌ Saisis une quantité entière positive.", flags: MessageFlags.Ephemeral });
      return;
    }

    const additionalResources = { ...(session.additionalResources || {}) };
    const newTotal = (Number(additionalResources[resourceKey]) || 0) + quantity;
    if (!Number.isSafeInteger(newTotal)) {
      await safeRespond({ content: "❌ La quantité totale dépasse la limite autorisée.", flags: MessageFlags.Ephemeral });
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
      content: `✅ +${formatNumber(quantity)} **${resource.label}** — total fourni : ${ratioText}`,
      flags: MessageFlags.Ephemeral
    });
    await interaction.channel.send({
      content: `➕ <@${interaction.user.id}> a ajouté **${formatNumber(quantity)} ${resource.label}** — total fourni : ${ratioText}`
    });
    return;
  }

  // Payer — action réservée au rôle vendeur (SELLER_ROLE_ID env var or role named 'vendeur')
  if (interaction.isButton() && interaction.customId === 'confirm_payment') {
    // Verrouiller le paiement pour éviter les validations multiples
    if (!lockPayment(interaction.channel.id)) {
      await safeRespond({
        content: "⏳ Un paiement est déjà en cours pour ce ticket. Veuillez attendre quelques secondes.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    let paymentRecorded = false;
    try {
      if (!hasSellerRole(interaction.member)) {
        await safeRespond({ content: "❌ Seul le rôle vendeur peut valider le paiement.", flags: MessageFlags.Ephemeral });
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
        await safeRespond({ content: "❌ Cette demande de paiement n'est plus active. Vérifiez le ticket avant de recommencer.", flags: MessageFlags.Ephemeral });
        return;
      }
      const topic = interaction.channel.topic || '';
      // robust owner extraction (regex) and session fallback
      let ownerId = session?.ownerId || null;
      const ownerMatch = topic.match(/owner:\s*(\d+)/);
      if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
      // sanitize owner (ensure only digits)
      if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
      const ownerMention = ownerId ? `<@${ownerId}>` : 'le client';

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
        ? `\n🏷️ **Commande:** ${orderLabels.join(', ')}`
        : '';
      
      if (Object.keys(itemsToLog).length === 0) {
        console.warn("[payments] ⚠️ Attention : Session vide ou expirée. Aucune quantité à enregistrer.");
      }

      // 1. Récupération du régiment/username validés à la soumission client (fallback: fetch direct)
      let regiment = session?.regiment || 'Inconnu';
      let payerUsername = session?.payerUsername || 'Inconnu';
      if (regiment === 'Inconnu' || payerUsername === 'Inconnu') {
        const identity = await getOwnerIdentity(interaction.guild, ownerId);
        regiment = identity.regiment;
        payerUsername = identity.payerUsername;
      }

      // Validation : vérifier que le client a un régiment (crochets avec caractères)
      if (regiment === 'Inconnu') {
        await safeRespond({ 
          content: "❌ **Erreur** : Le client doit avoir un nom/pseudo contenant son régiment entre crochets (exemple : `[NomRegiment]`). Impossible de valider le paiement.", 
          flags: MessageFlags.Ephemeral 
        });
        return;
      }

      const claimed = await claimPayment(interaction.guild.id, interaction.channel.id);
      if (!claimed) {
        await safeRespond({
          content: "❌ Ce paiement a déjà été validé ou son traitement doit être vérifié par un administrateur.",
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
      const ticketPart = ticketNum ? ` (Ticket n°${ticketNum})` : '';

      // Persister les stats de tickets payés pour la commande de bilan war eco
      try {
        const requiredSum = Number(session?.total) || 0;
        const parsedProvidedSum = Number(session?.providedSum);
        const providedSum = Number.isFinite(parsedProvidedSum) ? parsedProvidedSum : requiredSum;
        const paidResources = { ...(session?.paymentResources || {}) };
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

      const validatedText = baseContent + `${orderLabelLine}\n\n✅ Paiement de ${ownerMention}${ticketPart} validé par <@${interaction.user.id}> (vendeur).`;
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
          achatsResume = '• Aucun article';
        }

        // Récupérer le paiement fourni
        const paiementFourni = session?.paymentSummary || 'Non renseigné';
        const parsedSummaryProvided = Number(session?.providedSum);
        const montantTotal = Number.isFinite(parsedSummaryProvided)
          ? `${formatNumber(parsedSummaryProvided)} GG`
          : (session?.total ? `${formatNumber(session.total)} GG` : 'Non renseigné');

        // Envoyer le message récapitulatif dans le ticket, qui devient le récépissé
        const summaryMessage = `📋 **Résumé de transaction**\n\n` +
          `👤 **Client:** ${payerUsername} [${regiment}]\n` +
          `🎫 **Ticket:** ${ticketNum || 'N/A'}${orderLabels.length ? `\n🏷️ **Commande:** ${orderLabels.join(', ')}` : ''}\n\n` +
          `🛒 **Achat réalisé:**\n${achatsResume}\n\n` +
          `💰 **Paiement fourni:**\n${paiementFourni}\n` +
          `**Total:** ${montantTotal}\n\n` +
          `✅ Validé par <@${interaction.user.id}>`;

        const closeSummaryBtn = new ButtonBuilder()
          .setCustomId('close_ticket')
          .setLabel('🗑️ Supprimer le ticket')
          .setStyle(ButtonStyle.Danger);
        const completeOrderBtn = new ButtonBuilder()
          .setCustomId('complete_order')
          .setLabel('📦 Commande produite et réceptionnée')
          .setStyle(ButtonStyle.Success);
        await interaction.channel.send({
          content: `${summaryMessage}\n\nLe vendeur peut terminer la commande une fois les articles produits et réceptionnés par le client.`,
          components: [new ActionRowBuilder().addComponents(completeOrderBtn, closeSummaryBtn)],
          allowedMentions: { parse: [] }
        });
      } catch (err) {
        console.error('[payments] ❌ Erreur lors de l\'envoi du résumé de transaction:', err);
        // On continue malgré l'erreur pour ne pas bloquer le paiement
      }

      // Ajouter un bouton pour fermer le ticket
      const closeTicketBtn = new ButtonBuilder()
        .setCustomId('close_ticket')
        .setLabel('🔒 Fermer le ticket')
        .setStyle(ButtonStyle.Danger);

      const closeTicketRow = new ActionRowBuilder().addComponents(closeTicketBtn);

      await interaction.channel.send({
        content: `✅ Paiement validé par <@${interaction.user.id}>${ticketPart ? ` — ${ticketPart}` : ''} — merci !\n\n📩 Vous allez prochainement être contacté par MP pour le suivi de votre commande. Si ce n'est pas le cas, vérifiez vos paramètres de confidentialité Discord.`,
        components: [closeTicketRow],
      });

      // Le ticket devient le récépissé : il est renommé et déplacé dans la catégorie des résumés
      try {
        await moveToCategory(interaction.guild, ORDER_SUMMARY_CATEGORY_ID, (parentId) => interaction.channel.edit({
          name: summaryChannelName,
          parent: parentId,
          lockPermissions: false,
          reason: `Paiement validé par ${interaction.user.id}`
        }));
      } catch (err) {
        console.error('[payments] ❌ Impossible de déplacer le ticket dans la catégorie des résumés:', err);
        await interaction.channel.send({
          content: "⚠️ Paiement validé, mais le ticket n'a pas pu être déplacé dans la catégorie des résumés. Vérifiez que le bot peut gérer les salons, puis déplacez-le manuellement."
        }).catch(() => {});
      }

      await completePayment(interaction.guild.id, interaction.channel.id);

      // clear session if present
      if (session) paymentSessions.delete(interaction.channel.id);
    } catch (err) {
      console.error('[payments] error confirming payment', err);
      return await safeRespond({
        content: paymentRecorded
          ? "❌ Erreur lors de la validation du paiement. Un administrateur doit vérifier la transaction avant toute nouvelle tentative."
          : `❌ Erreur avant l'enregistrement du paiement (${err.message}). Aucune transaction n'a été créée : vous pouvez réessayer.`,
        flags: MessageFlags.Ephemeral
      });
    } finally {
      unlockPayment(interaction.channel.id);
    }

    return;
  }

  if (interaction.isButton() && interaction.customId === 'complete_order') {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Seul un vendeur peut terminer la commande.", flags: MessageFlags.Ephemeral });
    }
    const channel = interaction.channel;
    if (completedOrderLocks.has(channel.id)) {
      return await safeRespond({ content: "⏳ Le déplacement de cette commande est déjà en cours.", flags: MessageFlags.Ephemeral });
    }
    completedOrderLocks.add(channel.id);
    try {
      if (await isInCategoryFamily(interaction.guild, channel, COMPLETED_ORDER_CATEGORY_ID)) {
        return await safeRespond({ content: "ℹ️ Cette commande se trouve déjà dans la catégorie des commandes terminées.", flags: MessageFlags.Ephemeral });
      }
      if (!await isInCategoryFamily(interaction.guild, channel, ORDER_SUMMARY_CATEGORY_ID)) {
        return await safeRespond({ content: "❌ Ce bouton ne peut être utilisé que dans un ticket de résumé en attente.", flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await moveToCategory(interaction.guild, COMPLETED_ORDER_CATEGORY_ID, (parentId) => channel.setParent(parentId, {
        lockPermissions: false,
        reason: `Commande produite et réceptionnée, confirmée par ${interaction.user.id}`
      }));
      try {
        const closeSummaryBtn = new ButtonBuilder()
          .setCustomId('close_ticket')
          .setLabel('🗑️ Supprimer le ticket')
          .setStyle(ButtonStyle.Danger);
        await interaction.message.edit({
          content: `${interaction.message.content}\n\n✅ Commande produite et réceptionnée, confirmée par <@${interaction.user.id}>.`,
          components: [new ActionRowBuilder().addComponents(closeSummaryBtn)],
          allowedMentions: { parse: [] }
        });
      } catch (error) {
        console.error('[orders] Commande déplacée, mais impossible de mettre à jour le résumé :', error);
        await interaction.editReply({ content: "⚠️ Commande déplacée, mais le message de résumé n'a pas pu être mis à jour." });
        return;
      }
      await interaction.editReply({ content: "✅ Commande déplacée dans la catégorie des commandes terminées." });
    } catch (error) {
      console.error('[orders] Impossible de déplacer la commande terminée :', error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: "❌ Impossible de déplacer la commande. Vérifiez la catégorie et les permissions du bot." });
      } else {
        await safeRespond({ content: "❌ Impossible de déplacer la commande. Vérifiez la catégorie et les permissions du bot.", flags: MessageFlags.Ephemeral });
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
      await interaction.editReply({ content: "❌ Seul le créateur du ticket ou un vendeur peut le fermer." });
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
        await interaction.editReply({ content: "❌ Erreur lors de la fermeture du ticket." });
      } catch (replyError) {
        console.error('[tickets] Impossible de signaler l’échec de fermeture du ticket:', replyError);
      }
      return;
    }

    try {
      await interaction.editReply({ content: "🔒 Ticket fermé et supprimé." });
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
      await safeRespond({ content: "❌ Seul le rôle vendeur peut valider le prix.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ Aucune session de paiement en attente trouvée.", flags: MessageFlags.Ephemeral });
      return;
    }

    const { providedSum, required, paymentSummary, annotation } = session.pendingPayment;

    // Récupérer les infos du propriétaire
    const topic = interaction.channel.topic || '';
    let ownerId = session?.ownerId || null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
    if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
    const ownerMention = ownerId ? `<@${ownerId}>` : 'le client';

    // Récupération du régiment/username
    let regiment = session?.regiment || 'Inconnu';
    let payerUsername = session?.payerUsername || 'Inconnu';
    if (regiment === 'Inconnu' || payerUsername === 'Inconnu') {
      const identity = await getOwnerIdentity(interaction.guild, ownerId);
      regiment = identity.regiment;
      payerUsername = identity.payerUsername;
    }

    if (regiment === 'Inconnu') {
      await safeRespond({
        content: "❌ **Erreur** : Le client doit avoir un nom/pseudo contenant son régiment entre crochets (exemple : `[NomRegiment]`). Impossible de valider le paiement.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const ticketNum = session?.ticketNumber || (topic.includes('ticket:') ? (topic.match(/ticket:(\d+)/) || [])[1] : null);
    const ticketPart = ticketNum ? ` (Ticket n°${ticketNum})` : '';

    // Mettre à jour le message avec la confirmation d'acceptation du prix
    const validatedText = `${interaction.message.content}\n\n✅ **Prix inférieur accepté par <@${interaction.user.id}>** (vendeur)${ticketPart ? ` — ${ticketPart}` : ''}.`;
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
      content: `✅ Le vendeur <@${interaction.user.id}> a accepté le montant proposé. La confirmation de réception peut maintenant être effectuée.`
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
      await safeRespond({ content: "❌ Seul le rôle vendeur peut refuser le prix.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ Aucune session de paiement en attente trouvée.", flags: MessageFlags.Ephemeral });
      return;
    }

    const { required } = session.pendingPayment;

    const topic = interaction.channel.topic || '';
    let ownerId = session?.ownerId || null;
    const ownerMatch = topic.match(/owner:\s*(\d+)/);
    if (!ownerId && ownerMatch) ownerId = ownerMatch[1];
    if (ownerId) ownerId = (ownerId + '').trim().match(/^(\d+)/)?.[1] || ownerId;
    const ownerMention = ownerId ? `<@${ownerId}>` : 'le client';

    const refusedText = `${interaction.message.content}\n\n❌ **Prix refusé par <@${interaction.user.id}>** (vendeur) — ${ownerMention}, veuillez proposer un montant suffisant (**${formatNumber(required)}** GG coins requis).`;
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
      .setLabel('Proposer un nouveau paiement')
      .setStyle(ButtonStyle.Primary);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn);

    await interaction.channel.send({
      content: `${ownerMention} Le vendeur a refusé votre proposition. Veuillez remplir un nouveau formulaire de paiement avec le montant requis.`,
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut annuler le paiement.", flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      await interaction.deferUpdate();
    } catch (e) {
      console.warn("[payments] deferUpdate a échoué, on continue quand même...", e.message);
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session || !session.pendingPayment) {
      await safeRespond({ content: "❌ Aucune session de paiement en attente trouvée.", flags: MessageFlags.Ephemeral });
      return;
    }

    // Mettre à jour le message avec l'annulation
    const cancelledText = `${interaction.message.content}\n\n🔙 **Paiement annulé par <@${ownerId}>** (client).`;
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
      .setLabel('Remplir le formulaire de paiement')
      .setStyle(ButtonStyle.Primary);

    const openPaymentRow = new ActionRowBuilder().addComponents(openPaymentBtn);

    await interaction.channel.send({
      content: `<@${ownerId}> Vous avez annulé le paiement. Vous pouvez remplir un nouveau formulaire quand vous êtes prêt.`,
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
      await safeRespond({ content: "❌ Seul le rôle vendeur peut refuser la réception du paiement.", flags: MessageFlags.Ephemeral });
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
    const ownerMention = ownerId ? `<@${ownerId}>` : 'le client';

    const refusedText = `${interaction.message.content}\n\n❌ **Réception refusée par <@${interaction.user.id}>** (vendeur). ${ownerMention}, merci de proposer un nouveau paiement.`;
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
      .setLabel('Proposer un nouveau paiement')
      .setStyle(ButtonStyle.Primary);

    await interaction.channel.send({
      content: `${ownerMention} Le vendeur a refusé la réception du paiement. Merci de remplir un nouveau formulaire.`,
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut modifier le panier.", flags: MessageFlags.Ephemeral });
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
          content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total.`,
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut modifier le panier.", flags: MessageFlags.Ephemeral });
      return;
    }

    const article = interaction.values && interaction.values.length ? interaction.values[0] : null;
    if (!article) {
      await safeRespond({ content: "❌ Sélection invalide.", flags: MessageFlags.Ephemeral });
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
          content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total.`,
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
          content: `🧾 **Selection des articles**\n\n${await ticketManager.renderCart(interaction.channel.id)}`
        });
      }
    } catch (err) {
      // Si le message n'existe plus ou ne peut pas être modifié, envoyer un nouveau
      if (err.code === 10008 || err.code === 50005) {
        try {
          const cartContent = await ticketManager.renderCart(interaction.channel.id);
          await interaction.channel.send({ content: `🧾 **Selection des articles**\n\n${cartContent}` });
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut remplir le formulaire de paiement.", flags: MessageFlags.Ephemeral });
      return;
    }

    // fetch current cart
    const cart = await cartManager.getCart(interaction.channel.id);
    if (!cart.length) return await safeRespond({ content: `<@${ownerId}>❌ Ton panier est vide.`, flags: MessageFlags.Ephemeral });
    if (getCartArticleCount(cart) > MAX_VEHICLES_PER_ORDER()) {
      return await safeRespond({
        content: `❌ Une commande est limitée à ${MAX_VEHICLES_PER_ORDER()} articles au total. Réduis les quantités avant de continuer.`,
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
      return await safeRespond({ content: "❌ Aucun article valide n'a été trouvé dans le panier.", flags: MessageFlags.Ephemeral });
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
      ? `Total calculé: **${formatNumber(total)}** GG coins`
      : 'Prix calculé en ressources';
    await safeRespond({ content: `✅ Quantités enregistrées. ${savedTotalText}. Cliquez sur 'Procéder au paiement' pour fournir les détails de paiement.`, flags: MessageFlags.Ephemeral });

    const proceedBtn = new ButtonBuilder()
      .setCustomId('open_payment_details')
      .setLabel('Procéder au paiement')
      .setStyle(ButtonStyle.Primary);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Supprimer le ticket')
      .setStyle(ButtonStyle.Danger);

    const row = new ActionRowBuilder().addComponents(proceedBtn, closeTicketBtn);
    const requiredResourceText = Object.entries(requiredResources)
      .map(([resource, quantity]) => `• ${formatRequiredResources({ [resource]: quantity })}`)
      .join('\n');
    const totalText = total > 0 ? `\n💰 **Total estimé : ${formatNumber(total)} GG coins` : '';
    const recapContent = `📄 **Récapitulatif des quantités:**\n${Object.entries(quantities).map(([a, q]) => `• **${a}** x${formatNumber(q)}`).join('\n')}${requiredResourceText ? `\n\n📦 **Ressources requises:**\n${requiredResourceText}` : ''}${totalText}`;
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut fournir les détails de paiement.", flags: MessageFlags.Ephemeral });
      return;
    }

    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée. Commence par confirmer les quantités.", flags: MessageFlags.Ephemeral });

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
      .setLabel('📤 Envoyer au vendeur')
      .setStyle(ButtonStyle.Success);

    const resetResourceBtn = new ButtonBuilder()
      .setCustomId('reset_resources')
      .setLabel('🔄 Réinitialiser')
      .setStyle(ButtonStyle.Danger);

    const closeTicketBtn = new ButtonBuilder()
      .setCustomId('close_ticket')
      .setLabel('🗑️ Supprimer le ticket')
      .setStyle(ButtonStyle.Danger);

    const required = Number(session.total) || 0;
    const requiredText = formatRequiredResources(session.requiredResources) || formatPayableAmount(required);

    let blockedInfo = '';
    if (blocked.size > 0) {
      const blockedList = Array.from(blocked).map(r => `\`${r}\``).join(', ');
      blockedInfo = `\n🔒 **Ressources bloquées :** ${blockedList}`;
    }

    const resourcesSummary = availableResources.map(resourceKey => {
      const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
      const qty = session.paymentResources[resourceKey] || 0;
      const ggValue = qty * RATES[resourceKey];
      const valueText = RATES[resourceKey] > 0 ? ` (${formatNumber(ggValue)} GG)` : '';
      return `**${config.label}:** ${formatNumber(qty)}${valueText}`;
    }).join('\n');

    await safeRespond({
      content: `💰 **À payer (en une seule fois):** ${requiredText}\n\nChoisis **Paiement normal** pour fournir exactement ces ressources, ou **Paiement spécial** pour proposer une autre offre au responsable. Les paiements en plusieurs fois ne sont pas prévus.\n\n📦 **Ressources actuelles:**\n${resourcesSummary}${blockedInfo}\n\n💡 Clique sur "📤 Envoyer au vendeur" pour confirmer le paiement.`,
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
            .setLabel('🗑️ Supprimer le ticket')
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
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut modifier les ressources.", flags: MessageFlags.Ephemeral });
    }

    const resourceKey = interaction.values[0];
    if (!PAYMENT_RESOURCE_ORDER.includes(resourceKey) || getBlockedResources(interaction.guildId).has(resourceKey)) {
      return await safeRespond({ content: "❌ Cette ressource n'est plus disponible comme option de paiement.", flags: MessageFlags.Ephemeral });
    }

    const config = PAYMENT_RESOURCE_CONFIG[resourceKey];
    const currentQty = session.paymentResources?.[resourceKey] || 0;

    // Créer un modal pour entrer la quantité
    const modal = new ModalBuilder()
      .setCustomId(`resource_qty_modal_${resourceKey}`)
      .setTitle(`${config.label}`);

    const qtyInput = new TextInputBuilder()
      .setCustomId('quantity')
      .setLabel(`Quantité de ${config.label}`)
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
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut modifier les ressources.", flags: MessageFlags.Ephemeral });
    }

    const resourceKey = interaction.customId.replace('resource_qty_modal_', '');
    if (!PAYMENT_RESOURCE_ORDER.includes(resourceKey) || getBlockedResources(interaction.guildId).has(resourceKey)) {
      return await safeRespond({ content: "❌ Cette ressource n'est plus disponible comme option de paiement.", flags: MessageFlags.Ephemeral });
    }

    const qtyRaw = interaction.fields.getTextInputValue('quantity').trim();
    const qty = qtyRaw ? parseNumber(qtyRaw) : 0;

    // --- NEW VALIDATION: PCmat limit ---
    if (resourceKey === 'pcmat' && qty > 1440) {
      await safeRespond({
        content: `❌ La quantité de PCmat ne peut pas dépasser 1 train (1440 unités). Vous avez entré ${formatNumber(qty)}.`,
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
      content: `✅ **${config.label}** mis à jour: ${formatNumber(qty)} (${formatNumber(ggValue)} GG)`,
      flags: MessageFlags.Ephemeral
    });
    // Re-render the payment details message with the updated session data
    await _sendPaymentDetailsMessage(interaction, session);
    return;
  }

  // reset resources button - clears all resource quantities
  if (interaction.isButton() && interaction.customId === 'reset_resources') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut réinitialiser les ressources.", flags: MessageFlags.Ephemeral });
    }

    // Reset all resource quantities to 0
    session.paymentResources = {};

    paymentSessions.set(interaction.channel.id, session);
    await _sendPaymentDetailsMessage(interaction, session);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'select_payment_type') {
    const session = paymentSessions.get(interaction.channel.id);
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut choisir le type de paiement.", flags: MessageFlags.Ephemeral });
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
        .setTitle('Paiement spécial');
      const priceInput = new TextInputBuilder()
        .setCustomId('special_price')
        .setLabel('entrez votre proposition')
        .setPlaceholder('10000 soufres')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(priceInput));
      try {
        await interaction.showModal(modal);
        await interaction.message?.edit({
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId('close_ticket')
              .setLabel('🗑️ Supprimer le ticket')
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
    if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

    if (session.ownerId && session.ownerId !== interaction.user.id) {
      return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut proposer un paiement spécial.", flags: MessageFlags.Ephemeral });
    }
    if (session.specialProposal?.status === 'pending') {
      return await safeRespond({ content: "❌ Un paiement spécial est déjà en attente de validation.", flags: MessageFlags.Ephemeral });
    }

    const price = interaction.fields.getTextInputValue('special_price').trim();
    if (!price) {
      return await safeRespond({ content: "❌ Le prix spécial ne peut pas être vide.", flags: MessageFlags.Ephemeral });
    }
    const numericAmounts = price.match(/\d(?:[\d.,\u00A0 ]*\d)?/g) || [];
    const totalProposedAmount = numericAmounts.reduce(
      (total, amount) => total + Number(amount.replace(/\D/g, '')),
      0
    );
    if (totalProposedAmount > MAX_SPECIAL_PRICE()) {
      return await safeRespond({
        content: `❌ Le montant proposé ne peut pas dépasser ${formatNumber(MAX_SPECIAL_PRICE())}. Modifie ta proposition et réessaie.`,
        flags: MessageFlags.Ephemeral
      });
    }
    const safePrice = escapeDiscordText(price);

    if (specialPaymentLocks.has(interaction.channel.id)) {
      return await safeRespond({ content: "❌ Un paiement spécial est déjà en cours de traitement.", flags: MessageFlags.Ephemeral });
    }
    specialPaymentLocks.add(interaction.channel.id);
    try {
      const identity = await getOwnerIdentity(interaction.guild, interaction.user.id);
      const cancelSpecialPaymentBtn = new ButtonBuilder()
        .setCustomId('cancel_special_payment')
        .setLabel('↩️ Annuler')
        .setStyle(ButtonStyle.Secondary);
      const reviewSpecialPaymentBtn = new ButtonBuilder()
        .setCustomId('review_special_payment')
        .setLabel('🔒 Validation vendeur')
        .setStyle(ButtonStyle.Primary);
      const proposalMessage = await interaction.channel.send({
        content: `💳 **Paiement spécial proposé**\n**Acheteur :** ${identity.payerUsername} (${identity.regiment})\n**Prix proposé :** ${safePrice}\n\n⏳ **En attente de validation par un vendeur.**`,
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
        content: `✅ Prix spécial enregistré : **${safePrice}**. En attente de validation par un vendeur.`,
        flags: MessageFlags.Ephemeral
      });
    } finally {
      specialPaymentLocks.delete(interaction.channel.id);
    }
    return;
  }

  if (interaction.isButton() && interaction.customId === 'review_special_payment') {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Seul un vendeur peut examiner un paiement spécial.", flags: MessageFlags.Ephemeral });
    }
    const session = paymentSessions.get(interaction.channel?.id);
    if (session?.specialProposal?.status !== 'pending' || session.specialProposal.messageId !== interaction.message.id || !session.specialPrice) {
      return await safeRespond({ content: "❌ Aucun paiement spécial n'est en attente dans ce ticket.", flags: MessageFlags.Ephemeral });
    }
    const messageId = session.specialProposal.messageId;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`accept_special_payment_${messageId}`).setLabel('✅ Accepter').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`refuse_special_payment_${messageId}`).setLabel('❌ Refuser').setStyle(ButtonStyle.Danger)
    );
    return await safeRespond({
      content: `💳 **Paiement spécial à valider**\n**Prix proposé :** ${escapeDiscordText(session.specialPrice)}`,
      components: [row],
      flags: MessageFlags.Ephemeral
    });
  }

  if (interaction.isButton() && /^(accept|refuse)_special_payment_\d+$/.test(interaction.customId)) {
    if (!hasSellerRole(interaction.member)) {
      return await safeRespond({ content: "❌ Seul un vendeur peut accepter ou refuser un paiement spécial.", flags: MessageFlags.Ephemeral });
    }
    const channelId = interaction.channel.id;
    if (specialPaymentLocks.has(channelId)) {
      return await safeRespond({ content: "❌ Ce paiement spécial est déjà en cours de traitement.", flags: MessageFlags.Ephemeral });
    }
    const messageId = interaction.customId.split('_').at(-1);
    const session = paymentSessions.get(channelId);
    if (session?.specialProposal?.status !== 'pending' || session.specialProposal.messageId !== messageId || !session.specialPrice) {
      return await safeRespond({ content: "❌ Ce paiement spécial n'est plus en attente.", flags: MessageFlags.Ephemeral });
    }
    specialPaymentLocks.add(channelId);
    try {
      await interaction.deferUpdate();
      const proposalMessage = await interaction.channel.messages.fetch(messageId);
      const accepted = interaction.customId.startsWith('accept_');
      const decisionText = accepted
        ? '✅ **Paiement spécial accepté par un vendeur.**'
        : '❌ **Paiement spécial refusé par un vendeur.**';
      if (accepted) {
        const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
        const specialPrice = session.specialPrice.trim();
        await sendSellerReceiptRequest(
          interaction.channel,
          identity,
          specialPrice,
          `• **Paiement spécial:** ${specialPrice}`,
          specialPrice,
          '✅ Paiement spécial accepté'
        );
      }
      await proposalMessage.edit({
        content: proposalMessage.content.replace('⏳ **En attente de validation par un vendeur.**', decisionText),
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
        return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });
      }

      if (session.ownerId && session.ownerId !== interaction.user.id) {
        return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut annuler son paiement spécial.", flags: MessageFlags.Ephemeral });
      }
      if (specialPaymentLocks.has(interaction.channel.id)) {
        return await safeRespond({ content: "❌ Ce paiement spécial est déjà en cours de traitement.", flags: MessageFlags.Ephemeral });
      }
      if (session.specialProposal && (session.specialProposal.status !== 'pending' || session.specialProposal.messageId !== interaction.message.id)) {
        return await safeRespond({ content: "❌ Ce paiement spécial n'est plus en attente.", flags: MessageFlags.Ephemeral });
      }

      specialPaymentLocks.add(interaction.channel.id);
      try {
        await interaction.update({
          content: interaction.message.content.includes('⏳ **En attente de validation par un vendeur.**')
            ? interaction.message.content.replace('⏳ **En attente de validation par un vendeur.**', "⚠️ **Paiement spécial annulé par l'acheteur.**")
            : `${interaction.message.content}\n\n⚠️ **Paiement spécial annulé par l'acheteur.**`,
          components: []
        });
        session.specialPrice = null;
        session.paymentType = null;
        if (session.specialProposal) session.specialProposal.status = 'cancelled';
        paymentSessions.set(interaction.channel.id, session);

        await interaction.channel.send({
          content: `<@${interaction.user.id}> a annulé son paiement spécial. Choisissez un autre type de paiement.`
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
      return await safeRespond({ content: "❌ Seul un vendeur peut accepter ou refuser un paiement spécial.", flags: MessageFlags.Ephemeral });
    }
    if (paymentSessions.get(interaction.channel.id)?.specialProposal) {
      return await safeRespond({ content: "❌ Ce paiement spécial n'est plus en attente.", flags: MessageFlags.Ephemeral });
    }

    const accepted = interaction.customId === 'accept_special_payment';
    const decisionText = accepted
      ? '✅ **Paiement spécial accepté par un vendeur.**'
      : '❌ **Paiement spécial refusé par un vendeur.**';

    await interaction.update({
      content: `${interaction.message.content}\n\n${decisionText}`,
      components: []
    });
    if (accepted) {
      const session = paymentSessions.get(interaction.channel.id);
      if (!session?.specialPrice) {
        return await safeRespond({ content: "❌ Aucun prix spécial n'est associé à ce paiement.", flags: MessageFlags.Ephemeral });
      }

      const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
      const specialPrice = session.specialPrice.trim();
      await sendSellerReceiptRequest(
        interaction.channel,
        identity,
        specialPrice,
        `• **Paiement spécial:** ${specialPrice}`,
        specialPrice,
        '✅ Paiement spécial accepté'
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
        content: "⏳ Un paiement est déjà en cours de traitement. Attends un instant...", 
        flags: MessageFlags.Ephemeral 
      });
    }
    paymentFormLocks.add(channelId);

    try {
      const session = paymentSessions.get(interaction.channel.id);
      if (!session) return await safeRespond({ content: "❌ Aucune session de paiement trouvée.", flags: MessageFlags.Ephemeral });

      if (session.ownerId && session.ownerId !== interaction.user.id) {
        return await safeRespond({ content: "❌ Seul le propriétaire du ticket peut valider le paiement.", flags: MessageFlags.Ephemeral });
      }

      const identity = await getOwnerIdentity(interaction.guild, session.ownerId);
      if (identity.regiment === 'Inconnu') {
        return await safeRespond({
          content: "❌ **Erreur** : Tu dois avoir un nom/pseudo contenant ton régiment entre crochets (exemple : `[NomRegiment]`) avant de valider le paiement.",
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
      const detail = `📊 Détail — Ressources fournies: ${formatNumber(resourceGGRounded)} GG, Requis: ${formatNumber(required)} GG, Diff: ${formatNumber(diff)} GG`;

      const EPS = 0.0001;
      if (resourceDeficits.length > 0) {
        annotation = `⚠️ Ressources insuffisantes : ${resourceDeficits.join(', ')}`;
      } else if (Math.abs(diff) < EPS) {
        annotation = '✅ Paiement exact';
      } else if (diff > EPS) {
        annotation = `✅ Surpaiement de ${formatNumber(diff)} GG`;
      } else {
        annotation = `⚠️ Sous-paiement de ${formatNumber(Math.abs(diff))} GG`;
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
        : '• Aucune ressource fournie';
      const requiredSummary = hasResourceRequirements
        ? formatRequiredResources(session.requiredResources)
        : `${formatNumber(required)} GG`;
      const providedTotalLine = hasResourceRequirements ? '' : `\n**Total fourni:** ${formatNumber(providedSum)} GG`;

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
          .setLabel('✅ Accepter le montant')
          .setStyle(ButtonStyle.Success);

        const refuseLowerBtn = new ButtonBuilder()
          .setCustomId('refuse_lower_price')
        .setLabel('❌ Refuser le montant')
        .setStyle(ButtonStyle.Danger);

      await safeRespond({
        content: `${annotation}\n\n**Récapitulatif du paiement:**\n${paymentSummary}\n\n**Montant requis:** ${requiredSummary}\n\nLe vendeur doit d'abord accepter ou refuser ce sous-paiement.`,
        flags: MessageFlags.Ephemeral
      });

      await interaction.channel.send({
        content: `⚠️ **Sous-paiement détecté**\n**Acheteur:** ${identity.payerUsername} (${identity.regiment})\n\n**Paiement fourni:**\n${paymentSummary}${providedTotalLine}\n**Montant requis:** ${requiredSummary}\n\n👉 Un vendeur doit accepter ou refuser ce montant avant la confirmation de réception.`,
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
      content: `${annotation}\n\n**Récapitulatif du paiement:**\n${paymentSummary}\n\n**Montant requis:** ${requiredSummary}\n\nUn vendeur va maintenant confirmer la réception.`,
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
      await safeRespond({ content: "❌ Seul le propriétaire du ticket peut calculer les ressources.", flags: MessageFlags.Ephemeral });
      return;
    }

    const modal = new ModalBuilder().setCustomId('calc_resources_modal').setTitle('Calculer GG ressources');
    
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
    await safeRespond({ content: `📊 **Aperçu ressources:**\n${resourceSummary}\n\n**Total ressources:** **${formatNumber(resourceGGRounded)}** GG`, flags: MessageFlags.Ephemeral });

    return;
  }

};
