'use strict';

// Self-test for bin/freeze-detector-reader-lint.js and the bin/freeze-census.js
// FREEZE_EVENT_TABLE registry.
//
// The lint FAILS (exit 1) on a NEW freeze-family event name nobody reads, and PASSES
//        (exit 0) on the real tree once the only-down baseline exists. Fixture cases run the lint
//        in-process against a temp root; the tree case runs it against this checkout.
// Each of the six "written and read by nothing" detectors resolves to a registry name.
//
// The lint is imported and run in-process via its pure `runCli` (no child process: this stays a
// unit-tier test). `runCli` returns `{ code, stdout, stderr }` -- the same 0/1/2 exit code and
// streams the CLI would produce. The registry is imported read-only from bin/freeze-census.js (no
// database is opened).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCli } = require('../bin/freeze-detector-reader-lint.js');
// The fixture models this repository's layout in a temp dir. The bin directory's NAME must be the CTM
// project's OWN bin dir (`packages/ctm/bin/`, `packages/ctm/bin/` in the OSS export) -- the
// export renames only the repo-root `bin/` to `tools/`, so `binDirName()` (the repo-root resolver)
// names the wrong directory there. Deriving the name from the registry module's own resolved path
// spells no layout literal and resolves the same directory in both trees (tools/layout-literal-lint.js).
const BIN_DIR = path.basename(path.dirname(require.resolve('../bin/freeze-census.js')));

function runLint(args) {
  const { code, stdout, stderr } = runCli(args);
  return { status: code, stdout, stderr };
}

function makeRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-detector-reader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRegistry(root, rows) {
  fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR, 'freeze-census.js'),
    `'use strict';\nmodule.exports = { FREEZE_EVENT_TABLE: ${JSON.stringify(rows)} };\n`);
}

function writeFile(root, rel, source) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, source);
}

// ---------------------------------------------------------------------------------------------
// fixtures (run in-process with --root at a temp dir).

test('a registered freeze-family name passes (exit 0)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'server/probe.js', "wsOutbound.recordSessionDiagnostic(id, 'fixture-stall', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK/);
});

test('a NEW unread freeze-family name fails (exit 1) and the output names it', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'lib/probe.js', "recordDiagnostic(session, 'brand-new-freeze-block', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /brand-new-freeze-block/);
  assert.match(result.stderr, /lib\/probe\.js:1/);
});

test('a non-freeze-family name is ignored (exit 0)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'workers/probe.js', "recordDiagnostic(session, 'ordinary-event-name', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
});

test('an unparseable .js is exit 2, never a silent skip', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'server/broken.js', 'function ( { oops\n');
  const result = runLint(['--root', root]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /unparseable/);
});

test('a registry row with an empty name is exit 2', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: '', reader: 'fixture reader' }]);
  writeFile(root, 'server/probe.js', "wsOutbound.recordSessionDiagnostic(id, 'fixture-stall', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /empty name/);
});

test('a missing registry, a duplicate name and a malformed baseline all exit 2', (t) => {
  const missing = makeRoot(t);
  writeFile(missing, 'server/probe.js', "recordDiagnostic(s, 'x-stall', {});\n");
  assert.equal(runLint(['--root', missing]).status, 2, 'missing registry');

  const notArray = makeRoot(t);
  writeFile(notArray, 'bin/freeze-census.js', "module.exports = { FREEZE_EVENT_TABLE: 'nope' };\n");
  assert.equal(runLint(['--root', notArray]).status, 2, 'registry not an array');

  const empty = makeRoot(t);
  writeRegistry(empty, []);
  assert.equal(runLint(['--root', empty]).status, 2, 'empty registry');

  const emptyReader = makeRoot(t);
  writeRegistry(emptyReader, [{ name: 'fixture-stall', reader: '' }]);
  assert.equal(runLint(['--root', emptyReader]).status, 2, 'empty reader');

  const dup = makeRoot(t);
  writeRegistry(dup, [{ name: 'dupe-stall', reader: 'a' }, { name: 'dupe-stall', reader: 'b' }]);
  assert.equal(runLint(['--root', dup]).status, 2, 'duplicate name');

  const badBaseline = makeRoot(t);
  writeRegistry(badBaseline, [{ name: 'fixture-stall', reader: 'a' }]);
  writeFile(badBaseline, 'lint/freeze-detector-reader-baseline.json', '{ not json');
  assert.equal(runLint(['--root', badBaseline]).status, 2, 'malformed baseline');
});

test('a baseline row that is also in the registry is exit 2', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'server/probe.js', "wsOutbound.recordSessionDiagnostic(id, 'fixture-stall', {});\n");
  writeFile(root, 'lint/freeze-detector-reader-baseline.json', `${JSON.stringify({ version: 1, rows: [{ name: 'fixture-stall' }] })}\n`);
  const result = runLint(['--root', root]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /already in FREEZE_EVENT_TABLE/);
});

test('the baseline is only-down -- --write-baseline aborts (exit 2) on a name it would add', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'server/probe.js', "recordDiagnostic(s, 'known-old-stall', {});\n");
  writeFile(root, 'lint/freeze-detector-reader-baseline.json', `${JSON.stringify({ version: 1, rows: [{ name: 'known-old-stall' }] })}\n`);
  // A new unread name appears in the tree.
  writeFile(root, 'lib/new.js', "recordDiagnostic(s, 'brand-new-freeze-block', {});\n");
  const result = runLint(['--root', root, '--write-baseline']);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /brand-new-freeze-block/);
  // The file is untouched: the old entry survives, the new one was not added.
  const rows = JSON.parse(fs.readFileSync(path.join(root, 'lint/freeze-detector-reader-baseline.json'), 'utf8')).rows;
  assert.deepEqual(rows.map((r) => r.name), ['known-old-stall']);
});

test('a stale baseline row (name emitted nowhere) fails check mode (exit 1)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'other-stall', reader: 'fixture reader' }]);
  // No emit site for 'gone-stall' anywhere in the fixture tree.
  writeFile(root, 'lint/freeze-detector-reader-baseline.json', `${JSON.stringify({ version: 1, rows: [{ name: 'gone-stall' }] })}\n`);
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /gone-stall/);
  assert.match(result.stderr, /no longer emitted/);
});

test('recordDiagnostic inspects argument 0 AND argument 1 (a literal session id cannot hide the name)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'literal-arg0-stall', reader: 'fixture reader' }]);
  // argument 0 is a literal name that IS registered (so it is read) -- but argument 1 is inspected too,
  // so a freeze-family name there is still reported.
  writeFile(root, 'server/probe.js', "recordDiagnostic('literal-arg0-stall', 'arg1-freeze-block');\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /arg1-freeze-block/); // argument 1 was inspected despite a literal arg 0
  assert.doesNotMatch(result.stderr, /literal-arg0-stall/); // argument 0's literal name is read
});

test('a literal session id in argument 0 does not hide a new name in argument 1 (exit 1)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  // Mirrors lib/session-status-runtime.js's `d.recordDiagnostic('', 'status-process-sample-failed', ...)`:
  // the literal session id in argument 0 must not make the environment-agnostic argument-1 name invisible.
  writeFile(root, 'lib/probe.js', "d.recordDiagnostic('', 'hidden-by-empty-session-id-stall', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /hidden-by-empty-session-id-stall/);
  assert.match(result.stderr, /lib\/probe\.js:1/);
});

test('FAMILY_RE is segment-anchored -- an in-scope name matches, an install substring does not', () => {
  const { FAMILY_RE } = require('../bin/freeze-detector-reader-lint.js');
  for (const name of [
    'resume-stalled',
    'frame-fanout-drop-first',
    'resume-input-latency',
    'typing-interaction-slow',
    'state-sync-nack-blocked',
    'ws-message-rate-limited',
    'input-dropped',
    'topup-refused',
    'journal-lag-alert',
    'visible-revision-stall',
    'interaction-stall',
  ]) {
    assert.ok(FAMILY_RE.test(name), `${name} must stay in scope`);
  }
  // "install" contains "stall" but starts no segment with it: a substring hit is not a match.
  assert.equal(FAMILY_RE.test('github-launcher-install-failed'), false);
});

test('a non-freeze name whose substring looks like a keyword is ignored (exit 0)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  // `github-launcher-install-failed` ("in-stall-") is emitted by prepared.js and must NOT be flagged.
  writeFile(root, 'lib/probe.js', "recordSessionDiagnostic(id, 'github-launcher-install-failed', {});\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK/);
});

test('a conditional event name is collected per literal branch (exit 1 on the unread branch)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  // Mirrors lib/host-health-revive.js: refused ? 'host-unresponsive-refused' : 'host-unresponsive'.
  writeFile(root, 'lib/probe.js',
    "recordSessionDiagnostic(sid, refused ? 'host-unresponsive-refused' : 'host-unresponsive', details);\n");
  const result = runLint(['--root', root]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /host-unresponsive-refused/);
  assert.match(result.stderr, /lib\/probe\.js:1/);
});

test('both branches of a logical expression are collected', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'lib/probe.js', "recordDiagnostic(s, 'a-stall' || 'b-lag-alert');\n");
  const result = runLint(['--root', root, '--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /a-stall/);
  assert.match(result.stdout, /b-lag-alert/);
});

test('a genuinely dynamic name (identifier, computed template) stays out of scope (exit 0)', (t) => {
  const root = makeRoot(t);
  writeRegistry(root, [{ name: 'fixture-stall', reader: 'fixture reader' }]);
  writeFile(root, 'lib/probe.js',
    "recordDiagnostic(s, dynamicName);\n"
    + 'recordSessionDiagnostic(sid, `prefix-${x}-stall`, {});\n');
  const result = runLint(['--root', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK/);
});

test('the lint exits 0 on the real tree (baseline present)', () => {
  const result = runLint([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK/);
});

// ---------------------------------------------------------------------------------------------
// The six detectors have a registry name.

test('each unread detector is registered in FREEZE_EVENT_TABLE', () => {
  const { FREEZE_EVENT_TABLE } = require('../bin/freeze-census.js');
  const names = new Set(FREEZE_EVENT_TABLE.map((row) => row.name));
  for (const name of [
    'resume-input-latency',
    'state-sync-inflight-recovered',
    'frame-fanout-drop-first',
    'ws-message-rate-limited',
    'ws-message-rate-limited-first',
    'client-wake-first-tick',
    'resume-stalled', // the "resume-first-frame" watchdog's real event name
  ]) {
    assert.ok(names.has(name), `${name} is not in FREEZE_EVENT_TABLE`);
  }
});

test('each detector that matches FAMILY_RE is emitted in the real tree', () => {
  const { scan, FAMILY_RE } = require('../bin/freeze-detector-reader-lint.js');
  const sites = scan(path.join(__dirname, '..'));
  const emitted = new Set(sites.map((site) => site.name));
  // state-sync-inflight-recovered and client-wake-first-tick do NOT match FAMILY_RE, so this lint
  // would not notice their disappearance -- they are deliberately excluded here.
  for (const name of [
    'resume-input-latency',
    'frame-fanout-drop-first',
    'ws-message-rate-limited',
    'ws-message-rate-limited-first',
    'resume-stalled',
  ]) {
    assert.ok(FAMILY_RE.test(name), `${name} must match FAMILY_RE for this assertion to mean anything`);
    assert.ok(emitted.has(name), `${name} is registered but has no emit site in the scanned tree`);
  }
});

test('every registry row carries a non-empty reader', () => {
  const { FREEZE_EVENT_TABLE } = require('../bin/freeze-census.js');
  assert.ok(Array.isArray(FREEZE_EVENT_TABLE) && FREEZE_EVENT_TABLE.length > 0);
  for (const row of FREEZE_EVENT_TABLE) assert.ok(typeof row.reader === 'string' && row.reader.trim() !== '', JSON.stringify(row));
});
