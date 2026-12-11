'use strict';

// The
// incarnation observer. Proves the classification table, the persistence and the notice read:
//
//   Both hellos carry `incarnation` (8 hex) + `hostBootAt` (ms, whole seconds); an old peer
//          with NEITHER classifies nothing.
//   A hello whose hostBootAt moved by > 60 s writes a transition with cause `host-reboot`;
//          moved by ≤ 60 s with a NEW incarnation and NO hold writes `process-restart`; WITH a hold
//          (open, or ended within 5 s) writes NO extra row; the SAME incarnation writes nothing.
//   `recentRestart` answers `{cause, at}` for 1 h, then null.
//   `machine-incarnations.json` survives an observer restart (atomic write, read at boot).
//
// Tier: unit. No server, no port, no db: the clock, the hold and the ledger store are all injected
// through `deps`. The one throwaway file is `<tmp>/machine-incarnations.json` (a temp
// CTM_DATA_DIR, never ~/.memda and never in-tree).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HOST_BOOT_SKEW_MS } = require('../lib/process-incarnation');

const WATCH_PATH = require.resolve('../lib/machine-incarnation-watch');

let tmp = '';
let savedDataDir;
let watch = null;
let clock = 0;
let appended = [];

/** The watch reads its own lazy file; drop it so the NEXT call re-reads the CURRENT temp dir. */
function freshWatch() {
  delete require.cache[WATCH_PATH];
  // eslint-disable-next-line global-require
  watch = require('../lib/machine-incarnation-watch');
}

/** The injected deps: a mutable clock, no hold by default, and a ledger store that records rows. */
function deps(overrides = {}) {
  return {
    now: () => clock,
    holdFor: () => null,
    healthFor: () => 'reachable',
    healthTransitions: { append: (row) => appended.push(row) },
    ...overrides,
  };
}

const BOOT = Date.UTC(2026, 11, 2, 9, 9, 0); // 2026-12-02T09:09:00Z — a whole second

test.before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-incarnation-watch-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = tmp;
});

test.beforeEach(async () => {
  // Flush the PREVIOUS test's fire-and-forget persists before wiping the dir, so a straggler write
  // can never land inside the next test's assertions (it would leave a `.tmp-*` sibling or resurrect
  // a stale record — the reload assertion reads the directory). Best effort: a write fault is
  // the module's to REPORT, never this hook's to fail on.
  if (watch) { try { await watch._readyForTests(); } catch { /* expected: best-effort flush */ } }
  clock = Date.UTC(2026, 11, 2, 9, 10, 0);
  appended = [];
  for (const name of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
  freshWatch();
});

test.after(async () => {
  if (watch) { try { await watch._readyForTests(); } catch { /* expected: best-effort flush */ } }
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The classification table
// ---------------------------------------------------------------------------------------------

test('first sight records the value and classifies nothing', async () => {
  assert.equal(watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps()), null);
  assert.deepEqual(appended, [], 'no previous record -> no transition row');
  assert.equal(watch.recentRestart('hub-1', clock), null);
  // The persist is async (main-thread-safe); await the boot read + the in-flight write before
  // asserting the file. The record itself is visible synchronously through the in-memory map.
  await watch._readyForTests();
  assert.ok(fs.existsSync(path.join(tmp, 'machine-incarnations.json')), 'the record is persisted');
});

test('a boot moved by > 60 s writes ONE row, cause host-reboot', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  const result = watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT + HOST_BOOT_SKEW_MS + 1000 }, deps());
  assert.deepEqual(result, { cause: 'host-reboot', at: clock });
  assert.equal(appended.length, 1, 'exactly one row');
  assert.equal(appended[0].machineId, 'hub-1');
  assert.equal(appended[0].cause, 'host-reboot');
  assert.equal(appended[0].from, 'reachable');
  assert.equal(appended[0].to, 'reachable', 'the hello is proof of life: from === to === current health');
  assert.match(appended[0].detail, /^rebooted \(host boot \d\d:\d\dZ\)$/);
  assert.deepEqual(watch.recentRestart('hub-1', clock), { cause: 'host-reboot', at: clock });
});

test('same boot, new incarnation, no hold -> ONE row, cause process-restart', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  const result = watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT + 1000 }, deps());
  assert.deepEqual(result, { cause: 'process-restart', at: clock });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].cause, 'process-restart');
  assert.match(appended[0].detail, /^restarted \(new process bbbbbbbb\)$/);
  assert.deepEqual(watch.recentRestart('hub-1', clock), { cause: 'process-restart', at: clock });
});

test('a boot moved by exactly 60 s is the SAME boot (skew is a bound, not a bias)', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT + HOST_BOOT_SKEW_MS }, deps());
  assert.equal(appended[0].cause, 'process-restart', '<= 60 s is still the same boot');
});

test('an OPEN planned-restart hold writes NO extra row and no recent-restart event', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  const result = watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps({
    holdFor: (id) => (id === 'hub-1' ? { at: clock, source: 'frame' } : null),
  }));
  assert.equal(result, null, 'a planned restart is its own story, not a watch classification');
  assert.deepEqual(appended, [], 'no extra transition row');
  assert.equal(watch.recentRestart('hub-1', clock), null, 'and no notice suffix');
});

test('a hold that ended within the last 5 s still suppresses the row', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  // First changed-incarnation hello arrives while the hold is open: records holdAt, writes no row.
  watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps({ holdFor: () => ({ at: clock }) }));
  assert.deepEqual(appended, []);
  // 2 s later the hold has ended (the same hello ended it); the self-tracked window still suppresses.
  clock += 2000;
  assert.equal(watch.noteIncarnation('hub-1', { incarnation: 'cccccccc', hostBootAt: BOOT }, deps()), null);
  assert.deepEqual(appended, [], 'within 5 s of the hold end -> still planned');
  // Past the window, a fresh incarnation is an unannounced restart again.
  clock += 6000;
  assert.deepEqual(watch.noteIncarnation('hub-1', { incarnation: 'dddddddd', hostBootAt: BOOT }, deps()),
    { cause: 'process-restart', at: clock });
  assert.equal(appended.length, 1);
});

test('the SAME incarnation writes nothing at all', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 60_000;
  assert.equal(watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps()), null);
  assert.deepEqual(appended, []);
});

test('an OLD peer with no fields classifies nothing and clobbers no earlier record', () => {
  assert.equal(watch.noteIncarnation('old-1', {}, deps()), null);
  assert.equal(watch.noteIncarnation('old-1', { hostBootAt: BOOT }, deps()), null);
  assert.equal(watch.noteIncarnation('old-1', { incarnation: 'aaaaaaaa' }, deps()), null);
  assert.deepEqual(appended, []);
  // A real record followed by a fieldless hello keeps the real record (a later real hello still compares).
  watch.noteIncarnation('mix-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  assert.equal(watch.noteIncarnation('mix-1', {}, deps()), null);
  clock += 1000;
  assert.deepEqual(watch.noteIncarnation('mix-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps()),
    { cause: 'process-restart', at: clock });
});

// ---------------------------------------------------------------------------------------------
// Persistence across a reload
// ---------------------------------------------------------------------------------------------

test('machine-incarnations.json survives a module reload and stays atomic (no temp file left)', async () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT + HOST_BOOT_SKEW_MS + 1000 }, deps());
  const expected = { cause: 'host-reboot', at: clock };

  await watch._readyForTests(); // flush the async atomic write before the reload reads it
  freshWatch(); // as if the observer process restarted
  await watch._readyForTests(); // boot read is async; await it before asserting
  assert.deepEqual(watch.recentRestart('hub-1', clock), expected, 'read back from disk');

  // On disk the rename left exactly the one target file, no `.tmp` sibling.
  assert.deepEqual(fs.readdirSync(tmp), ['machine-incarnations.json']);
  const parsed = JSON.parse(fs.readFileSync(path.join(tmp, 'machine-incarnations.json'), 'utf8'));
  assert.equal(parsed['hub-1'].incarnation, 'bbbbbbbb');
  assert.equal(parsed['hub-1'].hostBootAt, BOOT + HOST_BOOT_SKEW_MS + 1000);
});

// ---------------------------------------------------------------------------------------------
// The recentRestart window
// ---------------------------------------------------------------------------------------------

test('recentRestart answers inside the 1 h window and null after it', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps());
  const at = clock;
  assert.deepEqual(watch.recentRestart('hub-1', at + watch.RECENT_RESTART_NOTE_MS - 1), { cause: 'process-restart', at });
  assert.equal(watch.recentRestart('hub-1', at + watch.RECENT_RESTART_NOTE_MS + 1), null, 'lapses after 1 h');
  assert.equal(watch.recentRestart('never-seen', clock), null);
  assert.equal(watch.recentRestart('', clock), null);
});

// ---------------------------------------------------------------------------------------------
// Failure paths — never throw into a hello handler, REPORT once
// ---------------------------------------------------------------------------------------------

test('a corrupt machine-incarnations.json reads as empty, is REPORTed once, and never throws', async () => {
  fs.writeFileSync(path.join(tmp, 'machine-incarnations.json'), '{not json');
  freshWatch();
  const reports = [];
  assert.doesNotThrow(() => watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps({ report: (m) => reports.push(m) })));
  await watch._readyForTests(); // the boot read is async: await it so the REPORT has landed
  assert.equal(reports.length, 1, 'reported once');
  assert.match(reports[0], /machine-incarnations\.json unreadable/);
  // A second call does not report again (the once guard is module state).
  clock += 1000;
  watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps({ report: (m) => reports.push(m) }));
  assert.equal(reports.length, 1, 'still once');
  // And the recovery path works: the bad file was replaced by a valid empty map on the next write.
  assert.deepEqual(watch.recentRestart('hub-1', clock), { cause: 'process-restart', at: clock });
});

test('a non-object JSON root is treated as an empty map', async () => {
  fs.writeFileSync(path.join(tmp, 'machine-incarnations.json'), '[1,2,3]');
  freshWatch();
  await watch._readyForTests();
  assert.equal(watch.recentRestart('hub-1', clock), null);
  assert.doesNotThrow(() => watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps()));
});

// The ledger's own REPORT sink prints one diagnostic line to stderr here; that IS the behaviour under
// test (lib/machine-health-transitions.js catches the fault and reports it rather than rethrowing).
test('a throwing ledger store never escapes the classification', () => {
  watch.noteIncarnation('hub-1', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps());
  clock += 1000;
  assert.doesNotThrow(() => watch.noteIncarnation('hub-1', { incarnation: 'bbbbbbbb', hostBootAt: BOOT }, deps({
    healthTransitions: { append: () => { throw new Error('ledger down'); } },
  })));
  // A hold-read fault degrades to "no hold" rather than throwing.
  clock += 1000;
  assert.doesNotThrow(() => watch.noteIncarnation('hub-1', { incarnation: 'cccccccc', hostBootAt: BOOT }, deps({
    holdFor: () => { throw new Error('hold store down'); },
  })));
});

// ---------------------------------------------------------------------------------------------
// The wire: both hellos carry the fields, and both hello readers are wired to the watch
// ---------------------------------------------------------------------------------------------

test('hub-bridge-hello carries incarnation (8 hex) and hostBootAt (whole seconds)', () => {
  const hubBridge = require('../lib/hub-bridge');
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-1', displayName: 'Hub One' }),
    localMembers: () => [], // no registry/db read: this test is about the two new fields only
  });
  const frame = hubBridge.controlHelloFrame();
  assert.equal(frame.type, 'hub-bridge-hello');
  assert.match(frame.incarnation, /^[0-9a-f]{8}$/);
  assert.equal(typeof frame.hostBootAt, 'number');
  assert.equal(frame.hostBootAt, Math.floor(frame.hostBootAt / 1000) * 1000);
  hubBridge._resetForTests();
});

test('the machine-link hello builder (serverHelloPayload) carries the same two fields', () => {
  // Calling serverHelloPayload needs a booted S (its manifest read reaches S.readBuildInfo), so the
  // builder is asserted at the source: the split-composed function text must name both fields.
  const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
  const text = extractFunctionSource(readLogicalSource(require('node:path').join(__dirname, '..', 'server.js')), 'serverHelloPayload', { kind: 'function' }).text;
  assert.match(text, /incarnation:\s*INCARNATION/);
  assert.match(text, /hostBootAt:\s*hostBootAt\(\)/);
});

// The two hello READERS wire this watch in at their call sites. They are pinned as SOURCE assertions
// rather than by importing the readers: lib/hub-bridge-box.js reaches db.js, and
// lib/remote-machine-link-helpers.js reaches db.js through lib/instance-identity-access.js. Importing
// either from this unit file pushed lib/native-lead-settings-argv.js over test-reach-lint's 25 % hub
// ceiling (hubFilesOver25Pct) — that file is not even a hub, it merely sat at 24.99 %. The
// classification itself is proved directly above, and the readers' end-to-end behaviour
// is proved by tests-integration/hub-bridge-ttl-grants-restart.test.js and
// tests/hub-bridge-restart-refusal.test.js, which already reach db.js (so they stay reach-neutral).
/** The composed logical source of one function in a lib/ file. */
function _functionSource(relPath, name) {
  const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
  return extractFunctionSource(readLogicalSource(path.join(__dirname, '..', relPath)), name, { kind: 'function' }).text;
}

test('the box-side hub hello (hub-bridge-box noteHello) calls the watch to classify the hub', () => {
  assert.match(_functionSource('lib/hub-bridge-box.js', 'noteHello'), /_noteHubIncarnation\(/,
    'the box hello classifies the hub\'s incarnation');
  const note = _functionSource('lib/hub-bridge-box.js', '_noteHubIncarnation');
  assert.match(note, /require\(['"]\.\/machine-incarnation-watch['"]\)\.noteIncarnation\(/, 'through the watch');
  assert.match(note, /incarnation:\s*frame\s*&&\s*frame\.incarnation/, 'the hello\'s incarnation field');
  assert.match(note, /hostBootAt:\s*frame\s*&&\s*frame\.hostBootAt/, 'the hello\'s hostBootAt field');
});

test('the dialer hello note (remote-machine-link-helpers noteHelloNote) calls the watch', () => {
  const note = _functionSource('lib/remote-machine-link-helpers.js', 'noteHelloNote');
  assert.match(note, /require\(['"]\.\/machine-incarnation-watch['"]\)\.noteIncarnation\(/, 'the dialer hello classifies the box');
  assert.match(note, /incarnation:\s*frame\.incarnation/, 'the frame\'s incarnation');
  assert.match(note, /hostBootAt:\s*frame\.hostBootAt/, 'the frame\'s hostBootAt');
});

test('a nullable machine id or a fieldless frame is a no-op, never a throw', () => {
  assert.doesNotThrow(() => watch.noteIncarnation(null, { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps()));
  assert.equal(watch.noteIncarnation('', { incarnation: 'aaaaaaaa', hostBootAt: BOOT }, deps()), null);
  assert.equal(watch.noteIncarnation('box-2', {}, deps()), null, 'a fieldless frame classifies nothing');
  assert.equal(watch.recentRestart('box-2', clock), null);
});
