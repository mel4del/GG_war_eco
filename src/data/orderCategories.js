const { ChannelType } = require('discord.js');
const { getConfigValue } = require('./configManager');

const DEFAULT_ORDER_SUMMARY_CATEGORY_ID = '1479503110270619679';
const DEFAULT_COMPLETED_ORDER_CATEGORY_ID = '1576891109714559167';
const MAX_CHANNELS_PER_CATEGORY = 50;
const moveQueues = new Map();

const isCategoryFullError = (error) => error?.code === 50035
  && JSON.stringify(error.rawError?.errors || {}).includes('CHANNEL_PARENT_MAX_CHANNELS');

const overflowNumber = (category, base) => {
  const suffix = category.name.startsWith(`${base.name} `) ? category.name.slice(base.name.length + 1) : '';
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
};

function getOrderSummaryCategoryIds() {
  const envVal = process.env.ORDER_SUMMARY_CATEGORY_IDS
    || process.env.ID_CATEGORY_ORDER_SUMMARY
    || process.env.ORDER_SUMMARY_CATEGORY_ID
    || process.env.WAR_ECO_SUMMARY_CATEGORY_ID
    || process.env.ID_CATEGORY_WAR_ECO_SUMMARY;
  if (envVal) {
    const ids = envVal.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    if (ids.length > 0) return ids;
  }
  try {
    const configIds = getConfigValue('categories.summary');
    if (Array.isArray(configIds) && configIds.length > 0) return configIds;
    if (typeof configIds === 'string' && configIds.trim()) {
      return configIds.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    }
  } catch (_) {}
  return [DEFAULT_ORDER_SUMMARY_CATEGORY_ID];
}

function getCompletedOrderCategoryIds() {
  const envVal = process.env.COMPLETED_ORDER_CATEGORY_IDS
    || process.env.ID_CATEGORY_COMPLETED_ORDERS
    || process.env.COMPLETED_ORDER_CATEGORY_ID
    || process.env.ID_CATEGORY_COMPLETED_ORDER;
  if (envVal) {
    const ids = envVal.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    if (ids.length > 0) return ids;
  }
  try {
    const configIds = getConfigValue('categories.completed');
    if (Array.isArray(configIds) && configIds.length > 0) return configIds;
    if (typeof configIds === 'string' && configIds.trim()) {
      return configIds.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    }
  } catch (_) {}
  return [DEFAULT_COMPLETED_ORDER_CATEGORY_ID];
}

function resolveCategoryIds(target) {
  if (!target) return [];
  if (Array.isArray(target)) {
    return target.flatMap(resolveCategoryIds);
  }
  const str = String(target).trim();
  if (str.includes(',') || str.includes(';')) {
    return str.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  }
  const summaryIds = getOrderSummaryCategoryIds();
  if (str === 'summary' || summaryIds.includes(str)) {
    return summaryIds;
  }
  const completedIds = getCompletedOrderCategoryIds();
  if (str === 'completed' || completedIds.includes(str)) {
    return completedIds;
  }
  return [str];
}

// Les catégories de secours portent le nom de la catégorie d'origine suivi d'un numéro (« nom 2 »).
async function getCategoryFamily(guild, baseId) {
  await guild.channels.fetch();
  const channels = guild.channels.cache;
  const baseIds = resolveCategoryIds(baseId);

  const validBases = [];
  for (const id of baseIds) {
    const cat = channels.get(id);
    if (cat && cat.type === ChannelType.GuildCategory) {
      validBases.push(cat);
    }
  }

  if (validBases.length === 0) {
    throw new Error(`Catégorie ${baseIds.join(', ')} introuvable ou invalide.`);
  }

  const primaryBase = validBases[0];
  const seenIds = new Set(validBases.map(b => b.id));
  const allCategories = [...validBases];
  const allOverflow = [];

  for (const base of validBases) {
    const overflow = [...channels.values()]
      .filter(channel => channel.type === ChannelType.GuildCategory
        && !seenIds.has(channel.id)
        && overflowNumber(channel, base) >= 2)
      .sort((a, b) => overflowNumber(a, base) - overflowNumber(b, base));

    for (const ov of overflow) {
      seenIds.add(ov.id);
      allCategories.push(ov);
      allOverflow.push(ov);
    }
  }

  return {
    base: primaryBase,
    bases: validBases,
    overflow: allOverflow,
    allCategories,
    channels
  };
}

async function getCategoryFamilyIds(guild, baseId) {
  try {
    const { allCategories } = await getCategoryFamily(guild, baseId);
    return allCategories.map(category => category.id);
  } catch (error) {
    console.error('[orders] Impossible de lister les catégories de secours :', error);
    return resolveCategoryIds(baseId);
  }
}

async function isInCategoryFamily(guild, channel, baseId) {
  return (await getCategoryFamilyIds(guild, baseId)).includes(channel.parentId);
}

async function moveWithOverflow(guild, baseId, move) {
  const { base, allCategories, channels } = await getCategoryFamily(guild, baseId);
  for (const category of allCategories) {
    if (channels.filter(channel => channel.parentId === category.id).size >= MAX_CHANNELS_PER_CATEGORY) continue;
    try {
      await move(category.id);
      return category;
    } catch (error) {
      if (!isCategoryFullError(error)) throw error;
    }
  }

  const nextNumber = Math.max(1, ...allCategories.map(category => overflowNumber(category, base)).filter(n => n !== null)) + 1;
  const created = await guild.channels.create({
    name: `${base.name} ${nextNumber}`.slice(0, 100),
    type: ChannelType.GuildCategory,
    permissionOverwrites: base.permissionOverwrites.cache.map(overwrite => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: overwrite.allow,
      deny: overwrite.deny
    })),
    reason: `Catégorie « ${base.name} » pleine`
  });
  console.log(`[orders] Catégorie pleine : « ${created.name} » créée.`);
  await move(created.id);
  return created;
}

// Les déplacements d'une même famille sont sérialisés pour ne créer qu'une catégorie de secours.
function moveToCategory(guild, baseId, move) {
  const baseIds = resolveCategoryIds(baseId);
  const key = `${guild.id}:${baseIds.join(',')}`;
  const run = (moveQueues.get(key) || Promise.resolve())
    .catch(() => {})
    .then(() => moveWithOverflow(guild, baseId, move));
  moveQueues.set(key, run);
  return run;
}

module.exports = {
  get ORDER_SUMMARY_CATEGORY_ID() {
    return getOrderSummaryCategoryIds()[0];
  },
  get COMPLETED_ORDER_CATEGORY_ID() {
    return getCompletedOrderCategoryIds()[0];
  },
  getOrderSummaryCategoryIds,
  getCompletedOrderCategoryIds,
  resolveCategoryIds,
  getCategoryFamilyIds,
  isInCategoryFamily,
  moveToCategory,
  get syncCategoryRoles() {
    return require('./categorySyncManager').syncCategoryRoles;
  },
  get buildSynchronizedOverwrites() {
    return require('./categorySyncManager').buildSynchronizedOverwrites;
  }
};
