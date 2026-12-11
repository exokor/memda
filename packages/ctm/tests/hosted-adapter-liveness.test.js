'use strict';

// The rule: an adapter that NEVER STARTED and whose pty is closed with a seen exit is not a
// live host. Everything else keeps today's answer exactly, so this can only ever turn a
// guaranteed-silent attach into a spawn.
//
// _sessionHostOwnsLiveHeadless(sessionId) answers "does a LIVE host own this session's
// headless output?", but asking only sessionHostManager.has(sessionId) is true for a retained
// corpse (started:false, pty closed with a seen exit). A resume that attaches to such a corpse
// receives zero bytes and re-reports resume_no_output indefinitely; treating the never-started,
// exited corpse as not live turns that silent attach into a spawn.

const assert = require('node:assert/strict');
const test = require('node:test');
const { isHostedAdapterLive, isHostedHeadlessLive, isHostedSessionStateAdoptable } = require('../lib/hosted-adapter-liveness');
const { PROTOCOL_VERSION } = require('../lib/host-control-protocol');

test('a never-started corpse is NOT live (started:false, ptyClosed, exitSeen)', () => {
  assert.equal(isHostedAdapterLive({ started: false, ptyClosed: true, _sawPtyExit: true, _exitEvent: {} }), false);
});

test('a healthy running adapter IS live', () => {
  assert.equal(isHostedAdapterLive({ started: true, ptyClosed: false, _sawPtyExit: false, _exitEvent: null }), true);
});

test('a started adapter that has since exited keeps today\'s answer (retained exit is replayable)', () => {
  assert.equal(isHostedAdapterLive({ started: true, ptyClosed: true, _sawPtyExit: true, _exitEvent: {} }), true,
    'narrowest possible fix: only the NEVER-STARTED corpse changes behavior');
});

test('a freshly constructed adapter that has not started yet is still live (spawn in flight)', () => {
  assert.equal(isHostedAdapterLive({ started: false, ptyClosed: false, _sawPtyExit: false, _exitEvent: null }), true);
});

test('a missing adapter is not live', () => {
  assert.equal(isHostedAdapterLive(null), false);
});

test('an adopted live PTY with an absent mirror is not a live headless route', () => {
  const adoptedWithoutMirror = {
    started: true, ptyClosed: false, _sawPtyExit: false, _headlessReady: false,
  };
  assert.equal(isHostedAdapterLive(adoptedWithoutMirror), true, 'the provider PTY remains alive');
  assert.equal(isHostedHeadlessLive(adoptedWithoutMirror), false, 'the missing mirror is independently unhealthy');
  adoptedWithoutMirror._headlessReady = true;
  assert.equal(isHostedHeadlessLive(adoptedWithoutMirror), true, 'mirror reconstruction restores headless liveness');
});

test('protocol v3 migrates old or mirrorless running hosts instead of adopting them', () => {
  assert.equal(PROTOCOL_VERSION, 3, 'v3 is the runtime-identity migration boundary');
  assert.equal(isHostedSessionStateAdoptable({ phase: 'running', headlessReady: true }), true);
  assert.equal(isHostedSessionStateAdoptable({ phase: 'running', headlessReady: false }), false);
  assert.equal(isHostedSessionStateAdoptable({ phase: 'running' }), false, 'old state shape is migrated, not compatibility-routed');
  assert.equal(isHostedSessionStateAdoptable({ phase: 'exited' }), true, 'non-running rows are ignored by adoption');
});

test('the manager exposes separate PTY and headless liveness and server asks the stricter question', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const mgr = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-host-manager.js')));
  assert.match(mgr, /hasLiveHost\(sessionId\)/, 'the manager must expose a liveness-aware lookup');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const idx = server.indexOf('function _sessionHostOwnsLiveHeadless(');
  assert.ok(idx > 0, '_sessionHostOwnsLiveHeadless must remain discoverable');
  const body = server.slice(idx, idx + 400);
  assert.match(mgr, /hasLiveHeadless\(sessionId\)/, 'the manager must expose mirror-aware liveness');
  assert.match(body, /hasLiveHeadless\(/, 'the "owns LIVE headless" question must require both PTY and mirror health');
  assert.doesNotMatch(body, /sessionHostManager\.has\(/, 'has() cannot answer a liveness question — it is true for a retained corpse');
});
