'use strict';

// @test-inputs: ../lib/fatal-crash-report.js

// Fatal crash evidence: arming Node's
// diagnostic report for uncaught exceptions must configure the report object and never throw on boot.
//
//   A fresh dir: the report object is configured and armed:true, the dir is 0700
//   An exclude key the report object does not carry is not added
//   At the cap: armed:false reason 'cap', the report object untouched
//   A throwing filesystem: reason 'error', no throw, the report object untouched
//   A missing dir / missing report object: reason 'no_dir' / 'unsupported'
//   defaultReportDir names <data dir>/crash-reports
//
// Tier: INTEGRATION (the tier lint places the real mkdtemp fixture here). fs is injected (a fake) or
// a real temp dir under os.tmpdir(); nothing is spawned.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { armFatalCrashReport, defaultReportDir, REPORT_CAP } = require('../lib/fatal-crash-report');

// A silent logger: the module's log seam defaults to console.error and these cases exercise the
// cap/error branches, whose whole point is to report without disturbing a boot.
const silent = { log: () => {} };

let root;
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'fatal-crash-report-')); });
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function freshDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A stand-in for process.report carrying every property the module looks for. */
function fakeReport() {
  return {
    directory: '',
    excludeEnv: false,
    excludeNetwork: false,
    reportOnUncaughtException: false,
    reportOnFatalError: false,
  };
}

function reportFileNames(dir) {
  return fs.readdirSync(dir).filter((name) => /^report\..*\.json$/.test(name));
}

test('arms the report object into the dir and creates it 0700', () => {
  const dir = path.join(root, 'arm'); // deliberately not created: the module must mkdir
  const report = fakeReport();
  const result = armFatalCrashReport({ dir, report, ...silent });

  assert.deepEqual(result, { armed: true, reason: 'armed', dir, existing: 0 });
  assert.equal(report.directory, dir);
  assert.equal(report.reportOnUncaughtException, true);
  assert.equal(report.reportOnFatalError, true);
  assert.equal(report.excludeEnv, true);
  assert.equal(report.excludeNetwork, true);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test('does not add an exclude key the report object does not carry', () => {
  const dir = freshDir('no-exclude');
  const report = { directory: '', reportOnUncaughtException: false, reportOnFatalError: false };
  const result = armFatalCrashReport({ dir, report, ...silent });

  assert.equal(result.armed, true);
  assert.equal('excludeEnv' in report, false);
  assert.equal('excludeNetwork' in report, false);
  assert.equal(report.reportOnUncaughtException, true);
});

test('skips arming at the cap and leaves the report object untouched', () => {
  const dir = freshDir('cap');
  fs.writeFileSync(path.join(dir, 'report.a.json'), '{}');
  fs.writeFileSync(path.join(dir, 'report.b.json'), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a report');
  const report = fakeReport();

  const result = armFatalCrashReport({ dir, report, cap: 2, ...silent });

  assert.deepEqual(result, { armed: false, reason: 'cap', dir, existing: 2 });
  assert.deepEqual(report, fakeReport());
});

test('the default cap is REPORT_CAP counted report.*.json files', () => {
  const dir = freshDir('cap-default');
  for (let i = 0; i < REPORT_CAP; i += 1) fs.writeFileSync(path.join(dir, `report.${i}.json`), '{}');
  const report = fakeReport();

  const result = armFatalCrashReport({ dir, report, ...silent });

  assert.equal(REPORT_CAP, 20);
  assert.equal(result.armed, false);
  assert.equal(result.reason, 'cap');
  assert.equal(result.existing, REPORT_CAP);
  assert.deepEqual(report, fakeReport());
});

test('a throwing filesystem returns reason error and never throws', () => {
  const dir = freshDir('error');
  const report = fakeReport();
  const fsImpl = {
    mkdirSync() { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
  };

  let result;
  assert.doesNotThrow(() => { result = armFatalCrashReport({ dir, report, fsImpl, ...silent }); });

  assert.deepEqual(result, { armed: false, reason: 'error', dir });
  assert.deepEqual(report, fakeReport());
});

test('a readdir failure that is not ENOENT is reported as error', () => {
  const dir = freshDir('readdir-error');
  const report = fakeReport();
  const fsImpl = {
    mkdirSync() {},
    readdirSync() { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
  };

  let result;
  assert.doesNotThrow(() => { result = armFatalCrashReport({ dir, report, fsImpl, ...silent }); });

  assert.deepEqual(result, { armed: false, reason: 'error', dir });
  assert.deepEqual(report, fakeReport());
});

test('a missing dir or missing report object is refused as no_dir / unsupported', () => {
  assert.deepEqual(armFatalCrashReport({ dir: '', report: fakeReport(), ...silent }),
    { armed: false, reason: 'no_dir', dir: '' });
  assert.deepEqual(armFatalCrashReport({ dir: '/x', report: null, ...silent }),
    { armed: false, reason: 'unsupported', dir: '/x' });
});

test('defaultReportDir names <data dir>/crash-reports', () => {
  assert.equal(defaultReportDir(''), '');
  assert.equal(defaultReportDir('/x'), '/x/crash-reports');
  assert.equal(defaultReportDir('/home/u/.memda/data'), '/home/u/.memda/data/crash-reports');
});

test('a second arm on an under-cap dir counts the first report', () => {
  const dir = freshDir('count');
  const first = fakeReport();
  assert.equal(armFatalCrashReport({ dir, report: first, ...silent }).armed, true);
  fs.writeFileSync(path.join(dir, 'report.later.json'), '{}');

  const second = fakeReport();
  const result = armFatalCrashReport({ dir, report: second, ...silent });
  assert.equal(result.armed, true);
  assert.equal(result.existing, 1);
  assert.equal(reportFileNames(dir).length, 1);
});

test('arming raises Error.stackTraceLimit so an overflow report keeps the recursion frames', () => {
  const os = require('node:os');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(os.tmpdir(), 'ctm-fcr-limit-'));
  const saved = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 10;
    const fake = { directory: '', reportOnUncaughtException: false, reportOnFatalError: false };
    const out = require('../lib/fatal-crash-report').armFatalCrashReport({ dir, report: fake, log: () => {} });
    assert.equal(out.armed, true);
    assert.ok(Error.stackTraceLimit >= 64, `limit raised (got ${Error.stackTraceLimit})`);
  } finally {
    Error.stackTraceLimit = saved;
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});
