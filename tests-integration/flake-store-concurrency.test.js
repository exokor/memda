'use strict';
// The flake store is one JSONL file appended to
// by every runner on the machine at once. 16 processes x 200 records must produce
// exactly 3,200 parsable lines -- no torn or interleaved record. The store path is
// a temp file passed to the children as an argument; the real ~/.cache store is
// never touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LIB = path.join(__dirname, '..', 'tools', 'flaky-ledger-lib.js');
const PROCESSES = 16;
const RECORDS = 200;

const CHILD_SOURCE = `
const lib = require(process.argv[1]);
const storePath = process.argv[2];
const proc = Number(process.argv[3]);
const records = Number(process.argv[4]);
for (let seq = 0; seq < records; seq += 1) {
  lib.appendFlakeEvents([{
    ts: new Date().toISOString(), project: 'ctm', file: 'tests/p' + proc + '.test.js', test: 't' + seq,
    run_id: 'run-' + proc, attempt: 1, kind: 'flaky', cause: 'assertion', proc, seq,
    failureText: 'x'.repeat(200 + (seq % 7) * 400),
  }], { storePath });
}
`;

function runChild(storePath, proc) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CHILD_SOURCE, LIB, storePath, String(proc), String(RECORDS)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`child ${proc} exited ${code}: ${stderr}`))));
  });
}

test('16 processes appending 200 records each leave 3,200 parsable lines, each record exactly once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flake-store-concurrency-'));
  const storePath = path.join(dir, 'nested', 'flake-events.jsonl');
  try {
    await Promise.all(Array.from({ length: PROCESSES }, (_, proc) => runChild(storePath, proc)));

    const lines = fs.readFileSync(storePath, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, PROCESSES * RECORDS);
    const seen = new Set();
    for (const line of lines) {
      const record = JSON.parse(line); // a torn or interleaved line throws here
      assert.ok(Buffer.byteLength(line) < 4096);
      seen.add(`${record.proc}:${record.seq}`);
    }
    assert.equal(seen.size, PROCESSES * RECORDS, 'every (process, seq) pair appears exactly once');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
