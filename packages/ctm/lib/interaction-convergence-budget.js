'use strict';

function createInteractionConvergenceBudget(opts = {}) {
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || 8);
  const maxEntries = Math.max(8, Number(opts.maxEntries) || 256);
  const entries = new Map();

  function claim(interactionId, fingerprint) {
    const id = String(interactionId || '').slice(0, 200);
    if (!id) return { allowed: false, attempts: 0, reason: 'missing-interaction-id' };
    let entry = entries.get(id);
    if (!entry) {
      entry = { attempts: 0, lastFingerprint: '', updatedAt: 0 };
      entries.set(id, entry);
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    }
    if (entry.attempts >= maxAttempts) {
      return { allowed: false, attempts: entry.attempts, reason: 'exhausted', fingerprintChanged: entry.lastFingerprint !== String(fingerprint || '') };
    }
    entry.attempts += 1;
    entry.lastFingerprint = String(fingerprint || '').slice(0, 200);
    entry.updatedAt = Date.now();
    return { allowed: true, attempts: entry.attempts, remaining: maxAttempts - entry.attempts };
  }

  function clear(interactionId) {
    return entries.delete(String(interactionId || ''));
  }

  return { claim, clear, _entries: entries };
}

module.exports = { createInteractionConvergenceBudget };
