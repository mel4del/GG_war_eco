const { ChannelType } = require('discord.js');

const ORDER_SUMMARY_CATEGORY_ID = '1479503110270619679';
const COMPLETED_ORDER_CATEGORY_ID = '1576891109714559167';
const MAX_CHANNELS_PER_CATEGORY = 50;
const moveQueues = new Map();

const isCategoryFullError = (error) => error?.code === 50035
  && JSON.stringify(error.rawError?.errors || {}).includes('CHANNEL_PARENT_MAX_CHANNELS');

const overflowNumber = (category, base) => {
  const suffix = category.name.startsWith(`${base.name} `) ? category.name.slice(base.name.length + 1) : '';
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
};

// Les catégories de secours portent le nom de la catégorie d'origine suivi d'un numéro (« nom 2 »).
async function getCategoryFamily(guild, baseId) {
  await guild.channels.fetch();
  const channels = guild.channels.cache;
  const base = channels.get(baseId);
  if (!base || base.type !== ChannelType.GuildCategory) {
    throw new Error(`Catégorie ${baseId} introuvable ou invalide.`);
  }
  const overflow = [...channels.values()]
    .filter(channel => channel.type === ChannelType.GuildCategory && overflowNumber(channel, base) >= 2)
    .sort((a, b) => overflowNumber(a, base) - overflowNumber(b, base));
  return { base, overflow, channels };
}

async function getCategoryFamilyIds(guild, baseId) {
  try {
    const { base, overflow } = await getCategoryFamily(guild, baseId);
    return [base.id, ...overflow.map(category => category.id)];
  } catch (error) {
    console.error('[orders] Impossible de lister les catégories de secours :', error);
    return [baseId];
  }
}

async function isInCategoryFamily(guild, channel, baseId) {
  return (await getCategoryFamilyIds(guild, baseId)).includes(channel.parentId);
}

async function moveWithOverflow(guild, baseId, move) {
  const { base, overflow, channels } = await getCategoryFamily(guild, baseId);
  for (const category of [base, ...overflow]) {
    if (channels.filter(channel => channel.parentId === category.id).size >= MAX_CHANNELS_PER_CATEGORY) continue;
    try {
      await move(category.id);
      return category;
    } catch (error) {
      if (!isCategoryFullError(error)) throw error;
    }
  }

  const nextNumber = Math.max(1, ...overflow.map(category => overflowNumber(category, base))) + 1;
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
  const key = `${guild.id}:${baseId}`;
  const run = (moveQueues.get(key) || Promise.resolve())
    .catch(() => {})
    .then(() => moveWithOverflow(guild, baseId, move));
  moveQueues.set(key, run);
  return run;
}

module.exports = {
  ORDER_SUMMARY_CATEGORY_ID,
  COMPLETED_ORDER_CATEGORY_ID,
  getCategoryFamilyIds,
  isInCategoryFamily,
  moveToCategory
};
