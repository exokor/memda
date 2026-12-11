'use strict';

function _clean(value) {
  return String(value || '').trim();
}

function ensureResourceLeaseSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_leases (
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      holder_instance_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      lease_seconds INTEGER NOT NULL DEFAULT 30,
      renewed_at TEXT NOT NULL,
      PRIMARY KEY (resource_type, resource_id)
    );
    CREATE INDEX IF NOT EXISTS idx_resource_leases_holder
      ON resource_leases(holder_instance_id, renewed_at);
  `);
}

function _nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function _expired(row, nowMs = Date.now()) {
  if (!row) return true;
  const renewed = Date.parse(row.renewed_at || '');
  const ttl = Math.max(1, Number(row.lease_seconds || 30)) * 1000;
  return !Number.isFinite(renewed) || (nowMs - renewed) > ttl;
}

function inspectResourceLease(db, { resourceType, resourceId } = {}) {
  ensureResourceLeaseSchema(db);
  const row = db.prepare(`
    SELECT * FROM resource_leases
    WHERE resource_type = ? AND resource_id = ?
  `).get(_clean(resourceType), _clean(resourceId));
  if (!row) return null;
  return {
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    holderInstanceId: row.holder_instance_id,
    generation: Number(row.generation || 0) || 0,
    leaseSeconds: Number(row.lease_seconds || 0) || 0,
    renewedAt: row.renewed_at || '',
    expired: _expired(row),
  };
}

function acquireResourceLease(db, {
  resourceType,
  resourceId,
  holderInstanceId,
  leaseSeconds = 30,
  now = Date.now(),
} = {}) {
  ensureResourceLeaseSchema(db);
  const type = _clean(resourceType);
  const id = _clean(resourceId);
  const holder = _clean(holderInstanceId);
  if (!type || !id || !holder) throw new Error('resourceType, resourceId, and holderInstanceId are required');
  const renewedAt = _nowIso(now);
  const inserted = db.prepare(`
    INSERT OR IGNORE INTO resource_leases
      (resource_type, resource_id, holder_instance_id, generation, lease_seconds, renewed_at)
    VALUES (?, ?, ?, 1, ?, ?)
  `).run(type, id, holder, Math.max(1, Number(leaseSeconds) || 30), renewedAt);
  if (inserted.changes > 0) return { ok: true, acquired: true, generation: 1 };

  const row = db.prepare('SELECT * FROM resource_leases WHERE resource_type = ? AND resource_id = ?').get(type, id);
  if (!row) return { ok: false, acquired: false, code: 'LEASE_MISSING_AFTER_INSERT' };
  if (row.holder_instance_id === holder) return { ok: true, acquired: true, generation: Number(row.generation || 1), alreadyHeld: true };
  if (!_expired(row, now)) {
    return {
      ok: false,
      acquired: false,
      code: 'LEASE_HELD',
      holderInstanceId: row.holder_instance_id,
      generation: Number(row.generation || 0) || 0,
    };
  }
  const updated = db.prepare(`
    UPDATE resource_leases
       SET holder_instance_id = ?, generation = generation + 1, lease_seconds = ?, renewed_at = ?
     WHERE resource_type = ? AND resource_id = ? AND generation = ?
  `).run(holder, Math.max(1, Number(leaseSeconds) || 30), renewedAt, type, id, Number(row.generation || 0));
  if (updated.changes > 0) {
    return { ok: true, acquired: true, generation: Number(row.generation || 0) + 1, expiredPrior: true };
  }
  return { ok: false, acquired: false, code: 'LEASE_GENERATION_STALE' };
}

function renewResourceLease(db, {
  resourceType,
  resourceId,
  holderInstanceId,
  generation,
  now = Date.now(),
} = {}) {
  ensureResourceLeaseSchema(db);
  const updated = db.prepare(`
    UPDATE resource_leases
       SET renewed_at = ?
     WHERE resource_type = ? AND resource_id = ? AND holder_instance_id = ? AND generation = ?
  `).run(_nowIso(now), _clean(resourceType), _clean(resourceId), _clean(holderInstanceId), Number(generation || 0));
  return { ok: updated.changes > 0, renewed: updated.changes > 0 };
}

function transferResourceLease(db, {
  resourceType,
  resourceId,
  newHolderInstanceId,
  expectedGeneration,
  leaseSeconds = 30,
  now = Date.now(),
  requireStopped = false,
  stoppedConfirmed = false,
  ttlWaited = false,
} = {}) {
  ensureResourceLeaseSchema(db);
  if (requireStopped && !stoppedConfirmed && !ttlWaited) {
    return { ok: false, transferred: false, code: 'LIVE_RESOURCE_NOT_STOPPED' };
  }
  const nextHolder = _clean(newHolderInstanceId);
  if (!nextHolder) throw new Error('newHolderInstanceId is required');
  const updated = db.prepare(`
    UPDATE resource_leases
       SET holder_instance_id = ?, generation = generation + 1, lease_seconds = ?, renewed_at = ?
     WHERE resource_type = ? AND resource_id = ? AND generation = ?
  `).run(
    nextHolder,
    Math.max(1, Number(leaseSeconds) || 30),
    _nowIso(now),
    _clean(resourceType),
    _clean(resourceId),
    Number(expectedGeneration || 0)
  );
  if (updated.changes === 0) {
    return { ok: false, transferred: false, code: 'LEASE_GENERATION_STALE' };
  }
  return { ok: true, transferred: true, generation: Number(expectedGeneration || 0) + 1 };
}

module.exports = {
  ensureResourceLeaseSchema,
  inspectResourceLease,
  acquireResourceLease,
  renewResourceLease,
  transferResourceLease,
};
