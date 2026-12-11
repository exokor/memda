'use strict';
// @test-inputs: ../tools/gitleaks-waiver-scan.js ../tools/privacy/scan.js ../tools/privacy/waiver.js

// tools/gitleaks-waiver-scan.js -- the ONE hash-checking scan entry for the OSS destination's secret
// scan (exported as tools/gitleaks-waiver-scan.js). It runs the pinned gitleaks with the tree's own
// `.gitleaksignore` held aside (stored ignores DISABLED: gitleaks 8.30.1 reads the scanned root's
// file whatever `--gitleaks-ignore-path` says) and passes a finding only when its path AND rule id
// AND sha256(Secret) all match one UNEXPIRED waiver in the tree's `.gitleaks-waivers.json`.
//
// Three bands, each in this ONE node --test process:
//   * pure functions (parseArgs / loadWaivers / adaptReport / findWaiver / versionOf): synthetic values;
//   * the module against a FAKE pinned gitleaks in a temp cache (deterministic reports, and a log that
//     proves the ignore file was held aside), driving run(argv, io) in-process;
//   * one case against the REAL pinned 8.30.1 (skips LOUDLY when the user cache has no 8.30.1).
// Every value here is synthetic and obviously fake; the guard at the end proves none is ever printed.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SCAN = require('../tools/gitleaks-waiver-scan');
const { resolveGitleaks, gitleaksBinaryPath, GITLEAKS_VERSION } = require('../tools/privacy/scan');

// Fixture paths are deliberately NOT a layout spelling (neither this tree's nor the export's): the
// waiver scan is path-agnostic, so a synthetic tree keeps this test valid in both layouts.
const VENDOR = 'fixture/vendor/js/addon-search-0.16.0.js';
const OTHER = 'fixture/vendor/js/other.js';
// A generated high-entropy fixture (never a literal in source, so the repo secret scan stays clean): 32 base64url chars.
const synthKey = (seed) => crypto.createHash('sha256').update(`gitleaks-waiver-scan fixture ${seed}`).digest('base64url').slice(0, 32);
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
// Synthetic, generated per run: never a real credential.
const SECRET_A = `fixturevalue${crypto.randomBytes(12).toString('hex')}`;
const SECRET_B = `fixturevalue${crypto.randomBytes(12).toString('hex')}`;

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A scanner tree: the config, and (optionally) a `.gitleaksignore` and the waiver file. */
function tree(t, { config = 'title = "fixture"\n\n[extend]\nuseDefault = true\n', ignore = null } = {}) {
  const dir = tempDir(t, 'glv-scan-');
  if (config !== null) fs.writeFileSync(path.join(dir, '.gitleaks.toml'), config);
  if (ignore !== null) fs.writeFileSync(path.join(dir, '.gitleaksignore'), ignore);
  return dir;
}

const waiverDoc = (rows) => `${JSON.stringify({ contract: SCAN.CONTRACT, waivers: rows }, null, 2)}\n`;
const row = (p, hash, rule = 'generic-api-key', expires = '2099-12-31', owner = 'fixture') => ({ path: p, rule, valueSha256: hash, owner, expires });
const realRow = (p, value, expires, owner) => row(p, sha256(value), 'generic-api-key', expires, owner);
const finding = (File, Secret, StartLine, RuleID = 'generic-api-key') => ({ File, Secret, Match: `key = ${Secret}`, StartLine, RuleID });

/**
 * A fake pinned gitleaks in a fresh XDG_CACHE_HOME: `version` answers 8.30.1; otherwise it prints the
 * report and appends a marker to `log` iff the scanned tree's `.gitleaksignore` is visible -- which is
 * how a test proves the scanner held it aside. `version` is overridable to fake a mis-versioned cache.
 */
function fakeGitleaks(t, findings, { version = GITLEAKS_VERSION } = {}) {
  const cache = tempDir(t, 'glv-cache-');
  // The cache path is DERIVED (never spelled): the same resolver the scanner falls back to.
  const file = gitleaksBinaryPath({ env: { XDG_CACHE_HOME: cache } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const report = path.join(cache, 'report.json');
  const log = path.join(cache, 'argv.log');
  fs.writeFileSync(report, JSON.stringify(findings));
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `if [ "$1" = "version" ]; then echo ${version}; exit 0; fi`,
    `printf '%s\\n' "$@" > '${log}'`,
    `if [ -f .gitleaksignore ]; then echo ignore-visible >> '${log}'; fi`,
    `cat '${report}'`,
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return { env: { ...process.env, XDG_CACHE_HOME: cache }, file, log, cache };
}

/** Collect the scanner's two streams; `run` never touches the real stdout/stderr under test. */
function sink() {
  const chunks = [];
  return { chunks, write: (s) => { chunks.push(String(s)); return true; }, text: () => chunks.join('') };
}

/** run(argv) in-process against `env`, returning `{ code, out, err }`. */
function runScanner(argv, env) {
  const out = sink();
  const err = sink();
  const code = SCAN.run(argv, { out, err, env });
  return { code, out: out.text(), err: err.text() };
}

// ------------------------------------------------------------------------------------------------
// pure functions
// ------------------------------------------------------------------------------------------------

test('parseArgs: defaults anchor on --source; every flag parses; an unknown flag or bad --now is a usage error', () => {
  const base = SCAN.parseArgs([]);
  assert.equal(base.gitleaks, undefined);
  assert.equal(base.now, undefined);
  assert.ok(path.isAbsolute(base.source) && path.isAbsolute(base.config) && path.isAbsolute(base.waivers));
  assert.equal(base.source, process.cwd());
  assert.equal(path.basename(base.config), SCAN.CONFIG_FILE);
  assert.equal(path.basename(base.waivers), SCAN.WAIVER_FILE);

  const opts = SCAN.parseArgs(['--source', '/tree', '--config', '/tree/c.toml', '--waivers', '/tree/w.json', '--gitleaks', '/bin/gl', '--now', '2026-11-23', '--redact']);
  assert.deepEqual(opts, { source: '/tree', config: '/tree/c.toml', waivers: '/tree/w.json', gitleaks: '/bin/gl', now: '2026-11-23' });

  assert.throws(() => SCAN.parseArgs(['--nope', 'x']), /unknown argument "--nope"/);
  assert.throws(() => SCAN.parseArgs(['--now', '2026-13-01']), /--now must be a YYYY-MM-DD date/);
});

test('versionOf: a binary that prints a version reports it; a missing or unreadable binary reports null', (t) => {
  const dir = tempDir(t, 'glv-version-');
  const good = path.join(dir, 'gl');
  fs.writeFileSync(good, '#!/bin/sh\necho gitleaks version 8.30.1\n');
  fs.chmodSync(good, 0o755);
  assert.equal(SCAN.versionOf(good), GITLEAKS_VERSION);
  assert.equal(SCAN.versionOf(path.join(dir, 'nope')), null);
  const bad = path.join(dir, 'bad');
  fs.writeFileSync(bad, '#!/bin/sh\nexit 3\n');
  fs.chmodSync(bad, 0o755);
  assert.equal(SCAN.versionOf(bad), null);
});

test('adaptReport: hashes Secret and keeps no value; findWaiver needs path AND rule AND digest', () => {
  assert.deepEqual(SCAN.adaptReport(finding('a/b.js', SECRET_A, 7, 'rule-x')),
    { file: 'a/b.js', rule: 'rule-x', line: 7, valueSha256: sha256(SECRET_A) });
  // a report path carrying this platform's separator is reported POSIX
  assert.equal(SCAN.adaptReport({ File: `a${path.sep}b.js`, Secret: SECRET_A, StartLine: 1, RuleID: 'r' }).file, 'a/b.js');
  const entries = [row('a/b.js', sha256(SECRET_A))];
  assert.ok(SCAN.findWaiver(entries, { file: 'a/b.js', rule: 'generic-api-key', valueSha256: sha256(SECRET_A) }));
  // every one of the three axes is required
  assert.equal(SCAN.findWaiver(entries, { file: 'a/other.js', rule: 'generic-api-key', valueSha256: sha256(SECRET_A) }), null);
  assert.equal(SCAN.findWaiver(entries, { file: 'a/b.js', rule: 'other-rule', valueSha256: sha256(SECRET_A) }), null);
  assert.equal(SCAN.findWaiver(entries, { file: 'a/b.js', rule: 'generic-api-key', valueSha256: sha256(SECRET_B) }), null);
});

test('loadWaivers: an absent file is ZERO waivers; a valid file loads; every malformed shape fails closed', (t) => {
  const dir = tempDir(t, 'glv-waivers-');
  const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
  const today = '2026-11-23';

  const absent = SCAN.loadWaivers(path.join(dir, 'no.json'), today);
  assert.deepEqual(absent, { entries: [], error: null, present: false });

  const ok = SCAN.loadWaivers(file('ok.json', waiverDoc([row('a/b.js', sha256(SECRET_A))])), today);
  assert.equal(ok.error, null);
  assert.equal(ok.present, true);
  assert.deepEqual(ok.entries, [{ path: 'a/b.js', rule: 'generic-api-key', valueSha256: sha256(SECRET_A), owner: 'fixture', expires: '2099-12-31' }]);
  // a bare array is accepted too
  assert.equal(SCAN.loadWaivers(file('arr.json', JSON.stringify([row('a/b.js', sha256(SECRET_A))])), today).entries.length, 1);

  const cases = [
    ['not-json.json', '{ nope', /is not valid JSON/],
    ['no-array.json', '{}', /carries no "waivers" array/],
    ['scalar.json', '"x"', /carries no "waivers" array/],
    ['nonobject.json', waiverDoc(['x']), /waiver 0 in .* is not an object/],
    ['missing.json', waiverDoc([{ path: 'a/b.js', rule: 'r', valueSha256: sha256(SECRET_A), expires: '2099-12-31' }]), /needs a non-empty owner/],
    ['empty.json', waiverDoc([row('', sha256(SECRET_A))]), /needs a non-empty path/],
    ['badhash.json', waiverDoc([row('a/b.js', 'not-a-hash')]), /valueSha256 is not 64 lowercase hex/],
    ['baddate.json', waiverDoc([row('a/b.js', sha256(SECRET_A), 'generic-api-key', '2027-02-30')]), /expires=2027-02-30 is not a YYYY-MM-DD date/],
    ['expired.json', waiverDoc([row('a/b.js', sha256(SECRET_A), 'generic-api-key', '2026-11-22')]), /expired before 2026-11-23/],
  ];
  for (const [name, text, re] of cases) {
    const result = SCAN.loadWaivers(file(name, text), today);
    assert.equal(result.entries.length, 0, `${name} loads no entries`);
    assert.match(result.error, re, name);
    // no error message ever quotes a value hash or a secret
    assert.ok(!result.error.includes(sha256(SECRET_A)), `${name} message holds no digest`);
  }
  // the boundary: a waiver expiring TODAY is still valid
  assert.equal(SCAN.loadWaivers(file('today.json', waiverDoc([row('a/b.js', sha256(SECRET_A), 'generic-api-key', today)])), today).error, null);
});

// ------------------------------------------------------------------------------------------------
// the module against a fake pinned gitleaks
// ------------------------------------------------------------------------------------------------

test('run: a clean tree (no findings) passes, and a waived finding passes', (t) => {
  const clean = tree(t);
  fs.writeFileSync(path.join(clean, SCAN.WAIVER_FILE), waiverDoc([row(VENDOR, sha256(SECRET_A))]));
  const fakeClean = fakeGitleaks(t, []);
  const okClean = runScanner(['--source', clean, '--gitleaks', fakeClean.file], fakeClean.env);
  assert.equal(okClean.code, 0, okClean.err);
  assert.match(okClean.out, /0 finding\(s\), 0 waived, 0 unwaived/);

  const dir = tree(t);
  fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), waiverDoc([row(VENDOR, sha256(SECRET_A)), row(OTHER, sha256(SECRET_B))]));
  const fake = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 1), finding(OTHER, SECRET_B, 9)]);
  const ok = runScanner(['--source', dir, '--gitleaks', fake.file], fake.env);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /2 finding\(s\), 2 waived, 0 unwaived/);
  assert.equal(ok.err, '');
});

test('run: an unwaived finding fails closed; the reviewed value at another path fails; two on one line are judged separately', (t) => {
  const dir = tree(t);
  fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), waiverDoc([row(VENDOR, sha256(SECRET_A))]));

  // (b) same rule, same line, DIFFERENT value -> detected
  const b = fakeGitleaks(t, [finding(VENDOR, SECRET_B, 1)]);
  const rb = runScanner(['--source', dir, '--gitleaks', b.file], b.env);
  assert.equal(rb.code, 1);
  assert.match(rb.err, new RegExp(`UNWAIVED ${VENDOR.replace(/[.]/g, '\\.')}:generic-api-key:1`));

  // (c) the reviewed value AND a different value on the SAME line -> only the reviewed one is waived
  const c = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 3), finding(VENDOR, SECRET_B, 3)]);
  const rc = runScanner(['--source', dir, '--gitleaks', c.file], c.env);
  assert.equal(rc.code, 1);
  assert.match(rc.out, /2 finding\(s\), 1 waived, 1 unwaived/);

  // (d) the reviewed value at ANOTHER path -> the waiver names one path only
  const d = fakeGitleaks(t, [finding('fixture/vendor/js/copied.js', SECRET_A, 1)]);
  const rd = runScanner(['--source', dir, '--gitleaks', d.file], d.env);
  assert.equal(rd.code, 1);
  assert.match(rd.err, /UNWAIVED fixture\/vendor\/js\/copied\.js:generic-api-key:1/);

  // (e1) revoked (row removed) -> unwaived
  const r = tree(t);
  fs.writeFileSync(path.join(r, SCAN.WAIVER_FILE), waiverDoc([]));
  const e1 = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 1)]);
  const re1 = runScanner(['--source', r, '--gitleaks', e1.file], e1.env);
  assert.equal(re1.code, 1);
  assert.match(re1.err, /UNWAIVED /);

  // (e3) the waiver file is absent -> zero waivers, still fails closed
  const noFile = tree(t);
  const e3 = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 1)]);
  const re3 = runScanner(['--source', noFile, '--gitleaks', e3.file], e3.env);
  assert.equal(re3.code, 1);
  assert.match(re3.out, /\(no waiver file\)/);
});

test('run: expired, malformed and missing-field waivers fail closed even with NO finding (the file itself is the verdict)', (t) => {
  const dir = tree(t);
  const fake = fakeGitleaks(t, []);
  const cases = [
    [waiverDoc([row(VENDOR, sha256(SECRET_A), 'generic-api-key', '2026-11-22')]), /expired before 2026-11-23/],
    [waiverDoc([row(VENDOR, 'not-a-hash')]), /valueSha256 is not 64 lowercase hex/],
    [waiverDoc([{ path: VENDOR, rule: 'r', valueSha256: sha256(SECRET_A), expires: '2099-12-31' }]), /needs a non-empty owner/],
    ['{ nope', /is not valid JSON/],
  ];
  for (const [text, re] of cases) {
    fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), text);
    const result = runScanner(['--source', dir, '--gitleaks', fake.file, '--now', '2026-11-23'], fake.env);
    assert.equal(result.code, 1, `exit 1 for ${text}`);
    assert.match(result.err, re);
  }
});

test('run: a stale .gitleaksignore line cannot suppress a finding (stored ignores are disabled)', (t) => {
  const dir = tree(t, { ignore: `${VENDOR}:generic-api-key:1\n` });
  fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), waiverDoc([])); // revoked: the finding must not be hidden
  const fake = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 1)]);
  const r = runScanner(['--source', dir, '--gitleaks', fake.file], fake.env);
  assert.equal(r.code, 1);
  assert.match(r.err, /UNWAIVED /);
  // the fake logged the ignore file as ABSENT: the scanner held it aside for the pass
  const log = fs.readFileSync(fake.log, 'utf8');
  assert.ok(!log.includes('ignore-visible'), 'the ignore file was held aside');
  assert.ok(log.includes('--gitleaks-ignore-path'), 'and -i pointed at an empty dir');
  // and the held file was put back afterwards
  assert.equal(fs.readFileSync(path.join(dir, SCAN.IGNORE_FILE), 'utf8'), `${VENDOR}:generic-api-key:1\n`);
});

test('run: an unusable pinned gitleaks is UNMEASURED (exit 2), never a silent pass', (t) => {
  const dir = tree(t);
  const missing = tempDir(t, 'glv-empty-cache-');
  const r = runScanner(['--source', dir, '--gitleaks', path.join(missing, 'gitleaks')], { XDG_CACHE_HOME: missing });
  assert.equal(r.code, 2);
  assert.match(r.err, /unmeasured -- the pinned gitleaks 8\.30\.1 is not usable/);

  // a binary reporting the wrong version is unmeasured too
  const wrong = fakeGitleaks(t, [], { version: '8.29.0' });
  const rw = runScanner(['--source', dir, '--gitleaks', wrong.file], wrong.env);
  assert.equal(rw.code, 2);
  assert.match(rw.err, /reports 8\.29\.0, not 8\.30\.1/);

  // a --source that is not a directory is unmeasured
  const rsrc = runScanner(['--source', path.join(dir, 'nope'), '--gitleaks', wrong.file], wrong.env);
  assert.equal(rsrc.code, 2);
});

test('run: a non-zero gitleaks exit or an unparseable report is unmeasured; nothing echoes the report', (t) => {
  const dir = tree(t);
  const cache = tempDir(t, 'glv-broken-');
  const gl = path.join(cache, 'gitleaks');
  fs.writeFileSync(gl, '#!/bin/sh\nif [ "$1" = "version" ]; then echo 8.30.1; exit 0; fi\necho "boom" >&2\nexit 2\n');
  fs.chmodSync(gl, 0o755);
  const r = runScanner(['--source', dir, '--gitleaks', gl], { ...process.env, XDG_CACHE_HOME: cache });
  assert.equal(r.code, 2);
  assert.match(r.err, /unmeasured -- gitleaks did not complete/);
  assert.ok(!r.err.includes('boom'), 'the scanner never echoes the child output');
});

test('privacy: no synthetic secret value reaches stdout or stderr', (t) => {
  const dir = tree(t);
  fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), waiverDoc([row(VENDOR, sha256(SECRET_A))]));
  const fake = fakeGitleaks(t, [finding(VENDOR, SECRET_A, 1), finding(OTHER, SECRET_B, 2)]);
  const r = runScanner(['--source', dir, '--gitleaks', fake.file], fake.env);
  assert.equal(r.code, 1);
  for (const text of [r.out, r.err]) {
    for (const secret of [SECRET_A, SECRET_B]) assert.ok(!text.includes(secret), 'a secret value leaked');
    assert.ok(!text.includes(sha256(SECRET_A)), 'a value digest leaked');
  }
});

// ------------------------------------------------------------------------------------------------
// the REAL pinned gitleaks (skips loudly without it)
// ------------------------------------------------------------------------------------------------

test('real 8.30.1: a reviewed value is waived; a different value on the same line is not', (t) => {
  const resolved = resolveGitleaks();
  if (resolved.version !== GITLEAKS_VERSION) {
    t.skip(`the user-level cache has no gitleaks ${GITLEAKS_VERSION}: ${resolved.reason}`);
    return;
  }
  const dir = tree(t);
  // A synthetic value that trips the default `generic-api-key` rule (keyword + high-entropy run).
  const value = synthKey('reviewed');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'a.js'), `const apiKey = "${value}";\n`);
  fs.writeFileSync(path.join(dir, SCAN.WAIVER_FILE), waiverDoc([realRow('sub/a.js', value)]));

  const waived = runScanner(['--source', dir], { ...process.env, XDG_CACHE_HOME: undefined });
  assert.equal(waived.code, 0, `${waived.out}${waived.err}`);
  assert.match(waived.out, /1 finding\(s\), 1 waived, 0 unwaived/);

  // a DIFFERENT high-entropy value in a file the waiver does not name is NOT waived
  fs.writeFileSync(path.join(dir, 'sub', 'b.js'), `const apiKey = "${synthKey('other')}";\n`);
  const unwaived = runScanner(['--source', dir], { ...process.env, XDG_CACHE_HOME: undefined });
  assert.equal(unwaived.code, 1, `${unwaived.out}${unwaived.err}`);
  assert.match(unwaived.err, /UNWAIVED sub\/b\.js:generic-api-key:1/);
  // the reviewed finding is still waived; only the new one is reported
  assert.match(unwaived.out, /1 waived, 1 unwaived/);
});
