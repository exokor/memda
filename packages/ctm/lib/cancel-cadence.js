'use strict';

function createCancelCadence(check, options = {}) {
  const maxRows = Math.max(1, Math.trunc(Number(options.maxRows) || 500));
  const maxBytes = Math.max(1, Math.trunc(Number(options.maxBytes) || 64 * 1024));
  let rows = 0;
  let bytes = 0;

  return {
    observe(byteLength = 0) {
      rows += 1;
      bytes += Math.max(0, Number(byteLength) || 0);
      if (rows < maxRows && bytes < maxBytes) return;
      check();
      rows = 0;
      bytes = 0;
    },
  };
}

module.exports = { createCancelCadence };
