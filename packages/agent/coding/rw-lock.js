'use strict';

class RwLock {
  constructor() {
    this.activeReaders = 0;
    this.activeWriter = false;
    this.queue = [];
  }

  acquire(mode = 'exclusive', options = {}) {
    const normalized = mode === 'read' ? 'read' : 'exclusive';
    const signal = options?.signal || (typeof options?.addEventListener === 'function' ? options : null);
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this._canAcquire(normalized)) {
      this._take(normalized);
      return Promise.resolve(this._releaseFn(normalized));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        mode: normalized,
        signal,
        onAbort: null,
        resolve: (release) => {
          this._cleanupWaiter(waiter);
          resolve(release);
        },
        reject: (error) => {
          this._cleanupWaiter(waiter);
          reject(error);
        },
      };
      waiter.onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        waiter.reject(abortReason(signal));
        this._drain();
      };
      this.queue.push(waiter);
      signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
    });
  }

  abort(reason = new Error('RwLock aborted')) {
    const pending = this.queue.splice(0);
    for (const waiter of pending) waiter.reject(reason);
  }

  _cleanupWaiter(waiter) {
    waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
  }

  get state() {
    return {
      activeReaders: this.activeReaders,
      activeWriter: this.activeWriter,
      pending: this.queue.length,
    };
  }

  _canAcquire(mode) {
    if (mode === 'read') {
      return !this.activeWriter && !this.queue.some((waiter) => waiter.mode === 'exclusive');
    }
    return !this.activeWriter && this.activeReaders === 0;
  }

  _take(mode) {
    if (mode === 'read') this.activeReaders += 1;
    else this.activeWriter = true;
  }

  _releaseFn(mode) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === 'read') this.activeReaders = Math.max(0, this.activeReaders - 1);
      else this.activeWriter = false;
      this._drain();
    };
  }

  _drain() {
    if (this.activeWriter) return;
    while (this.queue[0]?.signal?.aborted) {
      const aborted = this.queue.shift();
      aborted.reject(abortReason(aborted.signal));
    }
    const first = this.queue[0];
    if (!first) return;
    if (first.mode === 'exclusive') {
      if (this.activeReaders > 0) return;
      this.queue.shift();
      this._take('exclusive');
      first.resolve(this._releaseFn('exclusive'));
      return;
    }
    while (this.queue[0] && this.queue[0].mode === 'read' && !this.activeWriter) {
      const waiter = this.queue.shift();
      if (waiter.signal?.aborted) {
        waiter.reject(abortReason(waiter.signal));
        continue;
      }
      this._take('read');
      waiter.resolve(this._releaseFn('read'));
    }
  }
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new Error(String(signal?.reason || 'RwLock acquisition aborted'));
}

const READ_LOCK_TOOL_NAMES = new Set([
  'read_file',
  'glob',
  'grep_files',
  'list_directory',
  'lsp_symbols',
  'lsp_definition',
  'lsp_references',
  'lsp_diagnostics',
  'web_search',
  'web_fetch',
  'bg_output',
  'check_url',
  'url_check',
  'pdf_info',
  'pdf_read_pages',
  'pdf_render_pages',
]);

const TOOL_LOCK_MODE = new Proxy(Object.create(null), {
  get(_target, prop) {
    return READ_LOCK_TOOL_NAMES.has(String(prop)) ? 'read' : 'exclusive';
  },
});

function lockModeForTool(name) {
  return READ_LOCK_TOOL_NAMES.has(String(name || '')) ? 'read' : 'exclusive';
}

module.exports = {
  RwLock,
  TOOL_LOCK_MODE,
  READ_LOCK_TOOL_NAMES,
  lockModeForTool,
};
