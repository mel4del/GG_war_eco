const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs').promises;
const path = require('node:path');
const os = require('node:os');
const { claimPayment, completePayment } = require('../src/data/paymentClaimManager');
const { lockPayment, unlockPayment, isPaymentLocked } = require('../src/data/paymentLockManager');

function fakeStorage(t, log = '[]') {
  const files = new Map();
  t.mock.method(fs, 'readFile', async (file) => {
    assert.equal(path.basename(file), 'paid_tickets.json');
    return log;
  });
  t.mock.method(fs, 'mkdir', async () => {});
  t.mock.method(fs, 'open', async (file, flags) => {
    assert.equal(flags, 'wx');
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
  t.mock.method(fs, 'writeFile', async (file, content) => files.set(file, content));
  return files;
}

test('une validation simultanée ou ultérieure ne réserve le ticket qu’une fois', async (t) => {
  const files = fakeStorage(t);
  const results = await Promise.all([claimPayment('1', '2'), claimPayment('1', '2')]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await claimPayment('1', '2'), false);
  await completePayment('1', '2');
  assert.equal(JSON.parse([...files.values()][0]).status, 'completed');
  assert.equal(await claimPayment('1', '2'), false);
  assert.equal(await claimPayment('1', '3'), true);
});

test('un ticket déjà payé dans le journal ne peut pas être validé à nouveau', async (t) => {
  const files = fakeStorage(t, JSON.stringify([{ guildId: '1', channelId: '2' }]));
  assert.equal(await claimPayment('1', '2'), false);
  assert.equal(files.size, 0);
});

test('un journal invalide bloque la validation au lieu de créer une réservation', async (t) => {
  const files = fakeStorage(t, 'invalide');
  await assert.rejects(claimPayment('1', '2'));
  assert.equal(files.size, 0);
});

test('la réservation persiste après rechargement du module', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'war-eco-payment-test-'));
  const actualOpen = fs.open.bind(fs);
  const actualUnlink = fs.unlink.bind(fs);
  const actualRmdir = fs.rmdir.bind(fs);
  const file = path.join(directory, '1-2.json');
  t.after(async () => {
    await actualUnlink(file);
    await actualRmdir(directory);
  });
  t.mock.method(fs, 'readFile', async () => '[]');
  t.mock.method(fs, 'mkdir', async () => {});
  t.mock.method(fs, 'open', async (_file, flags) => actualOpen(file, flags));
  assert.equal(await claimPayment('1', '2'), true);
  const modulePath = require.resolve('../src/data/paymentClaimManager');
  delete require.cache[modulePath];
  const reloaded = require(modulePath);
  assert.equal(await reloaded.claimPayment('1', '2'), false);
});

test('le verrou reste actif tant que le traitement ne le libère pas', (t) => {
  t.mock.method(Date, 'now', () => 0);
  assert.equal(lockPayment('ticket'), true);
  Date.now.mock.mockImplementation(() => 60000);
  assert.equal(isPaymentLocked('ticket'), true);
  assert.equal(lockPayment('ticket'), false);
  unlockPayment('ticket');
  assert.equal(lockPayment('ticket'), true);
  unlockPayment('ticket');
});
