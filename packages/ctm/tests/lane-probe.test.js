'use strict';

// @test-inputs: ../lib/api/lane-probe.js ../lib/lane-probe/sandbox.js ../lib/lane-probe/packet-backend.js ../lib/lane-probe/door.js ../lib/lane-probe/flags.js ../lib/data-dir.js ../lib/tier-constants.js ../lib/storage/probe-receipt-store.js ../lib/migrations/v91-probe-receipts.js ../lib/db-schema-source-files.js ../lib/db-domain-tables.js ../lib/session-create/worker-launch-sandbox.js ../../../tools/lib-repo-layout.js ../../../tools/lib-test-env.js ../../../tools/with-test-slots.js ../../../tools/bounded.js

// The lane-probe
// module's two primitives — the probe SANDBOX argv builder and the probe RECEIPT store — in one
// unit file (the two files were merged so the lane-probe module owns exactly
// one unit test file).
//
// The DOCKER PACKET BACKEND lives here too — packet-backend.js
// plus the door's one-line switch in `productionContext`/`runProbe`. `tests/` is at its file-count
// ceiling, so this section extends this file rather than adding one.
//
// Tier: unit. No port, no child process, no process.env write. The argv pin is load-bearing: an
// edit that adds a writable bind, moves the /tmp bind after the worktree bind, drops --unshare-net,
// drops --clearenv, or lets the sandboxed child inherit one environment variable more than
// PATH/HOME/TMPDIR/LANG must turn this file red. The LIVE bwrap case (run a probe, refuse an
// escape, leak no caller env) spawns the real chain and therefore lives in the integration file
// tests-integration/sandbox-cli-env.test.js.
//
// Running the v91 ensure twice leaves `sqlite_master` byte-identical (idempotent boot), plus
// the insert/lookup round-trip, the output_tail last-4096-bytes rule, the CHECK refusals and
// lookupReceipts ignoring malformed ids.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
// A loader anchored at a file in the synthetic payload below, so the module under test is
// loaded the way Node would load it from that tree (its own relative loads resolve there).
const { createRequire } = require('node:module');
const Database = require('better-sqlite3');

const {
  probeArgv,
  PROBE_INTERPRETERS,
  PROBE_SCRIPT_MAX,
  PROBE_EXTRA_FILE_MAX,
  PROBE_DEADLINE_MS,
  PROBE_ADMISSION_MS,
} = require('../lib/lane-probe/sandbox');
const {
  insertReceipt,
  lookupReceipts,
  RECEIPT_ID_RE,
  OUTPUT_TAIL_MAX,
} = require('../lib/storage/probe-receipt-store');
// The docker packet backend, and the door that switches to it.
const {
  readPacketRegistry,
  packetFor,
  revIdFor,
  buildEntryScript,
} = require('../lib/lane-probe/packet-backend');
const door = require('../lib/lane-probe/door');
// The API door's git-runner seam (`relatedGitRunner`/`relatedCwd`), pinned in the module's
// unit host (see the runner section at the foot of this file).
const api = require('../lib/api/lane-probe');
const { ensureProbeReceiptsSchema } = require('../lib/migrations/v91-probe-receipts');
const { REVIEW_SHELL_HELPER_BWRAP_ARGS } = require('../lib/session-create/worker-launch-sandbox');
const { TIER_FILE_TIMEOUT_MS } = require('../../../tools/lib-test-env');
// The layout table, so the payload fixture below is composed the way the real tree is (the OSS
// export renames the project directory; nothing here may depend on this repository's spelling).
const { projectDirs } = require('../../../tools/lib-repo-layout');
// The repo-root script-directory NAME, never a literal `bin`: the oss export moves it to `tools/`.
const { binDirName } = require('@memda/shared/repo-root');

const ROOTS = [];
const OPEN_DBS = [];
test.after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
  for (const db of OPEN_DBS) db.close();
});

/** A private scratch root under the harness tmp dir (never an in-tree write). */
function scratchRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-${label}-`));
  ROOTS.push(root);
  return root;
}

/** A directory that looks like a materialised probe worktree. */
function fakeWorktree(label) {
  const dir = path.join(scratchRoot(label), 'worktree');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The indices at which `flag` appears in `argv`. */
function indicesOf(argv, flag) {
  const found = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === flag) found.push(i);
  return found;
}

// ===================================================================================================
// The argv pin
// ===================================================================================================

test('the argv is exactly the pinned chain, with /tmp bound BEFORE the worktree', async () => {
  const worktreeDir = fakeWorktree('sandbox-pin');
  const { argv, cleanup } = await probeArgv({
    worktreeDir,
    interpreter: 'node',
    script: 'console.log(1);\n',
    privateTmpRoot: scratchRoot('sandbox-pin-tmp'),
  });
  try {
    // The outer chain, element by element: argv[0] is what the door execs directly (no shell), so it
    // must be the pinned node — neither wrapper script is executable (mode 100644), and a bare
    // `…/bin/with-test-slots.js` here dies EACCES before bwrap is ever reached (measured).
    assert.equal(argv[0], process.execPath, 'argv[0] is the pinned node the door execs (the slot broker is not executable)');
    assert.match(argv[1], /tools\/with-test-slots\.js$/, 'argv[1] is the slot broker');
    // The probe's OWN admission budget rides the wrapper's --admission-ms, immediately after
    // --max 1 and before the command separator. Its exact value and position are load-bearing: the
    // probe must reach the broker admission expiry inside its own deadline (asserted below), and the
    // door maps that expiry's ADMISSION_EXIT_CODE (3) to `slot_busy` with no receipt.
    assert.deepEqual(argv.slice(2, 6), ['--max', '1', '--admission-ms', '20000'], 'one host slot and the 20 s probe admission budget, then the command');
    assert.equal(argv[6], '--', 'the command separator follows the wrapper flags');
    assert.equal(PROBE_ADMISSION_MS, 20_000, 'the probe admission budget is 20 s');
    assert.ok(PROBE_ADMISSION_MS < PROBE_DEADLINE_MS, 'the admission budget is strictly shorter than the probe deadline, so a saturated host expires as slot_busy, never as a deadline kill');
    assert.equal(argv[7], process.execPath, 'the deadline wrapper is run by the pinned node (bounded.js is not executable)');
    assert.match(argv[8], /tools\/bounded\.js$/, 'the deadline wrapper runs the sandbox');
    assert.deepEqual(argv.slice(9, 12), ['--deadline-ms', String(PROBE_DEADLINE_MS), '--']);
    assert.equal(PROBE_DEADLINE_MS, TIER_FILE_TIMEOUT_MS.unit, 'the deadline is the imported unit tier budget');
    assert.match(argv[12], /bwrap$/, 'the sandbox executable is bwrap (the host-fix launcher when installed)');

    // bwrap's own options are REVIEW_SHELL_HELPER_BWRAP_ARGS without its trailing '--' (the probe
    // supplies its own inner command separator).
    const helper = [...REVIEW_SHELL_HELPER_BWRAP_ARGS];
    assert.equal(helper[helper.length - 1], '--', 'the imported helper argv still ends with --');
    const helperBody = helper.slice(0, -1);
    assert.deepEqual(argv.slice(13, 13 + helperBody.length), helperBody);

    // The two writable binds, in the load-bearing order: /tmp first, then the worktree.
    const binds = indicesOf(argv, '--bind');
    assert.equal(binds.length, 2, 'exactly two writable binds');
    const privateTmp = argv[binds[0] + 1];
    assert.equal(argv[binds[0] + 2], '/tmp', 'the first bind targets /tmp');
    assert.equal(argv[binds[1] + 1], worktreeDir, 'the second bind targets the worktree');
    assert.equal(argv[binds[1] + 2], worktreeDir, 'the worktree bind is 1:1');
    assert.ok(binds[0] < binds[1], '/tmp is bound BEFORE the worktree (a later /tmp bind shadows a worktree under /tmp)');
    assert.ok(path.isAbsolute(privateTmp) && fs.existsSync(privateTmp), 'the private tmp is a real absolute dir');
    assert.ok(!privateTmp.startsWith(worktreeDir + path.sep), 'the private tmp is not inside the worktree');

    // No other writable mount of any spelling.
    for (const flag of ['--bind-try', '--dev-bind', '--dev-bind-try', '--ro-bind-try']) {
      assert.deepEqual(indicesOf(argv, flag), [], `${flag} must not appear`);
    }

    // The environment and cwd inside the sandbox: `--clearenv` and then EXACTLY the four fixed
    // variables (the security boundary — see the module header).
    assert.deepEqual(argv.slice(argv.indexOf('--chdir')), [
      '--chdir', worktreeDir,
      '--clearenv',
      '--setenv', 'PATH', `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      '--setenv', 'HOME', '/tmp',
      '--setenv', 'TMPDIR', '/tmp',
      '--setenv', 'LANG', 'C.UTF-8',
      '--', ...PROBE_INTERPRETERS.node, '/tmp/probe.js',
    ]);

    // The network is unshared and pid/user/caps are dropped -- all from the imported helper argv.
    assert.ok(argv.includes('--unshare-net'), '--unshare-net is present');
    assert.ok(argv.includes('--unshare-pid') && argv.includes('--unshare-user'), 'pid/user namespaces unshared');
    assert.deepEqual(argv.slice(argv.indexOf('--cap-drop'), argv.indexOf('--cap-drop') + 2), ['--cap-drop', 'ALL']);
    assert.ok(argv.includes('--die-with-parent'), '--die-with-parent is present');
  } finally {
    await cleanup();
  }
});

test('the interpreter argv and the in-sandbox script path follow the interpreter', async () => {
  const cases = [['python3', '/tmp/probe.py'], ['sh', '/tmp/probe.sh']];
  for (const [interpreter, scriptPath] of cases) {
    const worktreeDir = fakeWorktree(`sandbox-${interpreter}`);
    const { argv, cleanup } = await probeArgv({
      worktreeDir,
      interpreter,
      script: 'exit 0\n',
      privateTmpRoot: scratchRoot(`sandbox-${interpreter}-tmp`),
    });
    try {
      assert.deepEqual(argv.slice(argv.lastIndexOf('--') + 1), [...PROBE_INTERPRETERS[interpreter], scriptPath]);
    } finally {
      await cleanup();
    }
  }
});

test('the sandboxed child gets --clearenv and exactly the four fixed variables', async () => {
  const worktreeDir = fakeWorktree('sandbox-clearnv');
  const { argv, cleanup } = await probeArgv({
    worktreeDir,
    interpreter: 'node',
    script: 'console.log(1);\n',
    privateTmpRoot: scratchRoot('sandbox-clearnv-tmp'),
  });
  try {
    // `--clearenv` comes AFTER the bwrap binary (it is bwrap's own option) and BEFORE the first
    // `--setenv`, so the variables below are the whole environment the probe runs with.
    const bwrapAt = argv.findIndex((arg) => /bwrap$/.test(arg));
    const clearenvAt = argv.indexOf('--clearenv');
    const setenvs = indicesOf(argv, '--setenv');
    assert.ok(bwrapAt > -1, 'the bwrap binary is in the argv');
    assert.ok(clearenvAt > bwrapAt, '--clearenv follows the bwrap binary');
    assert.ok(clearenvAt < setenvs[0], '--clearenv precedes the first --setenv');
    assert.equal(argv.indexOf('--clearenv', clearenvAt + 1), -1, '--clearenv appears once');

    // The exact variable set: nothing else survives, so no credential, provider key or NODE_OPTIONS
    // can reach model-written code.
    assert.deepEqual(setenvs.map((at) => [argv[at + 1], argv[at + 2]]), [
      ['PATH', `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`],
      ['HOME', '/tmp'],
      ['TMPDIR', '/tmp'],
      ['LANG', 'C.UTF-8'],
    ]);
    assert.equal(setenvs.length, 4, 'exactly four variables are set');
    // …and the variable the whole boundary exists for is never named.
    assert.ok(!argv.includes('NODE_OPTIONS'), 'NODE_OPTIONS is never passed through');
  } finally {
    await cleanup();
  }
});

test('nodePath overrides only node argv[0]', async () => {
  const worktreeDir = fakeWorktree('sandbox-nodepath');
  const { argv, cleanup } = await probeArgv({
    worktreeDir,
    interpreter: 'node',
    script: 'console.log(1);\n',
    privateTmpRoot: scratchRoot('sandbox-nodepath-tmp'),
    nodePath: '/opt/ctm/node',
  });
  try {
    assert.deepEqual(argv.slice(argv.lastIndexOf('--') + 1), ['/opt/ctm/node', '/tmp/probe.js']);
  } finally {
    await cleanup();
  }
});

// ===================================================================================================
// Refusals and cleanup
// ===================================================================================================

test('an over-long script, an unknown interpreter, a relative worktree and a worktree inside the private tmp are refused', async () => {
  const worktreeDir = fakeWorktree('sandbox-refuse');
  const tmpRoot = scratchRoot('sandbox-refuse-tmp');
  const base = { worktreeDir, interpreter: 'node', script: 'console.log(1);\n', privateTmpRoot: tmpRoot };

  await assert.rejects(
    probeArgv({ ...base, script: 'x'.repeat(PROBE_SCRIPT_MAX + 1) }),
    (error) => error instanceof TypeError && /PROBE_SCRIPT_MAX/.test(error.message),
    'a script over 16 KiB is refused',
  );
  const atCap = await probeArgv({ ...base, script: 'x'.repeat(PROBE_SCRIPT_MAX) });
  await atCap.cleanup(); // exactly PROBE_SCRIPT_MAX bytes is allowed

  await assert.rejects(probeArgv({ ...base, interpreter: 'ruby' }), TypeError, 'an unknown interpreter is refused');
  await assert.rejects(probeArgv({ ...base, interpreter: undefined }), TypeError, 'a missing interpreter is refused');
  await assert.rejects(probeArgv({ ...base, worktreeDir: 'relative/dir' }), TypeError, 'a relative worktreeDir is refused');
  await assert.rejects(probeArgv({ ...base, privateTmpRoot: 'relative/tmp' }), TypeError, 'a relative privateTmpRoot is refused');
  await assert.rejects(probeArgv({}), TypeError, 'an empty call is refused');

  // The containment guard: privateTmp is generated internally, so pin its name by handing the module
  // a deterministic fs.promises.mkdtemp (the promise API shares one module object; restored in the
  // finally).
  const realMkdtemp = fs.promises.mkdtemp;
  const pinPrivateTmp = (pinned) => {
    fs.mkdirSync(pinned, { recursive: true });
    fs.promises.mkdtemp = async () => pinned;
  };
  try {
    let pinned = path.join(tmpRoot, 'ctm-probe-eq');
    pinPrivateTmp(pinned);
    await assert.rejects(probeArgv({ ...base, worktreeDir: pinned }), TypeError, 'worktreeDir === privateTmp is refused');
    assert.ok(!fs.existsSync(pinned), 'a refused call removes the private tmp it made');

    pinned = path.join(tmpRoot, 'ctm-probe-nested');
    pinPrivateTmp(pinned);
    await assert.rejects(probeArgv({ ...base, worktreeDir: path.join(pinned, 'nested') }), TypeError, 'worktreeDir inside privateTmp is refused');
    assert.ok(!fs.existsSync(pinned), 'a refused call removes the private tmp it made');
  } finally {
    fs.promises.mkdtemp = realMkdtemp;
  }
});

test('cleanup() removes the private tmp and is idempotent', async () => {
  const worktreeDir = fakeWorktree('sandbox-cleanup');
  const { argv, cleanup } = await probeArgv({
    worktreeDir,
    interpreter: 'node',
    script: 'console.log(1);\n',
    privateTmpRoot: scratchRoot('sandbox-cleanup-tmp'),
  });
  const privateTmp = argv[argv.indexOf('--bind') + 1];
  assert.ok(fs.existsSync(privateTmp), 'the private tmp exists before cleanup');
  assert.ok(fs.existsSync(path.join(privateTmp, 'probe.js')), 'the script was written into the private tmp');
  await cleanup();
  assert.ok(!fs.existsSync(privateTmp), 'cleanup removed the private tmp');
  await assert.doesNotReject(() => cleanup(), 'cleanup is idempotent');
});

test('PROBE_EXTRA_FILE_MAX is the 64 KiB cap', () => {
  assert.equal(PROBE_EXTRA_FILE_MAX, 64 * 1024);
  assert.equal(PROBE_SCRIPT_MAX, 16 * 1024);
});

// ===================================================================================================
// The receipt store (store.js + the v91 ensure)
// ===================================================================================================

/** A bare in-memory handle with the receipt schema ensured (no boot catalog, no other table). */
function receiptDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  ensureProbeReceiptsSchema({ getDb: () => db });
  return db;
}

/** The whole of `sqlite_master`, in a stable order — the comparison basis. */
function schemaOf(db) {
  return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all();
}

/** The minimum fields every valid row needs; tests override what they exercise. */
function receipt(overrides = {}) {
  return {
    lane_ticket_id: 'lane-1',
    requester_session: 'sess-abc',
    requester_role: 'reviewer',
    kind: 'probe',
    rev_label: 'head',
    rev_sha: 'a'.repeat(40),
    script_sha256: 'b'.repeat(64),
    interpreter: 'node',
    exit_code: 0,
    timed_out: 0,
    duration_ms: 42,
    output_tail: 'ok\n',
    output_sha256: 'c'.repeat(64),
    ...overrides,
  };
}

test('the v91 ensure creates probe_receipts and its index, and a second run is a no-op', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  ensureProbeReceiptsSchema({ getDb: () => db });
  const first = schemaOf(db);
  const names = first.map((row) => row.name);
  assert.ok(names.includes('probe_receipts'), 'the ensure created the receipt table');
  assert.ok(names.includes('probe_receipts_lane'), 'the ensure created the lane index');

  ensureProbeReceiptsSchema({ getDb: () => db });
  assert.deepEqual(schemaOf(db), first, 'a second ensure leaves sqlite_master byte-identical');
});

test('the ensure requires a getDb seam', () => {
  assert.throws(() => ensureProbeReceiptsSchema({}), TypeError);
  assert.throws(() => ensureProbeReceiptsSchema(), TypeError);
});

test('insertReceipt generates a PR-<12hex> id and lookupReceipts returns the stored row', () => {
  const db = receiptDb();
  const stored = insertReceipt(db, receipt({ lane_ticket_id: 'lane-x', output_tail: 'hello\n' }));
  assert.match(stored.id, RECEIPT_ID_RE, 'the generated id is PR-<12 lowercase hex>');
  assert.equal(stored.id.length, 15, "'PR-' + 12");

  const found = lookupReceipts(db, [stored.id]);
  assert.equal(found.size, 1);
  const row = found.get(stored.id);
  assert.equal(row.kind, 'probe');
  assert.equal(row.rev_label, 'head');
  assert.equal(row.requester_role, 'reviewer');
  assert.equal(row.lane_ticket_id, 'lane-x');
  assert.equal(row.output_tail, 'hello\n');
  assert.equal(row.exit_code, 0);
  assert.equal(row.timed_out, 0);
  assert.ok(Number.isInteger(row.created_at), 'created_at is stamped');
});

test("insertReceipt stores the caller's output_sha256 (never recomputed) and normalises timed_out", () => {
  const db = receiptDb();
  const stored = insertReceipt(db, receipt({ output_sha256: 'd'.repeat(64), timed_out: true, exit_code: null }));
  const row = lookupReceipts(db, [stored.id]).get(stored.id);
  assert.equal(row.output_sha256, 'd'.repeat(64), "the full-output digest is the caller's");
  assert.equal(row.timed_out, 1, 'timed_out is a 0/1 column');
  assert.equal(row.exit_code, null, 'a timed-out run may carry no exit code');
});

test('two inserts get distinct ids and lookupReceipts returns only the ids asked for', () => {
  const db = receiptDb();
  const a = insertReceipt(db, receipt({ lane_ticket_id: 'lane-a' }));
  const b = insertReceipt(db, receipt({ lane_ticket_id: 'lane-b' }));
  assert.notEqual(a.id, b.id);
  assert.deepEqual([...lookupReceipts(db, [a.id]).keys()], [a.id]);
  assert.equal(lookupReceipts(db, [a.id, b.id, a.id]).size, 2, 'duplicate ids collapse to one row');
  assert.equal(lookupReceipts(db, []).size, 0);
});

test('output_tail keeps the LAST 4096 bytes of stdout+stderr', () => {
  const db = receiptDb();
  const long = 'HEAD-MARKER' + 'A'.repeat(5000) + 'TAIL-MARKER'; // 5022 bytes: the head must be dropped
  const stored = insertReceipt(db, receipt({ output_tail: long }));
  assert.equal(Buffer.byteLength(stored.output_tail, 'utf8'), OUTPUT_TAIL_MAX, 'the tail is exactly 4096 bytes');
  assert.ok(long.endsWith(stored.output_tail), 'the stored tail is a SUFFIX of the output');
  assert.ok(stored.output_tail.endsWith('TAIL-MARKER'), 'the END of the output is kept');
  assert.ok(!stored.output_tail.includes('HEAD-MARKER'), 'the head is dropped');
  assert.equal(stored.output_tail, 'A'.repeat(OUTPUT_TAIL_MAX - 'TAIL-MARKER'.length) + 'TAIL-MARKER');

  const row = lookupReceipts(db, [stored.id]).get(stored.id);
  assert.equal(row.output_tail, stored.output_tail, 'the truncation is what is persisted');

  const short = insertReceipt(db, receipt({ output_tail: 'short\n' }));
  assert.equal(short.output_tail, 'short\n', 'a short tail is unchanged');
  const empty = insertReceipt(db, receipt({ output_tail: undefined }));
  assert.equal(empty.output_tail, '', 'a missing tail is stored as the empty string');
});

test('the closed vocabularies are refused at the call site and backed by the table CHECKs', () => {
  const db = receiptDb();
  for (const bad of [{ kind: 'suite' }, { kind: '' }, { kind: undefined }]) {
    assert.throws(() => insertReceipt(db, receipt(bad)), TypeError, `kind ${JSON.stringify(bad.kind)} is refused`);
  }
  for (const bad of [{ requester_role: 'author' }, { requester_role: undefined }]) {
    assert.throws(() => insertReceipt(db, receipt(bad)), TypeError, `requester_role ${JSON.stringify(bad.requester_role)} is refused`);
  }
  for (const bad of [{ rev_label: 'base' }, { rev_label: undefined }]) {
    assert.throws(() => insertReceipt(db, receipt(bad)), TypeError, `rev_label ${JSON.stringify(bad.rev_label)} is refused`);
  }
  assert.throws(() => insertReceipt(db, receipt({ requester_session: '' })), TypeError, 'a missing session is refused');
  assert.throws(() => insertReceipt(db, receipt({ rev_sha: undefined })), TypeError, 'a missing rev_sha is refused');
  assert.throws(() => insertReceipt(db, receipt({ output_sha256: undefined })), TypeError, 'a missing output_sha256 is refused');
  assert.throws(() => insertReceipt(db, receipt({ duration_ms: 1.5 })), TypeError, 'a non-integer duration is refused');
  assert.throws(() => insertReceipt(db), TypeError, 'a missing row is refused');

  // The table's own CHECKs are the second line of defence: a hand-written INSERT cannot widen them.
  assert.throws(
    () => db.prepare(`INSERT INTO probe_receipts (id, requester_session, requester_role, kind, rev_label, rev_sha,
      duration_ms, output_tail, output_sha256, created_at) VALUES ('PR-000000000000','s','author','test','head','r',1,'','h',1)`).run(),
    /CHECK constraint failed/,
    'the requester_role CHECK refuses a value outside the three roles',
  );

  // Every legal value still round-trips.
  for (const role of ['lead', 'worker', 'reviewer']) {
    for (const kind of ['test', 'probe']) {
      for (const rev_label of ['head', 'merge_base']) {
        const stored = insertReceipt(db, receipt({ requester_role: role, kind, rev_label }));
        assert.equal(lookupReceipts(db, [stored.id]).get(stored.id).kind, kind);
      }
    }
  }
});

test('lookupReceipts ignores ids that are not PR-<12hex>', () => {
  const db = receiptDb();
  const stored = insertReceipt(db, receipt());
  const found = lookupReceipts(db, [
    stored.id,
    'PR-0123456789', // 10 hex, too short
    'PR-' + 'A'.repeat(12), // uppercase
    'PR-' + 'g'.repeat(12), // non-hex
    'T1-2', // a non-probe receipt id
    "PR-000000000000'; DROP TABLE probe_receipts; --",
    '',
    null,
    undefined,
    12345,
  ]);
  assert.deepEqual([...found.keys()], [stored.id], 'only the well-formed, existing id is returned');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM probe_receipts').get().n, 1, 'the table is untouched');
  assert.equal(lookupReceipts(db, ['PR-ffffffffffff']).size, 0, 'a well-formed but unknown id is simply absent');
});

// ===================================================================================================
// The sandbox module must load in a payload with no repo-root script directory
// ===================================================================================================
//
// The original boot abort: `lib/lane-probe/sandbox.js` required the DEVELOPER test-environment module at
// MODULE SCOPE. That module is not in the public payload (the release surface ships only named files
// out of the repo-root script directory), so the require threw `MODULE_NOT_FOUND` while the module was
// being evaluated — during module load, before a listener was bound — and the boot watchdog force-exited
// every fresh install 120 s later. The constants it needs now live in the SHIPPED `lib/tier-constants.js`
// (single source; `tools/lib-test-env.js` re-exports the same objects).

// A payload-shaped tree: the REAL sandbox module, the REAL constants module, and a stub for the
// review worker's sandbox-argv module (which needs nothing from this repository). There is
// deliberately NO `bin/` in the tree, exactly as in the payload.
function payloadTree(label) {
  const root = scratchRoot(label);
  const lib = path.join(root, projectDirs().ctm, 'lib');
  fs.mkdirSync(path.join(lib, 'lane-probe'), { recursive: true });
  fs.mkdirSync(path.join(lib, 'session-create'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'lib', 'lane-probe', 'sandbox.js'),
    path.join(lib, 'lane-probe', 'sandbox.js'));
  fs.copyFileSync(path.join(__dirname, '..', 'lib', 'tier-constants.js'), path.join(lib, 'tier-constants.js'));
  fs.writeFileSync(path.join(lib, 'session-create', 'worker-launch-sandbox.js'),
    "'use strict';\nmodule.exports = {\n  REVIEW_SHELL_HELPER_BWRAP_ARGS: ['--unshare-net', '--'],\n  CLAUDE_SANDBOX_LAUNCHER_DEFAULT: '/nonexistent/bwrap-launcher',\n};\n");
  assert.equal(fs.existsSync(path.join(root, binDirName(__dirname), 'lib-test-env.js')), false,
    'the fixture must genuinely lack the developer module, or it proves nothing');
  return lib;
}

test('the sandbox loads in a tree that has no repo-root script directory', async (t) => {
  await t.test('the shipped constants module is the object the developer module re-exports (one source, not a copy)', () => {
    assert.strictEqual(require('../lib/tier-constants').TIER_FILE_TIMEOUT_MS, TIER_FILE_TIMEOUT_MS);
    assert.strictEqual(PROBE_DEADLINE_MS, TIER_FILE_TIMEOUT_MS.unit, 'the probe deadline is the unit tier budget');
  });

  await t.test('the real sandbox module loads there and still pins the unit tier budget', () => {
    const lib = payloadTree('payload');
    const loadIn = createRequire(path.join(lib, 'lane-probe', 'sandbox.js'));
    const sandbox = loadIn('./sandbox.js');
    assert.equal(sandbox.PROBE_DEADLINE_MS, 60_000);
    assert.equal(sandbox.PROBE_DEADLINE_MS, loadIn('../tier-constants.js').TIER_FILE_TIMEOUT_MS.unit);
  });

  await t.test('the pre-fix module-scope load of the developer module is what that tree refuses', () => {
    const lib = payloadTree('payload-prefix');
    const preFix = path.join(lib, 'lane-probe', 'sandbox-prefix.js');
    // The line the module carried before the fix (a module-scope load of the excluded developer file):
    // the same tree loads the fixed module above and refuses this one, which is the whole defect.
    fs.writeFileSync(preFix,
      "const { TIER_FILE_TIMEOUT_MS } = require('../../../bin/lib-test-env');\nmodule.exports = { TIER_FILE_TIMEOUT_MS };\n");
    const loadIn = createRequire(preFix);
    assert.throws(() => loadIn('./sandbox-prefix.js'), (error) => error.code === 'MODULE_NOT_FOUND');
  });
});

// ===================================================================================================
// The DOCKER PACKET BACKEND (lib/lane-probe/packet-backend.js + door.js's switch)
// ===================================================================================================
//
// A review packet is NOT a git repository:
// `<packet>/brief.md issue.md patch.diff repo/` — `repo/` is the base tree (`merge_base`), and
// `repo/` + `patch.diff` is `head`. `packetContext` therefore supplies the same ctx `runProbe`
// consumes, with every seam running one `docker run --rm --platform linux/amd64 --network none
// --read-only --tmpfs /work` in the packet's own image. The runner is a seam (`deps.runDocker`), so
// nothing in this file needs docker, a git repository, or a child process.

/** The host-side mounts the packet ctx writes: the entry script, and the optional extra file dir. */
const ENTRY_MOUNT_SUFFIX = ':/entry.sh:ro';
const EXTRA_MOUNT_SUFFIX = ':/extra:ro';

/** `{ name: contents }` for every regular file directly under `dir`. */
function readTree(dir) {
  const files = {};
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) files[name] = fs.readFileSync(full, 'utf8');
  }
  return files;
}

/** A packet tree (`repo/` + `patch.diff`) plus a registry naming it, both under one scratch root. */
function packetFixture({ label = 'packet', packetId = 'pk-test', image = 'example/packet:1', patch = true, registry = true } = {}) {
  const root = scratchRoot(label);
  const packetDir = path.join(root, 'packet');
  fs.mkdirSync(path.join(packetDir, 'repo', 'src'), { recursive: true });
  fs.writeFileSync(path.join(packetDir, 'repo', 'src', 'base.py'), 'print("base")\n');
  fs.writeFileSync(path.join(packetDir, 'brief.md'), '# brief\n');
  const patchText = 'diff --git a/src/base.py b/src/base.py\n--- a/src/base.py\n+++ b/src/base.py\n@@ -1 +1 @@\n-print("base")\n+print("head")\n';
  if (patch) fs.writeFileSync(path.join(packetDir, 'patch.diff'), patchText);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'lane-probe'), { recursive: true });
  if (registry) {
    fs.writeFileSync(path.join(dataDir, 'lane-probe', 'packets.json'),
      JSON.stringify({ packets: [{ packet_id: packetId, root: packetDir, image }] }));
  }
  return { root, packetDir, dataDir, patchText, packetId, image };
}

/** A packet session rooted at `cwd`. */
function packetSession(cwd, overrides = {}) {
  return { id: 'sess-pk', role: 'reviewer', cwd, laneTicketId: 'lane-pk', ...overrides };
}

/**
 * A fake `deps.runDocker` that never needs docker: it answers the form/image probe, records every
 * call (with the entry script it was handed), and replies to the real run with `reply`.
 */
function fakeRunDocker({ reply = () => ({ code: 0, output: 'ok\n', killed: false }) } = {}) {
  const calls = [];
  const runner = async (check) => {
    const mount = check.argv.find((arg) => arg.endsWith(ENTRY_MOUNT_SUFFIX));
    const script = mount ? fs.readFileSync(mount.slice(0, -ENTRY_MOUNT_SUFFIX.length), 'utf8') : null;
    // The extra bind is a HOST scratch dir the ctx removes once the run ends, so its contents are
    // captured here — at the moment the container would have seen them.
    const extraMount = check.argv.find((arg) => arg.endsWith(EXTRA_MOUNT_SUFFIX));
    const extra = extraMount ? readTree(extraMount.slice(0, -EXTRA_MOUNT_SUFFIX.length)) : null;
    calls.push({ name: check.name, argv: check.argv, script, extra });
    if (check.argv.includes('version')) return { code: 0, output: '27.1.0\n', killed: false };
    if (check.argv.includes('inspect')) return { code: 0, output: 'sha256:deadbeef\n', killed: false };
    return reply(check);
  };
  return {
    calls,
    runner,
    /** The calls that actually run the packet image (not the two availability probes). */
    runs: () => calls.filter((call) => call.name !== 'probe-docker-detect' && call.name !== 'probe-docker-image'),
  };
}

/** Run `fn` with `console.warn` captured (the "malformed → [] PLUS a warning" rule). */
async function captureWarnings(fn) {
  const seen = [];
  const real = console.warn;
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    return { value: await fn(), seen };
  } finally {
    console.warn = real;
  }
}

test('with no registry file, productionContext returns the git context unchanged', async () => {
  const db = receiptDb();
  const cwd = fakeWorktree('packet-noreg');
  const ctx = door.productionContext(packetSession(cwd), { db, dataDir: scratchRoot('packet-noreg-data') });

  // Byte-for-byte today's ctx: the packet resolver is NON-ENUMERABLE, so nothing that walks the ctx
  // (Object.keys, a deep-equal against this shape, a spread) can tell the two apart.
  assert.deepEqual(Object.keys(ctx), [
    'db', 'insertReceipt', 'session', 'privateTmpRoot', 'now', 'missingTestDeps', 'runGit', 'probeArgv', 'spawnBounded',
    'makeWorktree', 'runFilesAtRev', 'resolveRevs',
  ]);
  assert.equal(Object.prototype.propertyIsEnumerable.call(ctx, 'resolvePacketContext'), false, 'the resolver is not enumerable');
  assert.equal(typeof ctx.resolvePacketContext, 'function');
  assert.equal(await ctx.resolvePacketContext(), null, 'no registry ⇒ no packet ⇒ runProbe keeps the git ctx');

  // …and the same holds for a cwd that is not a registered root even when the registry exists.
  const fx = packetFixture({ label: 'packet-noreg-2' });
  const other = door.productionContext(packetSession(scratchRoot('packet-noreg-3')), { db, dataDir: fx.dataDir });
  assert.equal(await other.resolvePacketContext(), null, 'a cwd outside every registered root is not a packet session');
});

test('a registered packet cwd runs `probe` at head in docker, with the patch applied', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-head' });
  const tmp = scratchRoot('packet-head-tmp');
  const fake = fakeRunDocker();
  const ctx = door.productionContext(packetSession(fx.packetDir), { db, dataDir: fx.dataDir, privateTmpRoot: tmp, runDocker: fake.runner });

  const out = await door.runProbe({ kind: 'probe', revs: ['head'], interpreter: 'python3', script: 'print("hi")\n' }, ctx);
  assert.equal(out.ok, true, JSON.stringify(out));

  const run = fake.runs()[0];
  assert.ok(run, 'exactly one packet-image run');
  // The sandbox, flag by flag. The run happens INSIDE the image's own /testbed (where its
  // packages are editable-installed), so the container is ephemeral + BOUNDED rather than read-only.
  assert.deepEqual(run.argv.slice(0, 2), ['docker', 'run']);
  assert.deepEqual(run.argv.slice(run.argv.indexOf('--platform'), run.argv.indexOf('--platform') + 2), ['--platform', 'linux/amd64']);
  assert.deepEqual(run.argv.slice(run.argv.indexOf('--network'), run.argv.indexOf('--network') + 2), ['--network', 'none']);
  for (const bound of [['--memory', '4g'], ['--pids-limit', '512'], ['--cpus', '2']]) {
    assert.deepEqual(run.argv.slice(run.argv.indexOf(bound[0]), run.argv.indexOf(bound[0]) + 2), bound, `the container carries ${bound[0]}`);
  }
  assert.ok(!run.argv.includes('--read-only'), 'the patch must be writable into /testbed: no read-only root');
  assert.ok(!run.argv.includes('--tmpfs'), 'this round writes into /testbed, not a tmpfs work dir');
  assert.deepEqual(run.argv.slice(-3), [fx.image, '/bin/sh', '/entry.sh'], 'the packet image runs the entry script');
  // The packet's own tree is NOT mounted: the image's /testbed IS repo/ at merge_base. What IS handed
  // to the container stays read-only.
  assert.ok(!run.argv.some((arg) => arg.startsWith(`${path.join(fx.packetDir, 'repo')}:`)), 'repo/ is not mounted');
  assert.ok(run.argv.includes(`${path.join(fx.packetDir, 'patch.diff')}:/patch.diff:ro`), 'patch.diff is mounted read-only');
  assert.ok(!run.argv.some((arg) => arg.includes(':rw')), 'nothing is mounted writable');

  // head APPLIES the patch to /testbed, through the grader's own apply-then-patch chain.
  assert.match(run.script, /^cd \/testbed$/m, 'the run happens in the image’s testbed tree');
  assert.match(run.script, /git config --global --add safe\.directory \/testbed/);
  assert.match(run.script, /git apply -v \/patch\.diff/);
  assert.match(run.script, /patch --batch --fuzz=5 -p1 -i \/patch\.diff/);
  // The env the grader activates, POSIX-spelled, with a LOUD fallback — a silent wrong python is the
  // defect this round exists to fix.
  assert.match(run.script, /\. \/opt\/conda\/etc\/profile\.d\/conda\.sh/);
  assert.match(run.script, /conda activate testbed/);
  assert.match(run.script, /echo ENV_FALLBACK/);
  // The probe script travels INSIDE the entry script (base64) — never as a host-side file — and lives
  // OUTSIDE /testbed, so the editable install (not a sys.path[0] beside the tree) resolves imports.
  assert.ok(run.script.includes(Buffer.from('print("hi")\n', 'utf8').toString('base64')), 'the probe script rides the entry script');
  assert.match(run.script, /base64 -d > \/tmp\/probe\.py/);
  assert.match(run.script, /timeout \d+ python3 \/tmp\/probe\.py\n$/);

  // The receipt: the deterministic head rev id, the run's own exit/output.
  assert.equal(out.receipts.length, 1);
  const [receipt] = out.receipts;
  assert.equal(receipt.rev_label, 'head');
  assert.equal(receipt.rev_sha, revIdFor('head', door.sha256Hex(fx.patchText)), 'the head rev is sha256("head\\0" + sha256(patch))');
  assert.match(receipt.rev_sha, /^[0-9a-f]{40}$/, 'a 40-hex rev id, as probe_receipts requires');
  assert.equal(receipt.exit, 0);
  assert.equal(receipt.output_tail, 'ok\n');
  assert.equal(receipt.output_sha256, door.sha256Hex('ok\n'));
  assert.equal(receipt.timed_out, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM probe_receipts').get().n, 1, 'the receipt is stored');
});

test('merge_base is the base tree — the patch is never applied', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-base' });
  const fake = fakeRunDocker();
  const ctx = door.productionContext(packetSession(path.join(fx.packetDir, 'repo', 'src')), {
    db, dataDir: fx.dataDir, privateTmpRoot: scratchRoot('packet-base-tmp'), runDocker: fake.runner,
  });

  // A cwd INSIDE the packet root is the same packet (the registry root contains it).
  const out = await door.runProbe({ kind: 'probe', revs: ['merge_base'], interpreter: 'node', script: 'console.log(1);\n' }, ctx);
  assert.equal(out.ok, true, JSON.stringify(out));
  const run = fake.runs()[0];
  assert.ok(!/git apply/.test(run.script), 'merge_base does not run git apply');
  assert.ok(!/patch --batch/.test(run.script), 'merge_base does not run patch');
  assert.match(run.script, /^cd \/testbed$/m, 'merge_base runs in the same tree, unpatched');
  assert.match(run.script, /base64 -d > \/tmp\/probe\.js/);
  assert.equal(out.receipts[0].rev_label, 'merge_base');
  assert.equal(out.receipts[0].rev_sha, revIdFor('base', fx.packetId), 'the base rev is sha256("base\\0" + packet_id)');
  assert.notEqual(out.receipts[0].rev_sha, revIdFor('head', door.sha256Hex(fx.patchText)), 'the two revs are distinct');

  // Both revs in one request: one docker run each, two distinct receipts.
  fake.calls.length = 0;
  const both = await door.runProbe({ kind: 'probe', revs: ['merge_base', 'head'], interpreter: 'python3', script: 'print(1)\n' }, ctx);
  assert.equal(both.ok, true);
  assert.deepEqual(both.receipts.map((r) => r.rev_label), ['merge_base', 'head']);
  assert.equal(fake.runs().length, 2, 'one container per rev');
});

test('the `test` kind passes the files to the packet image and enforces MAX_TEST_FILES', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-test' });
  const fake = fakeRunDocker();
  const ctx = door.productionContext(packetSession(fx.packetDir), {
    db, dataDir: fx.dataDir, privateTmpRoot: scratchRoot('packet-test-tmp'), runDocker: fake.runner,
  });

  const out = await door.runProbe({ kind: 'test', revs: ['head'], files: ['tests/a.py', 'tests/b.py'] }, ctx);
  assert.equal(out.ok, true, JSON.stringify(out));
  const runs = fake.runs();
  // Two existence pre-flights (`test -e`, the packet-backend's `git cat-file -e`), then one pytest run.
  assert.equal(runs.length, 3);
  assert.match(runs[0].script, /timeout \d+ test -e 'tests\/a\.py'/, 'the file is checked in the container');
  assert.match(runs[1].script, /test -e 'tests\/b\.py'/);
  assert.match(runs[2].script, /timeout \d+ python3 -m pytest .*'tests\/a\.py' 'tests\/b\.py'\n$/, 'pytest gets the files as ARGV');
  assert.equal(out.receipts[0].rev_sha, revIdFor('head', door.sha256Hex(fx.patchText)));

  // MAX_TEST_FILES is the door's own limit and it refuses before any container starts.
  fake.calls.length = 0;
  const tooMany = await door.runProbe({ kind: 'test', revs: ['head'], files: ['1.py', '2.py', '3.py', '4.py', '5.py', '6.py'] }, ctx);
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reason, 'bad_request');
  assert.equal(fake.calls.length, 0, 'an over-long file list costs no container');
  const atCap = await door.runProbe({ kind: 'test', revs: ['head'], files: ['1.py', '2.py', '3.py', '4.py', '5.py'] }, ctx);
  assert.equal(atCap.ok, true, 'exactly MAX_TEST_FILES is allowed');
});

test('a missing docker, a denied sudo or a missing image is deps_unavailable, never a throw', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-dead' });
  const tmp = scratchRoot('packet-dead-tmp');

  // A runner that answers every probe with a refusal (no docker on PATH is rc=127, a denied sudo is
  // its own non-zero code; both look like this).
  const refused = door.productionContext(packetSession(fx.packetDir), {
    db, dataDir: fx.dataDir, privateTmpRoot: tmp,
    runDocker: async () => ({ code: 1, output: 'permission denied\n', killed: false }),
  });
  assert.deepEqual(
    await door.runProbe({ kind: 'probe', revs: ['head'], interpreter: 'python3', script: 'print(1)\n' }, refused),
    { ok: false, reason: 'deps_unavailable', detail: 'could not resolve head' },
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM probe_receipts').get().n, 0, 'no receipt is written');

  // A runner that THROWS (a broken seam, an unspawnable argv[0]) is the same verdict: the door
  // reports and degrades, it never propagates a throw to the request path.
  const throwing = door.productionContext(packetSession(fx.packetDir), {
    db, dataDir: fx.dataDir, privateTmpRoot: tmp,
    runDocker: async () => { throw new Error('spawn docker EACCES'); },
  });
  const { value: out, seen } = await captureWarnings(() => door.runProbe({ kind: 'test', revs: ['head'], files: ['a.py'] }, throwing));
  assert.deepEqual(out, { ok: false, reason: 'deps_unavailable', detail: 'could not resolve head' });
  assert.ok(seen.some((line) => /docker runner failed/.test(line)), 'the failure is REPORTED, not swallowed');

  // A registered packet with no image is the same verdict (the operator registered it; it cannot run).
  const noImage = packetFixture({ label: 'packet-noimage', image: '' });
  const ctx = door.productionContext(packetSession(noImage.packetDir), {
    db, dataDir: noImage.dataDir, privateTmpRoot: tmp, runDocker: fakeRunDocker().runner,
  });
  assert.equal((await door.runProbe({ kind: 'probe', revs: ['head'], interpreter: 'python3', script: 'print(1)\n' }, ctx)).reason, 'deps_unavailable');
});

test('a malformed registry is [] and the warning is REPORTED — never a silent catch', async () => {
  const root = scratchRoot('packet-bad');
  const file = path.join(root, 'lane-probe', 'packets.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(file, '{ not json at all');
  const bad = await captureWarnings(() => readPacketRegistry(root));
  assert.deepEqual(bad.value, [], 'unparseable JSON is []');
  assert.equal(bad.seen.length, 1, 'exactly one warning');
  assert.match(bad.seen[0], /packet registry is not valid JSON/);
  assert.ok(bad.seen[0].includes(file), 'the warning names the file');

  fs.writeFileSync(file, JSON.stringify({ packets: 'nope' }));
  const shape = await captureWarnings(() => readPacketRegistry(root));
  assert.deepEqual(shape.value, []);
  assert.match(shape.seen[0], /"packets" array/);

  // A malformed ENTRY is dropped and reported; the well-formed ones survive.
  fs.writeFileSync(file, JSON.stringify({
    packets: [{ packet_id: 'pk-broken' }, { packet_id: 'pk-ok', root, image: 'i:1' }],
  }));
  const partial = await captureWarnings(() => readPacketRegistry(root));
  assert.deepEqual(partial.value.map((p) => p.packet_id), ['pk-ok']);
  assert.equal(partial.seen.length, 1);
  assert.match(partial.seen[0], /missing packet_id\/root/);

  // A MISSING file is the inert case: [] with NO warning (the switch is simply off).
  const missing = await captureWarnings(() => readPacketRegistry(scratchRoot('packet-none')));
  assert.deepEqual(missing.value, []);
  assert.deepEqual(missing.seen, [], 'an absent registry is not a warning');

  // An unreadable registry is not the same as an absent one: it warns and stays inert.
  const unreadable = await captureWarnings(() => readPacketRegistry(path.join(root, 'lane-probe', 'packets.json', 'nested')));
  assert.deepEqual(unreadable.value, []);
  assert.match(unreadable.seen[0], /packet registry unreadable/);
});

test('packetFor matches the realpath of the root and of any directory inside it, deepest first', async () => {
  const fx = packetFixture({ label: 'packet-for' });
  const registry = await readPacketRegistry(fx.dataDir);
  assert.equal(registry.length, 1);
  assert.equal(registry[0].packet_id, fx.packetId);
  assert.ok(path.isAbsolute(registry[0].root), 'the registry root is absolutised');

  assert.equal((await packetFor(fx.packetDir, registry)).packet_id, fx.packetId, 'the root itself');
  assert.equal((await packetFor(path.join(fx.packetDir, 'repo', 'src'), registry)).packet_id, fx.packetId, 'a directory inside it');
  assert.equal(await packetFor(scratchRoot('packet-for-outside'), registry), null, 'a directory outside every root');
  assert.equal(await packetFor(`${fx.packetDir}-suffix`, registry), null, 'a path PREFIX is not containment');
  assert.equal(await packetFor(fx.packetDir, []), null, 'an empty registry matches nothing');
  assert.equal(await packetFor(fx.packetDir, null), null);

  // realpath, not the lexical path: a symlink to the packet root resolves to the packet.
  const link = path.join(fx.root, 'link-to-packet');
  fs.symlinkSync(fx.packetDir, link, 'dir');
  assert.equal((await packetFor(link, registry)).packet_id, fx.packetId, 'a symlinked cwd resolves to the packet');

  // The DEEPEST registered root wins, so a nested registration is not shadowed by the outer one.
  fs.writeFileSync(path.join(fx.dataDir, 'lane-probe', 'packets.json'), JSON.stringify({
    packets: [
      { packet_id: 'outer', root: fx.packetDir, image: 'i:1' },
      { packet_id: 'inner', root: path.join(fx.packetDir, 'repo'), image: 'i:2' },
    ],
  }));
  const nested = await readPacketRegistry(fx.dataDir);
  assert.equal((await packetFor(path.join(fx.packetDir, 'repo', 'src'), nested)).packet_id, 'inner');
  assert.equal((await packetFor(fx.packetDir, nested)).packet_id, 'outer');
});

test('a packet run that exits 3 is a REAL verdict — the image has no slot broker', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-exit3' });
  const fake = fakeRunDocker({
    // The container's own exit code: the pre-flight `test -e` runs must still succeed, or the door
    // answers `file_not_at_rev` before pytest is ever reached.
    reply: (check) => (check.name === 'probe-docker-test'
      ? { code: 3, output: 'pytest: usage error\n', killed: false }
      : { code: 0, output: '', killed: false }),
  });
  const ctx = door.productionContext(packetSession(fx.packetDir), {
    db, dataDir: fx.dataDir, privateTmpRoot: scratchRoot('packet-exit3-tmp'), runDocker: fake.runner,
  });

  const out = await door.runProbe({ kind: 'test', revs: ['head'], files: ['a.py'] }, ctx);
  assert.equal(out.ok, true, 'rc=3 from the packet image is a verdict, not slot_busy');
  assert.equal(out.receipts[0].exit, 3, 'the container’s own exit code is recorded');
  assert.equal(out.receipts[0].output_tail, 'pytest: usage error\n');

  // The pre-existing rule is untouched for a ctx with a broker: rc=ADMISSION_EXIT_CODE ⇒ slot_busy,
  // no receipt (the packet ctx is the one that opts out, by naming `admissionExitCode: null`).
  const brokered = {
    db,
    session: packetSession(fx.packetDir),
    privateTmpRoot: scratchRoot('packet-exit3-broker'),
    now: () => 0,
    resolveRevs: async () => ({ head: 'a'.repeat(40), merge_base: 'b'.repeat(40) }),
    runGit: async () => ({ code: 0, output: '', killed: false }),
    runFilesAtRev: async () => ({ ran: true, code: door.ADMISSION_EXIT_CODE, killed: false, output: '' }),
  };
  assert.deepEqual(
    await door.runProbe({ kind: 'test', revs: ['head'], files: ['a.py'] }, brokered),
    { ok: false, reason: 'slot_busy' },
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM probe_receipts').get().n, 1, 'slot_busy writes no receipt');
});

test('the packet ctx keeps the door’s own limits (script cap, interpreter, extra_file)', async () => {
  const db = receiptDb();
  const fx = packetFixture({ label: 'packet-limits' });
  const fake = fakeRunDocker();
  const ctx = door.productionContext(packetSession(fx.packetDir), {
    db, dataDir: fx.dataDir, privateTmpRoot: scratchRoot('packet-limits-tmp'), runDocker: fake.runner,
  });

  const tooLong = await door.runProbe({ kind: 'probe', revs: ['head'], interpreter: 'python3', script: 'x'.repeat(PROBE_SCRIPT_MAX + 1) }, ctx);
  assert.equal(tooLong.reason, 'bad_request', 'the script cap still applies');
  assert.equal((await door.runProbe({ kind: 'probe', revs: ['head'], interpreter: 'ruby', script: 'x' }, ctx)).reason, 'bad_request');
  assert.equal(fake.calls.length, 0, 'a refused request costs no container');

  // An extra_file is written into the packet ctx's own scratch dir (never into the packet tree) and
  // reaches the container through the read-only /extra bind.
  const withExtra = await door.runProbe({
    kind: 'probe', revs: ['head'], interpreter: 'python3', script: 'import helper\n',
    extra_file: { path: 'helper.py', content: 'VALUE = 1\n' },
  }, ctx);
  assert.equal(withExtra.ok, true, JSON.stringify(withExtra));
  const run = fake.runs().pop();
  const extraMount = run.argv.find((arg) => arg.endsWith(EXTRA_MOUNT_SUFFIX));
  assert.ok(extraMount, 'the extra dir is bound read-only');
  assert.ok(!extraMount.startsWith(fx.packetDir + path.sep), 'the scratch dir is not inside the packet tree');
  assert.deepEqual(run.extra, { 'helper.py': 'VALUE = 1\n' }, 'the extra file was in the bind the container saw');
  assert.match(run.script, /cp -a \/extra\/\. \/testbed\//, 'the extra file lands in the tree the run imports from');
  assert.equal(fs.existsSync(path.dirname(extraMount)), false, 'the scratch dir is removed when the run ends');

  // The door's own path rules guard a write that now lands INSIDE the image's tree: an absolute path
  // or a `..` component is `bad_request` before any container starts, exactly as before.
  const before = fake.calls.length;
  for (const bad of ['../escape.py', '/abs.py', 'a/../../etc/passwd']) {
    const refused = await door.runProbe({
      kind: 'probe', revs: ['head'], interpreter: 'python3', script: '1\n',
      extra_file: { path: bad, content: 'x' },
    }, ctx);
    assert.equal(refused.ok, false, `extra_file path ${bad} is refused`);
    assert.equal(refused.reason, 'bad_request', `extra_file path ${bad} is bad_request`);
  }
  assert.equal(fake.calls.length, before, 'a refused extra_file path costs no container');
});

test('the entry script is the grader’s own recipe, and neither branch can fail silently', () => {
  // The builder is exported, so the ORDER the container executes can be pinned without docker: the
  // tree the run (and the apply) happens in, then the env, then the command. A `patch` that landed
  // after the command, or an activation that landed after the run, is the defect this test exists for.
  const head = buildEntryScript({
    label: 'head', run: 'python3 /tmp/probe.py', setup: ['echo SETUP'], extraPresent: true, timeoutSeconds: 42,
  });
  assert.deepEqual(head.trimEnd().split('\n'), [
    'set -u',
    'cd /testbed',
    'git config --global --add safe.directory /testbed >/dev/null 2>&1',
    '(git apply -v /patch.diff || patch --batch --fuzz=5 -p1 -i /patch.diff) >/tmp/apply.log 2>&1 && echo APPLY_OK || { echo APPLY_FAIL; cat /tmp/apply.log; }',
    'cp -a /extra/. /testbed/',
    'echo SETUP',
    'if [ -f /opt/conda/etc/profile.d/conda.sh ]; then . /opt/conda/etc/profile.d/conda.sh; conda activate testbed >/dev/null 2>&1 || echo ENV_FALLBACK; else echo ENV_FALLBACK; fi',
    'timeout 42 python3 /tmp/probe.py',
  ]);

  // merge_base is the SAME tree, never patched, never carrying the extra bind's copy step when the
  // door has no extra file to hand over.
  const base = buildEntryScript({ label: 'merge_base', run: 'true', timeoutSeconds: 1 });
  assert.ok(!/git apply|patch --batch/.test(base), 'merge_base never applies the patch');
  assert.ok(!/\/extra\//.test(base), 'no extra bind, no copy step');
  assert.match(base, /^set -u\ncd \/testbed\n/, 'both revs run in /testbed');
  // The failure paths are both present in the script text: an apply failure NAMES itself and prints
  // the log; a missing/unusable conda profile NAMES the fallback instead of silently using another
  // interpreter (the defect, which was exactly a silent wrong-python).
  assert.match(head, /echo APPLY_FAIL; cat \/tmp\/apply\.log;/);
  assert.match(head, /else echo ENV_FALLBACK; fi\n/);
  // The grader's HIDDEN test patch is never applied: a reviewer must not run against the tests it is
  // being scored on.
  assert.ok(!/test\.patch/.test(head), 'the grader’s test.patch is never referenced');
});

// ===================================================================================================
// The lane-probe API door's git-runner seam. `relatedGitRunner(cwd)` classifies a git child's exit
// and `relatedCwd`
// resolves the working directory; both are pure over the injected `execFileAsync`/ctx, so they are
// pinned here rather than in lane-probe-door.test.js (which is at its size cap).
// ===================================================================================================

test('runner: a numeric non-zero exit resolves as a result; a kill or no-code spawn error rejects', async () => {
  // A real non-zero exit (git grep "no match"): number code, not killed -> resolves.
  api.configure({ execFileAsync: async () => { throw Object.assign(new Error('exit 1'), { code: 1, stdout: '' }); } });
  try {
    assert.deepEqual(await api.relatedGitRunner('/r')(['grep', '-e', 'x'], { timeoutMs: 5 }), { code: 1, stdout: '' });
  } finally {
    api.configure({ execFileAsync: null });
  }
  // Killed by a timeout: code null + killed/signal -> rejects (never read as "no match").
  api.configure({ execFileAsync: async () => { throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null }); } });
  try {
    await assert.rejects(() => api.relatedGitRunner('/r')(['grep', '-e', 'x'], { timeoutMs: 5 }), /did not exit normally/);
  } finally {
    api.configure({ execFileAsync: null });
  }
  // A spawn error with a STRING code (missing git) -> rejects, naming the cause.
  api.configure({ execFileAsync: async () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); } });
  try {
    await assert.rejects(() => api.relatedGitRunner('/r')(['rev-parse', '--is-inside-work-tree'], {}), /ENOENT/);
  } finally {
    api.configure({ execFileAsync: null });
  }
});

test('runner: an output overflow (ERR_CHILD_PROCESS_STDIO_MAXBUFFER) resolves as a skip, not a fatal exit', async () => {
  // A child that prints more than
  // maxBuffer rejects with a STRING code. That is not a genuine exit and not a kill: it must resolve
  // as `{code:null, stdout:'', overflow:true}` so the engine can skip the token, never abort the run.
  api.configure({ execFileAsync: async () => {
    throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  } });
  try {
    assert.deepEqual(
      await api.relatedGitRunner('/r')(['-c', 'core.quotepath=off', 'grep', '-e', 'name'], { timeoutMs: 5 }),
      { code: null, stdout: '', overflow: true });
  } finally {
    api.configure({ execFileAsync: null });
  }
  // A TIMEOUT kill is still fatal even when the child also reports the overflow code.
  api.configure({ execFileAsync: async () => {
    throw Object.assign(new Error('killed'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGTERM' });
  } });
  try {
    await assert.rejects(() => api.relatedGitRunner('/r')(['grep', '-e', 'name'], { timeoutMs: 5 }), /did not exit normally/);
  } finally {
    api.configure({ execFileAsync: null });
  }
});

test('runner: relatedCwd prefers session.cwd, then ctx.cwd, and returns null — never process.cwd()', () => {
  assert.equal(api.relatedCwd({ session: { cwd: '/s' }, cwd: '/c' }), '/s');
  assert.equal(api.relatedCwd({ cwd: '/c' }), '/c');
  assert.equal(api.relatedCwd({ session: { cwd: '' }, cwd: '' }), null);
  assert.equal(api.relatedCwd({}), null);
  assert.equal(api.relatedCwd(null), null);
});

