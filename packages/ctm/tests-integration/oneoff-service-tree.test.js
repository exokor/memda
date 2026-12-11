'use strict';

// The spawner-parent tree — one synthetic `service-head:<machine>|<key>`
// row per spawner service (the merge queue, fleet sync), its live one-off sessions nested at depth 1.
//
// Two halves, one file:
//   * SERVER — lib/oneoff/payload.js `oneoffParentFor` over a real ledger on an in-memory database
//     (the ledger's own test pattern: no file, no temp dir, invented ids only, an injected clock).
//   * CLIENT — public/js/core/service-groups.js `groupByService` + the tree
//     (public/js/core/active-session-tree.js), which are pure and need no DOM.
//
// Every id, machine id, repository name and branch here is INVENTED: no real session id,
// no host name, no user path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const Database = require('better-sqlite3');

const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const {
  oneoffParentFor, oneoffReapedParentFor, repoKeyOf, serviceHeadLabel, queueFactsFor, refreshQueueFacts,
} = require('../lib/oneoff/payload');
const { annotateProgramRows } = require('../lib/program/payload-program');
const { groupByService, serviceChildChip, serviceHeadKeyOf } = require('../public/js/core/service-groups');
const { buildActiveSessionTree, flattenActiveSessionTree } = require('../public/js/core/active-session-tree');

const T0 = Date.parse('2026-11-15T00:00:00Z');
const INVENTED_LANDING_ROOT = '/tmp/invented-git/acme/.git/landing';

/** A ledger over a bare in-memory handle, with a clock the test moves. */
function ledgerAt(start = T0) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = start;
  const ledger = createOneOffLedger({ db, now: () => clock });
  return { db, ledger, at: (ms) => { clock = ms; } };
}

/** An attempt bound to a session, over an invented repository (`acme`). */
function attemptFor(ledger, { sessionId, family = 'red_fixer', workLabel, landingRoot = INVENTED_LANDING_ROOT }) {
  const { id } = ledger.intent({
    family,
    workKind: family === 'red_fixer' ? 'fix_request' : 'sync_job',
    workKeys: ['work-aaa'],
    landingRoot,
    repoRoot: '/tmp/invented-git/acme',
    workLabel,
  });
  ledger.bind(id, { ctmSessionId: sessionId, worktreePath: '/tmp/invented-git/acme/wt-1', branch: 'fix/0a1b2c3d4e5f6071' });
  return id;
}

/** A session payload row as the server hands it to the payload builders. */
function rowFor(id, extra = {}) {
  return { id, title: `session ${id}`, ...extra };
}

// ── SERVER: lib/oneoff/payload.js ────────────────────────────────────────────────────────────────

test('a local row with an un-reaped attempt gets parentService + oneoff; a human row does not', () => {
  const { db, ledger } = ledgerAt();
  try {
    attemptFor(ledger, { sessionId: 'sess-oneoff-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const rows = [rowFor('sess-oneoff-1'), rowFor('sess-human-1')];
    oneoffParentFor(rows, { ledger, force: true });
    assert.deepStrictEqual(rows[0].parentService, {
      kind: 'merge_queue',
      key: 'merge_queue:acme',
      // No queueFacts reader: the head says only what is known (no made-up `0 queued · green`).
      label: 'Merge queue · main · 1 running',
      machineLocal: true,
      target: 'main',
      counts: { running: 1, queued: 0, red: false, redTest: '' },
    }, 'the local row carries the service stamp, keyed <kind>:<repo key>');
    assert.deepStrictEqual(rows[0].oneoff, {
      workLabel: 'Fixing red on main @ 1a2b3c4d5e6f', state: 'working', rung: '', progressAt: T0,
    }, 'the child facts ride beside the stamp');
    assert.equal(rows[1].parentService, undefined, 'a human row keeps no service parent');
    assert.equal(rows[1].oneoff, undefined);
  } finally {
    db.close();
  }
});

test('queue numbers come from the injected landing-probe reader, not from a git spawn', () => {
  const { db, ledger } = ledgerAt();
  try {
    attemptFor(ledger, { sessionId: 'sess-oneoff-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const seen = [];
    const queueFacts = (repoRoot) => {
      seen.push(repoRoot);
      return { targetBranch: 'main', running: 2, queued: 3, red: { test: 'tests/oneoff-ledger.test.js' } };
    };
    const rows = [rowFor('sess-oneoff-1')];
    oneoffParentFor(rows, { ledger, queueFacts, force: true });
    assert.deepStrictEqual(seen, ['/tmp/invented-git/acme/.git/landing'], 'one probe read per repository');
    assert.equal(rows[0].parentService.label,
      'Merge queue · main · 2 running · 3 queued · red tests/oneoff-ledger.test.js');
    assert.deepStrictEqual(rows[0].parentService.counts, { running: 2, queued: 3, red: true, redTest: 'tests/oneoff-ledger.test.js' });
  } finally {
    db.close();
  }
});

// ── The landing root's OWN files are the queue numbers ──────────────────────
// The reader is stale-while-revalidate with async I/O only — `queueFactsFor` answers from the
// cache and never touches the disk, `refreshQueueFacts` is the read behind it.

/** A throwaway landing root under os.tmpdir() — never in-tree. */
function mkLandingRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-tree-'));
}

/** One job record, `jobs/<id>.json`, in the shape `land submit` writes (contract 1, the reader's own). */
function writeJob(root, id, state, policySource = 'refs/heads/main') {
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', `${id}.json`), JSON.stringify({
    contract: 1, id, state, policySource, branch: `fix/${id}`, tip: '0a1b2c3d4e5f6071', timestamps: { queued: '2026-11-15T00:00:00.000Z' },
  }));
}

/** One main-red record, `main-red/<sha>.json`, with the test file the gate named. */
function writeMainRed(root, file) {
  fs.mkdirSync(path.join(root, 'main-red'), { recursive: true });
  const name = require('node:crypto').createHash('sha256').update(file).digest('hex');
  fs.writeFileSync(path.join(root, 'main-red', `${name}.json`), JSON.stringify({
    contract: 1, file, base: null, firstSeen: '2026-11-15T00:00:00.000Z', lastSeen: '2026-11-15T00:00:00.000Z', count: 1, by: ['job-aaa'],
  }));
}

/** Counts every fork a queue-facts read could make; restored by `restore()`. */
function countForks() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  let forks = 0;
  const originals = names.map((name) => [name, childProcess[name]]);
  for (const [name] of originals) {
    childProcess[name] = (...args) => { forks += 1; throw new Error(`A queue-facts read must not fork (${name})`); };
  }
  return { forks: () => forks, restore: () => { for (const [name, fn] of originals) childProcess[name] = fn; } };
}

/**
 * Counts the listings of `dir` a queue-facts refresh makes — one per refresh, so a call count is what
 * "a refresh starts" / "no second refresh" mean. Transparent (every call reaches the real readdir) and
 * restored by `restore()`; the module resolves its fs through `fs.promises`, this same object.
 */
function countReaddirs(dir) {
  const real = fs.promises.readdir;
  let calls = 0;
  fs.promises.readdir = async (target, ...rest) => {
    if (String(target) === dir) calls += 1;
    return real.call(fs.promises, target, ...rest);
  };
  return { calls: () => calls, restore: () => { fs.promises.readdir = real; } };
}

/**
 * Makes the listings of `dir` fail with `code` — a failure that is NOT "not here", so the refresh has
 * to REPORT it instead of drawing an empty queue. Transparent for every other path; restored by
 * `restore()`.
 */
function breakReaddirs(dir, code) {
  const real = fs.promises.readdir;
  const failure = Object.assign(new Error(`${code}: invented read failure`), { code });
  fs.promises.readdir = async (target, ...rest) => {
    if (String(target) === dir) throw failure;
    return real.call(fs.promises, target, ...rest);
  };
  return { restore: () => { fs.promises.readdir = real; } };
}

test('queueFactsFor answers from the cache, reads the landing root’s own files — no fork', async () => {
  const root = mkLandingRoot();
  const absent = path.join(os.tmpdir(), 'ctm-service-tree-invented-absent', '.git', 'landing');
  const guard = countForks();
  const reads = countReaddirs(root);
  try {
    writeJob(root, 'job-aaa', 'in_progress');
    writeJob(root, 'job-bbb', 'queued');
    writeJob(root, 'job-ccc', 'queued');
    writeJob(root, 'job-ddd', 'landed');          // terminal: neither running nor queued
    writeJob(root, 'job-eee', 'parked_conflict'); // terminal too: a conflict-parked job is neither running nor queued
    writeMainRed(root, 'tests/invented-red.test.js');
    assert.equal(queueFactsFor(root), null,
      'nothing read yet: the call answers null instead of blocking on the disk (the head shows children only)');
    assert.equal(reads.calls(), 1, 'and it started exactly one background refresh');
    const facts = await refreshQueueFacts(root);
    assert.deepStrictEqual(facts, {
      targetBranch: 'main', running: 1, queued: 2, red: { test: 'tests/invented-red.test.js' },
    }, 'running/queued/red come from the root job + main-red records');
    assert.deepStrictEqual(queueFactsFor(root), facts, 'the next call is served from that cache');
    assert.equal(reads.calls(), 1, 'the read in flight was joined, never run twice');
    assert.equal(guard.forks(), 0, 'the read forks nothing — no git, no `land status`');
    assert.equal(queueFactsFor(absent), null, 'nothing read for a path that is not a landing root here');
    assert.equal(await refreshQueueFacts(absent), null,
      'a machine with no landing root at that path (a mirror) answers null, never a made-up zero');
    assert.equal(queueFactsFor(absent), null, 'and it stays null — the cache holds "not here", not zeros');
    assert.equal(queueFactsFor(''), null, 'no root named, no facts');
    assert.equal(await refreshQueueFacts(''), null, 'and no read is started for one');
  } finally {
    reads.restore();
    guard.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('queueFactsFor is stale-while-revalidate: one refresh per 5 s window', async () => {
  const root = mkLandingRoot();
  const reads = countReaddirs(root);
  try {
    writeJob(root, 'job-aaa', 'queued');
    assert.equal(queueFactsFor(root, { now: T0 }), null, 'nothing read yet');
    assert.equal(reads.calls(), 1, 'the first call starts the read');
    assert.equal((await refreshQueueFacts(root, { now: T0 })).queued, 1, 'the read sees one queued job');
    writeJob(root, 'job-bbb', 'queued');
    assert.equal(queueFactsFor(root, { now: T0 + 4_999 }).queued, 1,
      'inside the window: the cached value is served');
    assert.equal(reads.calls(), 1, 'inside the window: no second refresh');
    assert.equal(queueFactsFor(root, { now: T0 + 5_000 }).queued, 1,
      'past the window: the OLD value is still served — nothing blocks on the disk');
    assert.equal(reads.calls(), 2, 'past the window: a refresh starts');
    assert.equal((await refreshQueueFacts(root, { now: T0 + 5_000 })).queued, 2,
      'and that read sees the job written meanwhile');
    assert.equal(reads.calls(), 2, 'the refresh in flight is joined, never duplicated');
    assert.equal(queueFactsFor(root, { now: T0 + 5_000, force: true }).queued, 2,
      'force treats the window as expired but still answers from the cache (it never blocks)');
    assert.equal(reads.calls(), 3, 'and starts exactly one refresh');
  } finally {
    reads.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed refresh is REPORTed once per root per minute and keeps the value it had', async (t) => {
  const root = mkLandingRoot();
  const warn = t.mock.method(console, 'warn', () => {});
  let broken = null;
  try {
    writeJob(root, 'job-aaa', 'queued');
    await refreshQueueFacts(root, { now: T0 });
    assert.equal(queueFactsFor(root, { now: T0 }).queued, 1, 'a good read is cached first');
    broken = breakReaddirs(root, 'EACCES');
    assert.equal(queueFactsFor(root, { now: T0, force: true }).queued, 1,
      'a failing refresh never blanks the value the head is served');
    await refreshQueueFacts(root, { now: T0 });
    assert.equal(warn.mock.callCount(), 1, 'a read failure that is not "not here" is REPORTed');
    assert.equal(queueFactsFor(root, { now: T0 }).queued, 1, 'and the head keeps the value it had');
    await refreshQueueFacts(root, { now: T0 + 1_000 });
    assert.equal(warn.mock.callCount(), 1, 'inside the minute: no second REPORT for the same root');
    await refreshQueueFacts(root, { now: T0 + 60_000 });
    assert.equal(warn.mock.callCount(), 2, 'past the minute: the root is REPORTed again');
  } finally {
    if (broken) broken.restore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the sessions-list head shows the real queue numbers through the default reader', async () => {
  const { db, ledger } = ledgerAt();
  const root = mkLandingRoot();
  try {
    writeJob(root, 'job-aaa', 'in_progress');
    writeJob(root, 'job-bbb', 'queued');
    writeJob(root, 'job-ccc', 'queued');
    writeMainRed(root, 'tests/invented-red.test.js');
    attemptFor(ledger, { sessionId: 'sess-oneoff-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f', landingRoot: root });
    const rows = [rowFor('sess-oneoff-1')];
    annotateProgramRows(rows, { db, force: true }); // `{type:'sessions'}`'s own pass, no queueFacts named
    assert.equal(rows[0].parentService.label, 'Merge queue · main · 1 running',
      'nothing read yet: the head shows the children it has, never a made-up `0 queued · green`');
    await refreshQueueFacts(root); // the read the list path would have started
    annotateProgramRows(rows, { db, force: true });
    assert.equal(rows[0].parentService.label,
      'Merge queue · main · 1 running · 2 queued · red tests/invented-red.test.js');
    assert.deepStrictEqual(rows[0].parentService.counts,
      { running: 1, queued: 2, red: true, redTest: 'tests/invented-red.test.js' });
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an ADOPTED row with an empty spawner is grouped by its work_kind', () => {
  const { db, ledger } = ledgerAt();
  try {
    // `ledger.adopt` leaves `spawner` '' for the `adopted` family (nobody here spawned it),
    // which is exactly the shape of every row adopted before the spawner field existed — so the kind
    // has to come from `work_kind`.
    ledger.adopt({
      ctmSessionId: 'sess-adopted-1', family: 'adopted', workKind: 'sync_job', workKeys: ['ab'.repeat(6)],
      landingRoot: INVENTED_LANDING_ROOT, repoRoot: '/tmp/invented-git/acme', branch: `sync/origin-${'ab'.repeat(6)}`,
    });
    ledger.adopt({
      ctmSessionId: 'sess-adopted-2', family: 'adopted', workKind: 'fix_request', workKeys: ['cd'.repeat(8)],
      landingRoot: INVENTED_LANDING_ROOT, repoRoot: '/tmp/invented-git/acme',
    });
    ledger.adopt({
      ctmSessionId: 'sess-adopted-3', family: 'adopted', workKind: 'unknown', workKeys: [],
      landingRoot: INVENTED_LANDING_ROOT, repoRoot: '/tmp/invented-git/acme',
    });
    assert.equal(db.prepare('SELECT spawner FROM oneoff_attempts WHERE ctm_session_id=?').get('sess-adopted-1').spawner, '',
      'the fixture really is a pre-spawner adoption row');
    const rows = [rowFor('sess-adopted-1'), rowFor('sess-adopted-2'), rowFor('sess-adopted-3')];
    oneoffParentFor(rows, { ledger, force: true });
    assert.equal(rows[0].parentService.kind, 'fleet_sync');
    assert.equal(rows[0].parentService.key, 'fleet_sync:acme');
    assert.equal(rows[0].parentService.label, 'Fleet sync · acme · 1 running');
    assert.equal(rows[1].parentService.kind, 'merge_queue');
    assert.equal(rows[1].parentService.key, 'merge_queue:acme');
    assert.equal(rows[1].parentService.label, 'Merge queue · main · 1 running');
    assert.equal(rows[2].parentService, undefined, 'work_kind unknown keeps no service parent');
    assert.equal(rows[2].oneoff, undefined);
  } finally {
    db.close();
  }
});

test('a fleet_resolver attempt hangs under fleet sync, with its own label spelling', () => {
  const { db, ledger } = ledgerAt();
  try {
    attemptFor(ledger, { sessionId: 'sess-oneoff-2', family: 'fleet_resolver', workLabel: 'Resolving sync conflict with origin @ 3c4d5e6f70819a2b' });
    const rows = [rowFor('sess-oneoff-2')];
    oneoffParentFor(rows, { ledger, force: true });
    assert.equal(rows[0].parentService.kind, 'fleet_sync');
    assert.equal(rows[0].parentService.key, 'fleet_sync:acme');
    assert.equal(rows[0].parentService.label, 'Fleet sync · acme · 1 running');
    assert.equal(rows[0].oneoff.workLabel, 'Resolving sync conflict with origin @ 3c4d5e6f70819a2b');
  } finally {
    db.close();
  }
});

test('a reaped attempt leaves the tree on the next list (no reload, no session restart)', () => {
  const { db, ledger } = ledgerAt();
  try {
    const id = attemptFor(ledger, { sessionId: 'sess-oneoff-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const first = [rowFor('sess-oneoff-1')];
    oneoffParentFor(first, { ledger, force: true });
    assert.equal(first[0].parentService.kind, 'merge_queue', 'while the attempt is live the row nests');
    ledger.beginEnd(id, { why: 'done' });
    ledger.end(id, { state: 'landed', reason: 'oneoff_landed' });
    const unreaped = [rowFor('sess-oneoff-1')];
    oneoffParentFor(unreaped, { ledger, force: true });
    assert.equal(unreaped[0].parentService.kind, 'merge_queue',
      'a TERMINAL but un-reaped attempt is still in the tree (the session is still draining)');
    ledger.markReaped(id, { session: true, worktree: true, branch: true, archiveRef: 'refs/ctm-archive/oneoff/' + id });
    const reaped = [rowFor('sess-oneoff-1')];
    oneoffParentFor(reaped, { ledger, force: true });
    assert.equal(reaped[0].parentService, undefined, 'the reaped attempt is gone on the next list');
    assert.equal(reaped[0].oneoff, undefined);
  } finally {
    db.close();
  }
});

// ── A REAPED attempt's RECENT row keeps the same service stamp ─────
//
// How a Recent row is recognised as a reaped one-off attempt: its session id (`sessionId`, which
// lib/recent-catalog-query.js sets to the ctm session row's id) is looked up in `oneoff_attempts`
// (lib/migrations/v71-oneoff-attempts.js, `ctm_session_id` UNIQUE) and the row's state is `reaped` --
// the state `ledger.markReaped` (lib/oneoff/ledger.js:348) is the only writer of. The read is ONE
// indexed `open({states:['reaped']})` per TTL window, never a `bySession()` per row.

/** The reaped-attempt fixture: an attempt bound to a session, ended, then released by the reaper. */
function reapedAttemptFor(ledger, { sessionId, family = 'red_fixer', workLabel }) {
  const id = attemptFor(ledger, { sessionId, family, workLabel });
  ledger.beginEnd(id, { why: 'done' });
  ledger.end(id, { state: 'landed', reason: 'oneoff_landed' });
  ledger.markReaped(id, { session: true, worktree: true, branch: true, archiveRef: 'refs/ctm-archive/oneoff/' + id });
  return id;
}

test('a REAPED attempt is stamped for Recent -- and a live or terminal-but-unreaped one is not', () => {
  const { db, ledger } = ledgerAt();
  try {
    reapedAttemptFor(ledger, { sessionId: 'sess-reaped-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    attemptFor(ledger, { sessionId: 'sess-live-1', workLabel: 'Fixing red on main @ 2b3c4d5e6f708192' });
    const terminal = attemptFor(ledger, { sessionId: 'sess-terminal-1', workLabel: 'Fixing red on main @ 3c4d5e6f708192' });
    ledger.beginEnd(terminal, { why: 'done' });
    ledger.end(terminal, { state: 'dropped', reason: 'oneoff_dropped' });

    const rows = [rowFor('sess-reaped-1'), rowFor('sess-live-1'), rowFor('sess-terminal-1'), rowFor('sess-human-1')];
    oneoffReapedParentFor(rows, { ledger, force: true });
    assert.deepStrictEqual(rows[0].parentService, {
      kind: 'merge_queue',
      key: 'merge_queue:acme',
      label: 'Merge queue · main',
      machineLocal: true,
      target: 'main',
      counts: { running: 0, queued: 0, red: false, redTest: '' },
    }, 'the same stamp shape the live pass writes, labelled "Merge queue · <target>"');
    assert.equal(rows[0].oneoff, undefined, 'a closed attempt has no live work state to report');
    assert.equal(rows[1].parentService, undefined, 'a live attempt belongs to the ACTIVE tree, not to Recent');
    assert.equal(rows[2].parentService, undefined, 'a terminal but un-reaped attempt is still on the live list');
    assert.equal(rows[3].parentService, undefined, 'a human row is never stamped');
  } finally {
    db.close();
  }
});

test('a reaped fleet_resolver attempt groups under "Fleet sync · <repo>"', () => {
  const { db, ledger } = ledgerAt();
  try {
    reapedAttemptFor(ledger, { sessionId: 'sess-reaped-2', family: 'fleet_resolver', workLabel: 'Resolving sync conflict with origin @ 3c4d5e6f70819a2b' });
    const rows = [rowFor('sess-reaped-2')];
    oneoffReapedParentFor(rows, { ledger, force: true });
    assert.equal(rows[0].parentService.kind, 'fleet_sync');
    assert.equal(rows[0].parentService.key, 'fleet_sync:acme');
    assert.equal(rows[0].parentService.label, 'Fleet sync · acme', 'the service and its repository, no counts');
    assert.equal(rows[0].parentService.target, 'acme');
  } finally {
    db.close();
  }
});

test('a row that already carries a stamp -- another machine`s, or the live one -- is never re-stamped', () => {
  const { db, ledger } = ledgerAt();
  try {
    reapedAttemptFor(ledger, { sessionId: 'sess-reaped-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const own = { kind: 'merge_queue', key: 'merge_queue:acme', label: 'Merge queue · main', machineLocal: true };
    const rows = [
      { id: 'sess-reaped-1', machine: 'machine-ffff', parentService: own },
      { id: 'sess-reaped-1', parentService: own },
      { id: 'sess-reaped-1' },
    ];
    oneoffReapedParentFor(rows, { ledger, force: true });
    assert.strictEqual(rows[0].parentService, own, 'the hub never re-stamps another box`s row');
    assert.strictEqual(rows[1].parentService, own, 'a row the live pass already stamped keeps its own numbers');
    assert.equal(rows[2].parentService.key, 'merge_queue:acme', 'an unstamped local reaped row IS stamped');
  } finally {
    db.close();
  }
});

test('the reaped row-set is read ONCE per TTL window (one indexed open, never one per row)', () => {
  const { db, ledger } = ledgerAt();
  try {
    reapedAttemptFor(ledger, { sessionId: 'sess-reaped-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    let reads = 0;
    const spied = { open: (...args) => { reads += 1; return ledger.open(...args); } };
    const list = () => [rowFor('sess-reaped-1'), rowFor('sess-live-1'), rowFor('sess-human-1')];
    oneoffReapedParentFor(list(), { ledger: spied, now: () => T0 });
    assert.equal(reads, 1, 'one open({states:["reaped"]}) for the whole list');
    oneoffReapedParentFor(list(), { ledger: spied, now: () => T0 + 500 });
    assert.equal(reads, 1, 'a list inside the TTL is answered from the cache');
    oneoffReapedParentFor(list(), { ledger: spied, now: () => T0 + 1_500 });
    assert.equal(reads, 2, 'the TTL window expires and the next list re-reads');
    // The live pass is a DIFFERENT read: nothing here disturbs its own one-read-per-window property.
    assert.equal(spied.open({ states: ['reaped'] }).length, 1);
  } finally {
    db.close();
  }
});

test('oneoffReapedParentFor never throws: an unanswerable ledger leaves every row unstamped', () => {
  const rows = [rowFor('sess-reaped-1')];
  const refusals = [];
  oneoffReapedParentFor(rows, {
    ledger: { open: () => { throw new Error('no table'); } },
    onError: (error) => refusals.push(error),
  });
  assert.equal(rows[0].parentService, undefined);
  assert.equal(refusals.length, 1, 'the failure is REPORTED, never swallowed');
});

test('every label is generic: a repository name and numbers, never a machine name or a path', () => {
  assert.equal(repoKeyOf('/tmp/invented-git/acme'), 'acme');
  assert.equal(repoKeyOf('/tmp/invented-git/acme/.git'), 'acme');
  assert.equal(repoKeyOf('/tmp/invented-git/acme/.git/landing'), 'acme');
  assert.equal(repoKeyOf('/tmp/invented-git/acme/.git/landing/'), 'acme');
  assert.equal(repoKeyOf(''), '');
  const label = serviceHeadLabel('merge_queue', { target: 'main', running: 1, queued: 0, red: false });
  assert.equal(label, 'Merge queue · main · 1 running · 0 queued · green');
  assert.ok(!label.includes('/'), 'no path in a head label');
  assert.ok(!/[A-Za-z0-9-]*\.local|host|laptop|box/i.test(label), 'no machine name in a head label');
});

test('the ledger row-set is read ONCE per TTL window, whatever the list length', () => {
  const { db, ledger } = ledgerAt();
  try {
    attemptFor(ledger, { sessionId: 'sess-oneoff-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    attemptFor(ledger, { sessionId: 'sess-oneoff-2', workLabel: 'Fixing red on main @ 2b3c4d5e6f708192' });
    let reads = 0;
    const spied = {
      open: (...args) => { reads += 1; return ledger.open(...args); },
      terminalUnreaped: (...args) => { reads += 1; return ledger.terminalUnreaped(...args); },
    };
    const first = [rowFor('sess-oneoff-1'), rowFor('sess-oneoff-2')];
    oneoffParentFor(first, { ledger: spied, now: () => T0 });
    assert.equal(reads, 2, 'one open() + one terminalUnreaped() for the whole list');
    const second = [rowFor('sess-oneoff-1'), rowFor('sess-oneoff-2')];
    oneoffParentFor(second, { ledger: spied, now: () => T0 + 500 });
    assert.equal(reads, 2, 'a list inside the TTL is answered from the cache');
    const third = [rowFor('sess-oneoff-1'), rowFor('sess-oneoff-2')];
    oneoffParentFor(third, { ledger: spied, now: () => T0 + 1_500 });
    assert.equal(reads, 4, 'the TTL window expires and the next list re-reads');
  } finally {
    db.close();
  }
});

test('oneoffParentFor never throws: an unanswerable ledger leaves every row unstamped', () => {
  const rows = [rowFor('sess-oneoff-1')];
  const refusals = [];
  oneoffParentFor(rows, {
    ledger: { open: () => { throw new Error('no table'); }, terminalUnreaped: () => [] },
    onError: (error) => refusals.push(error),
  });
  assert.equal(rows[0].parentService, undefined);
  assert.equal(refusals.length, 1, 'the failure is REPORTED, never swallowed');
});

// ── CLIENT: service-groups.js + the tree ─────────────────────────────────────────────────────────

/** One client entry: `[id, session]`, the tree's own row shape. */
function entryOf(id, { key = 'merge_queue:acme', machine = '', label = '', counts = null, workLabel = '', state = 'working', progressAt = T0, kind = 'merge_queue' } = {}) {
  return [id, {
    id,
    meta: {
      machine,
      parentService: { kind, key, label, machineLocal: true, target: 'main', counts },
      oneoff: { workLabel, state, rung: '', progressAt },
    },
  }];
}

test('two one-off rows + three human rows -> one service-head with 2 kids at depth 1, 3 roots, Idle 3', () => {
  const entries = [
    entryOf('sess-oneoff-1', { workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' }),
    entryOf('sess-oneoff-2', { workLabel: 'Fixing red on main @ 2b3c4d5e6f708192' }),
    ['sess-human-1', { id: 'sess-human-1', meta: {} }],
    ['sess-human-2', { id: 'sess-human-2', meta: {} }],
    ['sess-human-3', { id: 'sess-human-3', meta: {} }],
  ];
  const buckets = new Map([
    ['sess-oneoff-1', 'running'], ['sess-oneoff-2', 'running'],
    ['sess-human-1', 'idle'], ['sess-human-2', 'idle'], ['sess-human-3', 'idle'],
  ]);
  const tree = buildActiveSessionTree(entries, { bucketOf: (id) => buckets.get(id) || 'idle' });
  const idle = tree.sections.find((section) => section.key === 'idle');
  const running = tree.sections.find((section) => section.key === 'running');
  assert.equal(idle.count, 3, 'the two service kids are NOT roots: Idle counts the 3 human rows');
  assert.equal(idle.roots.length, 3, '3 roots in Idle');
  assert.equal(running.count, 1, 'the service head rolls up to Running, as a program head rolls up');
  assert.equal(running.roots[0].kind, 'service');
  assert.equal(running.roots[0].key, 'service-head:|merge_queue:acme');
  assert.deepStrictEqual(running.roots[0].kids.map((kid) => kid[0]), ['sess-oneoff-1', 'sess-oneoff-2']);

  const depths = new Map();
  // Groups default COLLAPSED, so this fixture (which asserts the kids'
  // depths) passes the service head's key explicitly open -- the same pref the chip's toggle writes.
  const units = flattenActiveSessionTree(tree, {
    rowHtml: (id, session, ctx) => { depths.set(id, ctx.depth); return `<row>${id}</row>`; },
    syntheticHeadHtml: (root) => `<head>${root.programId || ''}</head>`,
    groupExpandedMap: { 'service-head:|merge_queue:acme': true },
  });
  assert.equal(units[0].key, 'service-head:|merge_queue:acme', 'the head is emitted first, at depth 0');
  assert.match(units[0].html, /^<div class="session-group program-head service-head"/);
  assert.match(units[0].html, /service-head:\|merge_queue:acme/, 'the head names itself');
  assert.equal(depths.get('sess-oneoff-1'), 1, 'a service kid is a depth-1 row');
  assert.equal(depths.get('sess-oneoff-2'), 1);
  assert.equal(depths.get('sess-human-1'), 0, 'a human row stays a depth-0 root');
  assert.deepStrictEqual(units.map((unit) => unit.key), [
    'service-head:|merge_queue:acme', 'sess:sess-oneoff-1', 'sess:sess-oneoff-2',
    'sess:sess-human-1', 'sess:sess-human-2', 'sess:sess-human-3',
  ]);
});

test('the head is drawn only with kids, queued > 0 or red', () => {
  const empty = groupByService([], { queues: [{ machine: '', kind: 'merge_queue', key: 'merge_queue:acme', target: 'main', counts: { running: 0, queued: 0, red: false } }] });
  assert.deepStrictEqual(empty.serviceHeads, [], '0 kids and an empty green queue draws no head');
  const queued = groupByService([], { queues: [{ machine: '', kind: 'merge_queue', key: 'merge_queue:acme', target: 'main', counts: { running: 0, queued: 2, red: false } }] });
  assert.equal(queued.serviceHeads.length, 1, '0 kids but queued > 0 still draws the head');
  assert.equal(queued.serviceHeads[0].label, 'Merge queue · main · 0 running · 2 queued · green');
  const red = groupByService([], { queues: [{ machine: '', kind: 'merge_queue', key: 'merge_queue:acme', target: 'main', counts: { running: 0, queued: 0, red: true, redTest: 'tests/oneoff-service-tree.test.js' } }] });
  assert.equal(red.serviceHeads.length, 1, 'a red queue with nothing queued still draws the head');
  assert.equal(red.serviceHeads[0].label, 'Merge queue · main · 0 running · 0 queued · red tests/oneoff-service-tree.test.js');
  const withKids = groupByService([entryOf('sess-oneoff-1')], {});
  assert.equal(withKids.serviceHeads.length, 1, 'a kid always draws its head');
  assert.deepStrictEqual(withKids.roots, []);
});

test('a remote row keeps its own parentService stamp and groups under its own machine head', () => {
  const { db, ledger } = ledgerAt();
  try {
    attemptFor(ledger, { sessionId: 'sess-remote-1', workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const own = { kind: 'merge_queue', key: 'merge_queue:acme', label: 'Merge queue · main · 1 running', machineLocal: true };
    const server = [{ id: 'sess-remote-1', machine: 'machine-ffff', parentService: own }];
    oneoffParentFor(server, { ledger, force: true });
    assert.deepStrictEqual(server[0].parentService, own, 'the hub never re-stamps another machine’s row');
    assert.equal(server[0].oneoff, undefined, 'the hub adds no facts to a row it does not own');
    const remote = ['sess-remote-1', { id: 'sess-remote-1', machine: 'machine-ffff', meta: { parentService: own } }];
    const grouped = groupByService([remote], {});
    assert.equal(grouped.serviceHeads.length, 1);
    assert.equal(grouped.serviceHeads[0].key, serviceHeadKeyOf('machine-ffff', 'merge_queue:acme'));
    assert.equal(grouped.serviceHeads[0].key, 'service-head:machine-ffff|merge_queue:acme');
    assert.equal(grouped.roots.length, 0, 'the remote row is a kid of the remote head');
  } finally {
    db.close();
  }
});

test('a service kid draws its work item, state and last progress (the child label)', () => {
  const chip = serviceChildChip({ workLabel: 'Fixing red on main @ 1a2b3c4d5e6f', state: 'waiting_landing', rung: '', progressAt: T0 }, T0 + 7 * 60_000);
  assert.deepStrictEqual(chip, {
    work: 'Fixing red on main @ 1a2b3c4d5e6f', state: 'waiting on its landing job', progress: 'last progress 7m ago',
  });
  assert.deepStrictEqual(serviceChildChip({ state: 'stuck', rung: 'loop_stop', progressAt: T0 }, T0 + 60_000), {
    work: '', state: 'stuck: loop_stop', progress: 'last progress 1m ago',
  });
  assert.deepStrictEqual(serviceChildChip({}, T0), { work: '', state: '', progress: '' }, 'nothing recorded, nothing drawn');
});

test('the tree emits the child chip through the caller’s escaper and never for a plain row', () => {
  const tree = buildActiveSessionTree([entryOf('sess-oneoff-1', { workLabel: '<b>Fixing red</b>', state: 'nudged' })], {
    bucketOf: () => 'running',
  });
  const chips = new Map();
  flattenActiveSessionTree(tree, {
    rowHtml: (id, session, ctx) => { chips.set(id, ctx.chipHtml || ''); return `<row>${id}</row>`; },
    escHtml: (value) => String(value == null ? '' : value).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    // An open map is required for the collapsed-by-default service head's members to be drawn.
    groupExpandedMap: { 'service-head:|merge_queue:acme': true },
  });
  assert.match(chips.get('sess-oneoff-1'), /&lt;b&gt;Fixing red&lt;\/b&gt;/, 'the chip is escaped');
  assert.match(chips.get('sess-oneoff-1'), /nudged/);
  assert.ok(!chips.get('sess-oneoff-1').includes('<b>'), 'no raw markup from an attempt label');
});

// ── The service head IS the one
// group head, drawn as a `kind:'system'` group ─────────────────────────────────────────────────────

test('the service head is the ONE group head (kind system): same wrapper, same rollup chip, same text', () => {
  const entries = [
    entryOf('sess-oneoff-1', { workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' }),
    entryOf('sess-oneoff-2', { workLabel: 'Fixing red on main @ 2b3c4d5e6f708192' }),
  ];
  const built = buildActiveSessionTree(entries, { bucketOf: () => 'running' });
  // Default COLLAPSED, so the head's own `aria-expanded="true"` markup is
  // asserted with the service key stored open -- the state the chip's toggle writes when the owner opens it.
  const units = flattenActiveSessionTree(built, {
    rowHtml: (id) => `<row>${id}</row>`,
    groupExpandedMap: { 'service-head:|merge_queue:acme': true },
  });
  const html = units[0].html;
  const key = 'service-head:|merge_queue:acme';
  // The wrapper and the row are the group head's own, with the class list the sidebar has always drawn.
  assert.match(html, /^<div class="session-group program-head service-head" data-group-id="service-head:\|merge_queue:acme"/);
  assert.ok(html.includes('<div class="session-item program-head service-head" data-group-id="' + key
    + '" data-depth="0" role="treeitem" aria-level="1" aria-expanded="true" aria-controls="group-members-' + key + '"'),
  'the row is the group head`s own (role/aria/aria-controls), not the earlier inline markup');
  // The three names the head has always carried, preserved.
  assert.match(html, /data-service-key="service-head:\|merge_queue:acme"/);
  assert.match(html, /data-service-kind="merge_queue"/);
  assert.match(html, /data-service-machine=""/);
  // The SAME visible text as before: the label and the queue-numbers tooltip.
  assert.match(html, /<span class="label group-label">Merge queue · main · 0 running · 0 queued · green<\/span>/);
  assert.match(html, /title="2 running · 0 queued"/);
  // The rollup chip is the group chip, keyed by the SERVICE key -- which is also the expand pref's key.
  assert.ok(html.includes('<button type="button" class="program-lanes-chip group-chip" data-group-id="' + key + '"'),
    'the shared rollup chip, keyed by the service key');
  assert.match(html, /2 sessions · 2 running/);
  assert.match(html, /onclick="toggleGroupExpanded\('service-head:\|merge_queue:acme', event\)"/);
  // No ×, no rename, no pin: the reaper owns the close.
  assert.ok(!html.includes('data-group-close'), 'no ×');
  assert.ok(!html.includes('group-close-btn'), 'no ×');
  assert.ok(!html.includes('ondblclick'), 'not renamable');
  assert.ok(!html.includes('data-group-pin'), 'not pinnable');
  assert.ok(!html.includes('Ungroup'), 'no Ungroup');
});

test('a collapsed service head draws itself and nothing under it (the pref, keyed by the service key)', () => {
  const entries = [entryOf('sess-oneoff-1'), entryOf('sess-oneoff-2')];
  const built = buildActiveSessionTree(entries, { bucketOf: () => 'running' });
  const collapse = { 'service-head:|merge_queue:acme': false };
  const units = flattenActiveSessionTree(built, {
    rowHtml: (id) => `<row>${id}</row>`, groupExpandedMap: collapse,
  });
  assert.deepStrictEqual(units.map((unit) => unit.key), ['service-head:|merge_queue:acme'],
    'the head and nothing else -- its members are not rows of their own');
  assert.match(units[0].html, /aria-expanded="false"/, 'the head says it is collapsed');
  // An id the pref never stored is collapsed too -- the service head no
  // longer starts expanded, so a page that never toggled it (or a missing map at all) shows just the head.
  for (const [label, options] of [
    ['no map', { rowHtml: (id) => `<row>${id}</row>` }],
    ['an empty map', { rowHtml: (id) => `<row>${id}</row>`, groupExpandedMap: {} }],
  ]) {
    const unset = flattenActiveSessionTree(built, options);
    assert.deepStrictEqual(unset.map((unit) => unit.key), ['service-head:|merge_queue:acme'],
      `with ${label} the un-toggled service head is collapsed`);
  }
  // And a stored `true` is the deviation that opens it.
  const storedOpen = flattenActiveSessionTree(built, {
    rowHtml: (id) => `<row>${id}</row>`, groupExpandedMap: { 'service-head:|merge_queue:acme': true },
  });
  assert.deepStrictEqual(storedOpen.map((unit) => unit.key),
    ['service-head:|merge_queue:acme', 'sess:sess-oneoff-1', 'sess:sess-oneoff-2'],
    'the stored `true` opens the service head');
  const filtering = flattenActiveSessionTree(built, {
    rowHtml: (id) => `<row>${id}</row>`, groupExpandedMap: collapse, filtering: true,
  });
  assert.deepStrictEqual(filtering.map((unit) => unit.key),
    ['service-head:|merge_queue:acme', 'sess:sess-oneoff-1', 'sess:sess-oneoff-2'],
    'a filter force-expands every group, the service head included');
});
