'use strict';

(function exposeOutboxPersistence(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMMobileOutboxPersistence = api;
})(typeof globalThis === 'object' ? globalThis : this, function createOutboxPersistenceModule() {
  const FAILURES = Object.freeze({
    unavailable: 'indexeddb_unavailable',
    blocked: 'indexeddb_blocked',
    open: 'indexeddb_open_failed',
    read: 'indexeddb_read_failed',
    write: 'indexeddb_write_failed',
  });

  function failure(kind) {
    return new Error(FAILURES[kind] || FAILURES.write);
  }

  function createOutboxPersistence(options = {}) {
    const getIndexedDB = options.getIndexedDB;
    const dbName = String(options.dbName || '');
    const version = Number(options.version);
    const storeName = String(options.storeName || '');
    const normalizeEntry = typeof options.normalizeEntry === 'function' ? options.normalizeEntry : (entry) => entry;
    const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
    let disposed = false;
    let writes = Promise.resolve();
    const activeTransactions = new Set();

    function current() {
      if (disposed) return false;
      try { return isCurrent() === true && !disposed; } catch { return false; }
    }

    function snapshot(entries) {
      try {
        return (Array.isArray(entries) ? entries : [])
          .map(normalizeEntry)
          .filter((entry) => entry && typeof entry.id === 'string' && entry.id.length > 0)
          .map((entry) => JSON.parse(JSON.stringify(entry)));
      } catch {
        throw failure('write');
      }
    }

    function open() {
      if (!current()) return Promise.resolve(null);
      let indexedDB;
      try { indexedDB = typeof getIndexedDB === 'function' ? getIndexedDB() : null; }
      catch {
        if (!current()) return Promise.resolve(null);
        throw failure('unavailable');
      }
      if (!current()) return Promise.resolve(null);
      if (!indexedDB || typeof indexedDB.open !== 'function') throw failure('unavailable');
      return new Promise((resolve, reject) => {
        let request;
        let settled = false;
        try { request = indexedDB.open(dbName, version); } catch { reject(failure('open')); return; }
        const finish = (db, err) => {
          if (settled) {
            try { db?.close?.(); } catch { /* expected: a late duplicate open callback may already have closed this handle */ }
            return;
          }
          settled = true;
          if (!current()) {
            try { db?.close?.(); } catch { /* expected: close is best-effort for a stale open callback */ }
            resolve(null);
          } else if (err) {
            try { db?.close?.(); } catch { /* expected: close is best-effort while reporting an open failure */ }
            reject(err);
          } else {
            resolve(db);
          }
        };
        request.onupgradeneeded = () => {
          if (!current()) {
            try { request.transaction?.abort?.(); } catch { /* expected: the stale upgrade transaction may already be aborting */ }
            return finish(request.result);
          }
          try {
            const db = request.result;
            const store = db.objectStoreNames.contains(storeName)
              ? request.transaction.objectStore(storeName)
              : db.createObjectStore(storeName, { keyPath: 'id' });
            if (!store.indexNames.contains('sessionId')) store.createIndex('sessionId', 'sessionId');
            if (!store.indexNames.contains('nextAttemptAt')) store.createIndex('nextAttemptAt', 'nextAttemptAt');
          } catch {
            finish(request.result, failure('open'));
          }
        };
        request.onsuccess = () => finish(request.result);
        request.onerror = () => finish(null, failure('open'));
        request.onblocked = () => finish(null, failure('blocked'));
      });
    }

    function read() {
      if (!current()) return Promise.resolve(undefined);
      return open().then((db) => {
        if (!db || !current()) {
          try { db?.close?.(); } catch { /* expected: close is best-effort for a stale open result */ }
          return undefined;
        }
        return new Promise((resolve, reject) => {
          let tx;
          let rows;
          let settled = false;
          const finish = (value, err) => {
            if (settled) return;
            settled = true;
            activeTransactions.delete(active);
            try { db.close(); } catch { /* expected: close may race with a terminal IndexedDB callback */ }
            if (!current()) { resolve(undefined); return; }
            if (err) reject(err);
            else resolve(value);
          };
          const active = { db, tx: null };
          activeTransactions.add(active);
          try {
            if (!current()) { finish(undefined); return; }
            tx = db.transaction(storeName, 'readonly');
            active.tx = tx;
            const request = tx.objectStore(storeName).getAll();
            request.onsuccess = () => {
              if (!current()) {
                try { tx.abort(); } catch { /* expected: a stale read transaction may already be complete */ }
                finish(undefined);
                return;
              }
              rows = Array.isArray(request.result) ? request.result : [];
            };
            request.onerror = () => finish(undefined, failure('read'));
            tx.oncomplete = () => {
              if (!current()) { finish(undefined); return; }
              try { finish(rows.map(normalizeEntry).filter(Boolean)); } catch { finish(undefined, failure('read')); }
            };
            tx.onerror = () => finish(undefined, failure('read'));
            tx.onabort = () => finish(undefined, failure('read'));
          } catch {
            try { tx?.abort?.(); } catch { /* expected: the read transaction may already be aborting */ }
            finish(undefined, failure('read'));
          }
        });
      });
    }

    function write(entries) {
      if (!current()) return Promise.resolve(undefined);
      let captured;
      try { captured = snapshot(entries); } catch (err) { return Promise.reject(err); }
      const perform = async () => {
        if (!current()) return undefined;
        const db = await open();
        if (!db || !current()) {
          try { db?.close?.(); } catch { /* expected: close is best-effort for a stale open result */ }
          return undefined;
        }
        return new Promise((resolve, reject) => {
          let tx;
          let settled = false;
          const finish = (value, err) => {
            if (settled) return;
            settled = true;
            activeTransactions.delete(active);
            try { db.close(); } catch { /* expected: close may race with a terminal IndexedDB callback */ }
            if (!current()) { resolve(undefined); return; }
            if (err) reject(err);
            else resolve(value);
          };
          const active = { db, tx: null };
          activeTransactions.add(active);
          try {
            if (!current()) { finish(undefined); return; }
            tx = db.transaction(storeName, 'readwrite');
            active.tx = tx;
            const store = tx.objectStore(storeName);
            store.clear();
            captured.forEach((entry) => store.put(entry));
            tx.oncomplete = () => finish(true);
            tx.onerror = () => finish(undefined, failure('write'));
            tx.onabort = () => finish(undefined, failure('write'));
          } catch {
            try { tx?.abort?.(); } catch { /* expected: the write transaction may already be aborting */ }
            finish(undefined, failure('write'));
          }
        });
      };
      const result = writes.then(perform, perform);
      writes = result.catch(() => undefined);
      return result;
    }

    return Object.freeze({
      read,
      write,
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const active of activeTransactions) {
          try { active.tx?.abort?.(); } catch { /* expected: disposal can race a terminal transaction event */ }
          try { active.db.close(); } catch { /* expected: the terminal callback can close the same handle */ }
        }
      },
    });
  }

  return Object.freeze({ createOutboxPersistence });
});
