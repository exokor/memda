'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { approvalEvidenceFingerprint, isReleasableTerminal, preflightDiagnostic } = require('../lib/approval-preflight-evidence');
const { getProvider } = require('../providers');
const widget = require('./fixtures/codex-threaded-widget');

const codexProvider = getProvider('codex');
const snapshot = text => ({ text, fp: 'viewport', state: 'present', contractVersion: 2 });

test('churn-invariant scoped fp for the threaded (footer-varying) widget', () => {
  const a = approvalEvidenceFingerprint(snapshot(widget.withChurn('Working (1s)', 'spinner ⠋')), 'codex', codexProvider);
  const b = approvalEvidenceFingerprint(snapshot(widget.withChurn('Working (2s)', 'spinner ⠙')), 'codex', codexProvider);
  assert.equal(a.scoped, true);
  assert.equal(b.scoped, true);
  assert.match(a.fp, /^approval:/);
  assert.equal(a.fp, b.fp);
});

test('changing the $ command line changes the fp', () => {
  const a = approvalEvidenceFingerprint(snapshot(widget.text), 'codex', codexProvider);
  const changed = widget.text.replace('rg -n -C 18', 'rg -n -C 99');
  const b = approvalEvidenceFingerprint(snapshot(changed), 'codex', codexProvider);
  assert.equal(a.scoped, true);
  assert.equal(b.scoped, true);
  assert.notEqual(a.fp, b.fp);
});

test('changing the (p) option text changes the fp', () => {
  const a = approvalEvidenceFingerprint(snapshot(widget.text), 'codex', codexProvider);
  const changed = widget.text.replace('don\'t ask again for commands', 'never ask again for commands');
  const b = approvalEvidenceFingerprint(snapshot(changed), 'codex', codexProvider);
  assert.equal(a.scoped, true);
  assert.equal(b.scoped, true);
  assert.notEqual(a.fp, b.fp);
});

test('legacy (non-threaded) footer widgets are also scoped and stable', () => {
  const a = approvalEvidenceFingerprint(snapshot(widget.legacyFooterText), 'codex', codexProvider);
  const b = approvalEvidenceFingerprint(snapshot(widget.legacyFooterText), 'codex', codexProvider);
  assert.equal(a.scoped, true);
  assert.match(a.fp, /^approval:/);
  assert.equal(a.fp, b.fp);
});

test('a duplicate widget (two question blocks) retains the viewport fence', () => {
  const dup = widget.text + '\n' + widget.text;
  const result = approvalEvidenceFingerprint(snapshot(dup), 'codex', codexProvider);
  assert.equal(result.scoped, false);
  assert.equal(result.reason, 'approval_block_unscoped');
  assert.equal(result.fp, 'viewport');
});

test('an unsupported/missing provider retains the viewport fence', () => {
  for (const provider of [null, undefined, {}]) {
    const result = approvalEvidenceFingerprint(snapshot(widget.text), 'other', provider);
    assert.equal(result.scoped, false);
    assert.equal(result.reason, 'provider_unsupported');
    assert.equal(result.fp, 'viewport');
  }
});

test('isReleasableTerminal: terminal + not_sent (attemptId set or not) is releasable; sent/non-terminal/null are not', () => {
  const safe = { phase: 'terminal', outcome: 'unavailable', delivery: { state: 'not_sent', attemptId: 'approval-attempt-1', reasonCode: 'prompt_not_stable' } };
  assert.equal(isReleasableTerminal(safe), true);
  assert.equal(isReleasableTerminal({ ...safe, delivery: { ...safe.delivery, state: 'not_attempted' } }), true);
  for (const state of ['sent', 'unknown', 'acknowledged']) {
    assert.equal(isReleasableTerminal({ ...safe, delivery: { ...safe.delivery, state } }), false);
  }
  assert.equal(isReleasableTerminal({ ...safe, phase: 'awaiting_provider' }), false);
  assert.equal(isReleasableTerminal(null), false);
});

test('diagnostics are bounded numeric and boolean evidence, never terminal text', () => {
  const a = { text: 'private command', fp: 'secret-a', approvalFp: 'approval:a', frameGeneration: 1, queueWaitMs: 2 };
  const b = { ...a, fp: 'secret-b', frameGeneration: 2, queueWaitMs: Infinity };
  assert.deepEqual(preflightDiagnostic(a, b), { approvalScoped: true, viewportChanged: true, approvalChanged: false, frameA: 1, frameB: 2, queueWaitA: 2, queueWaitB: 0 });
});
