const fs = require('fs');
const path = require('path');

const PRICE_OVERRIDES_FILE = path.join(__dirname, 'article_prices.json');

const ARTICLES_DB = {
  //"Chasseur": { price: "2000 comp + 40 rare metal", label: "Chasseur", cat: "plane" },
  "Fighter with part": { price: "8000 comp + 40 rare metal", label: "Fighter with part", cat: "plane" },
  //"Torpilleur": { price: "1000 comp + 80 rare metal", label: "Torpilleur", cat: "plane" },
  "Torpedo bomber with part": { price: "12000 comp + 80 rare metal", label: "Torpedo bomber with part", cat: "plane" },
  //"Sea Fighter": { price: "1000 comp + 40 rare metal", label: "Sea Fighter", cat: "plane" },
  "Sea Fighter with part": { price: "7000 comp + 40 rare metal", label: "Sea Fighter with part", cat: "plane" },
  //"Bombardier": { price: "18000 comp + 240 rare metal", label: "Bombardier", cat: "plane" },
  "Bomber with part": { price: "25000 comp + 240 rare metal", label: "Bomber with part", cat: "plane" },
  //"Paratrooper": { price: "2000 comp + 120 rare metal", label: "Paratrooper", cat: "plane" },
  "Paratrooper with part": { price: "8000 comp + 120 rare metal", label: "Paratrooper with part", cat: "plane" },
  //"Rocket Aircraft": { price: "1000 comp + 80 rare metal", label: "Rocket Aircraft", cat: "plane" },
  "Rocket Aircraft with part": { price: "9500 comp + 80 rare metal", label: "Rocket Aircraft with part", cat: "plane" },
  "Large part": { price: "800 sulfur", label: "Large part", cat: "plane", type: "part" },
  "Small part": { price: "800 sulfur", label: "Small part", cat: "plane", type: "part" },
  "Small engine": { price: "800 sulfur", label: "Small engine", cat: "plane", type: "part" },
  "Large engine": { price: "800 sulfur", label: "Large engine", cat: "plane", type: "part" },
  "Pilot uniform" :{price: "2 rare metal",  label: "pilote uniforme", cat: "plane"},
  "Paratrooper uniform": {price: "0", label: "paratrooper uniform", cat: "plane" },
  "Paratrooper's Ruck":{price: "0", label: "Paratrooper's Ruck", cat: "plane"},

  
  "Frigate": { price: "27000 comp + 960 rare metal", label: "Frégate", cat: "ship" },
  "LH / Bowhead": { price: "19000 comp + 640 rare", label: "LH / Bowhead", cat: "ship" },
  "Submarine": { price: "35000 comp + 1200 rare metal", label: "Submarine", cat: "ship" },
  "Mercy": { price: "37000 comp + 1280 rare metal", label: "Mercy", cat: "ship" },
  "Battleship": { price: "68000 comp + 3200 rare metal", label: "Battleship", cat: "ship" },
  "Tümmler": { price: "19000 comp + 640 rare metal", label: "Tümmler", cat: "ship" },
  "Bluefin": { price: "57000 comp + 2000 rare metal", label: "Bluefin", cat: "ship" },

  "Battle Tank/Flood": { price: "10000 comp", label: "Battle Tank/Flood", cat: "tank" },
  "Fire Battle Tank / Juggernaut": { price: "15000 comp", label: "Fire Battle Tank / Juggernaut", cat: "tank" },
  "SPG / Flood stain": { price: "25000 comp", label: "SPG / Flood stain", cat: "tank" },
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

const parseArticlePrice = (price) => {
  if (typeof price === 'number') {
    return Number.isSafeInteger(price) && price >= 0 ? { gg: price, resources: {} } : null;
  }
  if (typeof price !== 'string' || !price.trim() || price.length > 100) return null;
  const text = price.trim();
  if (/^\d+$/.test(text)) {
    const gg = Number(text);
    return Number.isSafeInteger(gg) ? { gg, resources: {} } : null;
  }

  const result = { gg: 0, resources: {} };
  for (const part of text.split('+')) {
    const match = part.trim().match(/^(\d[\d\s]*)\s*([\p{L}][\p{L}\p{N} _-]*)$/u);
    if (!match) return null;
    const quantity = Number(match[1].replace(/\s/g, ''));
    if (!Number.isSafeInteger(quantity)) return null;
    const resource = match[2].trim().toLowerCase();
    if (resource === 'gg' || resource === 'gg coin' || resource === 'gg coins') {
      result.gg += quantity;
      if (!Number.isSafeInteger(result.gg)) return null;
    } else {
      result.resources[resource] = (result.resources[resource] || 0) + quantity;
      if (!Number.isSafeInteger(result.resources[resource])) return null;
    }
  }
  return result;
};

const loadPriceOverrides = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(PRICE_OVERRIDES_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Format des prix enregistrés invalide');
    }
    for (const [articleId, price] of Object.entries(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(ARTICLES_DB, articleId) || !parseArticlePrice(price)) {
        console.error(`[prices] Prix enregistré invalide pour l'article : ${articleId}`);
        continue;
      }
      priceOverrides[articleId] = price;
      ARTICLES_DB[articleId].price = price;
    }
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
  return ARTICLES_DB[articleId]?.price ?? 0;
};

const formatArticlePrice = (price) => {
  if (typeof price === 'number' || (typeof price === 'string' && /^\d+$/.test(price))) {
    return `${String(price).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} GG coins`;
  }
  return price;
};

const getArticlePriceBreakdown = (articleId) => {
  const price = getArticlePrice(articleId);
  const breakdown = parseArticlePrice(price);
  if (!breakdown) throw new Error(`Prix invalide pour l'article ${articleId} : ${price}`);
  return breakdown;
};

const setArticlePrice = (articleId, price) => {
  if (!Object.prototype.hasOwnProperty.call(ARTICLES_DB, articleId) || !parseArticlePrice(price)) return false;
  if (typeof price === 'string') price = price.trim();
  const previous = priceOverrides[articleId];
  priceOverrides[articleId] = price;
  if (!savePriceOverrides()) {
    if (previous === undefined) delete priceOverrides[articleId];
    else priceOverrides[articleId] = previous;
    return false;
  }
  ARTICLES_DB[articleId].price = price;
  return true;
};

loadPriceOverrides();

module.exports = {
  ARTICLES_DB,
  getArticlePrice,
  formatArticlePrice,
  getArticlePriceBreakdown,
  parseArticlePrice,
  setArticlePrice
};
