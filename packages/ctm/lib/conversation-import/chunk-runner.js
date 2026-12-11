'use strict';

function shouldYieldAfterChunk(options = {}) {
  if (Number(options.processed || 0) >= Number(options.total || 0)) return false;
  if (Date.now() - Number(options.startedAt || 0) >= Number(options.budgetMs || 0)) return true;
  return !!(options.shouldYieldToPending?.() || options.shouldYieldToUrgent?.());
}

module.exports = { shouldYieldAfterChunk };
