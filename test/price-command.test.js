const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ApplicationCommandOptionType } = require('discord.js');
const registerCommands = require('../src/interactions/commands');
const catalog = require('../src/data/articleCatalog');
const TicketManager = require('../src/managers/TicketManager');
const CartManager = require('../src/managers/CartManager');

test('/prix modifie le champ price, les calculs et les prix persistés', async (t) => {
  const pricesFile = path.join(__dirname, '..', 'src', 'data', 'article_prices.json');
  const originalRead = fs.readFileSync.bind(fs);
  const originalWrite = fs.writeFileSync.bind(fs);
  let saved = '{}';
  let failWrite = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) =>
    file === pricesFile ? saved : originalRead(file, ...args));
  t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (file !== pricesFile) return originalWrite(file, data, ...args);
    if (failWrite) throw new Error('test sauvegarde');
    saved = data;
  });
  const previous = catalog.ARTICLES_DB['Chasseur avec part'].price;
  t.after(() => { catalog.ARTICLES_DB['Chasseur avec part'].price = previous; });

  let handler;
  const client = {
    user: { id: 'bot' },
    rest: { put: async () => {} },
    on: (event, listener) => { if (event === 'interactionCreate') handler = listener; }
  };
  registerCommands(client);
  const option = client.slashCommands.get('prix').options.find(item => item.name === 'montant');
  assert.equal(option.type, ApplicationCommandOptionType.String);

  const invoke = async (action, article, amount, seller = true) => {
    const replies = [];
    const interaction = {
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      commandName: 'prix',
      member: { roles: { cache: { has: () => seller, some: () => seller } } },
      options: { getString: name => ({ action, article, montant: amount })[name] ?? null },
      deferReply: async () => {},
      editReply: async payload => replies.push(payload),
      followUp: async payload => replies.push(payload)
    };
    await handler(interaction);
    return replies;
  };

  const changed = await invoke('set', 'Chasseur avec part', '  3000 comp + 50 rare metal  ');
  assert.match(changed[0].content, /8000 comp \+ 40 rare metal → \*\*3000 comp \+ 50 rare metal/);
  assert.equal(catalog.ARTICLES_DB['Chasseur avec part'].price, '3000 comp + 50 rare metal');
  assert.deepEqual(JSON.parse(saved), { 'Chasseur avec part': '3000 comp + 50 rare metal' });
  assert.deepEqual(catalog.getArticlePriceBreakdown('Chasseur avec part'), {
    gg: 0, resources: { comp: 3000, 'rare metal': 50 }
  });
  const manager = new TicketManager({ user: { id: 'bot' } }, new CartManager());
  assert.equal(manager.getPriceLabel('Chasseur avec part'), '3000 comp + 50 rare metal');
  manager.cartManager.getCart = async () => [{ article: 'Chasseur avec part', quantity: 2 }];
  assert.match(await manager.renderCart('ticket'), /6 000 comp \+ 100 rare metal/);

  const list = await invoke('list', null, null);
  assert.match(list[0].content, /\*\*Chasseur avec part\*\* : 3000 comp \+ 50 rare metal|\*\*Chasseur avec part\*\*: 3000 comp \+ 50 rare metal/);
  assert.doesNotMatch(list[0].content, /3000 comp \+ 50 rare metal GG coins/);
  const prices = Object.values(catalog.ARTICLES_DB).map(article => article.price);
  try {
    for (const article of Object.values(catalog.ARTICLES_DB)) article.price = `100 ${'a'.repeat(96)}`;
    const pages = await invoke('list', null, null);
    assert.ok(pages.length > 1);
    assert.ok(pages.every(page => page.content.length <= 1900));
    assert.equal(pages.map(page => page.content).join('\n').split('• **').length - 1, prices.length);
  } finally {
    Object.values(catalog.ARTICLES_DB).forEach((article, index) => { article.price = prices[index]; });
  }

  const invalid = await invoke('set', 'Chasseur avec part', '3000 comp + erreur');
  assert.match(invalid[0].content, /(?:Prix invalide|Invalid price)/);
  assert.equal(catalog.ARTICLES_DB['Chasseur avec part'].price, '3000 comp + 50 rare metal');
  const unauthorized = await invoke('set', 'Chasseur avec part', '20 comp', false);
  assert.match(unauthorized[0].content, /(?:Seul le rôle vendeur|Only the seller role)/);

  failWrite = true;
  const failed = await invoke('set', 'Chasseur avec part', '4000 comp');
  assert.match(failed[0].content, /(?:prix précédent a été conservé|previous price was kept)/);
  assert.equal(catalog.ARTICLES_DB['Chasseur avec part'].price, '3000 comp + 50 rare metal');
  assert.deepEqual(JSON.parse(saved), { 'Chasseur avec part': '3000 comp + 50 rare metal' });
  failWrite = false;

  const modulePath = require.resolve('../src/data/articleCatalog');
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  delete require.cache[modulePath];
  const reloaded = require('../src/data/articleCatalog');
  assert.equal(reloaded.ARTICLES_DB['Chasseur avec part'].price, '3000 comp + 50 rare metal');
  assert.deepEqual(reloaded.getArticlePriceBreakdown('Chasseur avec part'), {
    gg: 0, resources: { comp: 3000, 'rare metal': 50 }
  });

  saved = JSON.stringify({ 'Chasseur avec part': 1200 });
  delete require.cache[modulePath];
  const legacy = require('../src/data/articleCatalog');
  assert.equal(legacy.ARTICLES_DB['Chasseur avec part'].price, 1200);
  assert.deepEqual(legacy.getArticlePriceBreakdown('Chasseur avec part'), { gg: 1200, resources: {} });
  assert.equal(legacy.formatArticlePrice(1200), '1 200 GG coins');
});

test('les prix saisis sont entièrement analysables pour le panier', () => {
  assert.deepEqual(catalog.parseArticlePrice('1 000 comp + 40 rare metal + 5 comp + 20 GG coins'), {
    gg: 20, resources: { comp: 1005, 'rare metal': 40 }
  });
  assert.deepEqual(catalog.parseArticlePrice('500'), { gg: 500, resources: {} });
  assert.equal(catalog.formatArticlePrice('500'), '500 GG coins');
  for (const price of ['', 'gratuit', '100 comp +', '-10 comp', '100.5 comp', '99999999999999999 comp']) {
    assert.equal(catalog.parseArticlePrice(price), null, price);
  }
  for (const article of Object.values(catalog.ARTICLES_DB)) {
    assert.ok(catalog.parseArticlePrice(article.price), article.label);
  }
});
