const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const handleButtons = require('../src/interactions/buttons');
const TicketManager = require('../src/managers/TicketManager');
const CartManager = require('../src/managers/CartManager');
const {
  addUserToTemporaryRole,
  createTemporaryRole,
  deleteTemporaryRole,
  getTemporaryRole,
  removeLegacyTicketAccess
} = require('../src/data/temporaryRoleManager');

function setup() {
  const roles = new Collection();
  const channels = new Collection();
  const members = new Map();
  let created = 0;
  const guild = {
    id: 'guild',
    roles: {
      cache: roles,
      fetch: async () => roles,
      create: async ({ name }) => {
        await new Promise(resolve => setImmediate(resolve));
        const role = {
          id: `role-${++created}`,
          name,
          delete: async () => roles.delete(role.id)
        };
        roles.set(role.id, role);
        return role;
      }
    },
    channels: { fetch: async () => channels },
    members: {
      fetch: async (id) => {
        if (!members.has(id)) {
          const cache = new Collection();
          members.set(id, { user: { username: id }, roles: { cache, add: async (role) => cache.set(role.id, role) } });
        }
        return members.get(id);
      }
    }
  };
  const channel = (id, topic = 'owner:123 ticket:1') => {
    const overwrites = new Collection();
    const messages = [];
    const result = {
      id,
      name: id,
      topic,
      guild,
      messages,
      permissionOverwrites: {
        cache: overwrites,
        edit: async (role, permissions) => overwrites.set(role.id, permissions),
        delete: async (roleId) => overwrites.delete(roleId)
      },
      send: async (message) => messages.push(message)
    };
    channels.set(id, result);
    return result;
  };
  return { guild, roles, channels, channel, members, created: () => created };
}

test('des tickets portant le même numéro ont des rôles et accès séparés', async () => {
  const { guild, channel, members } = setup();
  const first = channel('101');
  const second = channel('102', 'owner:456 ticket:1');
  assert.equal(await addUserToTemporaryRole(first, 'buyer-a'), true);
  assert.equal(await addUserToTemporaryRole(second, 'buyer-b'), true);
  const firstRole = getTemporaryRole(guild, first.id);
  const secondRole = getTemporaryRole(guild, second.id);
  assert.notEqual(firstRole.id, secondRole.id);
  assert.equal(first.permissionOverwrites.cache.has(firstRole.id), true);
  assert.equal(second.permissionOverwrites.cache.has(firstRole.id), false);
  assert.equal(members.get('buyer-a').roles.cache.has(secondRole.id), false);

  await deleteTemporaryRole(guild, first.id);
  assert.equal(getTemporaryRole(guild, first.id), null);
  assert.equal(getTemporaryRole(guild, second.id), secondRole);
});

test('les mentions avant numérotation fonctionnent et la création simultanée ne duplique pas le rôle', async () => {
  const { guild, channel, created } = setup();
  const ticket = channel('103', 'owner:123');
  const results = await Promise.all([
    addUserToTemporaryRole(ticket, 'buyer-a'),
    addUserToTemporaryRole(ticket, 'buyer-b'),
    createTemporaryRole(guild, ticket.id)
  ]);
  assert.equal(results[0], true);
  assert.equal(results[1], true);
  assert.equal(created(), 1);
  assert.equal(ticket.permissionOverwrites.cache.has(results[2].id), true);
});

test('la validation du panier préserve le rôle créé avant la numérotation', async (t) => {
  const { guild, channels, channel } = setup();
  guild.channels.cache = channels;
  guild.roles.everyone = 'everyone';
  const ticket = channel('109', 'owner:123 war-eco:plane');
  ticket.client = { user: { id: 'bot' } };
  ticket.messages = { fetch: async () => new Collection() };
  ticket.edit = async (updates) => {
    if (updates.permissionOverwrites) {
      ticket.permissionOverwrites.cache.clear();
      for (const overwrite of updates.permissionOverwrites) {
        ticket.permissionOverwrites.cache.set(overwrite.id, overwrite);
      }
    }
    if (updates.topic) ticket.topic = updates.topic;
  };
  await addUserToTemporaryRole(ticket, 'buyer-a');
  const role = getTemporaryRole(guild, ticket.id);
  t.mock.method(CartManager.prototype, 'getCart', async () => [{ article: 'Chasseur avec part', quantity: 1 }]);
  t.mock.method(TicketManager.prototype, 'getNextTicketNumber', async () => 1);
  const interaction = {
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    customId: 'confirm_checkout',
    channel: ticket,
    guild,
    guildId: guild.id,
    user: { id: '123' },
    deferUpdate: async () => {},
    deleteReply: async () => {}
  };
  await handleButtons(interaction, ticket.client);
  assert.match(ticket.topic, /ticket:1/);
  assert.equal(ticket.permissionOverwrites.cache.has(role.id), true);
  assert.equal(getTemporaryRole(guild, ticket.id), role);
});

test('un échec des permissions ne confirme pas l’ajout du co-acheteur', async () => {
  const { channel, members } = setup();
  const ticket = channel('104');
  ticket.permissionOverwrites.edit = async () => { throw new Error('accès refusé'); };
  assert.equal(await addUserToTemporaryRole(ticket, 'buyer-a'), false);
  assert.equal(members.get('buyer-a').roles.cache.size, 0);
});

test('la migration retire uniquement les anciens accès des tickets et préserve les rôles', async () => {
  const { guild, roles, channel } = setup();
  roles.set('legacy', { id: 'legacy', name: 'co-buyer-ticket-1' });
  roles.set('other', { id: 'other', name: 'vendeur' });
  const first = channel('105');
  const second = channel('106', 'owner:456 ticket:1');
  const unrelated = channel('107', 'salon ordinaire');
  for (const ticket of [first, second, unrelated]) {
    ticket.permissionOverwrites.cache.set('legacy', {});
    ticket.permissionOverwrites.cache.set('other', {});
  }
  assert.equal(await removeLegacyTicketAccess(guild), true);
  for (const ticket of [first, second]) {
    assert.equal(ticket.permissionOverwrites.cache.has('legacy'), false);
    assert.equal(ticket.permissionOverwrites.cache.has('other'), true);
    assert.match(ticket.messages[0], /(?:Mentionnez à nouveau|Mention co-buyers again)/);
  }
  assert.equal(unrelated.permissionOverwrites.cache.has('legacy'), true);
  assert.equal(roles.has('legacy'), true);
});

test('la migration signale l’échec de retrait des anciens accès', async () => {
  const { guild, roles, channel } = setup();
  roles.set('legacy', { id: 'legacy', name: 'co-buyer-ticket-1' });
  const ticket = channel('108');
  ticket.permissionOverwrites.cache.set('legacy', {});
  ticket.permissionOverwrites.delete = async () => { throw new Error('accès refusé'); };
  assert.equal(await removeLegacyTicketAccess(guild), false);
  assert.equal(ticket.permissionOverwrites.cache.has('legacy'), true);
});
