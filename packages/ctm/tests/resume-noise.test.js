'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyResumeNoise, resumeFailureDetail } = require('../lib/resume-noise');

const uuid = '5e55ec68-5e55-45be-8dbd-18a31747db64';

test('claude startup permission warnings are classified only as a complete noise chunk', () => {
  const warning = [
    'Permission allow rule (managed policy settings): Write(/tmp/**) is not matched by file permission checks - only Edit(path) rules are.',
    'Permission deny rule (user settings): Write(/etc/**) is not matched by file permission checks - only Edit(path) rules are.',
    'Found invalid settings files. Run /doctor for details.',
  ].join('\n');
  assert.equal(classifyResumeNoise('claude', warning).noiseOnly, true);
  assert.equal(classifyResumeNoise('claude', warning + '\nAuthentication failed').noiseOnly, false);
});

test('provider continuation hints are noise only when structurally complete', () => {
  assert.equal(classifyResumeNoise('claude', `Resume this session with:\nclaude --resume ${uuid}`).noiseOnly, true);
  assert.equal(classifyResumeNoise('claude', `claude --resume ${uuid}`).noiseOnly, false);
  assert.equal(classifyResumeNoise('codex', `To continue this session, run codex resume ${uuid}.`).noiseOnly, true);
});

test('cursor-addressed frames and mixed real output fail open to live output', () => {
  assert.equal(classifyResumeNoise('claude', '\x1b[2J\x1b[1;1HResume this session with:').noiseOnly, false);
  assert.equal(classifyResumeNoise('claude', 'Update available\nActual assistant answer').noiseOnly, false);
  assert.equal(classifyResumeNoise('codex', 'MCP server failed to start').noiseOnly, false);
});

test('failure detail removes known banners but preserves the real error tail', () => {
  const raw = [
    'Permission ask rule (project settings): Write(/tmp/**) is not matched by file permission checks.',
    'Found invalid settings files. Run /doctor.',
    'OAuth token expired',
  ].join('\n');
  assert.equal(resumeFailureDetail('claude', raw), 'OAuth token expired');
  assert.equal(resumeFailureDetail('claude', `Resume this session with:\nclaude --resume ${uuid}`), '');
});
