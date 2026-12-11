'use strict';

function _limit(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function createTerminalSnapshotBudget(options = {}) {
  const maxBytes = _limit(options.maxBytes, 48 * 1024 * 1024);
  const maxEntryBytes = _limit(options.maxEntryBytes, 2 * 1024 * 1024);
  const onEvict = typeof options.onEvict === 'function' ? options.onEvict : () => {};
  const entries = new Map();
  let bytes = 0;
  let highWaterBytes = 0;
  let evictions = 0;
  let pressureEvictions = 0;
  let oversizedRejections = 0;
  let rejectedEntryBytes = 0;
  // Telemetry, surfaced through status(). `protectedRejections`
  // counts admits still refused after protected eviction (should be ~0 in practice);
  // `protectedEvictions` counts protected snapshots dropped to make room for a newer one.
  let protectedRejections = 0;
  let protectedEvictions = 0;

  function remove(id, reason = 'delete') {
    const entry = entries.get(id);
    if (!entry) return false;
    entries.delete(id);
    bytes = Math.max(0, bytes - entry.bytes);
    if (reason !== 'delete' && reason !== 'replace') {
      evictions += 1;
      onEvict(id, reason);
    }
    return true;
  }

  function oldestEvictable() {
    for (const [id, entry] of entries) {
      if (!entry.protected) return id;
    }
    return null;
  }

  // The oldest PROTECTED entry, skipping `exceptId` (the entry currently being
  // admitted, which must never be chosen as its own victim). `entries` is a Map, so
  // iteration order is insertion order, and `admit()` deletes-then-re-inserts an id
  // already present -- so this is a FIFO scan (oldest-stored-first), not an LRU: nothing
  // in this module moves an entry to the back except a fresh admit() of that same id.
  // The protected-set counterpart of oldestEvictable() above.
  function oldestProtected(exceptId) {
    for (const [id, entry] of entries) {
      if (entry.protected && id !== exceptId) return id;
    }
    return null;
  }

  function admit(id, entryBytes, options = {}) {
    const normalizedId = String(id || '');
    const size = Math.max(0, Math.floor(Number(entryBytes) || 0));
    if (!normalizedId || size > maxEntryBytes || size > maxBytes) {
      oversizedRejections += 1;
      rejectedEntryBytes += size;
      return false;
    }
    remove(normalizedId, 'replace');
    entries.set(normalizedId, { bytes: size, protected: options.protected === true });
    bytes += size;
    while (bytes > maxBytes) {
      const victim = oldestEvictable();
      if (victim === null) break;
      remove(victim, 'byte-budget');
    }
    // Once the protected set alone fills the budget there is no unprotected victim
    // left, and the pre-fix behaviour was to fall out of the loop and then refuse the entry
    // just admitted -- silently, and always penalising the NEWEST parked session, which is
    // the one most likely to need its restore snapshot. Total bytes stayed bounded (this
    // was never a leak), but the eviction order was backwards. Evict the OLDEST protected
    // snapshot instead: same byte ceiling, LRU order, newest survives.
    while (bytes > maxBytes) {
      const victim = oldestProtected(normalizedId);
      if (victim === null) break;
      protectedEvictions += 1;
      remove(victim, 'byte-budget');
    }
    if (!entries.has(normalizedId) || bytes > maxBytes) {
      // Genuinely unfittable (the whole budget is one protected entry plus this one).
      // Still refuse -- but now it is counted and reportable instead of silent.
      protectedRejections += 1;
      remove(normalizedId, 'byte-budget');
      return false;
    }
    highWaterBytes = Math.max(highWaterBytes, bytes);
    return true;
  }

  // `includeProtected` (default false, preserving every existing caller's
  // behavior) lets a CRITICAL-tier sweep keep shrinking once every unprotected entry is
  // gone, falling back to the same oldest-first protected traversal `admit()` uses
  // (`oldestProtected()`) instead of stopping at `target` with protected bytes still
  // pinned. Warn-tier callers must never pass this -- protected snapshots are a
  // deliberate park guarantee, only waived when pressure is actually critical.
  function shrinkToBytes(targetBytes, options = {}) {
    const includeProtected = options.includeProtected === true;
    const target = Math.max(0, Math.floor(Number(targetBytes) || 0));
    const beforeBytes = bytes;
    let evicted = 0;
    while (bytes > target) {
      const victim = oldestEvictable();
      if (victim !== null) {
        if (!remove(victim, 'capacity-pressure')) break;
        pressureEvictions += 1;
        evicted += 1;
        continue;
      }
      if (!includeProtected) break;
      const protectedVictim = oldestProtected();
      if (protectedVictim === null) break;
      if (!remove(protectedVictim, 'capacity-pressure')) break;
      protectedEvictions += 1;
      pressureEvictions += 1;
      evicted += 1;
    }
    return { beforeBytes, afterBytes: bytes, evicted };
  }

  function status() {
    let protectedBytes = 0;
    for (const entry of entries.values()) if (entry.protected) protectedBytes += entry.bytes;
    return {
      entries: entries.size,
      bytes,
      highWaterBytes,
      maxBytes,
      maxEntryBytes,
      evictions,
      oversizedRejections,
      rejectedEntryBytes,
      protectedBytes,
      pressureEvictions,
      protectedRejections,
      protectedEvictions,
    };
  }

  return { admit, remove, shrinkToBytes, has: (id) => entries.has(String(id || '')), status };
}

module.exports = { createTerminalSnapshotBudget };
