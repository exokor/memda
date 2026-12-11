'use strict';

const { PgBackend } = require('./pg-backend');

/*
 * TenantRouter — db-per-user routing for the central-server tenancy model
 * Each tenant has their OWN Postgres database (physical
 * isolation) mapped to a per-user S3 prefix. Given a tenant id, the router
 * resolves it to { dbName, s3Prefix } and returns a StorageBackend bound to
 * that database.
 *
 * Two invariants matter most:
 *   - FAIL CLOSED: an unknown/unresolved tenant throws and is NEVER served from
 *     another tenant's database. A cross-tenant read is a breach, not a bug.
 *   - BOUNDED POOLS: pgbouncer pools are per-database, so N live tenants = N
 *     pools against one max_connections budget. A capped LRU registry evicts the
 *     least-recently-used backend (closing its pool) before exceeding the cap.
 *
 * `resolve` and `urlForDb` are injected so the registry/auth source and the
 * connection topology stay outside this mechanism. A monotonic tick (not a
 * clock) drives LRU so behavior is deterministic and replay-safe.
 */
class TenantRouter {
  constructor({ resolve, urlForDb, maxPools = 50, backendFactory } = {}) {
    if (typeof resolve !== 'function') throw new Error('TenantRouter requires resolve(tenantId)');
    if (typeof urlForDb !== 'function') throw new Error('TenantRouter requires urlForDb(dbName)');
    this._resolve = resolve;          // async tenantId -> { dbName, s3Prefix } | null
    this._urlForDb = urlForDb;        // dbName -> connection url
    this._maxPools = Math.max(1, maxPools);
    this._make = backendFactory || ((url) => new PgBackend({ url }));
    this._pools = new Map();          // dbName -> { backend, s3Prefix, lastUsed }
    this._tick = 0;
  }

  async backendForTenant(tenantId) {
    const reg = await this._resolve(tenantId);
    if (!reg || !reg.dbName) {
      const err = new Error(`unknown tenant: ${String(tenantId)}`);
      err.code = 'UNKNOWN_TENANT';
      throw err; // fail closed — never fall back to another tenant's database
    }
    let entry = this._pools.get(reg.dbName);
    if (!entry) {
      this._evictIfNeeded();
      entry = { backend: this._make(this._urlForDb(reg.dbName)), s3Prefix: reg.s3Prefix };
      this._pools.set(reg.dbName, entry);
    }
    entry.lastUsed = ++this._tick;
    return entry.backend;
  }

  _evictIfNeeded() {
    while (this._pools.size >= this._maxPools) {
      let lruKey = null;
      let lruUsed = Infinity;
      for (const [k, v] of this._pools) {
        if (v.lastUsed < lruUsed) { lruUsed = v.lastUsed; lruKey = k; }
      }
      if (lruKey == null) break;
      const evicted = this._pools.get(lruKey);
      this._pools.delete(lruKey);
      Promise.resolve(evicted.backend.close && evicted.backend.close()).catch(() => {});
    }
  }

  poolCount() { return this._pools.size; }

  async closeAll() {
    const entries = [...this._pools.values()];
    this._pools.clear();
    await Promise.allSettled(entries.map((e) => (e.backend.close ? e.backend.close() : null)));
  }
}

module.exports = { TenantRouter };
