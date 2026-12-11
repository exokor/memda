'use strict';

function initialIngestChunkSize({
  configuredChunk,
  persistedChunk = 0,
} = {}) {
  const configured = Math.max(5, Math.min(5000, Number(configuredChunk) || 50));
  const persisted = Math.max(0, Number(persistedChunk) || 0);
  if (persisted > 0) return Math.max(5, Math.min(configured, persisted));
  return configured;
}

module.exports = { initialIngestChunkSize };
