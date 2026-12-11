'use strict';
const S = require('../state');
const pdriveShim = require('../parts/01-drive-shim');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ROUTE_SESSION = 'sess-route';
const ESCALATION_DEADLINE_MS = 30;
const ESCALATION_GRACE_MS = 20;



// @test-inputs: ../../../lib/api/lane-probe.js ../../../lib/lane-probe/door.js ../../../lib/storage/probe-receipt-store.js ../../../lib/lane-probe/sandbox.js ../../../lib/lane-probe/tokens.js ../../../lib/lane-probe/flags.js ../../../lib/migrations/v91-probe-receipts.js ../../../../shared/sqlite-write-lock.js ../../../../../tools/fast-precommit.js ../../../../../tools/lib-test-env.js ../../../bin/ctm-probe-mcp.js ../../helpers/source-slice.js

// PROBE DOOR — `runProbe(request, ctx)` (lib/lane-probe/door.js) and its HTTP surface
// `POST /api/lane-probe/run` (lib/api/lane-probe.js, the second `describe` below).
//
// Tier: unit. One in-memory better-sqlite3 handle per test (the receipt store), a FAKE ctx for every
// seam (no real git, no bwrap, no process, no port), and no module-top process.env write (the flag
// cases set/restore within their own test).






{ const __split_t = require('node:worker_threads'); S.Worker = __split_t.Worker; }
{ const __split_t = test; S.describe = __split_t.describe; S.it = __split_t.it; }

{ const __split_t = require('../../helpers/source-slice'); S.readLogicalSource = __split_t.readLogicalSource; S.maskStringsAndComments = __split_t.maskStringsAndComments; }
// The throwaway git repos the related-route cases need come from the SHARED fixture, so this
// unit-tier file never spawns `git` itself (tools/classify-test-tier.js tags an inline spawn
// integration/e2e and tools/tier-placement-lint.js fails it -- see tests/helpers/git-repo-fixture.js).
{ const __split_t = require('../../helpers/git-repo-fixture'); S.makeRepoTracker = __split_t.makeRepoTracker; }
{ const __split_t = require('@memda/shared/sqlite-write-lock'); S.installSqliteWriteLock = __split_t.installSqliteWriteLock; S.closeSqliteWriteLocksForTests = __split_t.closeSqliteWriteLocksForTests; }

S.api = require('../../../lib/api/lane-probe');
S.door = require('../../../lib/lane-probe/door');
S.probeTokens = require('../../../lib/lane-probe/tokens');
{ const __split_t = require('../../../lib/storage/probe-receipt-store'); S.insertReceipt = __split_t.insertReceipt; S.lookupReceipts = __split_t.lookupReceipts; }
{ const __split_t = require('../../../lib/migrations/v91-probe-receipts'); S.ensureProbeReceiptsSchema = __split_t.ensureProbeReceiptsSchema; }

S.OPEN_DBS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});

S.HEAD = 'a'.repeat(40);
S.BASE = 'b'.repeat(40);

// A ctx whose `makeWorktree` is a REAL mkdtemp dir under the OS tmpdir, for the probe cases that
// actually write an `extra_file` (hygiene: no in-tree writes — the fake `/repo/.worktrees/…` dir
// the default ctx returns must never be a write target).
S.TMP_DIRS = [];
test.after(() => {
  for (const dir of S.TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ===================================================================================================
// A test request's receipt exit matches a known pass / known fail
// ===================================================================================================

test('kind:test records exit 0 for a pass and exit 1 for a fail', async () => {
  const pass = pdriveShim.makeCtx();
  const ok = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, pass.ctx);
  assert.equal(ok.ok, true);
  assert.equal(ok.receipts.length, 1);
  assert.equal(ok.receipts[0].exit, 0);
  assert.equal(pass.record.runs.length, 1, 'runFilesAtRev ran once');
  assert.equal(pass.record.runs[0].files[0], 'tests/a.test.js');
  const stored = pdriveShim.rowsFor(pass.ctx.db);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, 'test');
  assert.equal(stored[0].exit_code, 0);
  assert.match(stored[0].id, /^PR-[0-9a-f]{12}$/);
  assert.equal(ok.receipts[0].receipt_id, stored[0].id, 'the returned id is the stored row id');

  const fail = pdriveShim.makeCtx();
  fail.states.runFilesAtRevResult = { ran: true, code: 1, killed: false, failed: new Set(['tests/a.test.js']), output: 'boom\n' };
  const bad = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, fail.ctx);
  assert.equal(bad.ok, true);
  assert.equal(bad.receipts[0].exit, 1);
  assert.equal(pdriveShim.rowsFor(fail.ctx.db)[0].exit_code, 1);
});

test('output_sha256 is the digest of the FULL output, not the stored tail', async () => {
  const { ctx } = pdriveShim.makeCtx();
  const long = 'HEAD' + 'x'.repeat(9000) + 'TAIL';
  ctx.runFilesAtRev = async () => ({ ran: true, code: 0, killed: false, failed: new Set(), output: long });
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  const row = pdriveShim.rowsFor(ctx.db)[0];
  assert.equal(row.output_sha256, S.door.sha256Hex(long), 'the digest is over the full output');
  assert.ok(row.output_tail.length < long.length, 'the tail is truncated in the row');
  assert.ok(!row.output_tail.includes('HEAD'), 'the head is dropped from the tail');
  assert.equal(out.receipts[0].output_sha256, S.door.sha256Hex(long));
});

// ===================================================================================================
// Two revs -> two receipts with different rev_sha
// ===================================================================================================

test('revs ["merge_base","head"] returns 2 receipts with different rev_sha', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  const out = await S.door.runProbe({ kind: 'test', revs: ['merge_base', 'head'], files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, true);
  assert.equal(out.receipts.length, 2);
  assert.deepEqual(out.receipts.map((r) => r.rev_label), ['merge_base', 'head']);
  assert.equal(out.receipts[0].rev_sha, S.BASE);
  assert.equal(out.receipts[1].rev_sha, S.HEAD);
  assert.notEqual(out.receipts[0].rev_sha, out.receipts[1].rev_sha);
  assert.equal(record.runs.length, 2, 'runFilesAtRev ran once per rev');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 2, 'two receipt rows');
});

test('revs default to ["head"]', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.deepEqual(out.receipts.map((r) => r.rev_label), ['head']);
  assert.equal(record.runs[0].rev, S.HEAD);
});

// ===================================================================================================
// The 9th call in one budget key is budget_exhausted, and nothing runs
// ===================================================================================================

test('the 9th probe call in one generation is budget_exhausted and runs nothing', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  for (let i = 0; i < S.door.PROBE_CALLS_MAX; i += 1) {
    const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
    assert.equal(out.ok, true, `call ${i + 1} runs`);
    assert.equal(out.budget.calls_left, S.door.PROBE_CALLS_MAX - (i + 1));
  }
  assert.equal(record.runs.length, S.door.PROBE_CALLS_MAX);

  const ninth = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.deepEqual(ninth, { ok: false, reason: 'budget_exhausted' });
  assert.equal(record.runs.length, S.door.PROBE_CALLS_MAX, 'the runner was NOT called on the 9th');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, S.door.PROBE_CALLS_MAX, 'no receipt was written for the refused call');
});

test('a generation that already spent the wall budget is refused', async () => {
  const { ctx, record, states } = pdriveShim.makeCtx();
  // One prior row that already consumed the whole wall budget.
  ctx.db.prepare(`INSERT INTO probe_receipts (id, requester_session, requester_role, kind, rev_label, rev_sha,
    duration_ms, output_tail, output_sha256, created_at) VALUES
    ('PR-00000000000a','sess-probe','reviewer','probe','head',?, ?, '', 'x', 5)`).run(S.HEAD, S.door.PROBE_WALL_MS);
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.deepEqual(out, { ok: false, reason: 'budget_exhausted' });
  assert.equal(record.runs.length, 0);
  assert.equal(states.runFilesAtRevResult.code, 0); // untouched
});

test('receipts from BEFORE the generation started do not count', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  ctx.session.generationStartedAt = 1000; // the ctx clock starts at 1000, so a 999 row precedes it
  ctx.db.prepare(`INSERT INTO probe_receipts (id, requester_session, requester_role, kind, rev_label, rev_sha,
    duration_ms, output_tail, output_sha256, created_at) VALUES
    ('PR-00000000000b','sess-probe','reviewer','probe','head',?, 1, '', 'x', 999)`).run(S.HEAD);
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, true, 'the pre-generation row is not counted');
  assert.equal(out.budget.calls_left, S.door.PROBE_CALLS_MAX - 1, 'only this generation\'s own receipt counts');
  assert.equal(record.runs.length, 1);
});

// ===================================================================================================
// A probe whose run exits non-zero is receipted; the worktree is always removed
// ===================================================================================================

test('kind:probe records a non-zero exit and removes the worktree, on success and on failure', async () => {
  const { ctx, record, states } = pdriveShim.makeCtx();
  states.spawnBoundedResult = { code: 7, killed: false, output: 'refused\n' };
  const out = await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: 'process.exit(7);\n' }, ctx);
  assert.equal(out.ok, true);
  assert.equal(out.receipts[0].exit, 7);
  assert.notEqual(out.receipts[0].exit, 0);
  assert.equal(record.worktrees.length, 1);
  assert.deepEqual(record.removed, record.worktrees, 'the worktree was removed after the failed run');
  const row = pdriveShim.rowsFor(ctx.db)[0];
  assert.equal(row.kind, 'probe');
  assert.equal(row.interpreter, 'node');
  assert.equal(row.exit_code, 7);
  assert.equal(row.script_sha256, S.door.sha256Hex('process.exit(7);\n'), 'the script digest is stored');

  // A later probe that SUCCEEDS still removes its own worktree.
  const ok = pdriveShim.makeCtx();
  ok.states.spawnBoundedResult = { code: 0, killed: false, output: '1\n' };
  const good = await S.door.runProbe({ kind: 'probe', interpreter: 'python3', script: 'print(1)\n' }, ok.ctx);
  assert.equal(good.receipts[0].exit, 0);
  assert.deepEqual(ok.record.removed, ok.record.worktrees);
});

test('the worktree is removed even when the run throws', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  ctx.spawnBounded = async () => { throw new Error('boom'); };
  await assert.rejects(() => S.door.runProbe({ kind: 'probe', interpreter: 'sh', script: 'exit 0\n' }, ctx), /boom/);
  assert.deepEqual(record.removed, record.worktrees, 'the finally still removed the worktree');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, 'a thrown run writes no receipt');
});

test('the door awaits an ASYNC probeArgv and its async cleanup before removing the worktree', async () => {
  const { ctx } = pdriveShim.makeCtx();
  const order = [];
  ctx.probeArgv = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    order.push('probeArgv');
    return {
      argv: ['node', 'probe.js'],
      cleanup: async () => { await new Promise((resolve) => setImmediate(resolve)); order.push('cleanup'); },
    };
  };
  ctx.makeWorktree = async () => ({ dir: '/repo/.worktrees/async', remove: async () => { order.push('remove'); } });
  const out = await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: '1\n' }, ctx);
  assert.equal(out.ok, true);
  assert.deepEqual(order, ['probeArgv', 'cleanup', 'remove'], 'both awaits land before the worktree is removed');
});

test('a probe that reaches the broker admission exit is slot_busy with no receipt', async () => {
  const { ctx } = pdriveShim.makeCtx();
  ctx.spawnBounded = async () => ({ code: S.door.ADMISSION_EXIT_CODE, killed: false, output: '' });
  const out = await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: '1\n' }, ctx);
  assert.deepEqual(out, { ok: false, reason: 'slot_busy' });
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, 'nothing was recorded');
});

test('extra_file is written into the worktree before the probe runs', async () => {
  const { ctx, base } = pdriveShim.tempWorktreeCtx();
  const dir = path.join(base, 'worktree');
  const out = await S.door.runProbe({
    kind: 'probe',
    interpreter: 'node',
    script: 'require("./extra.js")\n',
    extra_file: { path: 'sub/extra.js', content: 'module.exports = 1;\n' },
  }, ctx);
  assert.equal(out.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'sub/extra.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(pdriveShim.rowsFor(ctx.db)[0].files_json, 'sub/extra.js', 'the extra file path is recorded');
});

// ===================================================================================================
// The extra_file write never follows a symlink the LANE'S OWN branch committed
//
// The worktree is checked out from the lane's branch — content another model authored — so a
// committed `evil -> /home/<user>` must not carry this host-side write outside the worktree.
// ===================================================================================================

test('a symlinked INTERMEDIATE directory is refused and nothing lands outside the worktree', async () => {
  const { ctx, record, base, dir } = pdriveShim.tempWorktreeCtx();
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(dir, 'evil')); // what a hostile lane branch would have committed
  const out = await S.door.runProbe({
    kind: 'probe',
    interpreter: 'node',
    script: '1\n',
    extra_file: { path: 'evil/x.js', content: 'pwned\n' },
  }, ctx);
  assert.deepEqual(out, { ok: false, reason: 'bad_request', detail: 'extra_file path crosses a symlink' });
  assert.equal(fs.existsSync(path.join(outside, 'x.js')), false, 'nothing was written through the link');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, 'no receipt was written');
  assert.deepEqual(record.removed, [dir], 'the worktree was still removed');
});

test('a symlinked FINAL component is refused and the symlink target is unchanged', async () => {
  const { ctx, base, dir } = pdriveShim.tempWorktreeCtx();
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  const real = path.join(outside, 'real.js');
  fs.writeFileSync(real, 'ORIGINAL\n');
  fs.symlinkSync(real, path.join(dir, 'link.js'));
  const out = await S.door.runProbe({
    kind: 'probe',
    interpreter: 'node',
    script: '1\n',
    extra_file: { path: 'link.js', content: 'REPLACED\n' },
  }, ctx);
  assert.deepEqual(out, { ok: false, reason: 'bad_request', detail: 'extra_file path crosses a symlink' });
  assert.equal(fs.readFileSync(real, 'utf8'), 'ORIGINAL\n', 'the symlink target kept its bytes');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, 'no receipt was written');
});

test('a normal nested extra_file path is written, and only inside the worktree', async () => {
  const { ctx, dir } = pdriveShim.tempWorktreeCtx();
  const out = await S.door.runProbe({
    kind: 'probe',
    interpreter: 'node',
    script: '1\n',
    extra_file: { path: 'deep/nested/file.js', content: 'module.exports = 2;\n' },
  }, ctx);
  assert.equal(out.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'deep/nested/file.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 1, 'the normal path still writes a receipt');
});

// ===================================================================================================
// A file absent at the rev is file_not_at_rev, and nothing runs
// ===================================================================================================

test('a test file absent at the rev is file_not_at_rev and the runner is not called', async () => {
  const { ctx, record, states } = pdriveShim.makeCtx();
  states.gitCode = 1; // `git cat-file -e` says "not here"
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/missing.test.js'] }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'file_not_at_rev');
  assert.match(out.detail, /tests\/missing\.test\.js/);
  assert.equal(record.runs.length, 0, 'runFilesAtRev was never called');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, 'no receipt was written');
  assert.equal(record.gitCalls[0].argv.join(' '), `git cat-file -e ${S.HEAD}:tests/missing.test.js`);
});

test('the existence check runs for EVERY file at EVERY requested rev', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  await S.door.runProbe({ kind: 'test', revs: ['merge_base', 'head'], files: ['a.js', 'b.js'] }, ctx);
  assert.equal(record.gitCalls.length, 4, 'two files x two revs');
  assert.equal(record.runs.length, 2);
});

// ===================================================================================================
// Flag off: door_unavailable, nothing runs
// ===================================================================================================

test('CTM_PROBE_DOOR=0 answers door_unavailable and runs nothing', async () => {
  const { ctx, record } = pdriveShim.makeCtx();
  const previous = process.env.CTM_PROBE_DOOR;
  process.env.CTM_PROBE_DOOR = '0';
  try {
    const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
    assert.deepEqual(out, { ok: false, reason: 'door_unavailable' });
    assert.equal(record.runs.length, 0);
    assert.equal(pdriveShim.rowsFor(ctx.db).length, 0);
    assert.equal(S.door.probeDoorEnabled(), false);
  } finally {
    if (previous === undefined) delete process.env.CTM_PROBE_DOOR; else process.env.CTM_PROBE_DOOR = previous;
  }
  assert.equal(S.door.probeDoorEnabled(), true, 'the flag is read at call time, so it is ON again');
});

// ===================================================================================================
// bad_request table
// ===================================================================================================

test('malformed requests are bad_request and never run anything', async () => {
  const cases = [
    [{}, /kind/],
    [{ kind: 'suite' }, /kind/],
    [{ kind: 'test' }, /files/],
    [{ kind: 'test', files: [] }, /files/],
    [{ kind: 'test', files: ['a', 'b', 'c', 'd', 'e', 'f'] }, /files/],
    [{ kind: 'test', files: ['/etc/passwd'] }, /repo-relative/],
    [{ kind: 'test', files: ['../escape.js'] }, /\.\./],
    [{ kind: 'test', files: ['a.js'], revs: [] }, /revs/],
    [{ kind: 'test', files: ['a.js'], revs: ['head', 'base'] }, /revs/],
    [{ kind: 'test', files: ['a.js'], revs: ['head', 'head'] }, /distinct/],
    [{ kind: 'probe', files: ['a.js'] }, /interpreter/],
    [{ kind: 'probe', interpreter: 'ruby', script: '1' }, /interpreter/],
    [{ kind: 'probe', interpreter: 'node' }, /script/],
    [{ kind: 'probe', interpreter: 'node', script: 'x'.repeat(16 * 1024 + 1) }, /PROBE_SCRIPT_MAX/],
    [{ kind: 'probe', interpreter: 'node', script: '1', extra_file: { path: '/abs', content: 'x' } }, /repo-relative/],
    [{ kind: 'probe', interpreter: 'node', script: '1', extra_file: { path: 'a', content: 'x'.repeat(64 * 1024 + 1) } }, /PROBE_EXTRA_FILE_MAX/],
  ];
  for (const [request, pattern] of cases) {
    const { ctx, record } = pdriveShim.makeCtx();
    const out = await S.door.runProbe(request, ctx);
    assert.equal(out.ok, false, `${JSON.stringify(request)} is refused`);
    assert.equal(out.reason, 'bad_request', `${JSON.stringify(request)} is bad_request`);
    assert.match(out.detail, pattern, `${JSON.stringify(request)} detail names the fault`);
    assert.equal(record.runs.length + record.gitCalls.length, 0, `${JSON.stringify(request)} ran nothing`);
    assert.equal(pdriveShim.rowsFor(ctx.db).length, 0, `${JSON.stringify(request)} wrote no receipt`);
  }
});

test('boundary-valid requests pass validation (not bad_request)', async () => {
  const five = pdriveShim.makeCtx();
  assert.equal((await S.door.runProbe({ kind: 'test', files: ['a', 'b', 'c', 'd', 'e'] }, five.ctx)).ok, true);
  const maxScript = pdriveShim.makeCtx();
  assert.equal((await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: 'x'.repeat(16 * 1024) }, maxScript.ctx)).ok, true);
  const maxExtra = pdriveShim.tempWorktreeCtx();
  assert.equal((await S.door.runProbe({
    kind: 'probe', interpreter: 'node', script: '1', extra_file: { path: 'a', content: 'x'.repeat(64 * 1024) },
  }, maxExtra.ctx)).ok, true);
});

test('validateRequest is exposed and pure', () => {
  assert.equal(S.door.validateRequest({ kind: 'test', files: ['a'] }).ok, true);
  assert.equal(S.door.validateRequest({ kind: 'probe', interpreter: 'sh', script: '' }).ok, true);
  assert.deepEqual(S.door.validateRequest({ kind: 'nope' }).ok, false);
});

// ===================================================================================================
// The receipt records the requesting role + session
// ===================================================================================================

test('the receipt records the requester role and session (and the lane id)', async () => {
  for (const role of ['lead', 'worker', 'reviewer']) {
    const { ctx } = pdriveShim.makeCtx();
    ctx.session = { ...ctx.session, role, id: `sess-${role}`, laneTicketId: `lane-${role}` };
    const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
    assert.equal(out.ok, true);
    const row = pdriveShim.rowsFor(ctx.db, `sess-${role}`)[0];
    assert.equal(row.requester_role, role, 'the requesting role is recorded');
    assert.equal(row.requester_session, `sess-${role}`, 'the requesting session is recorded');
    assert.equal(row.lane_ticket_id, `lane-${role}`);
  }
});

// ===================================================================================================
// The requester role must be right for BOTH worker profiles
// ===================================================================================================
//
// `lib/api/lane-probe.js#ctxFor` used to read `session.role`, which NO create/resume path ever
// writes — so every receipt read `worker`, including a review-profile worker's. The regression, first:
// the old expression on a review-profile record.

test('the pre-fix derivation mislabels a review-profile worker', () => {
  const before = (session) => (['lead', 'worker', 'reviewer'].includes(session.role) ? session.role : 'worker');
  assert.equal(before({ agentRole: 'worker', _workerProfile: 'review' }), 'worker', 'the bug this item fixes');
});

test('roleForSession reads the session record\'s own markers', () => {
  assert.equal(S.api.roleForSession({ agentRole: 'worker', _workerProfile: 'review' }), 'reviewer');
  assert.equal(S.api.roleForSession({ agentRole: 'worker', _workerProfile: 'implementation' }), 'worker');
  assert.equal(S.api.roleForSession({ agentRole: 'worker', _workerProfile: 'legacy' }), 'worker');
  assert.equal(S.api.roleForSession({ agentRole: 'worker' }), 'worker');
  assert.equal(S.api.roleForSession({ agentRole: 'lead' }), 'lead');
  assert.equal(S.api.roleForSession({ role: 'reviewer' }), 'reviewer', 'an explicit role still wins when no marker is present');
  assert.equal(S.api.roleForSession({}), 'worker');
  assert.equal(S.api.roleForSession(null), 'worker');
  assert.equal(S.api.roleForSession(undefined), 'worker');
  for (const record of [{ agentRole: 'worker', _workerProfile: 'review' }, { agentRole: 'worker' }, { agentRole: 'lead' }, {}, { role: 'lead' }]) {
    assert.ok(S.door.REQUESTER_ROLES.includes(S.api.roleForSession(record)), 'every derived role is one the store accepts');
  }
});

test('a review-profile worker session yields requester_role=reviewer end to end', async () => {
  const { ctx } = pdriveShim.makeCtx();
  ctx.session = { ...ctx.session, id: 'sess-review', role: S.api.roleForSession({ agentRole: 'worker', _workerProfile: 'review' }) };
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, true);
  assert.equal(pdriveShim.rowsFor(ctx.db, 'sess-review')[0].requester_role, 'reviewer');
});

test('ctxFor derives the role through roleForSession (source pin)', () => {
  const code = S.maskStringsAndComments(S.readLogicalSource(path.join(S.__dirname, '..', 'lib', 'api', 'lane-probe.js')));
  assert.match(code, /function roleForSession/, 'the derivation is its own named function');
  assert.match(code, /roleForSession\(session\)/, 'the production ctx asks roleForSession');
  assert.match(code, /session\._workerProfile/, 'the review profile is one of the markers it reads');
  assert.match(code, /session\.agentRole/, 'agentRole is the other');
});

// ===================================================================================================
// deps_unavailable / constants
// ===================================================================================================

test('a runner that could not run is deps_unavailable, and no receipt is written', async () => {
  const { ctx } = pdriveShim.makeCtx();
  ctx.runFilesAtRev = async () => ({ ran: false, reason: 'dependency materialization failed', code: null, killed: false, failed: null, output: '' });
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'deps_unavailable');
  assert.match(out.detail, /dependency materialization/);
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0);
});

// ===================================================================================================
// A missing test-kind dependency is NAMED, never a bare runner reason
// and never an empty receipt list
// ===================================================================================================
//
// The `test` kind needs the repo-root dependency doctor and CTM's own suite runner. When one is
// absent the door answers `deps_unavailable` with the FILE in `detail`, before any rev resolution or
// worktree work — the fix for the silent shape (a runner-internal reason, or an empty receipt list).

test('a missing test dep is deps_unavailable naming the file, and nothing runs', async () => {
  const { ctx, record, states } = pdriveShim.makeCtx({ missingTestDeps: async () => ['tools/deps-doctor.js'] });
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.deepEqual(out, { ok: false, reason: 'deps_unavailable', detail: 'test dependency missing: tools/deps-doctor.js' });
  assert.equal('receipts' in out, false, 'never an empty receipt list');
  assert.equal(record.runs.length + record.gitCalls.length, 0, 'the refusal is pre-flight: no runner, no git');
  assert.equal(states.runFilesAtRevResult.code, 0, 'the runner was not called');
  assert.equal(pdriveShim.rowsFor(ctx.db).length, 0);
});

test('both missing deps are named', async () => {
  const { ctx } = pdriveShim.makeCtx({ missingTestDeps: async () => [...S.door.TEST_DEPS_REL] });
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'deps_unavailable');
  assert.equal(out.detail, `test dependencies missing: ${S.door.TEST_DEPS_REL.join(', ')}`);
  assert.match(out.detail, /tools\/deps-doctor\.js/);
  assert.match(out.detail, /packages\/ctm\/bin\/run-test-suite\.js/);
});

test('a probe-kind request is untouched by the test-dep pre-flight', async () => {
  const { ctx } = pdriveShim.makeCtx({ missingTestDeps: async () => ['tools/deps-doctor.js'] });
  const out = await S.door.runProbe({ kind: 'probe', interpreter: 'node', script: '1\n' }, ctx);
  assert.equal(out.ok, true, 'the probe kind needs no repo test runner');
});

test('a ctx without the seam keeps the pre-existing runner verdict', async () => {
  const { ctx } = pdriveShim.makeCtx();
  assert.equal(typeof ctx.missingTestDeps, 'undefined');
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, true, 'the seam is additive — an injected unit ctx is unchanged');
});

test('missingTestDeps names the absent file on a real tree, and none on this repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-deps-'));
  S.TMP_DIRS.push(dir);
  assert.deepEqual(await S.door.missingTestDeps(dir), [...S.door.TEST_DEPS_REL], 'an empty tree is missing both');
  // Lay out the fixture from the door's OWN dependency list (TEST_DEPS_REL), never a re-spelled
  // layout literal — the repo-root bin dir name and the CTM runner path both come from the product.
  fs.mkdirSync(path.dirname(path.join(dir, S.door.TEST_DEPS_REL[0])), { recursive: true });
  fs.writeFileSync(path.join(dir, S.door.TEST_DEPS_REL[0]), '');
  assert.deepEqual(await S.door.missingTestDeps(dir), [S.door.TEST_DEPS_REL[1]]);
  assert.deepEqual(await S.door.missingTestDeps(path.join(S.__dirname, '..', '..', '..')), [], 'this repo carries both');
});

test('an unresolvable rev is deps_unavailable', async () => {
  const { ctx } = pdriveShim.makeCtx({ resolveRevs: async () => ({ head: '', merge_base: S.BASE }) });
  const out = await S.door.runProbe({ kind: 'test', files: ['tests/a.test.js'] }, ctx);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'deps_unavailable');
  assert.match(out.detail, /head/);
});

test('PROBE_CALLS_MAX is 8 and PROBE_WALL_MS is the imported focused-test wall', () => {
  assert.equal(S.door.PROBE_CALLS_MAX, 8);
  assert.equal(S.door.PROBE_WALL_MS, require('../../../../../tools/fast-precommit').DEFAULTS.testBudgetMs);
  assert.equal(S.door.PROBE_WALL_MS, 600_000);
});

// 2026-11-29: the public runtime closure (create-memda's `public runtime closure` phase)
// refuses a relative load from `packages/ctm/lib/**` into the repo-root `bin/`, because the
// payload carries the former and not the latter. The door therefore COPIES the two numbers it used
// to import, and this test is what keeps the copies honest: tests are not payload, so this file may
// require the real modules (the sanctioned pattern -- copy the constant, pin it to its source).
test('the copied door constants still equal the repo-root modules they came from', () => {
  const fastPrecommit = require('../../../../../tools/fast-precommit');
  assert.equal(S.door.PROBE_WALL_MS, fastPrecommit.DEFAULTS.testBudgetMs);
  assert.equal(S.door.ADMISSION_EXIT_CODE, fastPrecommit.ADMISSION_EXIT_CODE);
  assert.equal(S.door.PROBE_TEST_DEADLINE_CAP_MS, 900_000);
  // The door's runCheck copies runCheck's own output cap and kill grace (no import -- the
  // repo-root bin/ is not in the payload); pin both to their source.
  assert.equal(S.door.RUN_CHECK_OUTPUT_CAP, 256 * 1024);
  assert.equal(S.door.RUN_CHECK_KILL_GRACE_MS, fastPrecommit.DEFAULTS.killGraceMs);
  // The probe sandbox's wall is tools/lib-test-env.js's unit per-file budget, imported (sandbox.js is
  // admitted by an existing `tools/lib-test-env` overlay record) and pinned here all the same.
  const { TIER_FILE_TIMEOUT_MS } = require('../../../../../tools/lib-test-env');
  assert.equal(require('../../../lib/lane-probe/sandbox').PROBE_DEADLINE_MS, TIER_FILE_TIMEOUT_MS.unit);
});

test('readBudget counts only this session and this generation', () => {
  const { ctx } = pdriveShim.makeCtx();
  ctx.session.generationStartedAt = 0;
  ctx.db.prepare(`INSERT INTO probe_receipts (id, requester_session, requester_role, kind, rev_label, rev_sha,
    duration_ms, output_tail, output_sha256, created_at) VALUES
    ('PR-0000000000c1','sess-probe','reviewer','probe','head',?, 10, '', 'x', 5),
    ('PR-0000000000c2','other','reviewer','probe','head',?, 999, '', 'x', 5)`).run(S.HEAD, S.HEAD);
  const budget = S.door.readBudget(ctx);
  assert.equal(budget.calls, 1, 'the other session is not counted');
  assert.equal(budget.wallMs, 10);
  assert.ok(S.lookupReceipts(ctx.db, ['PR-0000000000c1']).size === 1);
});

// ===================================================================================================
// The HTTP surface: POST /api/lane-probe/run (lib/api/lane-probe.js)
// ===================================================================================================
//
// The handlers are called DIRECTLY with synthetic req/res objects (the same shape the chrome-door API
// test uses), so this section binds NO socket at all: never 3456/3457, never any CTM port. That keeps
// the file in the unit tier (tools/tier-placement-lint.js flags a real `.listen(` as e2e) while still
// exercising the whole route: the loopback gate, the capability-file token resolution, the 128 KiB
// body cap, the flag reply, and the door call through its own injected seams.
//
// The brief said "in-process server on an ephemeral port"; this drives the same handler one layer
// lower, which is strictly safer (no port) and the repo's own precedent for a door route test. If a
// real-socket round trip is wanted, the repo-consistent home is tests-integration/ (chrome-door-api).
//
// The token store is a REAL on-disk store in a mkdtemp dir (mode assertions in the hygiene style); the
// door ctx is a stub, because the door's own behaviour is asserted by the cases above.


S.ROUTE_HEAD = 'c'.repeat(40);

S.routeTokenDir = undefined;
S.routeStore = undefined;
S.routeToken = undefined;

test.before(async () => {
  S.routeTokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-tokens-'));
  S.routeStore = S.probeTokens.createProbeTokenStore({ dir: S.routeTokenDir });
  ({ token: S.routeToken } = await S.routeStore.mint(ROUTE_SESSION));
  S.api.configure({ tokenStore: S.routeStore, enabled: () => true, ctxFor: () => pdriveShim.routeStubCtx() });
});

test.after(() => {
  S.api._resetForTests();
  fs.rmSync(S.routeTokenDir, { recursive: true, force: true });
});

// A test's own deadline/grace for the escalation case; production keeps RUN_CHECK_KILL_GRACE_MS.



S.describe('the door spawns via process-launch, never child_process', () => {
  S.it('door.js names no child_process and requires process-launch', () => {
    const source = fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'lane-probe', 'door.js'), 'utf8');
    assert.doesNotMatch(source, /child_process/, 'the door must not spawn on the main thread');
    assert.match(source, /require\('\.\.\/process-launch'\)/);
  });

  S.it('runCheck keeps fast-precommit#runCheck\'s result shape exactly', async () => {
    const { spawnStreaming, calls } = pdriveShim.fakeLauncher((call, opts) => {
      opts.onChunk('stdout', Buffer.from('hello '));
      opts.onChunk('stderr', Buffer.from('world\n'));
      setImmediate(() => call.settle({ code: 0, signal: null, error: null }));
    });
    const runCheck = S.door.makeBrokeredRunCheck({ spawnStreaming });
    const result = await runCheck({ name: 'probe-run', argv: ['git', 'rev-parse', 'HEAD'], cwd: '/tmp', deadlineMs: 0, env: {} });

    assert.deepEqual(Object.keys(result).sort(), ['code', 'killed', 'name', 'output', 'seconds', 'signal']);
    assert.equal(result.name, 'probe-run');
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
    assert.equal(result.killed, false);
    assert.equal(result.output, 'hello world\n');
    assert.ok(Number.isFinite(result.seconds));
    // The launch reached the injected launcher with argv split into file + args.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'git');
    assert.deepEqual(calls[0].args, ['rev-parse', 'HEAD']);
    assert.equal(calls[0].opts.cwd, '/tmp');
    assert.equal(typeof calls[0].opts.onChunk, 'function');
  });

  S.it('output is the FIRST 256 KiB of stdout+stderr', async () => {
    const CHUNK = 64 * 1024;
    const { spawnStreaming } = pdriveShim.fakeLauncher((call, opts) => {
      for (let i = 0; i < 6; i += 1) opts.onChunk('stdout', Buffer.alloc(CHUNK, 0x61)); // 384 KiB of 'a'
      for (let i = 0; i < 2; i += 1) opts.onChunk('stderr', Buffer.alloc(CHUNK, 0x62)); // 128 KiB of 'b'
      setImmediate(() => call.settle({ code: 0, signal: null, error: null }));
    });
    const runCheck = S.door.makeBrokeredRunCheck({ spawnStreaming });
    const result = await runCheck({ name: 'x', argv: ['true'], cwd: '/tmp', deadlineMs: 0, env: {} });

    assert.equal(S.door.RUN_CHECK_OUTPUT_CAP, 256 * 1024);
    assert.equal(result.output.length, S.door.RUN_CHECK_OUTPUT_CAP, 'the cap is the first 256 KiB');
    assert.equal(result.output.startsWith('aa'), true, 'the oldest bytes are kept (the head is a-run)');
    assert.equal(result.output.endsWith('aa'), true, 'the newest bytes are dropped, never the head');
    assert.equal(result.output.replace(/[^a]/g, '').length, 256 * 1024, 'all 256 KiB kept are the a-run');
  });

  S.it('the deadline kills the WHOLE group: SIGTERM, then SIGKILL after the grace', async () => {
    const { spawnStreaming, calls } = pdriveShim.fakeLauncher((call) => {
      // A group that ignores SIGTERM (a shell's grandchild holding the pipes open) and dies only on
      // SIGKILL -- exactly what the escalation exists for.
      call.onKill = (signal) => {
        if (signal === 'SIGKILL') call.settle({ code: null, signal: 'SIGKILL', error: null });
      };
    });
    const runCheck = S.door.makeBrokeredRunCheck({ spawnStreaming, killGraceMs: ESCALATION_GRACE_MS });
    const result = await runCheck({ name: 'probe-run', argv: ['sh', '-c', 'sleep 60'], cwd: '/tmp', deadlineMs: ESCALATION_DEADLINE_MS, env: {} });

    assert.deepEqual(calls[0].kills, ['SIGTERM', 'SIGKILL'], 'SIGTERM first, SIGKILL after the grace');
    assert.equal(result.killed, true);
    assert.equal(result.code, 1, 'a signal death is code 1, as runCheck reported (code null -> 1)');
    assert.equal(result.signal, 'SIGKILL');
  });

  S.it('a launcher that throws resolves code 127 and never rejects', async () => {
    const runCheck = S.door.makeBrokeredRunCheck({ spawnStreaming: () => { throw new Error('cannot spawn'); } });
    const result = await runCheck({ name: 'x', argv: ['nope'], cwd: '/tmp', deadlineMs: 10, env: {} });
    assert.equal(result.code, 127);
    assert.match(result.output, /could not start nope: cannot spawn/);
  });

  S.it('a launch failure (error result) resolves, never rejects (broker death)', async () => {
    const { spawnStreaming } = pdriveShim.fakeLauncher((call) => {
      setImmediate(() => call.settle({ code: null, signal: null, error: new Error('CTM_SPAWN_BROKER_EXITED') }));
    });
    const runCheck = S.door.makeBrokeredRunCheck({ spawnStreaming });
    const result = await runCheck({ name: 'x', argv: ['true'], cwd: '/tmp', deadlineMs: 0, env: {} });
    assert.equal(result.code, 127);
    assert.match(result.output, /CTM_SPAWN_BROKER_EXITED/);
  });

  S.it('productionContext routes runGit and spawnBounded through the injected launcher', async () => {
    const { spawnStreaming, calls } = pdriveShim.fakeLauncher((call) => {
      setImmediate(() => call.settle({ code: 0, signal: null, error: null }));
    });
    const ctx = S.door.productionContext(
      { id: 'sess-cb', role: 'worker', cwd: os.tmpdir() },
      { spawnStreaming, privateTmpRoot: os.tmpdir() },
    );
    const git = await ctx.runGit({ name: 'probe-rev-head', argv: ['git', 'rev-parse', 'HEAD'], cwd: os.tmpdir(), deadlineMs: 1000 });
    const run = await ctx.spawnBounded(['true'], { deadlineMs: 1000 });
    assert.equal(git.code, 0);
    assert.equal(run.code, 0);
    assert.deepEqual(calls.map((call) => call.file), ['git', 'true'], 'both seams ride process-launch.spawnStreaming');
  });
});

S.describe('route: POST /api/lane-probe/run', () => {
  // =================================================================================================
  // Auth matrix — no token 401, wrong token 401, good token 200
  // =================================================================================================

  S.it('auth: no token is 401 probe_token_invalid', async () => {
    const { status, json } = await pdriveShim.callRoute({ body: JSON.stringify({ kind: 'test', files: ['tests/a.test.js'] }) });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: a wrong token is 401 probe_token_invalid', async () => {
    const { status, json } = await pdriveShim.callRoute({ token: 'not-a-real-token', body: JSON.stringify({ kind: 'test', files: ['tests/a.test.js'] }) });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: the minted token is admitted and the request runs (200 ok)', async () => {
    const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: JSON.stringify({ kind: 'test', files: ['tests/a.test.js'] }) });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.receipts.length, 1);
    assert.equal(json.receipts[0].exit, 0);
  });

  S.it('auth: a body `session` field never names another session (the token IS the identity)', async () => {
    const { status, json } = await pdriveShim.callRoute({
      token: 'wrong',
      body: JSON.stringify({ kind: 'test', session: ROUTE_SESSION, files: ['tests/a.test.js'] }),
    });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: the loopback gate refuses a non-loopback socket with 401', async () => {
    const { status, json } = await pdriveShim.callRoute({
      token: S.routeToken,
      remoteAddress: '10.1.2.3',
      body: JSON.stringify({ kind: 'test', files: ['tests/a.test.js'] }),
    });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  S.it('auth: the gate order is loopback first — a non-loopback socket is refused even without a token', async () => {
    const { status, json } = await pdriveShim.callRoute({ remoteAddress: '::ffff:8.8.8.8', body: JSON.stringify({ kind: 'test', files: ['a.js'] }) });
    assert.equal(status, 401);
    assert.equal(json.reason, 'probe_token_invalid');
  });

  // =================================================================================================
  // Body handling
  // =================================================================================================

  S.it('body: a body over 128 KiB is 413 bad_request', async () => {
    const raw = 'x'.repeat(S.api.MAX_BODY_BYTES + 16);
    const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: raw });
    assert.equal(status, 413);
    assert.equal(json.reason, 'bad_request');
    assert.match(json.detail, /exceeds/);
  });

  S.it('body: non-JSON is 400 bad_request', async () => {
    const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: 'this is not json' });
    assert.equal(status, 400);
    assert.equal(json.reason, 'bad_request');
  });

  S.it('body: a malformed request reaches the door and comes back as 200 bad_request', async () => {
    const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: JSON.stringify({ kind: 'nope' }) });
    assert.equal(status, 200);
    assert.equal(json.ok, false);
    assert.equal(json.reason, 'bad_request');
  });

  S.it('body: an empty body is treated as an empty object, not a parse failure', async () => {
    const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: '' });
    assert.equal(status, 200);
    assert.equal(json.reason, 'bad_request', 'an empty body has no kind');
  });

  // =================================================================================================
  // Flag off
  // =================================================================================================

  S.it('flag: with the door disabled the route answers 200 door_unavailable and runs nothing', async () => {
    S.api.configure({ enabled: () => false });
    try {
      const { status, json } = await pdriveShim.callRoute({ token: S.routeToken, body: JSON.stringify({ kind: 'test', files: ['tests/a.test.js'] }) });
      assert.equal(status, 200);
      assert.equal(json.ok, false);
      assert.equal(json.reason, 'door_unavailable');
    } finally {
      S.api.configure({ enabled: () => true });
    }
  });

  S.it('flag: CTM_PROBE_DOOR is read at CALL time (the door flag and the route fallback)', () => {
    const previous = process.env.CTM_PROBE_DOOR;
    process.env.CTM_PROBE_DOOR = '0';
    try {
      assert.equal(S.door.probeDoorEnabled(), false);
      S.api._resetForTests();
      assert.equal(S.api.enabled(), false, 'with no injected seam the route reads CTM_PROBE_DOOR');
    } finally {
      if (previous === undefined) delete process.env.CTM_PROBE_DOOR; else process.env.CTM_PROBE_DOOR = previous;
      S.api.configure({ tokenStore: S.routeStore, enabled: () => true, ctxFor: () => pdriveShim.routeStubCtx() });
    }
    assert.equal(S.door.probeDoorEnabled(), true, 'the flag is ON again after restore');
    assert.equal(S.api.enabled(), true);
  });

  // =================================================================================================
  // Token store: capability-file discipline
  // =================================================================================================

  S.it('tokens: mint writes a 0600 file under a 0700 dir and resolve() maps it back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-store-'));
    try {
      const local = S.probeTokens.createProbeTokenStore({ dir });
      const { token, file } = await local.mint('sess-a');
      assert.equal(typeof token, 'string');
      assert.ok(token.length >= 32);
      assert.equal(file, path.join(dir, 'sess-a'));
      assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the token file is 0600');
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'the token dir is 0700');
      assert.equal(await local.resolve(token), 'sess-a');
      assert.equal(await local.resolve('nope'), null);
      assert.equal(await local.resolve(''), null);
      assert.equal(await local.revoke('sess-a'), true);
      assert.equal(await local.resolve(token), null, 'a revoked token resolves to nothing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.it('tokens: mint is idempotent (a resume never rotates a live token)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-store-'));
    try {
      const local = S.probeTokens.createProbeTokenStore({ dir });
      const first = await local.mint('sess-a');
      const second = await local.mint('sess-a');
      assert.equal(second.token, first.token);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.it('tokens: a session id that could escape the token dir is refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-store-'));
    try {
      const local = S.probeTokens.createProbeTokenStore({ dir });
      for (const bad of ['../evil', 'a/b', '', 'x'.repeat(129)]) {
        await assert.rejects(() => local.mint(bad), (error) => error.code === 'probe_token_invalid');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.it('tokens: the process-wide helpers and the route constants exist', () => {
    assert.equal(typeof S.probeTokens.mintProbeToken, 'function');
    assert.equal(typeof S.probeTokens.resolveProbeToken, 'function');
    assert.equal(S.api.TOKEN_HEADER, 'x-ctm-probe-token');
    assert.equal(S.api.MAX_BODY_BYTES, 128 * 1024);
    assert.equal(typeof S.api.register, 'function');
  });

  // =================================================================================================
  // Registration
  // =================================================================================================

  // The api-router binding is an INJECTED seam: this module holds no `../api-router`
  // require, because tools/test-impact-graph.js counts every static `require()` call site in a file and
  // that edge would push five files over the test-reach hub ceiling. The two
  // facts below are the seam's contract: an unconfigured `register()` is a loud refusal (never a
  // silent no-op that leaves the route out of the table), and a configured one is idempotent.

  S.it('register: refuses with a named Error when the registerApiRoutes seam was not configured', () => {
    S.api._resetRegistrationForTests();
    S.api.configure({ registerApiRoutes: null });
    assert.throws(
      () => S.api.register(),
      /configure\(\{ registerApiRoutes \}\) must be called before register\(\)/,
      'an unconfigured register() names its fix rather than failing later at dispatch',
    );
    S.api._resetRegistrationForTests();
  });

  S.it('register: is idempotent (a second call is a no-op, not a duplicate-route throw)', () => {
    const calls = [];
    S.api.configure({ registerApiRoutes: (group, rows) => calls.push({ group, rows }) });
    try {
      S.api._resetRegistrationForTests();
      S.api.register();
      S.api.register();
      assert.equal(calls.length, 1, 'the table is written exactly once across two register() calls');
      assert.equal(calls[0].group, 'lane-probe', 'the route group the api-router keys on');
      assert.deepEqual(
        calls[0].rows.map((row) => `${row.method} ${row.path}`),
        ['POST /api/lane-probe/run', 'POST /api/lane-probe/related'],
        'the two door routes (/related beside /run)',
      );
      // The route-table union is asserted by tests-integration/api-router-parity.test.js.
    } finally {
      S.api._resetRegistrationForTests();
      S.api.configure({ registerApiRoutes: null });
    }
  });
});

// ===================================================================================================
// route: POST /api/lane-probe/related
// ===================================================================================================
//
// The route reuses the SAME `_admit` and per-session `ctxFor` as `/run`, computes the related list on
// the session row's cwd through the real async git runner (the lint covers it), and answers
// `related_sites_disabled` when CTM_RELATED_SITES is off. The repo below is a REAL temp git
// repo (from tests/helpers/git-repo-fixture.js): the case needs a non-empty list, and a stub would not
// prove the runner resolves.

S.relatedRepos = S.makeRepoTracker();
S.relatedScratch = [];
test.after(() => {
  S.relatedRepos.cleanup();
  for (const dir of S.relatedScratch) fs.rmSync(dir, { recursive: true, force: true });
});