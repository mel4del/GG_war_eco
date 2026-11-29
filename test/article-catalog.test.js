const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const TicketManager = require('../src/managers/TicketManager');
const CartManager = require('../src/managers/CartManager');

test('le catalogue associe les images aux articles et respecte la limite Discord', async (t) => {
  const found = new Set(['Battle Tank_Flood.png', 'Frégate.png']);
  t.mock.method(fs.promises, 'stat', async (file) => {
    if (found.has(path.basename(file))) return { isFile: () => true };
    const error = new Error('absent');
    error.code = 'ENOENT';
    throw error;
  });
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  const articles = [
    { id: 'Battle Tank/Flood', label: 'Battle Tank/Flood' },
    { id: 'Frigate', label: 'Frégate' },
    ...Array.from({ length: 10 }, () => ({ id: 'Chasseur', label: 'Chasseur' }))
  ];

  await manager.sendArticleCatalog(channel, articles);

  assert.deepEqual(messages.map(message => message.embeds.length), [10, 2]);
  assert.deepEqual(messages[0].files.map(file => path.basename(file.attachment)),
    ['Battle Tank_Flood.png', 'Frégate.png']);
  assert.equal(messages[0].embeds[0].toJSON().image.url, 'attachment://article-0.png');
  assert.match(messages[0].embeds[2].toJSON().description, /Image non disponible/);
  assert.equal(messages[1].files, undefined);

  messages.length = 0;
  channel.permissionsFor = () => ({ has: () => false });
  await manager.sendArticleCatalog(channel, articles.slice(0, 1));
  assert.equal(messages[0].files, undefined);
  assert.match(messages[0].embeds[0].toJSON().description, /ne peut pas joindre/);
});

test('les images sont recherchées dans assets puis dans assets/vehicles', async (t) => {
  const found = new Set([
    path.join('assets', 'Chasseur.png'),
    path.join('assets', 'vehicles', 'Chasseur.png'),
    path.join('assets', 'vehicles', 'Torpilleur.png')
  ]);
  t.mock.method(fs.promises, 'stat', async (file) => {
    if ([...found].some(suffix => file.endsWith(suffix))) return { isFile: () => true };
    const error = new Error('absent');
    error.code = 'ENOENT';
    throw error;
  });
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  await manager.sendArticleCatalog(channel, [
    { id: 'Chasseur', label: 'Chasseur' },
    { id: 'Torpilleur', label: 'Torpilleur' }
  ]);
  assert.ok(messages[0].files[0].attachment.endsWith(path.join('assets', 'Chasseur.png')));
  assert.ok(messages[0].files[1].attachment.endsWith(path.join('assets', 'vehicles', 'Torpilleur.png')));
});

test('le catalogue précède le menu et un échec ne bloque pas le ticket', async (t) => {
  t.mock.method(fs.promises, 'stat', async () => {
    const error = new Error('absent');
    error.code = 'ENOENT';
    throw error;
  });
  const messages = [];
  let failCatalog = false;
  const channel = {
    id: 'ticket',
    name: 'ticket-test',
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: { create: async () => {} },
    send: async (message) => {
      if (failCatalog && message.embeds) throw new Error('test catalogue');
      messages.push(message);
    }
  };
  const guild = {
    id: 'catalog-test',
    roles: { everyone: 'everyone', cache: { find: () => null } },
    channels: {
      fetch: async () => {},
      cache: { filter: () => ({ size: 0 }) },
      create: async () => channel
    }
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  const interaction = { guild, user: { id: '123', username: 'Client' } };

  assert.equal((await manager.createTicket(interaction, 'plane')).created, true);
  assert.deepEqual(messages.map(message => message.embeds?.length || 0), [10, 2, 0]);
  assert.match(messages.at(-1).content, /Selection des articles/);
  assert.equal(messages.at(-1).components[0].components[0].data.custom_id, 'add_item');

  messages.length = 0;
  failCatalog = true;
  assert.equal((await manager.createTicket(interaction, 'tank')).created, true);
  assert.match(messages[0].content, /catalogue illustré n’a pas pu être affiché/);
  assert.equal(messages[0].components[0].components[0].data.custom_id, 'add_item');
});

test('LH et Bowhead restent un seul article avec deux images dans le même message', async (t) => {
  const found = new Set(['LH.png', 'Bowhead.png', 'Frégate.png']);
  t.mock.method(fs.promises, 'stat', async (file) => {
    if (found.has(path.basename(file))) return { isFile: () => true };
    const error = new Error('absent');
    error.code = 'ENOENT';
    throw error;
  });
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  const articles = [
    { id: 'Frigate', label: 'Frégate' },
    { id: 'LH / Bowhead', label: 'LH / Bowhead' },
    { id: 'Submarine', label: 'Submarine' }
  ];

  await manager.sendArticleCatalog(channel, articles);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].embeds[0].toJSON().title, 'Frégate');
  assert.match(messages[1].content, /\*\*LH \/ Bowhead\*\*/);
  assert.deepEqual(messages[1].files.map(file => path.basename(file.attachment)), ['LH.png', 'Bowhead.png']);
  assert.equal(messages[2].embeds[0].toJSON().title, 'Submarine');

  messages.length = 0;
  found.delete('Bowhead.png');
  await manager.sendArticleCatalog(channel, articles.slice(1, 2));
  assert.deepEqual(messages[0].files.map(file => path.basename(file.attachment)), ['LH.png']);
  assert.match(messages[0].content, /Image non disponible : Bowhead/);

  messages.length = 0;
  found.delete('LH.png');
  found.add('LH _ Bowhead.png');
  await manager.sendArticleCatalog(channel, articles.slice(1, 2));
  assert.equal(messages[0].embeds[0].toJSON().title, 'LH / Bowhead');
  assert.equal(path.basename(messages[0].files[0].attachment), 'LH _ Bowhead.png');

  messages.length = 0;
  found.delete('LH _ Bowhead.png');
  await manager.sendArticleCatalog(channel, articles.slice(1, 2));
  assert.equal(messages[0].files, undefined);
  assert.match(messages[0].content, /Image non disponible : LH, Bowhead/);
});
