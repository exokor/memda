'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const report = require('./fixtures/agent-run-shadow-reports/2026-08-30-pre-cutover.json');
const { AUTHORITY_MODES, authorityMode, projectRunOutcome } = require('../runtime/agent-run-authority');

test('run authority flips only after its 200-observation readiness gate', () => {
  assert.equal(report.authorities.run.ready, true);
  assert.equal(report.authorities.run.total, 200);
  assert.equal(report.authorities.run.mismatches, 0);
  assert.equal(authorityMode('run'), 'typed-authoritative');
  assert.equal(report.authorities.sampling.ready, true);
  assert.equal(report.authorities.sampling.total, 200);
  assert.equal(report.authorities.sampling.mismatches, 0);
  assert.equal(authorityMode('sampling'), 'typed-authoritative');
  assert.equal(report.authorities.tool.ready, true);
  assert.equal(report.authorities.tool.total, 200);
  assert.equal(report.authorities.tool.mismatches, 0);
  assert.equal(authorityMode('tool'), 'typed-authoritative');
  assert.equal(report.authorities.completion.ready, true);
  assert.equal(report.authorities.completion.total, 200);
  assert.equal(report.authorities.completion.mismatches, 0);
  assert.equal(authorityMode('completion'), 'typed-authoritative');
  assert.equal(Object.isFrozen(AUTHORITY_MODES), true);
});

test('typed run projection owns response status without mutating legacy outcome evidence', () => {
  const legacy = Object.freeze({ success: true, status: 'completed_with_changes', reason: 'verified', changedFiles: ['a.js'] });
  const projected = projectRunOutcome(legacy, { verdict: 'blocked', summary: 'Needs access.' });
  assert.equal(projected.success, false);
  assert.equal(projected.status, 'blocked');
  assert.equal(projected.reason, 'agent_run_blocked');
  assert.deepEqual(projected.changedFiles, ['a.js']);
  assert.equal(legacy.success, true);
});
