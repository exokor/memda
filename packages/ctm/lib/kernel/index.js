'use strict';

// Kernel export surface. Re-exports the new kernel primitives plus the
// three pre-existing concurrency primitives that already lived in lib/ (inflight-coalescer,
// ttl-memo, async-semaphore) under one import path. Those three are NOT moved/renamed in this
// change. This is a re-export only, so existing `require('../inflight-coalescer')`-style call
// sites keep working unchanged.

const { createDeadlineRegistry } = require('./deadline-registry');
const { createRetryPolicy } = require('./retry-policy');
const { deriveInnerBudget } = require('./budget');
const { invariant, InvariantViolation, isDevOrTestProcess } = require('./invariant');
const { createInflightCoalescer } = require('../inflight-coalescer');
const { createSingleFlight } = require('../single-flight');
const { createTtlMemo, parseCacheTtl, isCacheFresh } = require('../ttl-memo');
const { createSemaphore } = require('../async-semaphore');
// The one diagnostics writer (named log channels + session ring + durable pipeline).
const diagLog = require('./diag-log');
// The wake-first-tick beacon's bounded sanitizer + mainloop-diag router (re-exported
// here because lint/dependency-rules.json forbids reaching lib/kernel/*.js any other way).
const wakeFirstTickDiag = require('./wake-first-tick-diag');

module.exports = {
  createDeadlineRegistry,
  createRetryPolicy,
  deriveInnerBudget,
  invariant,
  InvariantViolation,
  isDevOrTestProcess,
  createInflightCoalescer,
  // Single-flight is NOT a subset of the coalescer (join-in-flight vs latest-wins
  // re-dispatch — tests/kernel-single-flight-vs-coalescer.test.js proves the difference), so it is
  // exported alongside it rather than aliased onto it.
  createSingleFlight,
  createTtlMemo,
  parseCacheTtl,
  isCacheFresh,
  createSemaphore,
  ...diagLog,
  ...wakeFirstTickDiag,
};
