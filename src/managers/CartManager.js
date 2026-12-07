class CartManager {
    constructor() {
      this.carts = new Map(); // Utilisation de Map pour éviter les conflits de clés
    }
  
    async addItem(cartId, article, amount = 1) {
      if (!this.carts.has(cartId)) this.carts.set(cartId, []);
      const cart = this.carts.get(cartId);
  
      const existing = cart.find(i => i.article === article);
      if (existing) {
        existing.quantity += amount;
      } else {
        cart.push({ article, quantity: amount });
      }
      console.log(`[Cart] Ajout de ${amount} ${article} au panier ${cartId}. Total items: ${cart.length}`);
    }
  
    async removeItem(cartId, article, amount = 1) {
      if (!this.carts.has(cartId)) return;
      const cart = this.carts.get(cartId);
  
      const existing = cart.find(i => i.article === article);
      if (!existing) return;
  
      existing.quantity -= amount;
      if (existing.quantity <= 0) {
        this.carts.set(cartId, cart.filter(i => i.article !== article));
      }
      console.log(`[Cart] Retrait de ${amount} ${article} du panier ${cartId}.`);
    }

    async setItemQuantity(cartId, article, quantity) {
      if (!Number.isSafeInteger(quantity) || quantity < 0) {
        throw new RangeError('La quantité doit être un entier positif ou nul.');
      }

      if (!this.carts.has(cartId)) this.carts.set(cartId, []);
      const cart = this.carts.get(cartId);
      const existing = cart.find(item => item.article === article);

      if (quantity === 0) {
        if (existing) this.carts.set(cartId, cart.filter(item => item.article !== article));
      } else if (existing) {
        existing.quantity = quantity;
      } else {
        cart.push({ article, quantity });
      }
    }
  
    async getCart(cartId) {
      return this.carts.get(cartId) || [];
    }
  
    async clearCart(cartId) {
      this.carts.set(cartId, []);
    }
  }
  
  module.exports = CartManager;
  