const paymentLocks = new Set();

function isPaymentLocked(channelId) {
  return paymentLocks.has(channelId);
}

function lockPayment(channelId) {
  if (paymentLocks.has(channelId)) return false;
  paymentLocks.add(channelId);
  return true;
}

function unlockPayment(channelId) {
  paymentLocks.delete(channelId);
}

module.exports = { isPaymentLocked, lockPayment, unlockPayment };
