'use strict';

// The durable-command lane's decision-row stamp
// must survive contact with the REAL db.js encoder, not just a mocked one.
// db.js's `_approvalOptionFlags(options)` maps an array of option NAMES onto
// `_APPROVAL_OPTION_BITS` bits — the codex durable-command lane's own
// interaction-option-scope vocabulary ('once'/'future') is NOT a member of
// that map, so stamping `[optionScope]` literally encoded to 0 (silently
// dropped) in production; only the mocked-db unit tests masked this.
// approval-agent.js now maps through `_approvalOptionFlagNameForScope()`
// before stamping — this file asserts the REAL encoder (no mocking) gives a
// non-zero, distinct bit for each mapped name.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const db = require('../db');
const { _approvalOptionFlagNameForScope } = require('../approval-agent');

describe('db.js _approvalOptionFlags — real encoder', () => {
  it('is exported for direct testing', () => {
    assert.strictEqual(typeof db._approvalOptionFlags, 'function');
  });

  it('allow_once encodes to a non-zero bit', () => {
    assert.notStrictEqual(db._approvalOptionFlags(['allow_once']), 0);
  });

  it('allow_persist_provider (the new bit) encodes to a non-zero bit', () => {
    assert.notStrictEqual(db._approvalOptionFlags(['allow_persist_provider']), 0);
  });

  it('allow_once and allow_persist_provider encode to DISTINCT bits', () => {
    const once = db._approvalOptionFlags(['allow_once']);
    const future = db._approvalOptionFlags(['allow_persist_provider']);
    assert.notStrictEqual(once, future);
    assert.notStrictEqual(once & future, once, 'must not overlap');
  });

  it('the lane\'s own vocabulary ("once"/"future") is NOT itself a valid bit name (regression guard)', () => {
    // If this ever starts encoding non-zero, _approvalOptionFlagNameForScope's
    // mapping step has become redundant/dead — which would be worth knowing,
    // not silently passing.
    assert.strictEqual(db._approvalOptionFlags(['once']), 0);
    assert.strictEqual(db._approvalOptionFlags(['future']), 0);
  });

  it('_approvalOptionFlagNameForScope maps the durable command lane\'s scopes onto real, distinct bit names', () => {
    const onceName = _approvalOptionFlagNameForScope('once');
    const futureName = _approvalOptionFlagNameForScope('future');
    assert.strictEqual(onceName, 'allow_once');
    assert.strictEqual(futureName, 'allow_persist_provider');

    const onceFlag = db._approvalOptionFlags([onceName]);
    const futureFlag = db._approvalOptionFlags([futureName]);
    assert.notStrictEqual(onceFlag, 0, 'once must encode to a non-zero flag');
    assert.notStrictEqual(futureFlag, 0, 'future must encode to a non-zero flag');
    assert.notStrictEqual(onceFlag, futureFlag, 'once and future must encode to DISTINCT flags');
  });

  it('an unrecognized optionScope falls back to allow_once (never silently drops to 0)', () => {
    assert.strictEqual(_approvalOptionFlagNameForScope('conversation'), 'allow_once');
    assert.notStrictEqual(db._approvalOptionFlags([_approvalOptionFlagNameForScope('conversation')]), 0);
  });
});
