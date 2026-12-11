'use strict';

function bytesOf(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

class RuntimeExecutionQueue {
  constructor(options = {}) {
    this.maxPending = positiveInteger(options.maxPending, 8);
    this.maxBytes = positiveInteger(options.maxBytes, 1024 * 1024);
    this.maxMessageBytes = positiveInteger(options.maxMessageBytes, 256 * 1024);
    this.maxActive = positiveInteger(options.maxActive, 1);
    this.maxControl = nonNegativeInteger(options.maxControl, 0);
    this.run = options.run || (async () => {});
    this.onReject = options.onReject || (() => {});
    this.onError = options.onError || (() => {});
    this.onResult = options.onResult || (() => {});
    this.onCallbackError = options.onCallbackError || (() => {});
    this.now = options.now || Date.now;
    this.queue = []; this.active = new Map(); this.ids = new Set(); this.bytes = 0; this.closed = false; this.sequence = 0; this.idleWaiters = new Set();
  }
  enqueue(message) {
    const id = message?.requestId;
    const size = bytesOf({ op: message?.op, payload: message?.payload });
    if (this.closed || !Number.isSafeInteger(id) || id <= 0 || this.ids.has(id) || !Number.isFinite(size) || size > this.maxMessageBytes || this.active.size + this.queue.length >= this.maxPending || this.bytes + size > this.maxBytes) {
      this._notify(this.onReject, message, { code: 'MEMDA_RUNTIME_QUEUE_REJECTED' }); return false;
    }
    const task = { ...message, size, controller: new AbortController(), enqueuedAt: this.now(), sequence: this.sequence++, lane: Number.isFinite(message.lane) ? message.lane : 2, priority: Number.isFinite(message.priority) ? message.priority : 5 };
    this.ids.add(id); this.bytes += size; this.queue.push(task); this.queue.sort((a, b) => a.lane - b.lane || a.priority - b.priority || a.sequence - b.sequence); this.pump(); return true;
  }
  pump() {
    while (!this.closed && this.queue.length) {
      const index = this.queue.findIndex((task) => this._canStart(task));
      if (index < 0) return;
      const task = this.queue.splice(index, 1)[0];
      if (task.deadlineAt && task.deadlineAt <= this.now()) { this.ids.delete(task.requestId); this.bytes -= task.size; this._notify(this.onReject, task, { code: 'MEMDA_RUNTIME_QUEUE_DEADLINE_EXPIRED' }); continue; }
      this.active.set(task.requestId, task);
      Promise.resolve().then(() => this.run(task, task.controller.signal)).then(
        (result) => this.finish(task, null, result),
        (error) => this.finish(task, error),
      );
    }
  }
  finish(task, error, result) {
    this.active.delete(task.requestId); this.ids.delete(task.requestId); this.bytes -= task.size; this._resolveIdleWaiters(); this.pump();
    this._notify(error ? this.onError : this.onResult, ...(error ? [error, task] : [task, result]));
  }
  cancel(id) { const queued = this.queue.findIndex((task) => task.requestId === id); if (queued >= 0) { const [task] = this.queue.splice(queued, 1); this.ids.delete(id); this.bytes -= task.size; this._notify(this.onReject, task, { code: 'MEMDA_RUNTIME_QUEUE_CANCELLED' }); return true; } const task = this.active.get(id); if (task) { task.controller.abort(); return true; } return false; }
  close() { this.closed = true; for (const task of this.queue) { this.ids.delete(task.requestId); this.bytes -= task.size; this._notify(this.onReject, task, { code: 'MEMDA_RUNTIME_QUEUE_CLOSED' }); } this.queue.length = 0; for (const task of this.active.values()) task.controller.abort(); this._resolveIdleWaiters(); }
  status() { const pendingByLane = {}; for (const task of this.queue) { const lane = String(task.lane); pendingByLane[lane] = (pendingByLane[lane] || 0) + 1; } const activeControl = [...this.active.values()].filter((task) => task.isControl).length; return { active: this.active.size, activeAsync: this.active.size - activeControl, activeControl, pending: this.queue.length, bytes: this.bytes, pendingByLane, maxActive: this.maxActive, maxControl: this.maxControl, maxPending: this.maxPending, maxBytes: this.maxBytes }; }
  waitForIdle() { if (this.active.size === 0) return Promise.resolve(); return new Promise((resolve) => this.idleWaiters.add(resolve)); }
  _canStart(task) { const active = [...this.active.values()]; if (active.some((item) => item.jobName && item.jobName === task.jobName)) return false; const activeControl = active.filter((item) => item.isControl).length; return task.isControl ? activeControl < this.maxControl : active.length - activeControl < this.maxActive; }
  _resolveIdleWaiters() { if (this.active.size) return; for (const resolve of this.idleWaiters) resolve(); this.idleWaiters.clear(); }
  _notify(callback, ...args) { try { callback(...args); } catch (error) { try { this.onCallbackError(error, ...args); } catch { /* expected: a diagnostic callback must not rethrow into the queue lifecycle after capacity has been released */ } } }
}
function positiveInteger(value, fallback) { return Number.isSafeInteger(value) && value > 0 ? value : fallback; }
function nonNegativeInteger(value, fallback) { return Number.isSafeInteger(value) && value >= 0 ? value : fallback; }
module.exports = { RuntimeExecutionQueue, bytesOf };
