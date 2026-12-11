'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { decideTerminalSurfaceResume } = require('../public/js/terminal-surface-resume-policy');

test('warm current StateSync surface is a no-op', () => {
  assert.equal(decideTerminalSurfaceResume({
    hasLiveSurface: true,
    stateSyncCurrent: true,
    explicitRecovery: false,
    bootstrapRequired: false,
  }), 'none');
});

test('cold or recreated surface uses bounded bootstrap', () => {
  assert.equal(decideTerminalSurfaceResume({
    hasLiveSurface: false,
    stateSyncCurrent: false,
    explicitRecovery: false,
    bootstrapRequired: true,
  }), 'bootstrap');
});

test('explicit recovery of a live surface uses StateSync keyframe', () => {
  assert.equal(decideTerminalSurfaceResume({
    hasLiveSurface: true,
    stateSyncCurrent: true,
    explicitRecovery: true,
    bootstrapRequired: false,
  }), 'keyframe');
});
