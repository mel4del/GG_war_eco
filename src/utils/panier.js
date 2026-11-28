const paniers = new Map();

function getPanier(userId) {
  if (!paniers.has(userId)) {
    paniers.set(userId, []);
  }
  return paniers.get(userId);
}

function addItem(userId, article) {
  const panier = getPanier(userId);

  const existing = panier.find(i => i.article === article);
  if (existing) {
    existing.quantity++;
  } else {
    panier.push({ article, quantity: 1 });
  }
}

module.exports = {
  getPanier,
  addItem
};
