const test = require('node:test');
const assert = require('node:assert/strict');
const CartManager = require('../src/managers/CartManager');
const TicketManager = require('../src/managers/TicketManager');

test('setItemQuantity replaces, adds, and removes an exact cart quantity', async () => {
  const cartManager = new CartManager();

  await cartManager.setItemQuantity('ticket', 'Small part', 3);
  assert.deepEqual(await cartManager.getCart('ticket'), [{ article: 'Small part', quantity: 3 }]);

  await cartManager.setItemQuantity('ticket', 'Small part', 5);
  assert.deepEqual(await cartManager.getCart('ticket'), [{ article: 'Small part', quantity: 5 }]);

  await cartManager.setItemQuantity('ticket', 'Small part', 0);
  assert.deepEqual(await cartManager.getCart('ticket'), []);
});

test('setItemQuantity rejects negative and non-integer quantities', async () => {
  const cartManager = new CartManager();

  await assert.rejects(cartManager.setItemQuantity('ticket', 'Small part', -1), RangeError);
  await assert.rejects(cartManager.setItemQuantity('ticket', 'Small part', 1.5), RangeError);
});

test('configured part and engine prices are included in the cart total', async () => {
  const cartManager = new CartManager();
  await cartManager.setItemQuantity('ticket', 'Small part', 2);
  await cartManager.setItemQuantity('ticket', 'Small engine', 3);
  await cartManager.setItemQuantity('ticket', 'Chasseur avec part', 1);
  const ticketManager = new TicketManager({ user: { id: 'bot' } }, cartManager);

  const summary = await ticketManager.renderCart('ticket');

  assert.match(summary, /\*\*Small part\*\* x2/);
  assert.match(summary, /\*\*Small engine\*\* x3/);
  assert.match(summary, /Total\s*: 8 000 comp \+ 40 rare metal \+ 4 000 sulfur/);
});
