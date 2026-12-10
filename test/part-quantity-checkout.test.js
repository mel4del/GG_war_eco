const test = require('node:test');
const assert = require('node:assert/strict');
const handleButtons = require('../src/interactions/buttons');

const client = { user: { id: 'bot' } };
const owner = { id: '123' };
const makeChannel = id => ({
  id,
  topic: `owner:${owner.id}`,
  messages: { fetch: async () => [] },
  send: async () => {}
});

const selectAddItem = async (channel, article) => {
  let modal;
  let response;
  await handleButtons({
    isButton: () => false,
    isStringSelectMenu: () => true,
    isModalSubmit: () => false,
    customId: 'add_item',
    values: [article],
    channel,
    user: owner,
    deferUpdate: async () => {},
    showModal: async shown => { modal = shown.toJSON(); },
    reply: async payload => { response = payload; },
    deferred: false,
    replied: false,
    message: { edit: async () => {} }
  }, client);
  return { modal, response };
};

const submitQuantity = async (channel, modal, quantity) => {
  let response;
  await handleButtons({
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => true,
    customId: modal.custom_id,
    channel,
    user: owner,
    fields: { getTextInputValue: () => String(quantity) },
    reply: async payload => { response = payload; },
    deferred: false,
    replied: false
  }, client);
  return response;
};

const checkout = async (channel) => {
  let modalWasShown = false;
  let response;
  await handleButtons({
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    customId: 'checkout',
    channel,
    user: owner,
    showModal: async () => { modalWasShown = true; },
    reply: async payload => { response = payload; },
    deferred: false,
    replied: false
  }, client);
  return { modalWasShown, response };
};

test('selecting a part or engine prompts for its quantity immediately', async () => {
  const channel = makeChannel('selected-part-checkout');
  const selection = await selectAddItem(channel, 'Small engine');

  assert.equal(selection.response, undefined);
  assert.deepEqual(
    selection.modal.components.map(row => row.components[0].custom_id),
    ['part_quantity_small_engine']
  );
  assert.equal(selection.modal.components[0].components[0].value, '0');

  const saved = await submitQuantity(channel, selection.modal, 12);
  assert.match(saved.content, /Small engine.*12/);

  const laterSelection = await selectAddItem(channel, 'Small engine');
  assert.equal(laterSelection.modal.components[0].components[0].value, '12');

  const confirmation = await checkout(channel);
  assert.equal(confirmation.modalWasShown, false);
  assert.match(confirmation.response.content, /\*\*Small engine\*\* x12/);
});

test('regular articles do not open a quantity modal', async () => {
  const channel = makeChannel('regular-item-checkout');
  const selection = await selectAddItem(channel, 'Chasseur avec part');

  assert.equal(selection.modal, undefined);
  const confirmation = await checkout(channel);
  assert.equal(confirmation.modalWasShown, false);
  assert.match(confirmation.response.content, /(?:Récapitulatif de ta commande|Order Summary)/);
});

test('the configured item limit counts vehicles by quantity and each part type once', async () => {
  const vehicleLimitChannel = makeChannel('vehicle-limit-checkout');
  await selectAddItem(vehicleLimitChannel, 'Chasseur avec part');
  await selectAddItem(vehicleLimitChannel, 'Chasseur avec part');
  assert.equal((await selectAddItem(vehicleLimitChannel, 'Bombardier avec part')).response, undefined);
  const extraPart = await selectAddItem(vehicleLimitChannel, 'Small engine');
  assert.match(extraPart.response.content, /(?:limitée à 3 articles au total|limited to 3 items in total)/);

  const partQuantityChannel = makeChannel('part-quantity-limit-checkout');
  await selectAddItem(partQuantityChannel, 'Chasseur avec part');
  await selectAddItem(partQuantityChannel, 'Chasseur avec part');
  const engineSelection = await selectAddItem(partQuantityChannel, 'Small engine');
  const savedQuantity = await submitQuantity(partQuantityChannel, engineSelection.modal, 12);
  assert.match(savedQuantity.content, /Small engine.*12/);

  const repeatedEngine = await selectAddItem(partQuantityChannel, 'Small engine');
  assert.equal(repeatedEngine.response, undefined);
  assert.equal(repeatedEngine.modal.components[0].components[0].value, '12');

  const differentPart = await selectAddItem(partQuantityChannel, 'Large part');
  assert.match(differentPart.response.content, /(?:limitée à 3 articles au total|limited to 3 items in total)/);
});

test('le paiement des pièces affiche et suit le sulfur sans total GG trompeur', async () => {
  const channel = makeChannel('part-payment');
  const messages = [];
  channel.guild = {
    members: {
      me: { id: 'bot' },
      fetch: async () => ({ displayName: '[REG] Client' })
    }
  };
  channel.client = client;
  channel.permissionsFor = () => ({ has: () => true });
  channel.messages.fetch = async id => typeof id === 'string'
    ? messages.find(message => message.id === id)
    : [];
  channel.send = async payload => {
    const message = {
      ...payload,
      id: String(messages.length + 1),
      edit: async function (update) { Object.assign(this, update); return this; }
    };
    messages.push(message);
    return message;
  };
  const select = await selectAddItem(channel, 'Large part');
  await submitQuantity(channel, select.modal, 5);

  const interact = async (type, customId, options = {}) => {
    const interaction = {
      isButton: () => type === 'button',
      isStringSelectMenu: () => type === 'select',
      isModalSubmit: () => type === 'modal',
      customId,
      channel,
      guild: channel.guild,
      guildId: 'part-payment-guild',
      user: owner,
      reply: async payload => { interaction.response = payload; },
      update: async payload => { interaction.response = payload; },
      ...options
    };
    await handleButtons(interaction, client);
    return interaction;
  };

  await interact('button', 'open_payment_modal');
  const opened = await interact('button', 'open_payment_details');
  assert.match(opened.response.content, /4 000 Sulfur/);
  assert.match(opened.response.content, /\*\*Sulfur:\*\* 0/);
  assert.doesNotMatch(opened.response.content, /Total ressources|Différence/);

  const missing = await interact('button', 'send_to_vendor');
  assert.match(missing.response.content, /(?:Ressources insuffisantes|Insufficient resources)\s*:\s*4 000 Sulfur/);
  assert.doesNotMatch(missing.response.content, /GG/);

  const normal = await interact('select', 'select_payment_type', { values: ['normal'], message: {} });
  assert.match(normal.response.content, /\*\*Sulfur:\*\* 4 000/);
  assert.doesNotMatch(normal.response.content, /Total ressources|Différence/);

  const reset = await interact('button', 'reset_resources', { message: {} });
  assert.match(reset.response.content, /\*\*Sulfur:\*\* 0/);
  await interact('select', 'select_payment_type', { values: ['normal'], message: {} });

  const submitted = await interact('button', 'send_to_vendor');
  assert.match(submitted.response.content, /(?:Paiement exact|Exact payment)/);
  assert.doesNotMatch(submitted.response.content, /GG/);
  const receipt = messages.find(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  assert.ok(receipt);
  assert.match(receipt.content, /\*\*(?:Montant|Amount):\*\*\s*\*\*4 000 Sulfur\*\*/);
  assert.match(receipt.content, /\*\*(?:Paiement à fournir|Payment to provide):\*\*\n• \*\*Sulfur:\*\* 4 000/);
  assert.match(receipt.content, /\*\*Sulfur:\*\* 0 \/ 4 000/);
  assert.match(receipt.content, /(?:Ressources manquantes|Missing resources)\s*:\s*4 000 Sulfur/);

  await interact('modal', 'add_ticket_resource_modal_souffre', {
    member: { roles: { cache: { has: () => true, some: () => true } } },
    fields: { getTextInputValue: () => '4000' }
  });
  assert.match(receipt.content, /\*\*Sulfur:\*\* 4 000 \/ 4 000/);
  assert.match(receipt.content, /(?:Paiement exact|Exact payment)/);

  await selectAddItem(channel, 'SPG / Flood stain');
  await selectAddItem(channel, 'LH / Bowhead');
  await interact('button', 'open_payment_modal');
  const mixed = await interact('button', 'open_payment_details');
  assert.match(mixed.response.content, /(?:44 000 Composants|44 000 Components)/);
  assert.match(mixed.response.content, /640 Rare metal/);
  assert.match(mixed.response.content, /4 000 Sulfur/);
  const mixedNormal = await interact('select', 'select_payment_type', { values: ['normal'], message: {} });
  assert.match(mixedNormal.response.content, /\*\*(?:Composants|Components):\*\*\s*44 000/);
  assert.match(mixedNormal.response.content, /\*\*Rare metal:\*\* 640/);
  assert.match(mixedNormal.response.content, /\*\*Sulfur:\*\* 4 000/);
  const mixedSubmitted = await interact('button', 'send_to_vendor');
  assert.match(mixedSubmitted.response.content, /(?:Paiement exact|Exact payment)/);
  assert.doesNotMatch(mixedSubmitted.response.content, /GG|Surpaiement/);
  const mixedReceipt = messages.findLast(message => message.content?.includes('Demande de confirmation de paiement') || message.content?.includes('Payment confirmation request'));
  assert.match(mixedReceipt.content, /\*\*(?:Composants|Components):\*\*\s*0 \/ 44 000/);
  assert.match(mixedReceipt.content, /\*\*Rare metal:\*\* 0 \/ 640/);
  assert.match(mixedReceipt.content, /\*\*Sulfur:\*\* 0 \/ 4 000/);
});
