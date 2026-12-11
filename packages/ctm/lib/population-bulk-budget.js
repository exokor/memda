'use strict';

// The process-wide admission control for BULK transfer work this node originates.
//
// The contract, in full:
//
//   * DI pure scheduler. `createBulkBudget({ maxBytes, maxQueued })` is the only construction path;
//     the module also exports ONE stable production singleton (`runBulk` / `snapshot`) so every
//     producer in the process shares the same bound. `maxBytes` DEFAULTS to lib/sync-push.js's
//     existing `MAX_BATCH_BYTES` (1 MiB) — there is no new env var and no new config flag; a caller
//     that wants a different bound injects its own instance in tests.
//   * The caller declares the ACTUAL ENCODED byte length it is about to put on the wire (for an
//     HTTP JSON body that is `Buffer.byteLength(payload, 'utf8')`, base64 included). It is never the
//     raw file length, and it is never clamped: an indivisible record/chunk larger than `maxBytes`
//     is admitted ALONE (never rejected, never truncated) so forward progress is preserved.
//   * At most ONE ACTIVE bulk operation per recipient, across domains. Ordinary operations share
//     the byte budget; an oversized one runs only when nothing else is active and holds the
//     scheduler until it settles.
//   * Nothing here stores payloads, bodies, URLs or a caller's request object: diagnostics report
//     counts, actually reserved bytes, queue depth and oversized work only.
//   * No timers and no IO of its own — the callback owns its transport and its own deadline.

const { MAX_BATCH_BYTES } = require('./sync-push');

// The closed domain vocabulary. A domain is a counter/budget identity, never a caller extension.
const BULK_DOMAINS = Object.freeze(['brain', 'conversation', 'history', 'snapshot']);
const DOMAIN_SET = new Set(BULK_DOMAINS);

const DEFAULT_MAX_QUEUED = 64;
// A recipient id is a machine identity. It is NOT padded and carries no whitespace at all, so a
// caller cannot park two spellings of one machine on two different recipient slots.
const MAX_PEER_ID_LENGTH = 160;

function _refusal(code, message) {
  // The refusal NAME is carried twice on purpose: as the machine-readable `code` a caller branches
  // on, and inside the message, so a log line or a refusal surfaced through a transport that only
  // keeps `.message` still names the reason (no silent drop).
  const err = new TypeError(`population-bulk-budget: ${code}: ${message}`);
  err.code = code;
  return err;
}

function _abortedError() {
  const err = new Error('population-bulk-budget: the bulk operation was aborted before it started');
  err.name = 'AbortError';
  err.code = 'aborted';
  return err;
}

/** A recipient id: 1..160 characters, no leading/trailing padding and no whitespace anywhere. */
function _recipientId(value) {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_PEER_ID_LENGTH) return null;
  if (/\s/.test(value)) return null;
  return value;
}

/** A duck-typed AbortSignal: `aborted` plus the two listener methods that actually get used. */
function _isAbortSignal(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function';
}

/**
 * createBulkBudget({ maxBytes = MAX_BATCH_BYTES, maxQueued = 64 } = {}) -> { runBulk, snapshot }
 *
 *   runBulk({ peerId, domain, bytes, signal }, callback) -> Promise
 *     Validates first, mutates second: a refused request changes nothing at all (no reservation, no
 *     queue entry, no counter). `callback(lease)` runs only AFTER admission, and the reservation is
 *     released in a `finally`-equivalent on resolve, on reject and on a synchronous throw. The
 *     callback's own return value or error travels through untouched.
 *   snapshot()
 *     `{ maxBytes, maxQueued, active, queued, recipients, counters }` — counts and actually
 *     reserved bytes only; every nested object/array is a fresh copy of internal state.
 */
function createBulkBudget(options = {}) {
  const opts = options || {};
  const maxBytes = opts.maxBytes === undefined ? MAX_BATCH_BYTES : opts.maxBytes;
  const maxQueued = opts.maxQueued === undefined ? DEFAULT_MAX_QUEUED : opts.maxQueued;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError('population-bulk-budget: maxBytes must be a non-negative safe integer');
  }
  if (!Number.isInteger(maxQueued) || maxQueued < 1) {
    throw new TypeError('population-bulk-budget: maxQueued must be a positive integer');
  }

  // peerId -> { operations, bytes } for the ACTIVE operations only; an entry disappears the moment
  // its last operation releases, so `recipients.has(peerId)` is exactly "this recipient is busy".
  const recipients = new Map();
  const queue = [];
  let activeOperations = 0;
  let activeBytes = 0;
  let oversizedActive = 0;
  const counters = {
    admitted: 0,
    completed: 0,
    failed: 0,
    aborted: 0,
    oversizedAdmitted: 0,
    oversizedCompleted: 0,
  };

  function _detach(entry) {
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  }

  /**
   * May `entry` start now? Ordinary work shares the budget; an oversized operation never overlaps
   * anything (it is indivisible, so the only safe admission is an empty scheduler).
   */
  function _fits(entry) {
    if (entry.oversized) return activeOperations === 0;
    if (activeOperations === 0) return true;
    return activeBytes + entry.bytes <= maxBytes;
  }

  function _release(entry) {
    if (entry.released) return;
    entry.released = true;
    activeOperations -= 1;
    activeBytes -= entry.bytes;
    if (entry.oversized) oversizedActive -= 1;
    const slot = recipients.get(entry.peerId);
    if (slot) {
      slot.operations -= 1;
      slot.bytes -= entry.bytes;
      if (slot.operations === 0) recipients.delete(entry.peerId);
    }
    _detach(entry);
  }

  /** Release the reservation, then let the queue advance. Called exactly once per started entry. */
  function _finish(entry) {
    _release(entry);
    _drain();
  }

  function _settleResolve(entry, value) {
    if (entry.done) return;
    entry.done = true;
    counters.completed += 1;
    if (entry.oversized) counters.oversizedCompleted += 1;
    entry.resolve(value);
  }

  function _settleReject(entry, err) {
    if (entry.done) return;
    entry.done = true;
    counters.failed += 1;
    entry.reject(err);
  }

  function _start(entry) {
    entry.started = true;
    const slot = recipients.get(entry.peerId) || { operations: 0, bytes: 0 };
    slot.operations += 1;
    slot.bytes += entry.bytes;
    recipients.set(entry.peerId, slot);
    activeOperations += 1;
    activeBytes += entry.bytes;
    if (entry.oversized) oversizedActive += 1;
    counters.admitted += 1;
    if (entry.oversized) counters.oversizedAdmitted += 1;

    let outcome;
    try {
      outcome = entry.callback(entry.lease);
    } catch (err) {
      _finish(entry);
      _settleReject(entry, err);
      return;
    }
    Promise.resolve(outcome).then(
      (value) => { _finish(entry); _settleResolve(entry, value); },
      (err) => { _finish(entry); _settleReject(entry, err); },
    );
  }

  /**
   * FIFO drain. The queue is scanned in order and the first admissible entry starts; an entry whose
   * recipient is already busy is SKIPPED (per-recipient exclusion — at most one active operation per
   * recipient across domains), while an entry that does not fit the byte budget stops the scan, so a
   * large indivisible op keeps its queue position instead of being starved by later small ones.
   * Rescans from the front on every iteration, so a callback that enqueues re-entrantly is safe.
   */
  function _drain() {
    for (;;) {
      let picked = -1;
      for (let index = 0; index < queue.length; index += 1) {
        const entry = queue[index];
        if (recipients.has(entry.peerId)) continue;
        if (!_fits(entry)) break;
        picked = index;
        break;
      }
      if (picked === -1) return;
      const [entry] = queue.splice(picked, 1);
      _start(entry);
    }
  }

  function runBulk(request, callback) {
    return new Promise((resolve, reject) => {
      const req = request === undefined || request === null ? {} : request;
      if (typeof req !== 'object') {
        reject(_refusal('bulk_request_invalid', 'runBulk expects a request object'));
        return;
      }
      const peerId = _recipientId(req.peerId);
      if (peerId === null) {
        reject(_refusal('bulk_peer_invalid', `peerId must be a 1..${MAX_PEER_ID_LENGTH} character string with no whitespace`));
        return;
      }
      const domain = req.domain;
      if (typeof domain !== 'string' || !DOMAIN_SET.has(domain)) {
        reject(_refusal('bulk_domain_invalid', `domain must be one of ${BULK_DOMAINS.join(', ')}`));
        return;
      }
      const bytes = req.bytes;
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        reject(_refusal('bulk_bytes_invalid', 'bytes must be a non-negative safe integer'));
        return;
      }
      if (typeof callback !== 'function') {
        reject(_refusal('bulk_callback_invalid', 'callback must be a function'));
        return;
      }
      const signal = req.signal === undefined || req.signal === null ? null : req.signal;
      if (signal !== null && !_isAbortSignal(signal)) {
        reject(_refusal('bulk_signal_invalid', 'signal must be an AbortSignal'));
        return;
      }
      // Aborted before it ever queued: nothing was reserved and nothing will be (counters stay 0).
      if (signal && signal.aborted === true) {
        reject(_abortedError());
        return;
      }
      if (queue.length >= maxQueued) {
        reject(_refusal('bulk_queue_full', `queue is full (${maxQueued} waiting operations)`));
        return;
      }

      const entry = {
        peerId,
        domain,
        bytes,
        oversized: bytes > maxBytes,
        callback,
        signal,
        started: false,
        released: false,
        done: false,
        onAbort: null,
        resolve,
        reject,
      };
      entry.lease = Object.freeze({ peerId, domain, bytes, oversized: entry.oversized, signal });

      if (signal) {
        entry.onAbort = () => {
          // Already running: the reservation is NOT released here. Dropping it while the transport
          // may still be writing would admit another operation into a budget the network still uses;
          // the caller's transport owns abort/deadline and the release happens when it settles.
          if (entry.started) return;
          const index = queue.indexOf(entry);
          if (index !== -1) queue.splice(index, 1);
          if (entry.done) return;
          entry.done = true;
          counters.aborted += 1;
          _detach(entry);
          entry.reject(_abortedError());
          _drain();
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }

      queue.push(entry);
      _drain();
    });
  }

  function snapshot() {
    const list = [];
    let queuedBytes = 0;
    for (const [peerId, slot] of recipients) {
      list.push({ peerId, operations: slot.operations, bytes: slot.bytes });
    }
    for (const entry of queue) queuedBytes += entry.bytes;
    return {
      maxBytes,
      maxQueued,
      active: { operations: activeOperations, bytes: activeBytes, oversized: oversizedActive },
      queued: { operations: queue.length, bytes: queuedBytes },
      recipients: list,
      counters: { ...counters },
    };
  }

  return { runBulk, snapshot };
}

// The ONE stable production singleton ("reused across background replica producers").
const _bulkBudget = createBulkBudget();

module.exports = {
  createBulkBudget,
  runBulk: _bulkBudget.runBulk,
  snapshot: _bulkBudget.snapshot,
  BULK_DOMAINS,
  DEFAULT_MAX_QUEUED,
  MAX_PEER_ID_LENGTH,
  MAX_BATCH_BYTES,
};
