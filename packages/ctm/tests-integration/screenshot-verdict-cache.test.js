const assert = require('node:assert/strict');
const test = require('node:test');

const {
  _cachedScreenAccessGranted,
  _rememberScreenAccessGranted,
  _resetScreenAccessVerdictCache,
} = require('../api-prompts');

const TTL = 60 * 1000;
const ctx = { responsiblePath: '/opt/homebrew/Cellar/node/26.4.0/bin/node' };

test('screen-access verdict cache: warm within TTL, cold after, keyed by identity, resettable', () => {
  _resetScreenAccessVerdictCache();

  // Cold to start — every capture would re-run the preflight helper.
  assert.equal(_cachedScreenAccessGranted(ctx, 0), false);

  // After a confirmed grant at t=0, subsequent captures inside the TTL skip the spawn.
  _rememberScreenAccessGranted(ctx, 0);
  assert.equal(_cachedScreenAccessGranted(ctx, 0), true);
  assert.equal(_cachedScreenAccessGranted(ctx, TTL), true);        // boundary is inclusive
  assert.equal(_cachedScreenAccessGranted(ctx, TTL + 1), false);   // expired → re-probe

  // A different responsible identity (e.g. node moved) is a cache miss — must re-probe, never
  // inherit another binary's grant.
  _rememberScreenAccessGranted(ctx, 0);
  assert.equal(_cachedScreenAccessGranted({ responsiblePath: '/usr/local/bin/node' }, 10), false);

  // Reset (called on any capture-time permission failure) forces a fresh probe.
  _rememberScreenAccessGranted(ctx, 0);
  _resetScreenAccessVerdictCache();
  assert.equal(_cachedScreenAccessGranted(ctx, 10), false);
});

test('handleScreenshot wires the verdict cache into the preflight and clears it on permission failure', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  // Warm path short-circuits the helper spawn; granted results are remembered.
  assert.match(src, /_cachedScreenAccessGranted\(captureContext\)/);
  assert.match(src, /access\.verdict === 'granted'\) _rememberScreenAccessGranted\(captureContext\)/);
  // A real capture-time permission error must invalidate the cached grant.
  assert.match(src, /_resetScreenAccessVerdictCache\(\); \/\/ a stale 'granted'/);
});
