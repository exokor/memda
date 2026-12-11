'use strict';

// Wraps a lease so its renew() round trip (an owner op) only happens on every `every`th call, the first
// call included. The skipped calls report success: lease loss is still caught on every call by the cheap
// isValid() flag and the heartbeat, which keeps the lease alive between renewals.
function throttleRenew(lease, every) {
  if (!lease || typeof lease.renew !== 'function') return lease;
  let calls = 0;
  const renew = (...args) => ((calls++ % every === 0) ? lease.renew(...args) : true);
  return Object.create(lease, { renew: { value: renew } });
}

module.exports = { throttleRenew };
