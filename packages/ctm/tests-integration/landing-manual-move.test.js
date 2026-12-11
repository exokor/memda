'use strict';
// unit acceptance:
// `lib/landing/manual-move.js` — the record a MANUAL move of the landing target writes — and the
// failed-move ledger (`lib/landing/status.js`) that reports through.
//
// The guard integration cases (`tests-integration/landing-ref-guard.test.js`) drive the real hook;
// these cases drive the module itself on SCRATCH repositories under os.tmpdir(), so the record's own
// contract is pinned without a hook, and every `startCheck` is injected — no case here can start a
// real durable job or a real gate.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const manualMove = require('../lib/landing/manual-move');
const status = require('../lib/landing/status');
const { commonDir } = require('../lib/landing/git');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Manual Move Test',
  GIT_AUTHOR_EMAIL: 'manual-move-test@example.com',
  GIT_COMMITTER_NAME: 'Manual Move Test',
  GIT_COMMITTER_EMAIL: 'manual-move-test@example.com',
};

const ZERO = '0'.repeat(40);
const tmpDirs = [];
let prevGitConfigEnv = null;

before(() => {
  prevGitConfigEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitConfigEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args) {
  // bin/git-spawn-lint: the fixture git's environment is routed through sanitizedGitEnv() AT the
  // spawn site, so a leaked ambient GIT_DIR/GIT_WORK_TREE can never reach the throwaway repo.
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function runOk(cwd, args) {
  const res = runGit(cwd, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A scratch repository with `main` and one descendant commit (`side`) that is NOT moved into main:
// the `from`/`to` pair every record case needs.
function mkRepo(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  write(path.join(dir, 'f.txt'), 'base\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'main']);
  runOk(dir, ['checkout', '-q', '-b', 'side']);
  write(path.join(dir, 's.txt'), 'side\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'side']);
  const side = runOk(dir, ['rev-parse', 'side']);
  runOk(dir, ['checkout', '-q', 'main']);
  return { dir, base, side };
}

function receiptFiles(repo) {
  const dir = path.join(commonDir(repo), 'landing', 'owner-merges');
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
  } catch (error) {
    /* expected: nothing recorded in this fixture — an empty list, never an error */
    return [];
  }
}

function metricsRows(repo) {
  const dir = path.join(commonDir(repo), 'landing', 'metrics');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no metrics have ever been appended here */
    return [];
  }
  return names.filter((name) => name.endsWith('.jsonl')).flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

// `LAND_MANUAL_RECORD` is read per call (`boolFlag`), so a case may flip it — and the flip must
// outlive the ASYNC call it wraps, which is why the helper awaits `fn` before restoring.
async function withRecord(env, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// An injected starter: starts the post-merge check, and no test may start a real one.
function starter(dir, { throws } = {}) {
  const calls = [];
  const startCheck = async (receipt, opts) => {
    calls.push({ receipt, opts });
    if (throws) throw Object.assign(new Error('no service manager here'), { code: 'check_start_failed' });
    return { dir };
  };
  startCheck.calls = calls;
  return startCheck;
}

describe('recordManualMove', () => {
  test('writes the om- receipt a manual move writes, with the manual facts on it', async () => {
    const { dir, base, side } = mkRepo('mm-record-');
    const startCheck = starter('/tmp/mm-check-1');

    const result = await manualMove.recordManualMove({
      cwd: dir, from: base, to: side, target: 'main', reason: 'flush: manual move requested', now: Date.parse('2026-11-12T10:00:00.000Z'), startCheck,
    });

    assert.ok(result.receiptId.startsWith('om-'), `an om- receipt id: ${result.receiptId}`);
    assert.strictEqual(result.checkDir, '/tmp/mm-check-1');
    assert.deepStrictEqual(result.settledJobs, []);

    const [receipt] = receiptFiles(dir);
    assert.strictEqual(receiptFiles(dir).length, 1);
    assert.strictEqual(receipt.id, result.receiptId);
    assert.strictEqual(receipt.contract, 1);
    assert.strictEqual(receipt.kind, 'manual');
    assert.strictEqual(receipt.state, 'merged');
    assert.strictEqual(receipt.shape, 'manual');
    assert.strictEqual(receipt.branch, '(manual)');
    assert.strictEqual(receipt.session, null);
    assert.strictEqual(receipt.target, 'main');
    assert.strictEqual(receipt.from, base);
    assert.strictEqual(receipt.to, side);
    assert.strictEqual(receipt.quote, 'flush: manual move requested');
    assert.strictEqual(receipt.check.state, 'pending');
    assert.strictEqual(receipt.check.dir, '/tmp/mm-check-1');
    assert.deepStrictEqual(receipt.check.failedPhases, []);
    assert.strictEqual(receipt.finished_at, new Date(Date.parse('2026-11-12T10:00:00.000Z')).toISOString());
    assert.ok(receipt.host, 'the receipt names the host');
    assert.ok(receipt.pid > 0, 'and the process that recorded it');

    // The starter gets the FINISHED receipt, exactly as the owner-merge path calls it.
    assert.strictEqual(startCheck.calls.length, 1);
    assert.strictEqual(startCheck.calls[0].receipt.id, result.receiptId);
    assert.strictEqual(startCheck.calls[0].receipt.state, 'merged');
    assert.strictEqual(startCheck.calls[0].opts.cwd, dir);

    // ... and the metrics row is the owner-merge row, shape 'manual' (no new reader).
    const rows = metricsRows(dir);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].event, 'owner_merge');
    assert.strictEqual(rows[0].shape, 'manual');
    assert.strictEqual(rows[0].branch, '(manual)');
    assert.strictEqual(rows[0].session, null);
    assert.strictEqual(rows[0].receiptId, result.receiptId);
    assert.strictEqual(rows[0].from, base);
    assert.strictEqual(rows[0].to, side);
  });

  test('a move that moved nothing is not recorded (no receipt, no metrics row)', async () => {
    const { dir, base } = mkRepo('mm-nomove-');
    const identical = await manualMove.recordManualMove({ cwd: dir, from: base, to: base, target: 'main', startCheck: starter('/tmp/x') });
    assert.deepStrictEqual(identical, { receiptId: null, checkDir: null, settledJobs: [], skipped: 'no_move' });

    const deletion = await manualMove.recordManualMove({ cwd: dir, from: base, to: ZERO, target: 'main', startCheck: starter('/tmp/x') });
    assert.strictEqual(deletion.skipped, 'no_move', 'a deletion is not a move');

    assert.deepStrictEqual(receiptFiles(dir), []);
    assert.deepStrictEqual(metricsRows(dir), []);
  });

  test('a bare `update-ref` (the null old oid) resolves `from` through the reflog', async () => {
    const { dir, base, side } = mkRepo('mm-reflog-');
    // What the hand path did: main moves to `side` with no old value in the transaction.
    runOk(dir, ['update-ref', 'refs/heads/main', side]);

    const result = await manualMove.recordManualMove({ cwd: dir, from: ZERO, to: side, target: 'main', startCheck: starter('/tmp/mm-check-reflog') });
    const [receipt] = receiptFiles(dir);
    assert.strictEqual(receipt.id, result.receiptId);
    assert.strictEqual(receipt.from, base, 'the reflog names the value main held before the move');
    assert.strictEqual(receipt.to, side);
  });

  test('`to` is resolved from the target ref when the caller does not hand it over', async () => {
    const { dir, base, side } = mkRepo('mm-resolve-');
    runOk(dir, ['update-ref', 'refs/heads/main', side]);
    await manualMove.recordManualMove({ cwd: dir, from: base, to: null, target: 'refs/heads/main', startCheck: starter('/tmp/mm-check-resolve') });
    const [receipt] = receiptFiles(dir);
    assert.strictEqual(receipt.to, side, 'a full ref name is accepted and recorded as its branch');
    assert.strictEqual(receipt.target, 'main');
  });

  test('a check that cannot start is REPORTED on the receipt, and the merge verdict stands', async () => {
    const { dir, base, side } = mkRepo('mm-checkfail-');
    const result = await manualMove.recordManualMove({
      cwd: dir, from: base, to: side, target: 'main', reason: 'x', startCheck: starter(null, { throws: true }),
    });

    assert.strictEqual(result.checkDir, null);
    const [receipt] = receiptFiles(dir);
    assert.strictEqual(receipt.id, result.receiptId);
    assert.strictEqual(receipt.state, 'merged', 'a check that never started is not a failed merge');
    assert.strictEqual(receipt.check.state, 'skipped');
    assert.strictEqual(receipt.check.error.code, 'check_start_failed');
    assert.match(receipt.check.error.message, /no service manager here/);
    assert.ok(receipt.finished_at);
  });
});

describe('the CLI', () => {
  test('`record` takes its reason from LAND_MANUAL_REASON and exits 0', async () => {
    const { dir, base, side } = mkRepo('mm-cli-');
    const wanted = [];
    const code = await withRecord({ LAND_MANUAL_REASON: 'flush: manual move reason' }, () => manualMove.main(
      ['record', '--from', base, '--to', side, '--target', 'refs/heads/main'],
      { cwd: dir, startCheck: async (receipt) => { wanted.push(receipt); return { dir: '/tmp/mm-cli-check' }; } },
    ));
    assert.strictEqual(code, 0);
    assert.strictEqual(wanted.length, 1);
    assert.strictEqual(wanted[0].quote, 'flush: manual move reason');
    assert.strictEqual(receiptFiles(dir)[0].check.dir, '/tmp/mm-cli-check');
  });

  test('bad arguments exit 2 with the usage line', async () => {
    const { dir } = mkRepo('mm-usage-');
    for (const argv of [[], ['record'], ['record', '--to', 'abc', '--nope'], ['flush', '--to', 'abc']]) {
      const chunks = [];
      const writeStderr = process.stderr.write;
      process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
      let code;
      try {
        code = await manualMove.main(argv, { cwd: dir, startCheck: starter('/tmp/x') });
      } finally {
        process.stderr.write = writeStderr;
      }
      assert.strictEqual(code, 2, `argv ${JSON.stringify(argv)} must be a usage error`);
      assert.match(chunks.join(''), /usage: manual-move\.js record/, `argv ${JSON.stringify(argv)} names the usage`);
    }
    assert.deepStrictEqual(receiptFiles(dir), [], 'a usage error writes nothing');
  });

  test('LAND_MANUAL_RECORD=0 records nothing at all (today\'s behaviour)', async () => {
    const { dir, base, side } = mkRepo('mm-off-');
    const startCheck = starter('/tmp/mm-off-check');
    const code = await withRecord({ LAND_MANUAL_RECORD: '0', LAND_MANUAL_REASON: 'x' }, async () => {
      assert.strictEqual(manualMove.recordEnabled(), false, 'the flag is read per call');
      return manualMove.main(['record', '--from', base, '--to', side, '--target', 'main'], { cwd: dir, startCheck });
    });
    assert.strictEqual(code, 0, 'the flag restores the pre-change exit code (nothing happened, nothing failed)');
    assert.strictEqual(startCheck.calls.length, 0, 'no check is started either');
    assert.deepStrictEqual(receiptFiles(dir), []);
    assert.deepStrictEqual(metricsRows(dir), []);
    assert.strictEqual(manualMove.recordEnabled(), true, 'and back to ON when the fixture restores the env');
  });

  test('a record that cannot write leaves ONE row on the failed-move ledger and exits 1', async () => {
    const { dir, base, side } = mkRepo('mm-failed-');
    // The receipts path is a regular file: the record cannot create the directory (a full disk, a
    // read-only .git and a mangled path all fail this way).
    write(path.join(commonDir(dir), 'landing', 'owner-merges'), 'not a directory\n');

    const chunks = [];
    const writeStderr = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    let code;
    try {
      code = await withRecord({ LAND_MANUAL_REASON: 'flush: forced failure' }, () => manualMove.main(
        ['record', '--from', base, '--to', side, '--target', 'refs/heads/main'], { cwd: dir, startCheck: starter('/tmp/mm-failed-check') },
      ));
    } finally {
      process.stderr.write = writeStderr;
    }

    assert.strictEqual(code, 1, 'a record failure is reported, never thrown away');
    const report = chunks.join('');
    assert.match(report, /FAILED to record main/);
    assert.match(report, /the move stands and is UNRECORDED/);

    const rows = status.listFailedMoves(commonDir(dir));
    assert.strictEqual(rows.length, 1, `one row on the ledger: ${JSON.stringify(rows)}`);
    assert.strictEqual(rows[0].target, 'main');
    assert.strictEqual(rows[0].from, base);
    assert.strictEqual(rows[0].to, side);
    assert.strictEqual(rows[0].reason, 'flush: forced failure');
    assert.ok(rows[0].error.code, `the row carries a typed error: ${JSON.stringify(rows[0].error)}`);
    assert.ok(rows[0].host && rows[0].pid, 'the row is attributable');
    assert.strictEqual(rows[0].at, rows[0].at && new Date(rows[0].at).toISOString(), 'the row is timestamped');
  });
});

describe('the failed-move ledger (lib/landing/status.js)', () => {
  test('appends and reads back newest first, with a bounded limit', () => {
    const { dir } = mkRepo('mm-ledger-');
    const common = commonDir(dir);
    assert.deepStrictEqual(status.listFailedMoves(common), [], 'no ledger yet is an empty list');

    const at = (index) => new Date(Date.parse('2026-11-12T00:00:00.000Z') + index * 1000).toISOString();
    for (let index = 0; index < 3; index += 1) {
      status.appendFailedMove(common, status.failedMoveRow({ target: 'main', from: `f${index}`, to: `t${index}`, reason: `r${index}`, host: 'h', user: 'u', pid: 1, at: at(index), error: { code: 'e', message: 'm' } }));
    }
    const all = status.listFailedMoves(common);
    assert.deepStrictEqual(all.map((row) => row.reason), ['r2', 'r1', 'r0'], 'newest first');
    assert.deepStrictEqual(status.listFailedMoves(common, { limit: 2 }).map((row) => row.reason), ['r2', 'r1']);
    assert.strictEqual(status.failedMovesPath(common), path.join(common, 'landing', 'manual-moves.failed.jsonl'));
  });

  test('a torn line is skipped and an unwritable ledger reports rather than throws', () => {
    const { dir } = mkRepo('mm-ledger-torn-');
    const common = commonDir(dir);
    status.appendFailedMove(common, status.failedMoveRow({ target: 'main', from: 'a', to: 'b', reason: 'kept', error: { code: 'e' } }));
    fs.appendFileSync(status.failedMovesPath(common), '{"reason": "truncated"\n');
    status.appendFailedMove(common, status.failedMoveRow({ target: 'main', from: 'c', to: 'd', reason: 'also kept', error: { code: 'e' } }));

    const rows = status.listFailedMoves(common);
    assert.deepStrictEqual(rows.map((row) => row.reason), ['also kept', 'kept'], 'the torn line is skipped, not fatal');
    // A reader must survive a row that is not an object at all.
    fs.appendFileSync(status.failedMovesPath(common), '[1,2,3]\nnull\n');
    assert.strictEqual(status.listFailedMoves(common).length, 2);

    // An unreadable LEDGER (the path is a directory) is a report, never a throw: this runs after the
    // move, where a throw would be a crash for a record nobody can write anyway.
    const other = mkRepo('mm-ledger-unwritable-');
    fs.mkdirSync(status.failedMovesPath(commonDir(other.dir)), { recursive: true });
    assert.strictEqual(status.appendFailedMove(commonDir(other.dir), status.failedMoveRow({ target: 'main', reason: 'x' })), null);
  });

  test('failedMoveLine renders one readable line, and the row it comes from is JSON-safe', () => {
    const { dir } = mkRepo('mm-line-');
    const common = commonDir(dir);
    const row = status.failedMoveRow({
      target: 'main', from: 'a'.repeat(40), to: 'b'.repeat(40), reason: 'why', at: '2026-11-12T00:00:00.000Z', error: Object.assign(new Error('boom'), { code: 'record_failed' }),
    });
    const line = status.failedMoveLine(row);
    assert.strictEqual(line, `manual move FAILED main ${'a'.repeat(12)} -> ${'b'.repeat(12)} at 2026-11-12T00:00:00.000Z: record_failed`);
    assert.strictEqual(status.failedMoveLine(null), 'manual move: (unreadable)');
    assert.strictEqual(status.failedMoveLine({}), 'manual move FAILED main - -> - at (no time): unknown', 'an almost-empty row still renders');

    // The LEDGER is one JSON object per line (`appendFailedMove`), so a reader never parses prose.
    status.appendFailedMove(common, row);
    const written = fs.readFileSync(status.failedMovesPath(common), 'utf8');
    assert.strictEqual(written.split('\n').filter(Boolean).length, 1);
    assert.deepStrictEqual(JSON.parse(written.trim()), row);
    assert.deepStrictEqual(status.failedMoveLines(common), [line]);
  });
});

describe('the pure helpers', () => {
  test('shortTarget/targetRef normalise a ref, and isMove is the identity/deletion rule', () => {
    assert.strictEqual(manualMove.shortTarget('refs/heads/main'), 'main');
    assert.strictEqual(manualMove.shortTarget(''), 'main');
    assert.strictEqual(manualMove.targetRef('main'), 'refs/heads/main');
    assert.strictEqual(manualMove.targetRef('refs/heads/release'), 'refs/heads/release');
    assert.strictEqual(manualMove.isMove('a', 'b'), true);
    assert.strictEqual(manualMove.isMove('a', 'a'), false);
    assert.strictEqual(manualMove.isMove('a', ZERO), false, 'a deletion is not a move');
    assert.strictEqual(manualMove.isMove('a', null), false);
  });

  test('parseArgs accepts the guard\'s exact invocation and nothing else', () => {
    const parsed = manualMove.parseArgs(['record', '--from', 'a', '--to', 'b', '--target', 'refs/heads/main', '--reason', 'why']);
    assert.deepStrictEqual(parsed, { ok: true, args: { command: 'record', from: 'a', to: 'b', target: 'refs/heads/main', reason: 'why' } });
    assert.strictEqual(manualMove.parseArgs(['record', '--to', 'b']).args.target, 'main', 'the target defaults to main');
    assert.strictEqual(manualMove.parseArgs(['record']).ok, false);
    assert.strictEqual(manualMove.parseArgs([]).error, 'missing subcommand: record');
    assert.match(manualMove.parseArgs(['record', '--to', 'b', '--wat']).error, /unknown argument/);
  });
});
