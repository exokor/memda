'use strict';

// The release point and the boot sweep for a worker's private TMPDIR root
// (lib/worker-tmp-root.js).
//
//   * Release: recordTerminal -- the one sink every worker terminal stamp reaches -- releases the
//     worker's own root and records the outcome on the terminal record. Every refusal (a missing
//     root, a refused containment check, an unmovable entry, a non-UUID id) is a reason, never a
//     throw: cleanup must not be able to fail a terminal stamp.
//   * Sweep: after the boot retire pass, every root whose worker row is not live is swept and a
//     live worker's root is left alone.
//
//
// The real `/tmp/ctmworkers<uid>` parent and the real host TMPDIR are NEVER touched here: every case
// runs under a private `fs.mkdtempSync(path.join(os.tmpdir(), 'wtrs-'))` sandbox removed in
// `t.after`, and the parent handed to the code is a fresh child of that sandbox.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { recordTerminal, terminalJournalSettled } = require('../lib/session-create/worker-ledger');
const { createBootRetire } = require('../lib/session-create/worker-boot-retire');
const { classifyFailure } = require('../lib/worker-failure-classify');
const {
  workerTmpRootName,
  releaseWorkerTmpRoot,
  sweepWorkerTmpRoots,
  drainWorkerTmpRemovals,
  WORKER_TMP_TRASH_RE,
} = require('../lib/worker-tmp-root');

// A private, self-cleaning sandbox (H-7's sanctioned shape: derived from os.tmpdir()/mkdtempSync,
// never a relative literal, never process.cwd()).
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtrs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The worker parent for a case: a private 0700 child of the sandbox (never /tmp/ctmworkers<uid>).
function workerParent(t) {
  const parent = path.join(sandbox(t), 'parent');
  fs.mkdirSync(parent, { mode: 0o700 });
  return parent;
}

// A worker root `W<id12>` holding one file -- the scratch a worker wrote before it ended.
function makeRoot(parent, ctmSessionId) {
  const root = path.join(parent, workerTmpRootName(ctmSessionId));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, 'f'), 'scratch');
  return root;
}

// The minimal args recordTerminal's record-writing call uses: `first: true` is what
// markWorkerTerminal passes as `'terminal_at' in patch` (delegate-worker.js:1290).
function terminalArgs(ctmSessionId, dataDir, extra = {}) {
  return {
    ctmSessionId, first: true, dataDir,
    row: { generation: 1, agent: 'claude' }, recipe: {}, runtime: {}, observer: null,
    terminalStatus: 'exited', failure: null, nowMs: Date.now(),
    ...extra,
  };
}

function sentinelPath(dataDir, ctmSessionId) {
  return path.join(dataDir, 'worker-reports', `${ctmSessionId}.terminal.json`);
}

// The boot-retire factory with every surface injected as a stub: the file's existing seam, so the
// sweep is driven exactly the way the boot pass drives the rest of this module. Concrete
// dependencies are irrelevant to the sweep (it uses no injected surface).
function makeFactory() {
  return createBootRetire({
    getWorkerStatus: () => ({ status: 'exited' }),
    markWorkerTerminal: () => {},
    classifyFailure,
    killSessionProcess: () => {},
    readWorkerRuntime: () => null,
    failureForGeneration: () => null,
    getWorkerSession: () => null,
    probeLive: async () => false,
    attachProgressGuard: () => {},
    readLaunchRecipe: () => ({}),
  });
}

async function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { await fn(); } finally { console.log = original; }
  return lines;
}

// Run a body with console.log/console.warn swallowed, for the cases whose expected path warns (a
// non-UUID id cannot be journaled) or whose one result line is not the assertion.
async function quietly(fn) {
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try { return await fn(); } finally { console.log = originalLog; console.warn = originalWarn; }
}

// ---------------------------------------------------------------------------------------------
// Release at the terminal record.
// ---------------------------------------------------------------------------------------------

test('recordTerminal releases this worker\'s root, leaves another worker\'s root alone, and records the outcome', async (t) => {
  const parent = workerParent(t);
  const dataDir = sandbox(t);
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const mine = makeRoot(parent, id);
  const theirs = makeRoot(parent, other);

  const evidence = recordTerminal(terminalArgs(id, dataDir, { workerTmpRoot: { parent } }));

  assert.equal(fs.existsSync(mine), false, "the worker's own root is gone");
  assert.equal(fs.existsSync(theirs), true, "another worker's root is never touched");
  assert.deepEqual(evidence.tmp_root, { removed: true, reason: 'removed' }, 'the release outcome is on the terminal evidence');
  // The record itself is unchanged: the flat numerics the receipt reads are all still there.
  assert.equal(evidence.terminal_code, '');
  assert.equal(evidence.lease, null);

  await terminalJournalSettled();
  const sentinel = JSON.parse(fs.readFileSync(sentinelPath(dataDir, id), 'utf8'));
  assert.deepEqual(sentinel.tmp_root, { removed: true, reason: 'removed' }, 'the durable terminal record carries the release outcome');
  assert.equal(sentinel.ctm_session_id, id);
});

test('a release that fails (EACCES) still completes the terminal record normally', async (t) => {
  const parent = workerParent(t);
  const dataDir = sandbox(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);
  // An fsImpl whose rename is refused: the containment checks pass and renameSync throws EACCES, the
  // case the terminal stamp has to survive (the earlier code threw from rmSync here).
  const fsImpl = {
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
    realpathSync: (p) => p,
    renameSync: () => { const error = new Error('permission denied'); error.code = 'EACCES'; throw error; },
  };

  const evidence = recordTerminal(terminalArgs(id, dataDir, { workerTmpRoot: { parent, fsImpl } }));

  assert.deepEqual(evidence.tmp_root, { removed: false, reason: 'error:EACCES' });
  assert.equal(fs.existsSync(root), true, 'a refused removal leaves the root in place');
  assert.equal(evidence.budget_used, null, 'the flat terminal evidence is still produced');
  await terminalJournalSettled();
  const sentinel = JSON.parse(fs.readFileSync(sentinelPath(dataDir, id), 'utf8'));
  assert.deepEqual(sentinel.tmp_root, { removed: false, reason: 'error:EACCES' });
  assert.equal(sentinel.status, 'exited', 'the terminal record is written exactly as before');
});

test('a root that was never created reports "absent" and the terminal record still completes', async (t) => {
  const parent = workerParent(t);
  const dataDir = sandbox(t);
  const id = crypto.randomUUID();

  const evidence = recordTerminal(terminalArgs(id, dataDir, { workerTmpRoot: { parent } }));

  assert.deepEqual(evidence.tmp_root, { removed: false, reason: 'absent' });
  await terminalJournalSettled();
  assert.equal(fs.existsSync(sentinelPath(dataDir, id)), true, 'the terminal record lands anyway');
});

test('a non-UUID session id is refused as invalid-id and never throws', async (t) => {
  const parent = workerParent(t);
  const dataDir = sandbox(t);
  // journalTerminal legitimately refuses a non-UUID budget identity (and says so on stderr), so the
  // expected warning is swallowed here rather than left in the run's output.
  await quietly(async () => {
    const evidence = recordTerminal(terminalArgs('not-a-uuid', dataDir, { workerTmpRoot: { parent } }));
    assert.deepEqual(evidence.tmp_root, { removed: false, reason: 'invalid-id' });
    const evidence2 = recordTerminal(terminalArgs(undefined, dataDir, { workerTmpRoot: { parent } }));
    assert.deepEqual(evidence2.tmp_root, { removed: false, reason: 'invalid-id' });
    await terminalJournalSettled();
  });
});

test('only the record-writing call releases -- a repeat stamp for an already-terminal row leaves the root alone', async (t) => {
  const parent = workerParent(t);
  const dataDir = sandbox(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);

  // `first: false` is markWorkerTerminal's repeat/duplicate call ('terminal_at' already on the row).
  // After a resume reopens the generation window the same path is the successor generation's live
  // root, so a repeat call must not delete it.
  const evidence = recordTerminal({
    ctmSessionId: id, first: false, dataDir,
    row: { generation: 1, agent: 'claude' }, recipe: {}, runtime: {}, observer: null,
    terminalStatus: 'exited', failure: null, nowMs: Date.now(), workerTmpRoot: { parent },
  });

  assert.equal(fs.existsSync(root), true, 'a non-record-writing call releases nothing');
  assert.equal(evidence.tmp_root, null);
  await terminalJournalSettled();
});

// ---------------------------------------------------------------------------------------------
// Sweep at boot.
// ---------------------------------------------------------------------------------------------

test('the boot sweep removes terminal and unknown roots, keeps the live worker\'s root', async (t) => {
  const parent = workerParent(t);
  const liveId = crypto.randomUUID();
  const lostId = crypto.randomUUID();
  const unknownId = crypto.randomUUID();
  const live = makeRoot(parent, liveId);
  const lost = makeRoot(parent, lostId);
  const unknown = makeRoot(parent, unknownId);
  fs.writeFileSync(path.join(parent, 'keep.txt'), 'not a worker root');
  fs.mkdirSync(path.join(parent, 'Nabc123'), { mode: 0o700 });

  // The boot list read AFTER the pass: A was kept running, B the pass stamped terminal. C has no row
  // at all (a leftover from a SIGKILLed CTM).
  const rows = [
    { ctm_session_id: liveId, terminal_at: '' },
    { ctm_session_id: lostId, terminal_at: '2026-11-11T00:00:00.000Z' },
  ];

  let result = null;
  const lines = await captureLogs(async () => { result = makeFactory().sweepWorkerTmpRootsAfterBoot({ rows, parent }); });

  assert.deepEqual(result, { scanned: 3, removed: 2, kept: 1, trashReclaimed: 0 }, 'exactly the three W-named children are scanned');
  assert.equal(fs.existsSync(live), true, "a live worker's root is never touched");
  assert.equal(fs.existsSync(lost), false, 'a terminal worker\'s root is swept');
  assert.equal(fs.existsSync(unknown), false, 'a root with no worker row at all is swept');
  assert.equal(fs.existsSync(path.join(parent, 'keep.txt')), true, 'a name outside W<12 hex> is never touched');
  assert.equal(fs.existsSync(path.join(parent, 'Nabc123')), true, 'the run-root name shape is never touched');
  assert.ok(lines.some((line) => line === '[delegate-worker] worker tmp sweep: scanned=3 removed=2 kept=1'),
    `the one result line is printed verbatim; got ${JSON.stringify(lines)}`);
});

test('an empty worker list sweeps every matching root (the SIGKILLed-CTM case) and no others', async (t) => {
  const parent = workerParent(t);
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const rootA = makeRoot(parent, a);
  const rootB = makeRoot(parent, b);
  fs.writeFileSync(path.join(parent, 'keep.txt'), 'x');

  const result = await quietly(async () => makeFactory().sweepWorkerTmpRootsAfterBoot({ rows: [], parent }));

  assert.deepEqual(result, { scanned: 2, removed: 2, kept: 0, trashReclaimed: 0 });
  assert.equal(fs.existsSync(rootA), false);
  assert.equal(fs.existsSync(rootB), false);
  assert.equal(fs.existsSync(path.join(parent, 'keep.txt')), true);
});

test('an absent parent is a no-op and never throws', async (t) => {
  const parent = path.join(sandbox(t), 'never-created');
  let result = null;
  const lines = await captureLogs(async () => { result = makeFactory().sweepWorkerTmpRootsAfterBoot({ rows: [{ ctm_session_id: crypto.randomUUID() }], parent }); });
  assert.deepEqual(result, { scanned: 0, removed: 0, kept: 0, trashReclaimed: 0 });
  assert.ok(lines.some((line) => line.endsWith('scanned=0 removed=0 kept=0')), 'the sweep still reports once');
  assert.equal(fs.existsSync(parent), false, 'the sweep never creates the parent');
});

test('a missing `rows` argument is refused loudly (never "sweep everything")', async (t) => {
  const parent = workerParent(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);
  const factory = makeFactory();
  assert.throws(() => factory.sweepWorkerTmpRootsAfterBoot({ parent }), /requires the post-pass worker rows/);
  assert.throws(() => factory.sweepWorkerTmpRootsAfterBoot(), TypeError);
  assert.equal(fs.existsSync(root), true, 'a refused call never deletes anything');
  // `rows: []` stays legal and means "no worker rows" (the SIGKILLed-CTM case above).
  await quietly(async () => { factory.sweepWorkerTmpRootsAfterBoot({ rows: [], parent }); });
  assert.equal(fs.existsSync(root), false);
});

test('a row without a terminal stamp keeps its root even when it is the only row', async (t) => {
  const parent = workerParent(t);
  const keptId = crypto.randomUUID();
  const root = makeRoot(parent, keptId);
  const result = await quietly(async () => makeFactory().sweepWorkerTmpRootsAfterBoot({ rows: [{ ctm_session_id: keptId }], parent }));
  assert.deepEqual(result, { scanned: 1, removed: 0, kept: 1, trashReclaimed: 0 }, 'a missing terminal_at means live');
  assert.equal(fs.existsSync(root), true);
});

// ---------------------------------------------------------------------------------------------
// The release renames the root off the main thread and deletes it in the background, and the sweep
// reclaims a trash tree a crash left behind.
// ---------------------------------------------------------------------------------------------

test('lib/worker-tmp-root.js contains no synchronous recursive rm', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'worker-tmp-root.js'), 'utf8');
  assert.equal(source.includes('rmSync('), false, 'the recursive synchronous delete must be gone from the file');
});

test('release of a 2,000-file tree frees the name synchronously with a tree-size-independent sync cost and no rmSync', async (t) => {
  const parent = workerParent(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);
  // 20 directories x 100 files = 2,000 files, the size that made the old recursive delete block the
  // event loop for seconds.
  for (let d = 0; d < 20; d += 1) {
    const dir = path.join(root, `d${d}`);
    fs.mkdirSync(dir);
    for (let f = 0; f < 100; f += 1) fs.writeFileSync(path.join(dir, `f${f}`), 'x');
  }

  // Mechanism, not wall clock: count every synchronous fs call the release makes. The old recursive
  // delete walked the tree (thousands of sync calls); the rename path makes a fixed handful
  // (lstat + realpath x2 + rename) whatever the tree size, and hands the delete to promises.rm.
  const syncCalls = [];
  const asyncRm = [];
  const fsImpl = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'promises') {
        return { ...fs.promises, rm: (p, opts) => { asyncRm.push(p); return fs.promises.rm(p, opts); } };
      }
      const value = target[prop];
      if (typeof value === 'function' && /Sync$/.test(String(prop))) {
        return (...args) => { syncCalls.push(String(prop)); return value.apply(target, args); };
      }
      return value;
    },
  });

  const outcome = releaseWorkerTmpRoot(id, { parent, fsImpl });

  assert.deepEqual(outcome, { removed: true, reason: 'removed' });
  assert.equal(fs.existsSync(root), false, 'the root name is freed on return');
  assert.equal(syncCalls.includes('rmSync'), false, `no rmSync on the release path (calls: ${syncCalls.join(',')})`);
  assert.equal(syncCalls.includes('readdirSync'), false, 'the release never walks the tree synchronously');
  assert.ok(syncCalls.length <= 6, `fixed sync cost, independent of the 2,000-file tree (calls: ${syncCalls.join(',')})`);
  assert.equal(asyncRm.length, 1, 'exactly one background delete was started');
  assert.match(path.basename(asyncRm[0]), WORKER_TMP_TRASH_RE, 'the background delete targets the renamed trash entry');

  const drained = await drainWorkerTmpRemovals();
  assert.ok(drained.settled >= 1, 'the release started at least one tracked background delete');
  assert.equal(fs.readdirSync(parent).filter((entry) => entry.startsWith('.trash-')).length, 0,
    'no .trash- entry remains after the drain');
});

test('a resumed root recreated at the same name survives the background delete', async (t) => {
  const parent = workerParent(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);
  fs.writeFileSync(path.join(root, 'old'), 'old');

  assert.deepEqual(releaseWorkerTmpRoot(id, { parent }), { removed: true, reason: 'removed' });
  // The resume path: the same name is recreated and written before the trash delete runs.
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'new'), 'new');

  await drainWorkerTmpRemovals();
  assert.equal(fs.existsSync(path.join(root, 'new')), true, 'the resumed root and its file survive the drain');
  assert.equal(fs.readFileSync(path.join(root, 'new'), 'utf8'), 'new');
});

test('a failed rename starts no delete; a rejected background delete is reported once and counted by the drain', async (t) => {
  const parent = workerParent(t);
  const id = crypto.randomUUID();
  const root = makeRoot(parent, id);
  await drainWorkerTmpRemovals();

  // 1. renameSync throws EACCES: refused, and NO delete is started.
  let rmCalls = 0;
  const renameFails = {
    lstatSync: (p) => fs.lstatSync(p),
    realpathSync: (p) => fs.realpathSync(p),
    renameSync: () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; },
    promises: { rm: () => { rmCalls += 1; return Promise.resolve(); } },
  };
  assert.deepEqual(releaseWorkerTmpRoot(id, { parent, fsImpl: renameFails }), { removed: false, reason: 'error:EACCES' });
  assert.equal(rmCalls, 0, 'no background delete is started when the rename fails');
  assert.equal(fs.existsSync(root), true, 'the root is left for the sweep to retry');

  // 2. promises.rm rejects: release still reports removed, one warning, drain counts failed:1.
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    const rmFails = {
      lstatSync: (p) => fs.lstatSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      renameSync: (from, to) => fs.renameSync(from, to),
      promises: { rm: () => Promise.reject(Object.assign(new Error('nope'), { code: 'EACCES' })) },
    };
    let outcome;
    assert.doesNotThrow(() => { outcome = releaseWorkerTmpRoot(id, { parent, fsImpl: rmFails }); });
    assert.deepEqual(outcome, { removed: true, reason: 'removed' });
    assert.equal(fs.existsSync(root), false, 'the rename freed the name');
    const drained = await drainWorkerTmpRemovals();
    assert.equal(drained.failed, 1, 'the one rejected background delete is counted');
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warns.filter((line) => line.includes('trash delete failed')).length, 1, 'the rejection is warned exactly once');
});

test('the sweep reclaims one leftover trash tree, refuses a symlinked one, and leaves other dotfiles', async (t) => {
  const parent = workerParent(t);
  // A genuine trash tree left by a crash between rename and delete.
  const trashName = '.trash-' + 'W' + '0123456789ab' + '-' + String(process.pid) + '-abc';
  assert.ok(WORKER_TMP_TRASH_RE.test(trashName), 'the fixture matches the module trash shape');
  const trash = path.join(parent, trashName);
  fs.mkdirSync(trash, { recursive: true });
  fs.writeFileSync(path.join(trash, 'x'), 'x');
  // Non-matching neighbours the sweep must never touch.
  fs.mkdirSync(path.join(parent, '.keep-dot'), { mode: 0o700 });
  fs.writeFileSync(path.join(parent, '.keep-dot', 'y'), 'y');
  fs.mkdirSync(path.join(parent, 'Nabc123'), { mode: 0o700 });
  // A trash NAME that is a symlink is refused, and its target is left alone.
  const target = path.join(parent, 'trash-target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.writeFileSync(path.join(target, 'kept'), 'kept');
  const linkName = '.trash-' + 'W' + 'abcdef012345' + '-' + String(process.pid) + '-xyz';
  assert.ok(WORKER_TMP_TRASH_RE.test(linkName), 'the symlink fixture matches the module trash shape');
  fs.symlinkSync(target, path.join(parent, linkName), 'dir');

  const result = sweepWorkerTmpRoots({ isLiveWorker: () => false, parent });
  assert.equal(result.trashReclaimed, 1, 'exactly the one real trash tree is reclaimed');
  assert.deepEqual(
    { scanned: result.scanned, removed: result.removed, kept: result.kept },
    { scanned: 0, removed: 0, kept: 0 },
    'trash is never counted as scanned/removed/kept',
  );
  await drainWorkerTmpRemovals();
  assert.equal(fs.existsSync(trash), false, 'the reclaimed trash tree is gone after the drain');
  assert.ok(fs.existsSync(path.join(target, 'kept')), 'a symlinked trash name is refused and its target untouched');
  assert.ok(fs.lstatSync(path.join(parent, linkName)).isSymbolicLink(), 'the refused symlink itself is left in place');
  assert.ok(fs.existsSync(path.join(parent, '.keep-dot', 'y')), 'a non-matching dotfile is never touched');
  assert.ok(fs.existsSync(path.join(parent, 'Nabc123')), 'a run-root name is never touched');
});
