(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalImageSubmitGuard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIRM_WINDOW_MS = 5000;

  function decide({ pendingCount = 0, now = Date.now(), armedUntil = 0 } = {}) {
    const count = Math.max(0, Number(pendingCount) || 0);
    if (!count) return { action: 'continue', armedUntil: 0 };
    if (Number(armedUntil) >= Number(now)) {
      return { action: 'discard-and-send', armedUntil: 0, pendingCount: count };
    }
    return {
      action: 'block',
      armedUntil: Number(now) + CONFIRM_WINDOW_MS,
      pendingCount: count,
    };
  }

  return { decide, CONFIRM_WINDOW_MS };
});
