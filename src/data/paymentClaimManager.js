const fs = require('fs').promises;
const path = require('path');

const DATA_DIRECTORY = __dirname;
const CLAIM_DIRECTORY = path.join(DATA_DIRECTORY, 'payment_claims');
const PAID_TICKETS_FILE = path.join(DATA_DIRECTORY, 'paid_tickets.json');

function claimPath(guildId, channelId) {
  if (!/^\d+$/.test(guildId) || !/^\d+$/.test(channelId)) {
    throw new Error('Identifiants de serveur ou de ticket invalides.');
  }
  return path.join(CLAIM_DIRECTORY, `${guildId}-${channelId}.json`);
}

async function claimPayment(guildId, channelId) {
  const file = claimPath(guildId, channelId);
  let paidTickets;
  try {
    paidTickets = JSON.parse(await fs.readFile(PAID_TICKETS_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    paidTickets = [];
  }
  if (!Array.isArray(paidTickets)) throw new Error('Le journal des tickets payés est invalide.');
  if (paidTickets.some(ticket => ticket.guildId === guildId && ticket.channelId === channelId)) return false;

  await fs.mkdir(CLAIM_DIRECTORY, { recursive: true });
  let handle;
  try {
    handle = await fs.open(file, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ guildId, channelId, status: 'processing', startedAt: new Date().toISOString() }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  return true;
}

async function completePayment(guildId, channelId) {
  await fs.writeFile(claimPath(guildId, channelId), JSON.stringify({
    guildId,
    channelId,
    status: 'completed',
    completedAt: new Date().toISOString()
  }));
}

module.exports = { claimPayment, completePayment };
