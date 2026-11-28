const fs = require('fs');
const path = require('path');

const PRICE_OVERRIDES_FILE = path.join(__dirname, 'article_prices.json');

const ARTICLES_DB = {
  "Chasseur": { price: "2000 comp + 40 rare metal", label: "Chasseur", cat: "plane" },
  "Chasseur avec part": { price: "8000 comp + 40 rare metal", label: "Chasseur avec part", cat: "plane" },
  "Torpilleur": { price: "1000 comp + 80 rare metal", label: "Torpilleur", cat: "plane" },
  "Torpilleur avec part": { price: "11000 comp + 80 rare metal", label: "Torpilleur avec part", cat: "plane" },
  "Sea Fighter": { price: "1000 comp + 40 rare metal", label: "Sea Fighter", cat: "plane" },
  "Sea Fighter avec part": { price: "7000 comp + 40 rare metal", label: "Sea Fighter avec part", cat: "plane" },
  "Bombardier": { price: "18000 comp + 240 rare metal", label: "Bombardier", cat: "plane" },
  "Bombardier avec part": { price: "23000 comp + 240 rare metal", label: "Bombardier avec part", cat: "plane" },
  "Paratrooper": { price: "2000 comp + 120 rare metal", label: "Paratrooper", cat: "plane" },
  "Paratrooper avec part": { price: "6000 comp + 120 rare metal", label: "Paratrooper avec part", cat: "plane" },
  "Rocket Aircraft": { price: "1000 comp + 80 rare metal", label: "Rocket Aircraft", cat: "plane" },
  "Rocket Aircraft avec part": { price: "8000 comp + 80 rare metal", label: "Rocket Aircraft avec part", cat: "plane" },

  "Frigate": { price: "27000 comp + 960 rare metal", label: "Frégate", cat: "ship" },
  "LH / Bowhead": { price: "19000 comp + 640 rare", label: "LH / Bowhead", cat: "ship" },
  "Submarine": { price: "35000 comp + 1200 rare metal", label: "Submarine", cat: "ship" },
  "Mercy": { price: "37000 comp + 1280 rare metal", label: "Mercy", cat: "ship" },
  "Battleship": { price: "68000 comp + 3200 rare metal", label: "Battleship", cat: "ship" },
  "Tümmler": { price: "19000 comp + 640 rare metal", label: "Tümmler", cat: "ship" },
  "Bluefin": { price: "57000 comp + 2000 rare metal", label: "Bluefin", cat: "ship" },

  "Battle Tank/Flood": { price: "10000 comp", label: "Battle Tank/Flood", cat: "tank" },
  "Fire Battle Tank / Juggernaut": { price: "15000 comp", label: "Fire Battle Tank / Juggernaut", cat: "tank" },
  "SPG / Flood stain": { price: "25000 compo", label: "SPG / Flood stain", cat: "tank" },
  "Super Heavy Tank / Cullen predator": { price: "60000 comp", label: "Super Heavy Tank / Cullen predator", cat: "tank" },
  "BT AA": { price: "12000 comp", label: "BT AA", cat: "tank" },

  "RSC": { price: "46000 comp + 700 rare metal", label: "RSC", cat: "wagon" },
  "Warsmith - Wagon arméee": { price: "2500 comp", label: "Warsmith - Wagon arméee", cat: "wagon" },
  "Bloodtender - Wagon medical": { price: "12000 comp + 40 rare metal", label: "Bloodtender - Wagon medical", cat: "wagon" },
 
  "Weather Station": { price: "10000 comp + 40 rare metal", label: "Weather Station", cat: "structure" },
  "Radar Station": { price: "20000 comp + 80 rare metal", label: "Radar Station", cat: "structure" },
  "SC": { price: "30000 comp + 120 rare metal", label: "SC", cat: "structure" },
  "Saddam": { price: "40000 comp + 160 rare metal", label: "Saddam", cat: "structure" },
  "Intelligence Center": { price: "50000 comp + 200 rare metal", label: "Intelligence Center", cat: "structure" },
};

let priceOverrides = {};

const loadPriceOverrides = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(PRICE_OVERRIDES_FILE, 'utf8'));
    priceOverrides = parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[prices] Erreur chargement des prix:', error);
    }
  }
};

const savePriceOverrides = () => {
  try {
    fs.writeFileSync(PRICE_OVERRIDES_FILE, JSON.stringify(priceOverrides, null, 2), 'utf8');
    return true;
  } catch (error) {
    console.error('[prices] Erreur sauvegarde des prix:', error);
    return false;
  }
};

const getArticlePrice = (articleId) => {
  const override = priceOverrides[articleId];
  return Number.isInteger(override) && override >= 0
    ? override
    : ARTICLES_DB[articleId]?.price || 0;
};

const getArticlePriceBreakdown = (articleId) => {
  const price = getArticlePrice(articleId);
  if (typeof price === 'number') return { gg: price, resources: {} };
  if (/^\d+$/.test(price.trim())) return { gg: Number(price), resources: {} };

  const resources = {};
  for (const part of price.split('+')) {
    const value = part.trim();
    const match = value.match(/^([\d\s]+)\s*(.*)$/);
    if (!match) continue;
    const quantity = Number(match[1].replace(/\s/g, ''));
    const resource = (match[2].trim() || 'comp').toLowerCase();
    if (Number.isFinite(quantity) && resource) resources[resource] = quantity;
  }
  return { gg: 0, resources };
};

const setArticlePrice = (articleId, price) => {
  if (!Object.prototype.hasOwnProperty.call(ARTICLES_DB, articleId)) return false;
  const previous = priceOverrides[articleId];
  priceOverrides[articleId] = price;
  if (!savePriceOverrides()) {
    if (previous === undefined) delete priceOverrides[articleId];
    else priceOverrides[articleId] = previous;
    return false;
  }
  return true;
};

loadPriceOverrides();

module.exports = {
  ARTICLES_DB,
  getArticlePrice,
  getArticlePriceBreakdown,
  setArticlePrice
};
