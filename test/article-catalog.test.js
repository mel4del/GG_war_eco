const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const TicketManager = require('../src/managers/TicketManager');
const CartManager = require('../src/managers/CartManager');
const { ARTICLES_DB } = require('../src/data/articleCatalog');
const { renderArticleCatalog } = require('../src/messages/articleCatalog');

const missingFile = () => {
  const error = new Error('absent');
  error.code = 'ENOENT';
  return error;
};

test('le catalogue produit des tableaux PNG colorés avec les prix actuels', async () => {
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  const articles = manager.getPlaneArticles();
  const priced = [];
  manager.getPriceLabel = (id) => {
    priced.push(id);
    return `prix ${id}`;
  };

  await manager.sendArticleCatalog(channel, articles);

  assert.deepEqual(priced, articles.map(article => article.id));
  assert.deepEqual(messages.map(message => message.files[0].name), ['catalogue-1.png']);
  const first = messages[0].files[0].attachment;
  assert.equal((await sharp(first).metadata()).format, 'png');
  const regularCount = articles.filter(article => ARTICLES_DB[article.id]?.type !== 'part').length;
  const partCount = articles.length - regularCount;
  assert.equal((await sharp(first).metadata()).height, 170 + regularCount * 150 + (partCount ? 230 : 0) + 35);
  const { data, info } = await sharp(first).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const background = (20 * info.width + 20) * info.channels;
  assert.deepEqual(Array.from(data.subarray(background, background + 3)), [13, 36, 81]);
  const row = (180 * info.width + 40) * info.channels;
  assert.deepEqual(Array.from(data.subarray(row, row + 3)), [23, 59, 119]);
});

test('les noms, prix et images modifient effectivement le tableau généré', async () => {
  const image = path.join(__dirname, '..', 'assets', 'vehicles', 'Chasseur.png');
  const article = { label: 'Chasseur', price: '2000 comp', images: [{ label: 'Chasseur', path: image }] };
  const original = await renderArticleCatalog([article]);
  const changedName = await renderArticleCatalog([{ ...article, label: 'Torpilleur' }]);
  const changedPrice = await renderArticleCatalog([{ ...article, price: '9999 GG coins' }]);
  const missingImage = await renderArticleCatalog([{ ...article, images: [{ label: 'Chasseur', path: null }] }]);
  assert.notDeepEqual(original, changedName);
  assert.notDeepEqual(original, changedPrice);
  assert.notDeepEqual(original, missingImage);
});

test('les images sont recherchées dans assets puis dans assets/vehicles', async (t) => {
  const stat = fs.promises.stat.bind(fs.promises);
  const searched = [];
  t.mock.method(fs.promises, 'stat', async (file) => {
    searched.push(file);
    if (file.endsWith(path.join('assets', 'Chasseur.png'))) throw missingFile();
    return stat(file);
  });
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  await manager.sendArticleCatalog(channel, [{ id: 'Chasseur', label: 'Chasseur' }]);
  assert.ok(searched[0].endsWith(path.join('assets', 'Chasseur.png')));
  assert.ok(searched[1].endsWith(path.join('assets', 'vehicles', 'Chasseur.png')));
  assert.ok(Buffer.isBuffer(messages[0].files[0].attachment));
});

test('LH et Bowhead partagent une ligne et les images manquantes sont signalées', async (t) => {
  const stat = fs.promises.stat.bind(fs.promises);
  let hideBowhead = false;
  t.mock.method(fs.promises, 'stat', async (file) => {
    if (hideBowhead && path.basename(file) === 'Bowhead.png') throw missingFile();
    return stat(file);
  });
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  const articles = [{ id: 'LH / Bowhead', label: 'LH / Bowhead' }];

  await manager.sendArticleCatalog(channel, articles);
  assert.doesNotMatch(messages[0].content, /Image (?:non disponible|not available)/i);
  const twoImages = messages[0].files[0].attachment;
  assert.equal((await sharp(twoImages).metadata()).height, 355);

  messages.length = 0;
  hideBowhead = true;
  await manager.sendArticleCatalog(channel, articles);
  assert.match(messages[0].content, /Image (?:non disponible|not available)\s*:?\s*Bowhead/i);
  assert.notDeepEqual(messages[0].files[0].attachment, twoImages);
});

test('sans permission de joindre des fichiers, le catalogue reste lisible en texte', async () => {
  const messages = [];
  const channel = {
    permissionsFor: () => ({ has: () => false }),
    send: async (message) => messages.push(message)
  };
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  await manager.sendArticleCatalog(channel, [{ id: 'Chasseur avec part', label: 'Chasseur avec part' }]);
  assert.equal(messages[0].files, undefined);
  assert.match(messages[0].content, /(?:ne peut pas joindre les images|cannot attach images)/i);
  assert.match(messages[0].content, /\*\*Chasseur avec part\*\* — 8000 comp \+ 40 rare metal/);
});

test('le catalogue précède le menu et un échec ne bloque pas le ticket', async () => {
  const messages = [];
  let failCatalog = false;
  const channel = {
    id: 'ticket',
    name: 'ticket-test',
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: { create: async () => {} },
    send: async (message) => {
      if (failCatalog && !message.components) throw new Error('test catalogue');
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
  assert.equal(messages.length, 2);
  assert.ok(messages[0].files);
  assert.match(messages[1].content, /(?:Selection des articles|Item Selection)/i);
  assert.equal(messages[1].components[0].components[0].data.custom_id, 'add_item');

  messages.length = 0;
  failCatalog = true;
  assert.equal((await manager.createTicket(interaction, 'tank')).created, true);
  assert.match(messages[0].content, /(?:catalogue illustré n’a pas pu être affiché|illustrated catalog could not be displayed)/i);
  assert.equal(messages[0].components[0].components[0].data.custom_id, 'add_item');
});
