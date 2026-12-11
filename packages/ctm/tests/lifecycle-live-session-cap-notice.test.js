// @test-inputs: ../lib/live-session-cap-notice.js ../lib/session-lifecycle.js ../server/init/10.js
'use strict';

// The live-session COUNT limit is gone. One knob of it is still OUTSIDE CTM:
// CTM_MAX_LIVE_SESSIONS may sit in a launchd plist, a shell profile or an old .env on a machine that
// has been running CTM for a while. Silently ignoring a value a person deliberately set is how a
// stale limit gets re-diagnosed as a bug months later, so boot says so ONCE:
//
//   * `ignoredLiveSessionCapNotice(env)` is the pure decision (the line, or null) -- unit-tested
//     here for the set / unset / empty cases and for the 32-character truncation;
//   * `server/init/10.js` is the one boot call site, and this file pins that it is exactly one call
//     site (so the notice can never turn into a per-config-read log line).
//
// Tier: unit. Nothing binds a port, spawns a process, or touches the user's data dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ignoredLiveSessionCapNotice } = require('../lib/live-session-cap-notice');
const { lifecycleConfigFromEnv } = require('../lib/session-lifecycle');

const INIT_10 = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '10.js'), 'utf8');

test('unset or empty CTM_MAX_LIVE_SESSIONS produces no notice', () => {
  assert.equal(ignoredLiveSessionCapNotice({}), null, 'unset -> nothing to say');
  assert.equal(ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: '' }), null, 'empty -> nothing to say');
  assert.equal(ignoredLiveSessionCapNotice(null), null, 'no env object at all -> nothing to say');
  assert.equal(ignoredLiveSessionCapNotice(undefined), null);
});

test('a set CTM_MAX_LIVE_SESSIONS produces exactly one line naming the value', () => {
  const line = ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: '50' });
  assert.equal(line,
    '[lifecycle] CTM_MAX_LIVE_SESSIONS=50 is ignored: CTM has no live-session count limit (memory-pressure parking still applies)');
  assert.equal(typeof line, 'string');
  assert.equal(line.split('\n').length, 1, 'one line, not a block');
  assert.equal(ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: '0' }),
    '[lifecycle] CTM_MAX_LIVE_SESSIONS=0 is ignored: CTM has no live-session count limit (memory-pressure parking still applies)',
    'even the explicit disable is named -- it is inert either way');
  assert.equal(ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: 12 }),
    '[lifecycle] CTM_MAX_LIVE_SESSIONS=12 is ignored: CTM has no live-session count limit (memory-pressure parking still applies)',
    'a non-string value is echoed as text, never as [object Object]');
});

test('the echoed value is truncated to 32 characters', () => {
  const long = 'x'.repeat(80);
  const line = ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: long });
  assert.match(line, /CTM_MAX_LIVE_SESSIONS=x{32} is ignored:/, 'exactly 32 characters of the value');
  assert.equal(line.includes('x'.repeat(33)), false, 'and no more than 32');
  // The 32-character rule is the value's, not the line's: a 32-char value is echoed whole.
  assert.match(ignoredLiveSessionCapNotice({ CTM_MAX_LIVE_SESSIONS: 'x'.repeat(32) }), /CTM_MAX_LIVE_SESSIONS=x{32} is ignored:/);
});

test('the config object never carries the key, so no reader can resurrect the count limit', () => {
  // Same fact as tests/lifecycle-no-count-limit.test.js, asserted here from the notice's own side:
  // the flag has no config key to land in, which is why the boot line has to exist.
  assert.equal('maxLiveSessions' in lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '50' }), false);
});

test('boot calls the notice exactly once, and only warns when there is something to say', () => {
  const calls = INIT_10.match(/ignoredLiveSessionCapNotice\(/g) || [];
  assert.equal(calls.length, 1, 'exactly one boot call site');
  assert.match(INIT_10, /if \(capNotice\) console\.warn\(capNotice\);/, 'guarded: no line at all when the flag is unset');
  assert.match(INIT_10, /require\('\.\.\/\.\.\/lib\/live-session-cap-notice'\)\.ignoredLiveSessionCapNotice\(process\.env\)/,
    'the real environment is what boot reads');
});
