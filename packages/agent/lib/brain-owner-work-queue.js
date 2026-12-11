'use strict';

const DEFAULT_MAX_PENDING_REQUESTS = 64;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
const PRIORITIES = ['control', 'interactive', 'normal', 'background', 'bulk'];
const HIGH_PRIORITIES = new Set(['control', 'interactive', 'normal']);

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.trunc(number)) : fallback;
}

function priorityOf(value) {
  return PRIORITIES.includes(value) ? value : 'normal';
}
function requestKey(requestId) { return String(requestId); }
function safeIdentifier(value, maxLength = 160) {
  const text = String(value || '');
  return text.length <= maxLength && /^[A-Za-z0-9_.:-]*$/.test(text) ? text : '';
}

function compactOwnerWorkStatus(status = {}) {
  return {
    ownerGeneration: Number.isSafeInteger(status.ownerGeneration) ? status.ownerGeneration : null,
    activeRequestId: status.activeRequestId || null,
    activeOp: status.activeOp || null,
    activeMethod: status.activeMethod || null,
    activeStartedAt: status.activeStartedAt || null,
    activeAgeMs: Number.isFinite(Number(status.activeAgeMs)) ? Math.max(0, Number(status.activeAgeMs)) : null,
    lastProgressAt: status.lastProgressAt || null,
    queuedCount: Math.max(0, Number(status.queuedCount) || 0),
    queuedBytes: Math.max(0, Number(status.queuedBytes) || 0),
    oldestQueuedAgeMs: Number.isFinite(Number(status.oldestQueuedAgeMs)) ? Math.max(0, Number(status.oldestQueuedAgeMs)) : null,
    deadlineAt: status.deadlineAt || null,
    expired: Math.max(0, Number(status.expired) || 0),
    cancelled: Math.max(0, Number(status.cancelled) || 0),
    full: Math.max(0, Number(status.full) || 0),
  };
}

class BrainOwnerWorkQueue {
  constructor(options = {}) {
    this.maxPendingRequests = positiveInt(options.maxPendingRequests, DEFAULT_MAX_PENDING_REQUESTS);
    this.maxPendingBytes = positiveInt(options.maxPendingBytes, DEFAULT_MAX_PENDING_BYTES);
    this._queues = new Map(PRIORITIES.map((priority) => [priority, []]));
    this._active = new Map();
    this._byId = new Map();
    this._pendingBytes = 0;
    this._highSinceBackground = 0;
  }

  get pendingCount() { return this._byId.size; }
  get pendingBytes() { return this._pendingBytes; }
  get queuedCount() { return [...this._queues.values()].reduce((sum, queue) => sum + queue.length, 0); }
  get activeCount() { return this._active.size; }
  get oldestEnqueuedAt() {
    let oldest = null;
    for (const queue of this._queues.values()) for (const task of queue) {
      if (oldest == null || task.enqueuedAt < oldest) oldest = task.enqueuedAt;
    }
    return oldest;
  }

  enqueue(input = {}) {
    const requestId = input.requestId;
    const key = requestKey(requestId);
    const wireBytes = positiveInt(input.wireBytes, 0);
    if (requestId == null || requestId === '' || !wireBytes) throw new Error('Brain owner queue requires requestId and wireBytes');
    if (this._byId.has(key)) throw new Error(`Brain owner queue already contains ${requestId}`);
    if (this.pendingCount >= this.maxPendingRequests || this.pendingBytes + wireBytes > this.maxPendingBytes) {
      return { code: 'MEMDA_BRAIN_OWNER_QUEUE_FULL', retryAfterMs: 50 };
    }
    const task = { ...input, requestId, wireBytes, priority: priorityOf(input.priority), enqueuedAt: Number(input.enqueuedAt) || Date.now() };
    this._byId.set(key, task);
    this._pendingBytes += wireBytes;
    this._queues.get(task.priority).push(task);
    return null;
  }

  cancel(requestId) {
    const key = requestKey(requestId);
    const task = this._byId.get(key);
    if (!task || this._active.has(key)) return false;
    const queue = this._queues.get(task.priority);
    const index = queue.indexOf(task);
    if (index < 0) return false;
    queue.splice(index, 1);
    this._release(task);
    return true;
  }

  dequeue({ now = Date.now() } = {}) {
    const backgroundWaiting = this._queues.get('background').length + this._queues.get('bulk').length > 0;
    const priority = backgroundWaiting && this._highSinceBackground >= 8
      ? (this._queues.get('background').length ? 'background' : 'bulk')
      : PRIORITIES.find((candidate) => this._queues.get(candidate).length);
    if (!priority) return null;
    const task = this._queues.get(priority).shift();
    this._active.set(requestKey(task.requestId), task);
    if (HIGH_PRIORITIES.has(priority) && backgroundWaiting) this._highSinceBackground += 1;
    else if (priority === 'background' || priority === 'bulk') this._highSinceBackground = 0;
    if (Number.isFinite(task.deadlineAt) && task.deadlineAt <= now) {
      this._active.delete(requestKey(task.requestId));
      this._release(task);
      return { ...task, expired: true };
    }
    return task;
  }

  release(requestId) {
    const key = requestKey(requestId);
    const task = this._active.get(key);
    if (!task) return false;
    this._active.delete(key);
    this._release(task);
    return true;
  }

  _release(task) {
    if (!this._byId.delete(requestKey(task.requestId))) return;
    this._pendingBytes = Math.max(0, this._pendingBytes - task.wireBytes);
  }
}

module.exports = { BrainOwnerWorkQueue, DEFAULT_MAX_PENDING_REQUESTS, DEFAULT_MAX_PENDING_BYTES, compactOwnerWorkStatus, safeIdentifier };
