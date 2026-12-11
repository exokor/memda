'use strict';

// Three-lane FIFO scheduler for the db-owner worker queue.
//
// The db-owner worker is the single serial writer for the CTM database. Before
// this seam it drained one flat FIFO, so a burst of low-value background work
// (e.g. the conversation import sweep) sat ahead of latency-sensitive interactive
// writes and made them wait. This queue adds a `low` lane that is only serviced
// when the `high` lane is empty — except that, to keep the low lane from starving
// under sustained high load, one low task is forced through after `lowLaneQuota`
// consecutive high tasks while low work is pending.
//
// Extracted as a pure class (no worker_threads, no DB) so the scheduling policy is
// deterministically unit-testable. The worker holds one instance; callers tag a
// request with `priority: 'urgent' | 'low'`; everything else defaults to `high`.
class DbOwnerTaskQueue {
  constructor(options = {}) {
    // Default ON; pass priorityEnabled:false (or CTM_DB_OWNER_PRIORITY_QUEUE=0 at
    // the call site) to collapse to a single merged FIFO == exact legacy behavior.
    this._enabled = options.priorityEnabled !== false;
    this._quota = Math.max(1, Number(options.lowLaneQuota) || 8);
    this._urgentQuota = Math.max(1, Number(options.urgentLaneQuota) || 64);
    this._urgentLaneLimit = Math.max(1, Number(options.urgentLaneLimit) || 64);
    this._highLaneLimit = Math.max(1, Number(options.highLaneLimit) || 256);
    this._lowLaneLimit = Math.max(1, Number(options.lowLaneLimit) || 512);
    this._urgent = [];
    this._high = [];
    this._low = [];
    // Consecutive high tasks served; reset whenever a low task is served.
    this._highStreak = 0;
    this._urgentStreak = 0;
  }

  // Urgent is reserved for registry-declared user-blocking operations. Dispatch
  // assertions live in db-owner-op-registry; this class only enforces ordering.
  push(task, priority, now = Date.now()) {
    const lane = !this._enabled ? this._high
      : (priority === 'urgent' ? this._urgent : (priority === 'low' ? this._low : this._high));
    const laneName = lane === this._urgent ? 'urgent' : (lane === this._low ? 'low' : 'high');
    const limit = lane === this._urgent ? this._urgentLaneLimit
      : (lane === this._low ? this._lowLaneLimit : this._highLaneLimit);
    const evicted = [];
    if (lane.length >= limit) {
      const expiredIndex = lane.findIndex((queued) => {
        const expiresAt = Number(queued?.expiresAt) || 0;
        return expiresAt > 0 && expiresAt <= now;
      });
      if (expiredIndex !== -1) evicted.push(lane.splice(expiredIndex, 1)[0]);
    }
    if (lane.length >= limit) {
      return { accepted: false, code: 'QUEUE_FULL', lane: laneName, evicted };
    }
    lane.push(task);
    return { accepted: true, lane: laneName, evicted };
  }

  removeCoalesceKey(coalesceKey) {
    const key = String(coalesceKey || '');
    if (!key) return [];
    const removed = [];
    const removeFrom = (lane) => {
      for (let index = lane.length - 1; index >= 0; index -= 1) {
        if (String(lane[index]?.coalesceKey || '') !== key) continue;
        removed.push(lane.splice(index, 1)[0]);
      }
    };
    removeFrom(this._high);
    removeFrom(this._low);
    removeFrom(this._urgent);
    return removed;
  }

  _dropExpired(lane, now, onExpired) {
    for (let i = lane.length - 1; i >= 0; i -= 1) {
      const expiresAt = Number(lane[i]?.expiresAt) || 0;
      if (expiresAt <= 0 || expiresAt > now) continue;
      const [task] = lane.splice(i, 1);
      if (typeof onExpired === 'function') onExpired(task);
    }
  }

  _readyIndex(lane, now) {
    return lane.findIndex((task) => {
      const notBefore = Number(task?.notBefore) || 0;
      return notBefore <= now;
    });
  }

  _takeReady(lane, index) {
    if (index < 0) return null;
    return lane.splice(index, 1)[0] || null;
  }

  // Returns the next live, eligible task to run. Admission-deferred bulk work
  // may be overtaken within its lane so it cannot head-of-line block an
  // interactive request that is meant to relieve the pressure.
  next(now = Date.now(), onExpired = null) {
    this._dropExpired(this._urgent, now, onExpired);
    this._dropExpired(this._high, now, onExpired);
    this._dropExpired(this._low, now, onExpired);
    const urgentIndex = this._readyIndex(this._urgent, now);
    const highIndex = this._readyIndex(this._high, now);
    const lowIndex = this._readyIndex(this._low, now);
    const hasUrgent = urgentIndex >= 0;
    const hasHigh = highIndex >= 0;
    const hasLow = lowIndex >= 0;
    if (!hasUrgent && !hasHigh && !hasLow) return null;

    if (!this._enabled) {
      return hasHigh ? this._takeReady(this._high, highIndex)
        : (hasUrgent ? this._takeReady(this._urgent, urgentIndex) : this._takeReady(this._low, lowIndex));
    }

    // Urgent is strictly first. The high escape hatch only applies after a
    // sustained urgent burst, and the low quota never supersedes urgent work.
    if (hasUrgent) {
      if (hasHigh && this._urgentStreak >= this._urgentQuota) {
        this._urgentStreak = 0;
        this._highStreak += 1;
        return this._takeReady(this._high, highIndex);
      }
      this._urgentStreak += 1;
      return this._takeReady(this._urgent, urgentIndex);
    }
    this._urgentStreak = 0;

    // High first, unless we've served `quota` consecutive highs while low waits.
    const forceLow = hasLow && this._highStreak >= this._quota;
    if (hasHigh && !forceLow) {
      this._highStreak += 1;
      return this._takeReady(this._high, highIndex);
    }
    this._highStreak = 0;
    return this._takeReady(this._low, lowIndex);
  }

  remove(requestId) {
    const removeFrom = (lane) => {
      const index = lane.findIndex(task => task?.requestId === requestId);
      if (index === -1) return null;
      return lane.splice(index, 1)[0] || null;
    };
    return removeFrom(this._urgent) || removeFrom(this._high) || removeFrom(this._low);
  }

  requeueFront(task, priority) {
    if (!task) return;
    const lane = !this._enabled ? this._high
      : (priority === 'urgent' ? this._urgent : (priority === 'low' ? this._low : this._high));
    lane.unshift(task);
  }

  oldestInteractiveSojournMs(now = Date.now()) {
    const oldest = [...this._urgent, ...this._high]
      .filter(task => !task?.admissionDeferred)
      .map(task => Number(task?.enqueuedAt) || 0)
      .filter(value => value > 0)
      .reduce((minimum, value) => Math.min(minimum, value), Number.POSITIVE_INFINITY);
    return Number.isFinite(oldest) ? Math.max(0, Number(now) - oldest) : 0;
  }

  clear() {
    this._urgent.length = 0;
    this._high.length = 0;
    this._low.length = 0;
    this._highStreak = 0;
    this._urgentStreak = 0;
  }

  // Like clear(), but calls
  // onCancel(task) for every task in every lane before dropping it, so the worker's close()
  // can answer each one instead of letting it vanish. Returns the per-lane counts drained.
  drainAllWithCancel(onCancel) {
    const counts = { urgent: this._urgent.length, high: this._high.length, low: this._low.length };
    if (typeof onCancel === 'function') {
      for (const task of this._urgent) onCancel(task);
      for (const task of this._high) onCancel(task);
      for (const task of this._low) onCancel(task);
    }
    this.clear();
    return counts;
  }

  pending() { return this._urgent.length + this._high.length + this._low.length; }
  pendingUrgent() { return this._urgent.length; }
  pendingHigh() { return this._high.length; }
  pendingLow() { return this._low.length; }
  depths() { return { urgent: this._urgent.length, high: this._high.length, low: this._low.length, total: this.pending() }; }
  capacities() { return { urgent: this._urgentLaneLimit, high: this._highLaneLimit, low: this._lowLaneLimit }; }
}

module.exports = { DbOwnerTaskQueue };
