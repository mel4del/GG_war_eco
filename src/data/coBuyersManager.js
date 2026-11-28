const fs = require('fs').promises;
const path = require('path');

const CO_BUYERS_FILE = path.join(__dirname, 'co_buyers.json');

async function readCoBuyers() {
  try {
    const data = await fs.readFile(CO_BUYERS_FILE, 'utf8');
    return JSON.parse(data);
  } catch (e) {
    return {};
  }
}

async function writeCoBuyers(data) {
  try {
    await fs.mkdir(path.dirname(CO_BUYERS_FILE), { recursive: true });
    await fs.writeFile(CO_BUYERS_FILE, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('[co-buyers] Error writing co-buyers file:', e);
    return false;
  }
}

async function addCoBuyer(ticketId, userId) {
  const data = await readCoBuyers();
  if (!data[ticketId]) {
    data[ticketId] = [];
  }
  if (!data[ticketId].includes(userId)) {
    data[ticketId].push(userId);
  }
  return await writeCoBuyers(data);
}

async function removeCoBuyer(ticketId, userId) {
  const data = await readCoBuyers();
  if (data[ticketId]) {
    data[ticketId] = data[ticketId].filter(id => id !== userId);
    if (data[ticketId].length === 0) {
      delete data[ticketId];
    }
  }
  return await writeCoBuyers(data);
}

async function getCoBuyers(ticketId) {
  const data = await readCoBuyers();
  return data[ticketId] || [];
}

async function clearCoBuyers(ticketId) {
  const data = await readCoBuyers();
  delete data[ticketId];
  return await writeCoBuyers(data);
}

module.exports = {
  addCoBuyer,
  removeCoBuyer,
  getCoBuyers,
  clearCoBuyers,
  readCoBuyers,
  writeCoBuyers
};
