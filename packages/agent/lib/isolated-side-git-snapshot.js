'use strict';

const { getRuntimeWorkerPool } = require('./runtime-worker-pool');

const METHODS = new Set([
  'capture', 'captureWorktree', 'restoreWorktree', 'diffWorktree',
  'captureTurnDiff', 'listChangedPaths', 'prune', 'restore',
]);

function unavailable(message = 'Side-git snapshot process is unavailable') {
  const error = new Error(message);
  error.code = 'MEMDA_SIDE_GIT_PROCESS_UNAVAILABLE';
  error.retryAfterMs = 500;
  return error;
}

class IsolatedSideGitSnapshotStore {
  constructor(options = {}) {
    this.manager = options.manager || null;
    this.env = options.env || process.env;
    this.signal = options.signal || null;
    this.directStore = options.directStore || null;
  }

  async _request(method, options = {}) {
    if (!METHODS.has(method)) throw new TypeError(`Unsupported side-git method: ${method}`);
    if (this.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') {
      const store = this.directStore || new (require('../coding/side-git-snapshot').SideGitSnapshotStore)();
      return store[method](options);
    }
    const manager = this.manager || getRuntimeWorkerPool({ env: this.env });
    const pool = manager?.getToolProcessPool?.();
    if (!pool) throw unavailable();
    try {
      return await pool.request('sideGitSnapshot.execute', { method, options }, {
        timeoutMs: method === 'captureTurnDiff'
          ? Math.max(1000, Number(options.timeoutMs) + 5000 || 6000)
          : 60_000,
        signal: this.signal,
      });
    } catch (error) {
      if (error?.code) throw error;
      throw unavailable(error?.message || undefined);
    }
  }
}

for (const method of METHODS) {
  IsolatedSideGitSnapshotStore.prototype[method] = function isolatedSideGitMethod(options) {
    return this._request(method, options);
  };
}

module.exports = { IsolatedSideGitSnapshotStore, METHODS };
