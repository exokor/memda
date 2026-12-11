'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { formatProgressEvent, resumeStartFrom } = require('../skills/_bundled/coding-agent/run');

describe('bundled coding-agent skill progress formatting', () => {
  it('formats orchestrator subtask events without requiring event.subtask', () => {
    assert.equal(
      formatProgressEvent({ type: 'subtask_start', index: 0, title: 'Patch server' }),
      '\n--- Subtask 1: Patch server ---',
    );
    assert.equal(
      formatProgressEvent({ type: 'subtask_done', index: 0, title: 'Patch server' }),
      '  [OK] Subtask 1 completed',
    );
  });

  it('formats retry events from execute()', () => {
    assert.equal(
      formatProgressEvent({ type: 'retry', retry: 1, error: 'Tests failed badly' }),
      '  [RETRY 1] Tests failed badly',
    );
  });

  it('normalizes numeric and legacy-array resume checkpoints', () => {
    assert.equal(resumeStartFrom({ completed: 2 }), 2);
    assert.equal(resumeStartFrom({ completed: ['a', 'b', 'c'] }), 3);
    assert.equal(resumeStartFrom(null), 0);
  });
});
