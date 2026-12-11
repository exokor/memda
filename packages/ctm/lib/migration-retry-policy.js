'use strict';

function nextMigrationRetryBackoff(previousMs, options = {}) {
  const initialMs = Math.max(250, Number(options.initialMs) || 5_000);
  const maxMs = Math.max(initialMs, Number(options.maxMs) || 60_000);
  const previous = Math.max(0, Number(previousMs) || 0);
  return previous > 0 ? Math.min(maxMs, previous * 2) : initialMs;
}

module.exports = { nextMigrationRetryBackoff };
