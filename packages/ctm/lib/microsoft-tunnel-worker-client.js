'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');

class MicrosoftTunnelWorkerClient {
  constructor(options = {}) {
    this.workerPath = options.workerPath
      || path.resolve(__dirname, '..', 'workers', 'microsoft-tunnel-worker.js');
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs) || 60000);
    this.worker = null;
    this.nextRequestId = 1;
    this.pending = new Map();
  }

  _start() {
    if (this.worker) return;
    const worker = new Worker(this.workerPath, workerOptions('microsoftTunnel', { env: { ...process.env, CTM_TUNNEL_WORKER: '1' } }));
    this.worker = worker;
    worker.unref();
    worker.on('message', (message) => {
      if (!message || message.type !== 'response') return;
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error(message.error.message || 'Microsoft tunnel worker failed');
        if (message.error.code) error.code = message.error.code;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
    });
    const fail = (error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      this.pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      fail(new Error(`Microsoft tunnel worker exited with code ${code}`));
    });
    return { worker, fail };
  }

  request(options = {}) {
    const started = this._start();
    const worker = started?.worker || this.worker;
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('Microsoft tunnel worker request timed out');
        error.code = 'CTM_TUNNEL_WORKER_TIMEOUT';
        if (this.worker === worker) {
          this.worker = null;
          for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
          }
          this.pending.clear();
          worker.terminate().catch(() => {});
        }
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        worker.postMessage({ type: 'recover', requestId, options });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }
}

module.exports = { MicrosoftTunnelWorkerClient };
