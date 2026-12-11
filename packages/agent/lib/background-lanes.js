'use strict';

const DEFAULT_CONCURRENCY = 1;
const DEFAULT_MAX_DEPTH = 200;

function _positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

class BackgroundLane {
  constructor(name, options = {}) {
    this.name = String(name || 'background');
    this.concurrency = _positiveInt(options.concurrency, DEFAULT_CONCURRENCY);
    this.maxDepth = _positiveInt(options.maxDepth, DEFAULT_MAX_DEPTH);
    this._queue = [];
    this._active = 0;
    this._enqueued = 0;
    this._completed = 0;
    this._failed = 0;
    this._closed = false;
  }

  run(label, task, options = {}) {
    if (this._closed) return Promise.reject(Object.assign(new Error(`Background lane closed: ${this.name}`), {
      code: 'MEMDA_BACKGROUND_LANE_CLOSED',
    }));
    if (typeof task !== 'function') throw new TypeError('BackgroundLane.run requires a task function');
    if (this._queue.length >= this.maxDepth) {
      const err = new Error(`Background lane full: ${this.name}`);
      err.code = 'MEMDA_BACKGROUND_LANE_FULL';
      return Promise.reject(err);
    }
    this._enqueued += 1;
    return new Promise((resolve, reject) => {
      this._queue.push({
        label: String(label || 'task').slice(0, 120),
        task,
        resolve,
        reject,
        bestEffort: !!options.bestEffort,
      });
      this._pump();
    });
  }

  close() {
    this._closed = true;
    const err = Object.assign(new Error(`Background lane closed: ${this.name}`), {
      code: 'MEMDA_BACKGROUND_LANE_CLOSED',
    });
    while (this._queue.length) {
      const item = this._queue.shift();
      item.reject(err);
    }
  }

  getStatus() {
    return {
      name: this.name,
      concurrency: this.concurrency,
      maxDepth: this.maxDepth,
      active: this._active,
      pending: this._queue.length,
      enqueued: this._enqueued,
      completed: this._completed,
      failed: this._failed,
      closed: this._closed,
      idle: this._active === 0 && this._queue.length === 0,
    };
  }

  _pump() {
    while (!this._closed && this._active < this.concurrency && this._queue.length) {
      const item = this._queue.shift();
      this._active += 1;
      Promise.resolve()
        .then(item.task)
        .then((value) => {
          this._completed += 1;
          item.resolve(value);
        }, (error) => {
          this._failed += 1;
          item.reject(error);
        })
        .finally(() => {
          this._active -= 1;
          this._pump();
        });
    }
  }
}

class BackgroundLaneSet {
  constructor(definitions = {}) {
    this._lanes = new Map();
    for (const [name, options] of Object.entries(definitions || {})) {
      this.define(name, options);
    }
  }

  define(name, options = {}) {
    const laneName = String(name || '').trim();
    if (!laneName) throw new Error('BackgroundLaneSet.define requires a lane name');
    if (this._lanes.has(laneName)) return this._lanes.get(laneName);
    const lane = new BackgroundLane(laneName, options);
    this._lanes.set(laneName, lane);
    return lane;
  }

  run(name, label, task, options = {}) {
    const lane = this._lanes.get(name) || this.define(name, options.lane || {});
    return lane.run(label, task, options);
  }

  getStatus() {
    return Array.from(this._lanes.values()).map((lane) => lane.getStatus());
  }

  close() {
    for (const lane of this._lanes.values()) lane.close();
  }
}

function createBackgroundLanes(definitions = {}) {
  return new BackgroundLaneSet(definitions);
}

module.exports = {
  BackgroundLane,
  BackgroundLaneSet,
  createBackgroundLanes,
};
