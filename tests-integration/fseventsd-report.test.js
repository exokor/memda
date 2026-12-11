'use strict';

// The fseventsd churn follow-up contract. tools/fseventsd-report.js's verdicts,
// driven as the operator runs it — a real child
// process over a crafted JSONL log — so the exit codes (0 PASS / 1 FAIL / 2 INSUFFICIENT) are
// the contract under test and not just a return value.
//
// No host state is read: every log is a fixture in a private temp directory, and the real
// ~/.memda/logs/host-fseventsd.jsonl is never opened (--log always points at the fixture).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'tools', 'fseventsd-report.js');
const MB = 1024 * 1024;
const HOUR = 3600000;
const T0 = Date.parse('2021-01-01T00:00:00.000Z');
const tmpRoots = [];

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a fixture dir already removed must not fail teardown */
    }
  }
});

function writeLog(rows) {
  const dir = makeTmpDir('ctm-fsev-report-');
  const file = path.join(dir, 'host-fseventsd.jsonl');
  fs.writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  return file;
}

function runReport(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === 'number' ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function sample(hoursIn, memMB) {
  return { kind: 'sample', at: T0 + hoursIn * HOUR, pid: 29548, memBytes: memMB * MB, cmprsBytes: 100 * MB };
}

function attribution(hoursIn, brokerNewUnique, otherNewUnique) {
  return {
    kind: 'attribution',
    at: T0 + hoursIn * HOUR,
    memBytes: 2000 * MB,
    deltaBytes: 300 * MB,
    census: {
      total: 10000,
      perSecond: 333.33,
      categories: [
        { name: 'test-slot broker', count: 40, share: 0.004, newUnique: brokerNewUnique },
        { name: 'other test temp dirs', count: 9000, share: 0.9, newUnique: otherNewUnique },
      ],
      families: [
        { name: 'ctm-memda-test-slots', count: 40, newUnique: brokerNewUnique },
        { name: 'ctm-queue-engine', count: 9000, newUnique: otherNewUnique },
      ],
    },
  };
}

test('PASS (exit 0): a live sampler at >= 1 row/hour with no broker-dominant attribution', async () => {
  const log = writeLog([
    sample(0, 1500),
    sample(0.25, 1500),
    sample(0.5, 1400),
    attribution(0.5, 20, 10_000),
    { kind: 'jetsam', at: T0 + HOUR, file: 'JetsamEvent-2021-01-01-221600.ips', date: '2021-01-01 22:16:00.31 -0700', largestProcess: 'fseventsd [29548]', fseventsdBytes: 145000 * 16384 },
  ]);
  const { code, stdout } = await runReport(['--log', log]);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /fseventsd sampler report — PASS \(exit 0\)/);
  assert.match(stdout, /samples: 3 \|/);
  assert.match(stdout, /jetsam: 1 report\(s\)/);
  assert.match(stdout, /broker share 0\.2%/);
  assert.match(stdout, /category 10000 new-unique \/ 9000 events {2}other test temp dirs/);
  assert.match(stdout, /family {3}10000 new-unique/);
});

test('FAIL (exit 1): an attribution snapshot with the broker above 2% of new unique paths', async () => {
  const log = writeLog([
    sample(0, 1000),
    sample(1, 1300),
    attribution(1, 500, 10_000),
  ]);
  const { code, stdout } = await runReport(['--log', log]);
  assert.equal(code, 1, stdout);
  assert.match(stdout, /fseventsd sampler report — FAIL \(exit 1\)/);
  assert.match(stdout, /above the 2% broker share; worst 4\.76%/);
});

test('INSUFFICIENT (exit 2): fewer than one sample row per hour of the covered span', async () => {
  const log = writeLog([
    sample(0, 1000),
    sample(10, 1000),
  ]);
  const { code, stdout } = await runReport(['--log', log]);
  assert.equal(code, 2, stdout);
  assert.match(stdout, /fseventsd sampler report — INSUFFICIENT \(exit 2\)/);
  assert.match(stdout, /only 0\.2 sample row\(s\) per hour over 10 h/);
});

test('INSUFFICIENT (exit 2): no rows at all', async () => {
  const log = writeLog([]);
  const { code, stdout } = await runReport(['--log', log]);
  assert.equal(code, 2, stdout);
  assert.match(stdout, /no sample rows: the sampler has never recorded a sample/);
});

test('a missing log file is INSUFFICIENT (exit 2), not a crash', async () => {
  const missing = path.join(makeTmpDir('ctm-fsev-report-missing-'), 'never-written.jsonl');
  const { code, stderr } = await runReport(['--log', missing]);
  assert.equal(code, 2, stderr);
  assert.equal(stderr.trim(), '');
});

test('--since narrows the span, and a torn log line is reported but not fatal', async () => {
  const log = writeLog([
    sample(0, 1000),
    sample(1, 1000),
    sample(2, 1000),
    sample(3, 1000),
  ]);
  fs.appendFileSync(log, '{"kind":"sample","at":\n'); // a torn final line, as after a crash
  const { code, stdout } = await runReport(['--log', log, '--since', new Date(T0 + 2 * HOUR).toISOString()]);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /1 malformed log line\(s\) skipped/);
  assert.match(stdout, /samples: 2 \|/);
});

test('--json prints the same verdict as machine-readable JSON', async () => {
  const log = writeLog([sample(0, 1000), sample(1, 1300), attribution(1, 0, 10_000)]);
  const { code, stdout } = await runReport(['--log', log, '--json']);
  assert.equal(code, 0, stdout);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.verdict, 'PASS');
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.samples.count, 2);
  assert.equal(parsed.growth.pairs, 1);
  assert.equal(parsed.growth.maxMBPerHour, 300);
  assert.equal(parsed.attributions.length, 1);
  assert.equal(parsed.attributions[0].brokerShare, 0);
  assert.deepEqual(parsed.limit, { brokerShare: 0.02 });
  assert.ok(Array.isArray(parsed.reasons));
});

test('an unknown argument is a usage error (exit 2) with the usage line', async () => {
  const { code, stderr } = await runReport(['--nope']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: node tools\/fseventsd-report\.js/);
});
