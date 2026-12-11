'use strict';
// Pin for the user-facing resume failure copy. `provider_exit` (the PTY really died) and
// `quiet_before_composer` (it stayed alive but never painted a composer) are opposite diagnoses,
// yet both used to fall through the same `default:` arm — so a crash and a stall rendered the
// identical banner and were indistinguishable in support threads. `viewport_unreadable` is the
// third case, where the agent may be perfectly healthy and CTM simply never saw its terminal.
//
// Slices the REAL _resumeLifecycleFailureCopy out of server.js (server.js can't be required
// directly) — same pattern as tests/ack-stall-autoheal-wiring.test.js.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');


const ctx = { module: {} };
vm.createContext(ctx);
vm.runInContext(
  `${extractFunctionSource(server, '_resumeLifecycleFailureCopy', { kind: 'function' }).text}\n${extractFunctionSource(server, '_resumeLifecycleFailureWireCode', { kind: 'function' }).text}\n`
    + 'module.copy = _resumeLifecycleFailureCopy; module.wireCode = _resumeLifecycleFailureWireCode;',
  ctx,
);
const copy = ctx.module.copy;
const wireCode = ctx.module.wireCode;

test('each failure reason gets its own sentence', () => {
  const reasons = [
    'no_provider_output',
    'resume_active_budget_exceeded',
    'provider_exit',
    'quiet_before_composer',
    'viewport_unreadable',
  ];
  const seen = new Map();
  for (const reason of reasons) {
    const text = copy(reason, 'Codex');
    assert.ok(text && text.length > 0, `${reason} produced no copy`);
    assert.ok(!seen.has(text), `${reason} duplicates the copy for ${seen.get(text)}`);
    seen.set(text, reason);
  }
});

test('a real exit and a stall no longer read identically', () => {
  assert.notEqual(copy('provider_exit', 'Codex'), copy('quiet_before_composer', 'Codex'));
});

test('provider_exit says the agent exited', () => {
  assert.match(copy('provider_exit', 'Codex'), /\bexited\b/i);
});

test('quiet_before_composer keeps the established composer wording', () => {
  assert.match(copy('quiet_before_composer', 'Codex'), /interactive composer/i);
});

test('viewport_unreadable blames the terminal read, not the agent', () => {
  const text = copy('viewport_unreadable', 'Codex');
  assert.match(text, /could not read/i);
  // It must NOT assert anything about what the agent did — that is exactly the false claim
  // the banner made while Codex was alive and streaming.
  assert.doesNotMatch(text, /\bstopped\b/i);
  assert.doesNotMatch(text, /\bexited\b/i);
});

test('the agent label is interpolated into every reason', () => {
  for (const reason of ['no_provider_output', 'provider_exit', 'quiet_before_composer', 'viewport_unreadable']) {
    assert.ok(copy(reason, 'Claude').includes('Claude'), `${reason} dropped the label`);
  }
});

test('an unknown reason still yields honest fallback copy', () => {
  const text = copy('something_new_we_added_later', 'Codex');
  assert.ok(text && text.includes('Codex'));
});

test('internal no-provider-output reason maps to the canonical actionable wire code', () => {
  assert.equal(wireCode('no_provider_output'), 'resume_no_output');
  assert.equal(wireCode('provider_exit'), 'resume_exit_loop');
  assert.equal(wireCode('viewport_unreadable'), 'resume_no_frame');
  assert.equal(wireCode('future_reason'), 'future_reason');
});
