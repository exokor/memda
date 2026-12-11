'use strict';

const { StorageBackend } = require('./contract');
const { withDirectShadowSuppressed } = require('./direct-shadow');
const { assertSqliteOwnerToken } = require('../sqlite-owner-token');

/*
 * SqliteBackend — wraps an existing synchronous data module (CTM db.js or
 * Memda brain.js). run(ctx, ...args) delegates to module[ctx.name](...args),
 * which is today's behavior verbatim — it carries the SQLite-specific machinery
 * (owner-write-queue, write-lock, storage-policy) transitively through those
 * module functions. SQLite stays a permanent peer of Postgres, so this backend
 * is not a throwaway migration shim; it is the local/offline engine long term.
 *
 * Parameterized by the module so the SAME class backs both projects.
 */
class SqliteBackend extends StorageBackend {
  constructor(dbModule, options = {}) {
    super();
    if (!dbModule || typeof dbModule !== 'object') {
      throw new Error('SqliteBackend requires the data module (db.js / brain.js)');
    }
    this._db = dbModule;
    this._ownerToken = options.ownerToken || null;
    this._databaseId = options.databaseId || this._ownerToken?.databaseId || '';
    if (this._ownerToken) assertSqliteOwnerToken(this._ownerToken, this._databaseId);
  }

  _assertWriteOwner() {
    if (!this._ownerToken) {
      const error = new Error(`SqliteBackend for ${this._databaseId || 'unknown database'} is read-only without an owner token`);
      error.code = 'SQLITE_OWNER_TOKEN_REQUIRED';
      throw error;
    }
    return assertSqliteOwnerToken(this._ownerToken, this._databaseId);
  }

  async run(ctx, ...args) {
    const fn = this._db[ctx.name];
    if (typeof fn !== 'function') {
      throw new Error(`SqliteBackend: unknown op "${ctx && ctx.name}"`);
    }
    if (ctx?.kind !== 'read') this._assertWriteOwner();
    // The underlying fn is synchronous (better-sqlite3); awaiting a non-Promise
    // is a no-op, so this is a pure passthrough.
    return withDirectShadowSuppressed(() => fn(...args));
  }

  async health() {
    // getDbPath exists on both db.js and brain.js (a live getter over the
    // current path). Absence is tolerated so a partial module still reports.
    const path = typeof this._db.getDbPath === 'function' ? this._db.getDbPath() : undefined;
    return { ok: true, engine: 'sqlite', path, access: this._ownerToken ? 'read-write' : 'read-only', ownerId: this._ownerToken?.ownerId || null };
  }

  async transaction(ops) {
    this._assertWriteOwner();
    // better-sqlite3 transactions are synchronous and atomic; since the module
    // ops are synchronous, the whole batch runs inside one db.transaction().
    // Requires the module to expose its better-sqlite3 handle via getDb().
    const handle = typeof this._db.getDb === 'function' ? this._db.getDb() : null;
    if (!handle || typeof handle.transaction !== 'function') {
      throw new Error('SqliteBackend.transaction requires the module to expose getDb()');
    }
    const runBatch = handle.transaction((list) => {
      const out = [];
      for (const op of list) {
        const fn = this._db[op.name];
        if (typeof fn !== 'function') throw new Error(`SqliteBackend: unknown op "${op && op.name}"`);
        out.push(withDirectShadowSuppressed(() => fn(...(op.args || [])))); // a throw here rolls the whole batch back
      }
      return out;
    });
    return runBatch(ops);
  }
}

module.exports = { SqliteBackend };
