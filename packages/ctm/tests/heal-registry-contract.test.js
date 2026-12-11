'use strict';

// The heal-registry contract test:
// Enumerates every known self-heal (tests/fixtures/heal-registry-manifest
// .json) and asserts every heal-ish diagnostic-name literal actually emitted by server.js or
// lib/state-sync/ is accounted for in the manifest. A NEW heal-ish identifier that shows up
// outside the manifest fails this test -- the enforcement mechanism for "no heal fires outside
// the ladder".
//
// Green-first for the manifest/scanner pairing itself (the manifest is new here); its
// own red proof is the injected-fixture subtest below, which proves the detector actually catches
// an unlisted heal-ish name WITHOUT ever editing the real server.js (proved via a fixture
// string, not by editing server.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const manifest = require('./fixtures/heal-registry-manifest.json');

// Conservative pattern set: only names containing one of these substrings
// are considered "heal-ish" -- deliberately narrow so unrelated diagnostics (health probes for
// other subsystems, generic 'reconcile' status updates, etc.) never false-positive. The `-heal`
// arm excludes `-health` (caught live: 'codex-launch-health' otherwise matches '-heal' as a
// substring of 'health').
const HEAL_ISH_PATTERN = /-heal(?!th)|-autoheal|reconcile-action|force-|-recovery/;

// Only the literal SECOND ARGUMENT of an actual diagnostic-record call counts -- not every string
// literal in the file (a source tag like 'ack-stall-heal' passed to _subscribeStateSyncClient, or
// an unrelated close(4010, 'ack-stall-heal-exhausted') reason string, are not diagnostic names).
const RECORD_CALL_PATTERN = /\b(?:recordSessionDiagnostic|recordFn|recordDiagnostic)\([^,]+,\s*'([a-zA-Z0-9_-]+)'/g;

function scanHealIshDiagnosticNames(source) {
  const found = new Set();
  let match;
  RECORD_CALL_PATTERN.lastIndex = 0;
  while ((match = RECORD_CALL_PATTERN.exec(source))) {
    const name = match[1];
    if (HEAL_ISH_PATTERN.test(name)) found.add(name);
  }
  return found;
}

function stateSyncDir() {
  return path.join(__dirname, '..', 'lib', 'state-sync');
}

function collectSources() {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const dir = stateSyncDir();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  const stateSyncSrc = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  return `${serverSrc}\n${stateSyncSrc}`;
}

function allowedNames() {
  const allowed = new Set();
  for (const heal of manifest.heals) {
    for (const name of heal.diagnosticNames || []) allowed.add(name);
  }
  for (const entry of manifest.outOfScopeDiagnosticNames || []) allowed.add(entry.name);
  return allowed;
}

test('manifest lists every surviving heal from the census inventory (17 entries)', () => {
  const ids = manifest.heals.map((h) => h.id);
  const expected = [
    'lost-ack-sweep', 'suppressed-re-probe', 'rejected-epoch-bar', 'forced-restore-hold-release',
    'ack-stall-keyframe', 'heal-unpainted', 'reactivate', 'fast-forward', 'zombie-skip-escalate',
    'zombie-unsubscribe', 'client-fence-4010', 'forced-exhaustion-fence', 'reconcile-ladder',
    'geometry-converge', 'projection-recovery', 'v2-content-recovery',
    'reconciler-rungs',
  ];
  for (const id of expected) assert.ok(ids.includes(id), `manifest must list ${id}`);
  assert.equal(ids.length, expected.length, 'manifest must not silently accumulate or drop entries');
});

test('every heal-ish diagnostic name actually emitted by server.js + lib/state-sync/ is in the manifest', () => {
  const source = collectSources();
  const foundNames = scanHealIshDiagnosticNames(source);
  const allowed = allowedNames();
  const unlisted = [...foundNames].filter((name) => !allowed.has(name));
  assert.deepEqual(unlisted, [],
    `heal-ish diagnostic name(s) not present in tests/fixtures/heal-registry-manifest.json: ${unlisted.join(', ')}`);
});

// The detector must genuinely catch a NEW unlisted heal -- proved against an in-memory
// fixture string, never by mutating the real server.js.
test('an injected fake heal-ish diagnostic name that is NOT in the manifest fails the scan', () => {
  const fixtureSource = `
    function fakeHealSite(sessionId) {
      recordSessionDiagnostic(sessionId, 'state-sync-bogus-heal', { attempt: 1 });
    }
  `;
  const found = scanHealIshDiagnosticNames(fixtureSource);
  assert.ok(found.has('state-sync-bogus-heal'), 'the scanner must detect the fake heal-ish name');
  const allowed = allowedNames();
  assert.equal(allowed.has('state-sync-bogus-heal'), false,
    'the manifest legitimately does not list a name that was never added to it');
  const unlisted = [...found].filter((name) => !allowed.has(name));
  assert.deepEqual(unlisted, ['state-sync-bogus-heal'],
    'a heal-ish name outside the manifest must surface as a contract failure, not a silent pass');
});

test('the pattern set does not false-positive on unrelated health/reconcile diagnostics', () => {
  const fixtureSource = `
    recordSessionDiagnostic(sessionId, 'codex-launch-health', {});
    recordSessionDiagnostic(sessionId, 'terminal-bell-reconcile', {});
    recordSessionDiagnostic(sessionId, 'status-waiting', {});
  `;
  const found = scanHealIshDiagnosticNames(fixtureSource);
  assert.deepEqual([...found], [], 'plain "-health"/"reconcile" (without "-action") names must not match the heal-ish pattern');
});
