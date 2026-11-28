/**
 * Gestionnaire de verrous pour prévenir les validations multiples du paiement
 * et éviter les commandes en doublon
 */
const paymentLocks = new Map(); // Map<channelId, { locked: boolean, timestamp: number }>

const LOCK_TIMEOUT = 30000; // 30 secondes - délai avant de libérer automatiquement le verrou

function isPaymentLocked(channelId) {
  if (!paymentLocks.has(channelId)) {
    return false;
  }
  
  const lock = paymentLocks.get(channelId);
  const now = Date.now();
  
  // Si le verrou a expiré, le libérer automatiquement
  if (now - lock.timestamp > LOCK_TIMEOUT) {
    paymentLocks.delete(channelId);
    return false;
  }
  
  return lock.locked;
}

function lockPayment(channelId) {
  if (isPaymentLocked(channelId)) {
    return false; // Impossible de verrouiller, déjà verrouillé
  }
  
  paymentLocks.set(channelId, { locked: true, timestamp: Date.now() });
  return true;
}

function unlockPayment(channelId) {
  if (paymentLocks.has(channelId)) {
    paymentLocks.delete(channelId);
  }
}

function getPaymentLockStatus(channelId) {
  if (!paymentLocks.has(channelId)) {
    return { locked: false, timeRemaining: 0 };
  }
  
  const lock = paymentLocks.get(channelId);
  const now = Date.now();
  const timeRemaining = Math.max(0, LOCK_TIMEOUT - (now - lock.timestamp));
  
  if (timeRemaining === 0) {
    paymentLocks.delete(channelId);
  }
  
  return {
    locked: lock.locked && timeRemaining > 0,
    timeRemaining
  };
}

module.exports = {
  isPaymentLocked,
  lockPayment,
  unlockPayment,
  getPaymentLockStatus
};
