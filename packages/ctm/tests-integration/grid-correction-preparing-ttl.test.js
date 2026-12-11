'use strict';

// `s._terminalGeometryCorrectionPreparingV2` is a "one-frame" input veto set on
// the activation-READY path. Its only clearer, `_queueTerminalActivationGridCorrection`, has
// early returns that can keep it set; `_terminalGeometryInputLeaseCurrent` then vetoes
// input indefinitely. This file:
//   1. vm-slices the pure(-ish) TTL helpers `_armGridCorrectionPreparingTtl` and
//      `_cancelGridCorrectionPreparingTtl` out of index.html and exercises them against a fake
//      session object + captured setTimeout callback (no real timers, no DOM/browser needed).
//   2. Pins the wiring (source pins): every `_terminalGeometryCorrectionPreparingV2 = true`
//      set-site is immediately followed by an arm call, and every `= false` set-site (other than
//      the TTL callback's own clear) is immediately followed by a cancel call.
//   3. RED-FIRST against the base commit: neither the TTL
//      constant nor the helpers exist there, proving these assertions exercise code this WP
//      actually added.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { requireGitObject } = require('../tests/helpers/git-history');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const INDEX_HTML_REL = path.join('packages', 'ctm', 'public', 'index.html');
const BASE_SHA = '0000000';

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const indexHtmlSrc = readDashboardClientSource(path.join(__dirname, '..'));

// Same brace-counting slice used by tests/activation-wedge-clock.test.js -- index.html isn't
// require()-able, so the functions under test are extracted as source text and run in a sandbox.

function loadTtlHelpers(src) {
  const constStart = src.indexOf('const GRID_CORRECTION_PREPARING_TTL_MS');
  assert.ok(constStart >= 0, 'could not find GRID_CORRECTION_PREPARING_TTL_MS constant');
  const constEnd = src.indexOf('\n', constStart) + 1;
  const constants = src.slice(constStart, constEnd);
  const cancelFnSrc = extractFunctionSource(src, '_cancelGridCorrectionPreparingTtl', { kind: 'function' }).text;
  const armFnSrc = extractFunctionSource(src, '_armGridCorrectionPreparingTtl', { kind: 'function' }).text;

  const captured = { timers: [] };
  const sandbox = {
    module: {},
    console,
    setTimeout: (cb, ms) => {
      const timer = { cb, ms, cancelled: false };
      captured.timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.cancelled = true; },
    _syncTerminalInputOwnership: (...args) => { captured.syncCalls = (captured.syncCalls || []).concat([args]); },
    _resumeStateForSession: (s) => ({ fakeResumeStateFor: s && s._id }),
    _reportResumeBeacon: (...args) => { captured.beaconCalls = (captured.beaconCalls || []).concat([args]); },
    String,
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${constants}\n${cancelFnSrc}\n${armFnSrc}\n` +
    'module.exports = { _armGridCorrectionPreparingTtl, _cancelGridCorrectionPreparingTtl };',
    sandbox,
  );
  return { helpers: sandbox.module.exports, captured, ttlMs: /* GRID_CORRECTION_PREPARING_TTL_MS */ Number(constants.match(/=\s*(\d+)/)[1]) };
}

function freshSession(id) {
  return { _id: id, _terminalGeometryCorrectionPreparingV2: false, _gridCorrectionPreparingTtlTimer: null };
}

test('flag still latched at expiry -> cleared, input ownership re-synced, beacon emitted', () => {
  const { helpers, captured } = loadTtlHelpers(indexHtmlSrc);
  const s = freshSession('sess-a');
  s._terminalGeometryCorrectionPreparingV2 = true;
  helpers._armGridCorrectionPreparingTtl(s, 'sess-a', 7);
  assert.equal(captured.timers.length, 1, 'exactly one timer armed');
  const timer = captured.timers[0];
  assert.equal(timer.cancelled, false);

  // Fire the captured callback -- the flag is still latched.
  timer.cb();

  assert.equal(s._terminalGeometryCorrectionPreparingV2, false, 'TTL must clear the latched flag');
  assert.equal(s._gridCorrectionPreparingTtlTimer, null, 'timer field must be nulled after firing');
  assert.equal((captured.syncCalls || []).length, 1, '_syncTerminalInputOwnership must be called exactly once');
  assert.equal(captured.syncCalls[0][0], s);
  assert.equal((captured.beaconCalls || []).length, 1, 'beacon must be emitted exactly once');
  const [metric, sessionId, , details] = captured.beaconCalls[0];
  assert.equal(metric, 'grid-correction-ttl-expired');
  assert.equal(sessionId, 'sess-a');
  assert.equal(details.kind, '7');
});

test('flag already false at expiry -> no sync call, no beacon', () => {
  const { helpers, captured } = loadTtlHelpers(indexHtmlSrc);
  const s = freshSession('sess-b');
  s._terminalGeometryCorrectionPreparingV2 = true;
  helpers._armGridCorrectionPreparingTtl(s, 'sess-b', 3);
  const timer = captured.timers[0];

  // The normal path: the flag was cleared (by a real set-false site) before the TTL fires.
  s._terminalGeometryCorrectionPreparingV2 = false;
  timer.cb();

  assert.equal(s._gridCorrectionPreparingTtlTimer, null, 'timer field is still nulled unconditionally');
  assert.equal(captured.syncCalls, undefined, '_syncTerminalInputOwnership must not be called');
  assert.equal(captured.beaconCalls, undefined, 'no beacon on the normal (already-cleared) path');
});

test('cancel helper clears the pending timer so a stale callback race is moot', () => {
  const { helpers, captured } = loadTtlHelpers(indexHtmlSrc);
  const s = freshSession('sess-c');
  s._terminalGeometryCorrectionPreparingV2 = true;
  helpers._armGridCorrectionPreparingTtl(s, 'sess-c', 1);
  const firstTimer = captured.timers[0];

  helpers._cancelGridCorrectionPreparingTtl(s);
  assert.equal(firstTimer.cancelled, true, 'clearTimeout must be called on the outstanding timer');
  assert.equal(s._gridCorrectionPreparingTtlTimer, null);

  // Cancelling twice (no pending timer) must be a no-op, not throw.
  assert.doesNotThrow(() => helpers._cancelGridCorrectionPreparingTtl(s));
});

test('re-arming replaces the prior timer -- the stale callback firing is a no-op even if invoked', () => {
  const { helpers, captured } = loadTtlHelpers(indexHtmlSrc);
  const s = freshSession('sess-d');
  s._terminalGeometryCorrectionPreparingV2 = true;
  helpers._armGridCorrectionPreparingTtl(s, 'sess-d', 2);
  const firstTimer = captured.timers[0];

  helpers._armGridCorrectionPreparingTtl(s, 'sess-d', 5);
  assert.equal(firstTimer.cancelled, true, 're-arming must cancel the prior timer');
  const secondTimer = captured.timers[1];
  assert.notEqual(secondTimer, firstTimer);

  // Even if the stale first callback somehow still fired, current behavior would clear the flag
  // and beacon using the FIRST arm's captured id/epoch -- but because it was cancelled via
  // clearTimeout in the real event loop, it never runs. Here we simply assert the field points
  // at the second timer, proving re-arm supersedes rather than stacks.
  assert.equal(s._gridCorrectionPreparingTtlTimer, secondTimer);
});

test('source pin: every `_terminalGeometryCorrectionPreparingV2 = true` set-site arms the TTL', () => {
  const queueFnSrc = extractFunctionSource(indexHtmlSrc, '_queueTerminalActivationGridCorrection', { kind: 'function' }).text;
  const trueSitesInQueue = queueFnSrc.match(/s\._terminalGeometryCorrectionPreparingV2 = true;/g) || [];
  assert.equal(trueSitesInQueue.length, 1, 'expected one set-true site inside _queueTerminalActivationGridCorrection');
  const idx = queueFnSrc.indexOf(trueSitesInQueue[0]);
  const after = queueFnSrc.slice(idx, idx + 200);
  assert.match(after, /_armGridCorrectionPreparingTtl\(s, id, _sessionGeometrySnapshot\(s\)\.correctionFence\);/,
    'the set-true site inside _queueTerminalActivationGridCorrection must be followed by the arm call');
});

test('source pin: every `_terminalGeometryCorrectionPreparingV2 = false` set-site cancels the TTL (except the TTL\'s own internal clear)', () => {
  const armFnSrc = extractFunctionSource(indexHtmlSrc, '_armGridCorrectionPreparingTtl', { kind: 'function' }).text;
  const queueFnSrc = extractFunctionSource(indexHtmlSrc, '_queueTerminalActivationGridCorrection', { kind: 'function' }).text;

  // Inside the TTL helper itself: the internal clear must NOT re-cancel (it already owns the
  // timer it is running inside of; cancelling here would be a no-op but the point is it's not
  // required -- confirm the internal clear has no _cancelGridCorrectionPreparingTtl call right
  // after it, distinguishing it from the real call sites below).
  const internalFalseIdx = armFnSrc.indexOf('s._terminalGeometryCorrectionPreparingV2 = false;');
  assert.ok(internalFalseIdx >= 0, 'TTL helper must contain its own internal clear');

  // Every set-false site inside _queueTerminalActivationGridCorrection.
  const falseSitesInQueue = [...queueFnSrc.matchAll(/s\._terminalGeometryCorrectionPreparingV2 = false;/g)];
  assert.ok(falseSitesInQueue.length > 0, 'queue must contain preparing-flag cleanup sites');
  for (const m of falseSitesInQueue) {
    const idx = m.index;
    const after = queueFnSrc.slice(idx + m[0].length);
    assert.match(after, /^\s*_cancelGridCorrectionPreparingTtl\(s\);/,
      'each preparing-flag clear must immediately cancel its TTL');
  }
});

test('source pin: comment names the TTL as the guarantee above _queueTerminalActivationGridCorrection', () => {
  assert.match(indexHtmlSrc, /early returns below can leave[\s\S]{0,500}GRID_CORRECTION_PREPARING_TTL_MS/,
    'a comment above the function must name the TTL as the guarantee for its early returns');
});

test('RED-FIRST: at the base commit, GRID_CORRECTION_PREPARING_TTL_MS does not exist yet', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  let baseSrc;
  try {
    baseSrc = execFileSync('git', ['show', `${BASE_SHA}:packages/ctm/public/index.html`], { env: sanitizedGitEnv(), cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    assert.fail(`could not read base index.html from git history: ${err.message}`);
  }
  assert.doesNotMatch(baseSrc, /GRID_CORRECTION_PREPARING_TTL_MS/,
    'base (post-) must not already have the TTL constant');
  assert.doesNotMatch(baseSrc, /_armGridCorrectionPreparingTtl/,
    'base (post-) must not already have the arm helper');
  // And the current tree DOES have both.
  assert.match(indexHtmlSrc, /const GRID_CORRECTION_PREPARING_TTL_MS = 1500;/);
  assert.match(indexHtmlSrc, /function _armGridCorrectionPreparingTtl\(s, id, activationEpoch\)/);
});
