const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');
const {
  syncCategoryRoles,
  buildSynchronizedOverwrites,
  handleChannelCategoryUpdate
} = require('../src/data/categorySyncManager');

function createMockEnvironment() {
  const roles = new Collection();
  const channels = new Collection();

  const everyoneRole = { id: 'everyone-role-id', name: '@everyone' };
  roles.set(everyoneRole.id, everyoneRole);

  const sellerRole = { id: 'seller-role-id', name: 'vendeur' };
  roles.set(sellerRole.id, sellerRole);

  const logisticsRole = { id: 'logistics-role-id', name: 'Logistique' };
  roles.set(logisticsRole.id, logisticsRole);

  const builderRole = { id: 'builder-role-id', name: 'Fabricant' };
  roles.set(builderRole.id, builderRole);

  const client = {
    user: { id: 'bot-id' }
  };

  const guild = {
    id: 'guild-id',
    client,
    roles: {
      everyone: everyoneRole,
      cache: roles,
      fetch: async () => roles
    },
    channels: {
      cache: channels,
      fetch: async (id) => channels.get(id) || null
    }
  };

  const createCategory = (id, name, overwritesList = []) => {
    const overwritesCache = new Collection();
    for (const ow of overwritesList) {
      overwritesCache.set(ow.id, ow);
    }
    const cat = {
      id,
      name,
      type: ChannelType.GuildCategory,
      guild,
      permissionOverwrites: {
        cache: overwritesCache
      }
    };
    channels.set(id, cat);
    return cat;
  };

  const createChannel = (id, name, parentId, topic = 'owner:user-123 ticket:1 war-eco:tank') => {
    const overwritesCache = new Collection();
    const ch = {
      id,
      name,
      parentId,
      topic,
      guild,
      client,
      permissionOverwrites: {
        cache: overwritesCache,
        set: async (newOverwrites) => {
          overwritesCache.clear();
          for (const ow of newOverwrites) {
            overwritesCache.set(ow.id, ow);
          }
          ch.lastSetOverwrites = newOverwrites;
          return ch;
        }
      },
      edit: async (data) => {
        if (data.parent) ch.parentId = data.parent;
        if (data.permissionOverwrites) {
          overwritesCache.clear();
          for (const ow of data.permissionOverwrites) {
            overwritesCache.set(ow.id, ow);
          }
          ch.lastSetOverwrites = data.permissionOverwrites;
        }
        return ch;
      }
    };
    channels.set(id, ch);
    return ch;
  };

  return { guild, roles, channels, client, createCategory, createChannel, everyoneRole, sellerRole, logisticsRole, builderRole };
}

test('buildSynchronizedOverwrites synchronise les rôles de la catégorie cible tout en préservant le ticket', () => {
  const env = createMockEnvironment();

  // Catégorie cible avec rôles Fabricant et Logistique
  const targetCategory = env.createCategory('cat-summary', 'Récépissés', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: env.builderRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages, deny: 0n },
    { id: env.logisticsRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: 0n }
  ]);

  // Salon avec un ancien rôle qui n'est pas sur la nouvelle catégorie (ex: rôle comptable)
  const channel = env.createChannel('ch-101', 'ticket-jean-1', 'cat-payment', 'owner:user-jean ticket:1');
  channel.permissionOverwrites.cache.set('old-role-id', {
    id: 'old-role-id',
    type: 0,
    allow: PermissionFlagsBits.ViewChannel
  });

  const overwrites = buildSynchronizedOverwrites(env.guild, channel, targetCategory);

  // 1. Les rôles de la catégorie cible sont présents
  assert.equal(overwrites.some(o => o.id === env.builderRole.id), true, 'Rôle fabricant présent');
  assert.equal(overwrites.some(o => o.id === env.logisticsRole.id), true, 'Rôle logistique présent');

  // 2. L\'ancien rôle qui n\'est pas dans la catégorie cible est retiré
  assert.equal(overwrites.some(o => o.id === 'old-role-id'), false, 'Ancien rôle retiré');

  // 3. Le propriétaire du ticket est conservé
  assert.equal(overwrites.some(o => o.id === 'user-jean'), true, 'Propriétaire présent');
  const ownerOw = overwrites.find(o => o.id === 'user-jean');
  assert.equal(ownerOw.type, 1, 'Type membre pour le propriétaire');

  // 4. Le bot est présent avec permissions complètes
  assert.equal(overwrites.some(o => o.id === 'bot-id'), true, 'Bot présent');

  // 5. @everyone a ViewChannel refusé
  const everyoneOw = overwrites.find(o => o.id === env.everyoneRole.id);
  assert.equal(Boolean(everyoneOw), true, '@everyone présent');
});

test('syncCategoryRoles applique les permissions synchronisées sur le salon', async () => {
  const env = createMockEnvironment();

  const targetCategory = env.createCategory('cat-completed', 'Commandes terminées', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: env.sellerRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: PermissionFlagsBits.SendMessages }
  ]);

  const channel = env.createChannel('ch-202', 'résumé-jean-1', 'cat-summary', 'owner:user-jean ticket:1');

  const success = await syncCategoryRoles(channel, targetCategory);
  assert.equal(success, true);
  assert.equal(channel.permissionOverwrites.cache.has(env.sellerRole.id), true);
  assert.equal(channel.permissionOverwrites.cache.has('user-jean'), true);
  assert.equal(channel.permissionOverwrites.cache.has('bot-id'), true);
});

test('syncCategoryRoles préserve le rôle temporaire des co-acheteurs', async () => {
  const env = createMockEnvironment();

  // Créer un rôle temporaire associé au canal dans guild.roles
  const tempRole = { id: 'temp-role-ch-303', name: 'co-buyer-channel-ch-303' };
  env.roles.set(tempRole.id, tempRole);

  const targetCategory = env.createCategory('cat-payment', 'Paiement', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel }
  ]);

  const channel = env.createChannel('ch-303', 'ticket-alice-1', 'cat-tickets', 'owner:user-alice ticket:1');

  const success = await syncCategoryRoles(channel, targetCategory);
  assert.equal(success, true);
  assert.equal(channel.permissionOverwrites.cache.has(tempRole.id), true, 'Rôle temporaire préservé');
});

test('handleChannelCategoryUpdate synchronise les rôles quand la catégorie parente change', async () => {
  const env = createMockEnvironment();

  const newCategory = env.createCategory('cat-new', 'Nouvelle catégorie', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: env.builderRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: 0n }
  ]);

  const oldChannel = {
    id: 'ch-404',
    parentId: 'cat-old'
  };

  const newChannel = env.createChannel('ch-404', 'ticket-bob-1', 'cat-new', 'owner:user-bob ticket:1');

  await handleChannelCategoryUpdate(oldChannel, newChannel);

  assert.equal(newChannel.permissionOverwrites.cache.has(env.builderRole.id), true);
  assert.equal(newChannel.permissionOverwrites.cache.has('user-bob'), true);
});

test('handleChannelCategoryUpdate ignore les changements hors catégorie ou qui ne changent pas de catégorie', async () => {
  const env = createMockEnvironment();

  const ch = env.createChannel('ch-505', 'ticket-same-1', 'cat-same', 'owner:user-sam');

  // Même parentId : ne doit rien faire
  await handleChannelCategoryUpdate({ id: 'ch-505', parentId: 'cat-same' }, ch);
  assert.equal(ch.permissionOverwrites.cache.size, 0);

  // Pas un ticket (pas de owner dans le topic)
  const nonTicket = env.createChannel('ch-606', 'salon-blabla', 'cat-new', 'discussion générale');
  await handleChannelCategoryUpdate({ id: 'ch-606', parentId: 'cat-old' }, nonTicket);
  assert.equal(nonTicket.permissionOverwrites.cache.size, 0);
});

test('cycle complet : les rôles changent à chaque transition de catégorie tout en gardant le client', async () => {
  const env = createMockEnvironment();

  const financeRole = { id: 'finance-role-id', name: 'Comptabilité' };
  env.roles.set(financeRole.id, financeRole);

  const archiveRole = { id: 'archive-role-id', name: 'Archiviste' };
  env.roles.set(archiveRole.id, archiveRole);

  // 1. Catégorie Paiement avec rôle Finance
  const catPayment = env.createCategory('cat-pay', 'Paiement', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: financeRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: 0n }
  ]);

  // 2. Catégorie Résumés avec rôles Fabricant et Logistique
  const catSummary = env.createCategory('cat-sum', 'Résumés', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: env.builderRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: 0n },
    { id: env.logisticsRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: 0n }
  ]);

  // 3. Catégorie Terminées avec rôle Archiviste
  const catDone = env.createCategory('cat-done', 'Terminées', [
    { id: env.everyoneRole.id, type: 0, allow: 0n, deny: PermissionFlagsBits.ViewChannel },
    { id: archiveRole.id, type: 0, allow: PermissionFlagsBits.ViewChannel, deny: PermissionFlagsBits.SendMessages }
  ]);

  const channel = env.createChannel('ch-flow', 'ticket-claire-1', 'cat-pay', 'owner:user-claire ticket:1');

  // Étape 1 : Dans Catégorie Paiement
  await syncCategoryRoles(channel, catPayment);
  assert.equal(channel.permissionOverwrites.cache.has(financeRole.id), true, 'Finance a accès en paiement');
  assert.equal(channel.permissionOverwrites.cache.has(env.builderRole.id), false, 'Fabricant n’a pas accès en paiement');
  assert.equal(channel.permissionOverwrites.cache.has('user-claire'), true, 'Claire a accès en paiement');

  // Étape 2 : Transition vers Catégorie Résumés
  channel.parentId = catSummary.id;
  await syncCategoryRoles(channel, catSummary);
  assert.equal(channel.permissionOverwrites.cache.has(financeRole.id), false, 'Finance n’a plus accès en résumés');
  assert.equal(channel.permissionOverwrites.cache.has(env.builderRole.id), true, 'Fabricant a accès en résumés');
  assert.equal(channel.permissionOverwrites.cache.has(env.logisticsRole.id), true, 'Logistique a accès en résumés');
  assert.equal(channel.permissionOverwrites.cache.has('user-claire'), true, 'Claire a toujours accès en résumés');

  // Étape 3 : Transition vers Catégorie Terminées
  channel.parentId = catDone.id;
  await syncCategoryRoles(channel, catDone);
  assert.equal(channel.permissionOverwrites.cache.has(env.builderRole.id), false, 'Fabricant n’a plus accès en terminées');
  assert.equal(channel.permissionOverwrites.cache.has(archiveRole.id), true, 'Archiviste a accès en terminées');
  assert.equal(channel.permissionOverwrites.cache.has('user-claire'), true, 'Claire a toujours accès en terminées');
});
