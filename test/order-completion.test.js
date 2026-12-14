const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection, MessageFlags } = require('discord.js');
const handleButtons = require('../src/interactions/buttons');
const setupCommands = require('../src/interactions/commands');
const { moveToCategory } = require('../src/data/orderCategories');

const SUMMARY_CATEGORY = '1479503110270619679';
const COMPLETED_CATEGORY = '1576891109714559167';

const fullError = () => Object.assign(new Error('full'), {
  code: 50035,
  rawError: { errors: { parent_id: { _errors: [{ code: 'CHANNEL_PARENT_MAX_CHANNELS' }] } } }
});

function makeGuild() {
  const cache = new Collection();
  const created = [];
  const category = (id, name, overwrites = []) => {
    const value = {
      id,
      name,
      type: ChannelType.GuildCategory,
      permissionOverwrites: { cache: new Collection(overwrites.map(overwrite => [overwrite.id, overwrite])) }
    };
    cache.set(id, value);
    return value;
  };
  const fill = (parentId, count) => {
    for (let index = 0; index < count; index++) {
      cache.set(`${parentId}-filler-${index}`, { id: `${parentId}-filler-${index}`, parentId, type: ChannelType.GuildText });
    }
  };
  const guild = {
    id: 'guild',
    channels: {
      cache,
      fetch: async () => cache,
      create: async (options) => {
        await new Promise(resolve => setImmediate(resolve));
        created.push(options);
        return category(`created-${created.length}`, options.name);
      }
    }
  };
  category(SUMMARY_CATEGORY, 'résumés', [{ id: 'seller', type: 0, allow: 1n, deny: 0n }]);
  category(COMPLETED_CATEGORY, 'commandes terminées');
  return { guild, cache, created, category, fill };
}

function setup() {
  const world = makeGuild();
  const moves = [];
  const message = {
    content: 'Résumé de transaction',
    edit: async (payload) => { Object.assign(message, payload); }
  };
  const channel = {
    id: '12345',
    parentId: SUMMARY_CATEGORY,
    setParent: async (id, options) => {
      moves.push({ id, options });
      channel.parentId = id;
    }
  };
  world.cache.set(channel.id, channel);
  const client = { user: { id: 'bot' } };
  const seller = { roles: { cache: { has: () => true, some: () => true } } };
  const buyer = { roles: { cache: { has: () => false, some: () => false } } };
  const interact = async (member = seller) => {
    const interaction = {
      isButton: () => true,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      customId: 'complete_order',
      channel,
      guild: world.guild,
      member,
      user: { id: '123' },
      message,
      reply: async (payload) => { interaction.response = payload; },
      deferReply: async (payload) => { interaction.deferred = true; interaction.deferOptions = payload; },
      editReply: async (payload) => { interaction.response = payload; }
    };
    await handleButtons(interaction, client);
    return interaction;
  };
  return { ...world, channel, message, moves, seller, buyer, interact };
}

test('seul un vendeur déplace le résumé et les permissions sont préservées', async () => {
  const { channel, message, moves, buyer, interact } = setup();
  const unauthorized = await interact(buyer);
  assert.match(unauthorized.response.content, /(?:Seul un vendeur|Only a seller)/i);
  assert.equal(unauthorized.response.flags, MessageFlags.Ephemeral);
  assert.equal(moves.length, 0);

  const result = await interact();
  assert.equal(result.deferOptions.flags, MessageFlags.Ephemeral);
  assert.match(result.response.content, /(?:déplacée|moved)/i);
  assert.equal(channel.parentId, COMPLETED_CATEGORY);
  assert.equal(moves[0].options.lockPermissions, false);
  assert.match(message.content, /(?:produite et réceptionnée|produced and received)/i);
  assert.deepEqual(message.components[0].toJSON().components.map(button => button.custom_id), ['close_ticket']);

  const repeat = await interact();
  assert.match(repeat.response.content, /(?:déjà|already)/i);
  assert.equal(moves.length, 1);
});

test('le bouton ne déplace ni un autre ticket ni vers une catégorie invalide', async () => {
  const { channel, cache, moves, interact } = setup();
  channel.parentId = 'autre';
  const wrongChannel = await interact();
  assert.match(wrongChannel.response.content, /(?:résumé en attente|pending summary)/i);
  channel.parentId = SUMMARY_CATEGORY;
  cache.get(COMPLETED_CATEGORY).type = ChannelType.GuildText;
  const invalidCategory = await interact();
  assert.match(invalidCategory.response.content, /(?:Impossible de déplacer|Cannot move)/i);
  assert.equal(moves.length, 0);
});

test('un échec du déplacement est signalé et peut être retenté', async () => {
  const { channel, interact } = setup();
  const move = channel.setParent;
  channel.setParent = async () => { throw new Error('permission refusée'); };
  const failure = await interact();
  assert.match(failure.response.content, /(?:Impossible de déplacer|Cannot move)/i);
  assert.equal(channel.parentId, SUMMARY_CATEGORY);
  channel.setParent = move;
  assert.match((await interact()).response.content, /(?:déplacée|moved)/i);
});

test('un échec de mise à jour du message ne masque pas le déplacement réussi', async () => {
  const { channel, message, interact } = setup();
  message.edit = async () => { throw new Error('modification refusée'); };
  const result = await interact();
  assert.match(result.response.content, /(?:Commande déplacée.*pas pu être mis à jour|Order moved.*could not be updated)/i);
  assert.equal(channel.parentId, COMPLETED_CATEGORY);
});

test('des clics simultanés ne déplacent le résumé qu’une fois', async () => {
  const { guild, moves, interact } = setup();
  let release;
  let started;
  const gate = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { started = resolve; });
  const fetch = guild.channels.fetch;
  let blocked = false;
  guild.channels.fetch = async () => {
    if (!blocked) {
      blocked = true;
      started();
      await gate;
    }
    return fetch();
  };
  const first = interact();
  await waiting;
  const second = await interact();
  assert.match(second.response.content, /(?:déjà en cours|already in progress)/i);
  release();
  await first;
  assert.equal(moves.length, 1);
});

test('une catégorie pleine utilise une catégorie de secours existante puis en crée une', async () => {
  const { channel, cache, created, category, fill, moves, interact } = setup();
  channel.id = 'channel-overflow-test';
  fill(COMPLETED_CATEGORY, 50);
  category('overflow-2', 'commandes terminées 2');
  fill('overflow-2', 50);
  const result = await interact();
  assert.match(result.response.content, /(?:déplacée|moved)/i);
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'commandes terminées 3');
  assert.equal(created[0].type, ChannelType.GuildCategory);
  assert.equal(channel.parentId, 'created-1');
  assert.equal(cache.get('created-1').name, 'commandes terminées 3');

  const secondWorld = setup();
  secondWorld.channel.id = 'channel-second-world';
  secondWorld.fill(COMPLETED_CATEGORY, 50);
  secondWorld.category('overflow-2', 'commandes terminées 2');
  const reused = await secondWorld.interact();
  assert.match(reused.response.content, /(?:déplacée|moved)/i);
  assert.equal(secondWorld.created.length, 0);
  assert.equal(secondWorld.channel.parentId, 'overflow-2');
  assert.equal(moves.length, 1);
});

test('une catégorie pleine signalée par Discord passe à la suivante et copie les permissions', async () => {
  const { guild, created, category } = setup();
  category('overflow-2', 'résumés 2');
  const attempts = [];
  const category2 = await moveToCategory(guild, SUMMARY_CATEGORY, async (parentId) => {
    attempts.push(parentId);
    if (parentId !== 'created-1') throw fullError();
  });
  assert.deepEqual(attempts, [SUMMARY_CATEGORY, 'overflow-2', 'created-1']);
  assert.equal(category2.name, 'résumés 3');
  assert.deepEqual(created[0].permissionOverwrites, [{ id: 'seller', type: 0, allow: 1n, deny: 0n }]);

  await assert.rejects(
    moveToCategory(guild, SUMMARY_CATEGORY, async () => { throw new Error('permission refusée'); }),
    /permission refusée/
  );
  assert.equal(created.length, 1);
});

test('des déplacements simultanés ne créent qu’une seule catégorie de secours', async () => {
  const { guild, created, fill } = setup();
  fill(SUMMARY_CATEGORY, 50);
  const parents = [];
  const move = async (parentId) => { parents.push(parentId); };
  const results = await Promise.all([
    moveToCategory(guild, SUMMARY_CATEGORY, move),
    moveToCategory(guild, SUMMARY_CATEGORY, move)
  ]);
  assert.equal(created.length, 1);
  assert.deepEqual(results.map(category => category.id), ['created-1', 'created-1']);
  assert.deepEqual(parents, ['created-1', 'created-1']);
});

test('le bilan compte uniquement les ajouts manuels, y compris dans les catégories de secours', async (t) => {
  const fs = require('fs').promises;
  const originalReadFile = fs.readFile.bind(fs);
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (String(file).endsWith('paid_tickets.json')) {
      return JSON.stringify([
        { guildId: 'guild', channelId: 'waiting', resources: { composants: 1200, rare_metal: 7 }, addedResources: { composants: 200, rare_metal: 7 } },
        { guildId: 'guild', channelId: 'completed', resources: { composants: 1500 }, addedResources: {} },
        { guildId: 'other-guild', channelId: 'completed', resources: { composants: 99999 } }
      ]);
    }
    return originalReadFile(file, ...args);
  });
  let handler;
  const client = {
    user: { id: 'bot' },
    rest: { put: async () => {} },
    on: (_event, callback) => { handler = callback; }
  };
  setupCommands(client);
  const { guild, cache, category } = makeGuild();
  guild.client = client;
  category('overflow-2', 'résumés 2');
  category('completed-overflow', 'commandes terminées 2');
  const summaryChannel = (id, parentId, amount, payment = '') => ({
    id,
    parentId,
    type: ChannelType.GuildText,
    messages: {
      fetch: async () => new Collection([['message', {
        author: { id: 'bot' },
        content: `📋 **Résumé de transaction**\n**Achat réalisé:**\n• Chasseur x1\n**Paiement fourni:**\n${payment}\n**Total:** ${amount} GG`,
        createdTimestamp: Date.now()
      }]])
    }
  });
  cache.set('waiting', summaryChannel('waiting', SUMMARY_CATEGORY, 100, '• **Components:** 999'));
  cache.set('completed', summaryChannel('completed', COMPLETED_CATEGORY, 0, '• **Components:** 1 500\n• **Sulfur:** 20'));
  cache.set('waiting-overflow', summaryChannel('waiting-overflow', 'overflow-2', 300, '• **composants:** 300\n• **Components (added):** 50'));
  cache.set('completed-overflow-channel', summaryChannel('completed-overflow-channel', 'completed-overflow', 400));
  cache.set('other', summaryChannel('other', 'different', 500));
  const interaction = {
    isAutocomplete: () => false,
    isCommand: () => true,
    commandName: 'war_eco_recu',
    member: { roles: { cache: { has: () => true, some: () => true } } },
    guild,
    deferReply: async () => {},
    editReply: async (payload) => { interaction.response = payload; }
  };
  await handler(interaction);
  assert.match(interaction.response.content, /(?:Tickets payés|Paid tickets): \*\*4\*\*/);
  assert.match(interaction.response.content, /Components: \*\*250\*\*/);
  assert.match(interaction.response.content, /Sulfur: \*\*0\*\*/);
  assert.match(interaction.response.content, /Rare metal: \*\*7\*\*/);
  assert.match(interaction.response.content, /Chasseur: \*\*4\*\*/);
  assert.match(interaction.response.content, /could not be verified for 1 older ticket/);
  assert.doesNotMatch(interaction.response.content, /\bGG\b/);
});

test('plusieurs catégories de commandes terminées sont remplies successivement et reconnues', async () => {
  const previousEnv = process.env.COMPLETED_ORDER_CATEGORY_IDS;
  process.env.COMPLETED_ORDER_CATEGORY_IDS = 'completed-1, completed-2';
  try {
    const { getCompletedOrderCategoryIds, isInCategoryFamily, moveToCategory } = require('../src/data/orderCategories');
    assert.deepEqual(getCompletedOrderCategoryIds(), ['completed-1', 'completed-2']);

    const { guild, cache, category, fill } = makeGuild();
    category('completed-1', 'commandes terminées 1');
    category('completed-2', 'commandes terminées 2');
    fill('completed-1', 50); // Première catégorie pleine
    fill('completed-2', 10); // Deuxième catégorie avec de la place

    const moves = [];
    const targetCategory = await moveToCategory(guild, 'completed', async (parentId) => {
      moves.push(parentId);
    });

    assert.equal(targetCategory.id, 'completed-2');
    assert.deepEqual(moves, ['completed-2']);

    // Vérifier la reconnaissance dans la famille de catégories
    const dummyChannel1 = { parentId: 'completed-1' };
    const dummyChannel2 = { parentId: 'completed-2' };
    const dummyOther = { parentId: 'other-cat' };

    assert.equal(await isInCategoryFamily(guild, dummyChannel1, 'completed'), true);
    assert.equal(await isInCategoryFamily(guild, dummyChannel2, 'completed'), true);
    assert.equal(await isInCategoryFamily(guild, dummyOther, 'completed'), false);
  } finally {
    if (previousEnv !== undefined) {
      process.env.COMPLETED_ORDER_CATEGORY_IDS = previousEnv;
    } else {
      delete process.env.COMPLETED_ORDER_CATEGORY_IDS;
    }
  }
});

