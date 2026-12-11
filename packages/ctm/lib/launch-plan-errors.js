'use strict';

// The launch-plan pool's leaf exports: its request-timeout default and its typed "unavailable"
// error. They live apart from lib/launch-plan-pool.js so a module that only needs to NAME the
// error or the deadline (lib/dev-fault-injection.js, lib/native-lead-settings-client.js) does not
// load the pool's worker, queue, warm cache and repo-trust read. lib/dev-fault-injection.js sits
// in packages/ctm/db.js's forward closure, and importing the whole pool there put the pool's
// imports in that closure too (the test-reach lint's forward-closure ratchet, lint/test-reach-baseline.json `dbForwardClosure`).
// lib/launch-plan-pool.js re-exports both, so `instanceof` and every existing import stay the same.

// The pool's own request-timeout default, exported so nothing has to re-state it as a literal.
// lib/dev-fault-injection.js's synthesized timeout message/detail hardcoded
// 15000, which would silently start LYING about the real deadline the moment this changed.
const LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

class LaunchPlanUnavailableError extends Error {
  constructor(message = 'Launch planning worker is unavailable', { detail, code } = {}) {
    super(message);
    this.name = 'LaunchPlanUnavailableError';
    // The default stays the preflight code so every existing call site keeps its
    // contract; the durable-generation paths pass their own code so "the plan worker is
    // down" and "no durable generation could be allocated" stay distinguishable.
    this.code = code || 'launch_preflight_unavailable';
    this.detail = Object.freeze({ ...(detail || {}) });
  }
}

module.exports = { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS, LaunchPlanUnavailableError };
