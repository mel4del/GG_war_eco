const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection, MessageFlags } = require('discord.js');
const fs = require('node:fs').promises;
const path = require('node:path');
const handleButtons = require('../src/interactions/buttons');
const CartManager = require('../src/managers/CartManager');

async function setup(t, channelId) {
  t.mock.method(CartManager.prototype, 'getCart', async () => [{ article: 'Fighter with part', quantity: 1 }]);
  const messages = [];
  const guild = {
    members: {
      me: { id: 'bot' },
      fetch: async () => ({ displayName: '[REG] Client' })
    }
  };
  const categories = new Collection([['1479503110270619679', {
    id: '1479503110270619679',
    name: 'résumés',
    type: ChannelType.GuildCategory,
    permissionOverwrites: { cache: new Collection() }
  }]]);
  guild.channels = { cache: categories, fetch: async () => categories };
  const channel = {
    id: channelId,
    topic: 'owner:123 war-eco:plane',
    guild,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async (id) => messages.find(message => message.id === id) },
    send: async (payload) => {
      const message = {
        ...payload,
        id: String(1000 + messages.length),
        async edit(update) { Object.assign(this, update); return this; }
      };
      messages.push(message);
      return message;
    }
  };
  const client = { user: { id: 'bot' } };
  channel.client = client;
  const seller = { roles: { cache: { has: () => true, some: () => true } } };
  const buyer = { roles: { cache: { has: () => false, some: () => false } } };

  const interact = async (type, customId, options = {}) => {
    const interaction = {
      isButton: () => type === 'button',
      isStringSelectMenu: () => type === 'select',
      isModalSubmit: () => type === 'modal',
      isChatInputCommand: () => type === 'command',
      customId,
      commandName: type === 'command' ? customId : undefined,
      channel,
      guild,
      guildId: 'guild',
      user: { id: '123' },
      member: buyer,
      fields: { getTextInputValue: () => '800 rare' },
      reply: async (payload) => { interaction.response = payload; },
      followUp: async (payload) => { interaction.response = payload; },
      deferUpdate: async () => { interaction.deferred = true; },
      editReply: async (payload) => { interaction.response = payload; },
      update: async (payload) => { Object.assign(interaction.message, payload); interaction.response = payload; },
      ...options
    };
    await handleButtons(interaction, client);
    return interaction;
  };
  await interact('button', 'open_payment_modal');
  await interact('modal', 'special_payment_modal');
  return { interact, messages, seller, buyer, channel };
}

test('la proposition attend une validation privée du vendeur', async (t) => {
  const { interact, messages, seller, buyer } = await setup(t, 'special-accept');
  const proposal = messages[1];
  assert.match(proposal.content, /(?:En attente de validation|Awaiting)/i);
  assert.deepEqual(proposal.components[0].toJSON().components.map(button => button.custom_id), ['review_special_payment', 'cancel_special_payment']);
  const duplicate = await interact('modal', 'special_payment_modal');
  assert.match(duplicate.response.content, /(?:déjà en attente|already awaiting)/i);
  assert.equal(messages.length, 2);

  const unauthorized = await interact('button', 'review_special_payment', { member: buyer, message: proposal });
  assert.match(unauthorized.response.content, /(?:Seul un vendeur|Only a seller)/i);
  const review = await interact('button', 'review_special_payment', { member: seller, message: proposal });
  assert.equal(review.response.flags, MessageFlags.Ephemeral);
  const buttons = review.response.components[0].toJSON().components;
  assert.deepEqual(buttons.map(button => button.custom_id), [
    `accept_special_payment_${proposal.id}`, `refuse_special_payment_${proposal.id}`
  ]);
  const forged = await interact('button', buttons[0].custom_id, { member: buyer });
  assert.match(forged.response.content, /(?:Seul un vendeur|Only a seller)/i);

  const accepted = await interact('button', buttons[0].custom_id, { member: seller });
  assert.match(accepted.response.content, /(?:accepté|accepted)/i);
  assert.match(proposal.content, /(?:accepté|accepted)/i);
  assert.doesNotMatch(proposal.content, /(?:En attente|Awaiting)/i);
  assert.deepEqual(proposal.components, []);
  assert.match(messages[2].content, /(?:Demande de confirmation de paiement|Payment confirmation request)/i);
  const stale = await interact('button', buttons[0].custom_id, { member: seller });
  assert.match(stale.response.content, /(?:plus en attente|no longer pending)/i);
  const legacy = await interact('button', 'accept_special_payment', { member: seller });
  assert.match(legacy.response.content, /(?:plus en attente|no longer pending)/i);
  assert.equal(messages.length, 3);
});

test('un refus ou une annulation empêche une ancienne validation', async (t) => {
  const { interact, messages, seller } = await setup(t, 'special-refuse');
  const first = messages[1];
  const review = await interact('button', 'review_special_payment', { member: seller, message: first });
  const [accept, refuse] = review.response.components[0].toJSON().components;
  await interact('button', refuse.custom_id, { member: seller });
  assert.match(first.content, /(?:refusé|refused)/i);
  const stale = await interact('button', accept.custom_id, { member: seller });
  assert.match(stale.response.content, /(?:plus en attente|no longer pending)/i);

  await interact('modal', 'special_payment_modal');
  const second = messages[2];
  const oldReview = await interact('button', 'review_special_payment', { member: seller, message: first });
  assert.match(oldReview.response.content, /(?:Aucun paiement spécial|No special payment)/i);
  const secondReview = await interact('button', 'review_special_payment', { member: seller, message: second });
  const secondAccept = secondReview.response.components[0].toJSON().components[0].custom_id;
  await interact('button', 'cancel_special_payment', { message: second });
  assert.match(second.content, /(?:annulé|cancelled)/i);
  const afterCancel = await interact('button', secondAccept, { member: seller });
  assert.match(afterCancel.response.content, /(?:plus en attente|no longer pending)/i);
  const noPending = await interact('button', 'review_special_payment', { member: seller, message: second });
  assert.match(noPending.response.content, /(?:Aucun paiement spécial|No special payment)/i);
});

test('un échec de la demande de réception laisse la proposition en attente', async (t) => {
  const { interact, messages, seller, channel } = await setup(t, 'special-error');
  const proposal = messages[1];
  const review = await interact('button', 'review_special_payment', { member: seller, message: proposal });
  const accept = review.response.components[0].toJSON().components[0].custom_id;
  const originalSend = channel.send;
  channel.send = async () => { throw new Error('envoi impossible'); };
  await assert.rejects(interact('button', accept, { member: seller }), /envoi impossible/);
  assert.match(proposal.content, /(?:En attente de validation|Awaiting)/i);
  channel.send = originalSend;
  await interact('button', accept, { member: seller });
  assert.match(proposal.content, /(?:accepté|accepted)/i);
});

test('les confirmations simultanées, répétées ou après une erreur ne doublent pas la transaction', async (t) => {
  const { interact, messages, seller, channel } = await setup(t, '200');
  channel.guild.id = '100';
  channel.guild.roles = { everyone: 'everyone', cache: { find: () => null } };
  let summaries = 0;
  const edits = [];
  const isSummary = (message) => message.components?.[0]?.toJSON?.().components?.[0]?.custom_id === 'complete_order';
  channel.edit = async (options) => {
    if (options.parent) {
      edits.push(options);
      channel.parentId = options.parent;
    }
  };
  const files = new Map();
  let paidLog = '[]';
  const originalReadFile = fs.readFile.bind(fs);
  const originalMkdir = fs.mkdir.bind(fs);
  const originalWriteFile = fs.writeFile.bind(fs);
  const originalOpen = fs.open.bind(fs);
  t.mock.method(fs, 'readFile', async (file, ...args) =>
    path.basename(file) === 'paid_tickets.json' ? paidLog : originalReadFile(file, ...args));
  t.mock.method(fs, 'mkdir', async (dir, ...args) =>
    path.basename(dir) === 'payment_claims' || path.basename(dir) === 'data' ? undefined : originalMkdir(dir, ...args));
  t.mock.method(fs, 'open', async (file, flags) => {
    if (path.basename(path.dirname(file)) !== 'payment_claims') return originalOpen(file, flags);
    if (files.has(file)) {
      const error = new Error('exists');
      error.code = 'EEXIST';
      throw error;
    }
    files.set(file, '');
    return {
      writeFile: async (content) => files.set(file, content),
      sync: async () => {},
      close: async () => {}
    };
  });
  t.mock.method(fs, 'writeFile', async (file, content, ...args) => {
    if (path.basename(file) === 'paid_tickets.json') paidLog = content;
    else if (path.basename(path.dirname(file)) === 'payment_claims') files.set(file, content);
    else return originalWriteFile(file, content, ...args);
  });
  let releaseFetch;
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  const gate = new Promise(resolve => { releaseFetch = resolve; });
  let apiCalls = 0;
  const apiBodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    apiCalls++;
    apiBodies.push(JSON.parse(options.body));
    fetchStarted();
    await gate;
    return { ok: true, text: async () => JSON.stringify({ success: true }) };
  });

  const proposal = messages[1];
  const review = await interact('button', 'review_special_payment', { member: seller, message: proposal });
  await interact('button', review.response.components[0].toJSON().components[0].custom_id, { member: seller });
  const receipt = messages[2];
  for (const quantity of ['125', '75']) {
    await interact('modal', 'add_ticket_resource_modal_composants', {
      member: seller,
      fields: { getTextInputValue: () => quantity }
    });
  }
  const first = interact('button', 'confirm_payment', { member: seller, message: receipt });
  await started;
  const concurrent = await interact('button', 'confirm_payment', { member: seller, message: receipt });
  assert.match(concurrent.response.content, /(?:déjà en cours|already in progress)/i);
  releaseFetch();
  await first;
  assert.equal(apiCalls, 1);
  const recordedPayment = JSON.parse(paidLog)[0];
  assert.equal(recordedPayment.unquantifiedPayment, true);
  assert.deepEqual(recordedPayment.addedResources, { composants: 200 });
  summaries = messages.filter(isSummary).length;
  assert.equal(summaries, 1);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].parent, '1479503110270619679');
  assert.equal(edits[0].lockPermissions, false);
  assert.match(edits[0].name, /^résumé-reg-.+-\d{6}$/);
  assert.equal(apiBodies[0].receipt_name, edits[0].name);
  assert.deepEqual(messages.find(isSummary).components[0].toJSON().components.map(button => button.custom_id),
    ['complete_order', 'close_ticket']);
  assert.deepEqual(receipt.components, []);

  await interact('button', 'open_payment_modal');
  await interact('modal', 'special_payment_modal');
  const nextProposal = messages.findLast(message => message.content?.includes('Paiement spécial proposé') || message.content?.includes('Special payment proposed'));
  const nextReview = await interact('button', 'review_special_payment', { member: seller, message: nextProposal });
  await interact('button', nextReview.response.components[0].toJSON().components[0].custom_id, { member: seller });
  const nextReceipt = messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  const duplicate = await interact('button', 'confirm_payment', { member: seller, message: nextReceipt });
  assert.match(duplicate.response.content, /(?:déjà été validé|already been confirmed)/i);
  assert.equal(apiCalls, 1);
  assert.equal(messages.filter(isSummary).length, 1);
  assert.equal(edits.length, 1);

  const failing = await setup(t, '201');
  failing.channel.guild.id = '100';
  const failedReview = await failing.interact('button', 'review_special_payment', { member: failing.seller, message: failing.messages[1] });
  await failing.interact('button', failedReview.response.components[0].toJSON().components[0].custom_id, { member: failing.seller });
  globalThis.fetch.mock.mockImplementation(async () => {
    apiCalls++;
    throw new Error('connexion interrompue');
  });
  const failedReceipt = failing.messages[2];
  const failure = await failing.interact('button', 'confirm_payment', { member: failing.seller, message: failedReceipt });
  assert.match(failure.response.content, /(?:administrateur doit vérifier|administrator must verify)/i);
  const retry = await failing.interact('button', 'confirm_payment', { member: failing.seller, message: failedReceipt });
  assert.match(retry.response.content, /(?:traitement doit être vérifié|must be verified)/i);
  assert.equal(apiCalls, 2);

  const normal = await setup(t, '202');
  normal.channel.guild.id = '100';
  normal.channel.edit = async () => { throw new Error('permission refusée'); };
  await normal.interact('button', 'cancel_special_payment', { message: normal.messages[1] });
  await normal.interact('select', 'select_payment_type', { values: ['normal'] });
  await normal.interact('button', 'send_to_vendor');
  const normalReceipt = normal.messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  globalThis.fetch.mock.mockImplementation(async () => {
    apiCalls++;
    return { ok: true, text: async () => JSON.stringify({ success: true }) };
  });
  await normal.interact('button', 'confirm_payment', { member: normal.seller, message: normalReceipt });
  assert.equal(apiCalls, 3);
  assert.equal(normal.messages.filter(isSummary).length, 1);
  assert.ok(normal.messages.some(message => /n'a pas pu être déplacé|could not be moved/i.test(message.content || '')));
  const retryAfterMoveFailure = await normal.interact('button', 'confirm_payment', { member: normal.seller, message: normalReceipt });
  assert.match(retryAfterMoveFailure.response.content, /(?:plus active|no longer active)/i);
  assert.equal(apiCalls, 3);

  const expired = await setup(t, '203');
  expired.channel.guild.id = '100';
  expired.channel.edit = async () => {};
  await expired.interact('button', 'cancel_special_payment', { message: expired.messages[1] });
  await expired.interact('select', 'select_payment_type', { values: ['normal'] });
  await expired.interact('button', 'send_to_vendor');
  const expiredReceipt = expired.messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  await expired.interact('button', 'confirm_payment', {
    member: expired.seller,
    message: expiredReceipt,
    deferUpdate: async () => { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); }
  });
  assert.equal(apiCalls, 4);
  assert.equal(expired.messages.filter(isSummary).length, 1);

  const early = await setup(t, '204');
  early.channel.guild.id = '100';
  await early.interact('button', 'cancel_special_payment', { message: early.messages[1] });
  await early.interact('select', 'select_payment_type', { values: ['normal'] });
  await early.interact('button', 'send_to_vendor');
  const earlyReceipt = early.messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  paidLog = 'invalide';
  const earlyFailure = await early.interact('button', 'confirm_payment', { member: early.seller, message: earlyReceipt });
  assert.match(earlyFailure.response.content, /(?:Aucune transaction n'a été créée|No transaction was created)/i);
  assert.equal(apiCalls, 4);
  paidLog = '[]';

  const warned = await setup(t, '205');
  warned.channel.guild.id = '100';
  warned.channel.edit = async () => {};
  await warned.interact('button', 'cancel_special_payment', { message: warned.messages[1] });
  await warned.interact('select', 'select_payment_type', { values: ['normal'] });
  await warned.interact('button', 'send_to_vendor');
  const warnedReceipt = warned.messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  globalThis.fetch.mock.mockImplementation(async () => {
    apiCalls++;
    return { ok: true, text: async () => '<br />\n<b>Warning</b>: Undefined index in api.php on line 12<br />\n{"success":true,"message":"ok"}' };
  });
  await warned.interact('button', 'confirm_payment', { member: warned.seller, message: warnedReceipt });
  assert.equal(apiCalls, 5);
  assert.equal(warned.messages.filter(isSummary).length, 1);
  assert.ok(warnings.some(warning => /Undefined index in api\.php/.test(warning)));

  const broken = await setup(t, '206');
  broken.channel.guild.id = '100';
  broken.channel.edit = async () => {};
  await broken.interact('button', 'cancel_special_payment', { message: broken.messages[1] });
  await broken.interact('select', 'select_payment_type', { values: ['normal'] });
  await broken.interact('button', 'send_to_vendor');
  const brokenReceipt = broken.messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.map(String).join(' ')));
  globalThis.fetch.mock.mockImplementation(async () => {
    apiCalls++;
    return { ok: true, text: async () => '<br />\n<b>Fatal error</b>: Unknown column receipt_name in api.php' };
  });
  const brokenResult = await broken.interact('button', 'confirm_payment', { member: broken.seller, message: brokenReceipt });
  assert.match(brokenResult.response.content, /(?:administrateur doit vérifier|administrator must verify)/i);
  assert.ok(logged.some(line => /Fatal error : Unknown column receipt_name/.test(line)));
  assert.equal(broken.messages.filter(isSummary).length, 0);
});
