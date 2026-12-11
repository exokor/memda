'use strict';

//
// The 30 s `timer:maintenance` tick called `_reviewRepoRegistry.snapshot()` INSIDE its
// `for (const project of trackedProjects)` loop (server/init/12.js:228), so a box with N
// tracked projects rebuilt every card — re-parsing every row's status_json — N times per
// tick (the tick cost grows with the fleet). Two rules govern it:
//   * the tick takes the snapshot ONCE, above the loop;
//   * `_card` memoizes by (path, status_at, String(status_json).length), so an unchanged row
//     is never re-parsed, and a changed status_at IS re-parsed.
//
// It is proved against the REAL tick: the maintenance callback is sliced out of the logical
// server source (tests/helpers/source-slice.js — the same seam tests/main-loop-attribution.test.js
// uses) and run in a vm with every collaborator stubbed. A per-project snapshot() call would
// count 5 for 5 projects; the hoisted form counts 1. This is proved against the REAL registry
// with an injected fake db, gitRead and clock.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { readLogicalSource } = require('./helpers/source-slice');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');

// ---------------------------------------------------------------------------
// The card memo, driven through the real registry.
// ---------------------------------------------------------------------------

function reviewRow(repoPath, statusJson, statusAt = 10) {
  return {
    path: repoPath,
    kind: 'primary',
    repo_root: repoPath,
    // No git_dir: _computeStatusKey() then stats nothing and derives a stable key, so a
    // refresh() in these tests is a pure in-memory mirror update.
    git_dir: '',
    source: 'sessions',
    admitted: 1,
    reject_reason: '',
    first_seen: '2026-01-01T00:00:00.000Z',
    last_seen: '2026-01-01T00:00:00.000Z',
    last_session_at: '',
    status_key: 'k1',
    status_json: statusJson,
    status_at: statusAt,
  };
}

function statusJsonFor(changed) {
  return JSON.stringify({
    branch: 'main', upstream: '', ahead: 0, behind: 0,
    changed, untracked: 0, wtSig: 'sig-1', staged: 0, unstaged: 0,
    files: [], commonDir: '',
  });
}

function buildRegistry({ rows, gitRead, clock = () => 10 }) {
  return createReviewRepoRegistry({
    db: {
      listReviewRepos: () => rows,
      updateReviewRepoStatus: async () => {},
      upsertReviewRepo: async () => {},
      deleteReviewRepo: async () => {},
    },
    gitRead: gitRead || (async (op) => { throw new Error(`unexpected gitRead op ${op}`); }),
    sessionFeed: async () => ({ entries: [], stale: false }),
    readSources: () => ({ auto: true, roots: [], hidden: [] }),
    broadcast: () => {},
    now: clock,
  }, {
    watch: () => ({ close() {}, on() {}, unref() {} }),
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    sweepIntervalMs: 3_600_000,
  });
}

// Counts every JSON.parse the wrapped call performs — a direct read of "did the card get
// re-parsed?" (status_json is a JSON string, so _parseStatusJson is the only parser in play).
function countParses(fn) {
  const original = JSON.parse;
  let count = 0;
  JSON.parse = function countingParse(text, ...rest) { count += 1; return original.call(this, text, ...rest); };
  try {
    return { value: fn(), count };
  } finally {
    JSON.parse = original;
  }
}

function cardFor(snapshot, repoPath) {
  return snapshot.projects.find((p) => p.path === repoPath);
}

describe('review card memo keyed by (path, status_at, status_json length)', () => {
  test('an unchanged row reuses its card — zero status_json parses on the 2nd snapshot', () => {
    const repoPath = '/repos/memo-a';
    const registry = buildRegistry({ rows: [reviewRow(repoPath, statusJsonFor(1))] });
    try {
      const first = countParses(() => registry.snapshot());
      assert.equal(first.count, 1, 'the first snapshot parses the row once');
      const firstCard = cardFor(first.value, repoPath);
      assert.ok(firstCard, 'sanity: the admitted row is in the snapshot');
      assert.equal(firstCard.fileCount, 1);

      const second = countParses(() => registry.snapshot());
      assert.equal(second.count, 0, 'an unchanged row must be served from the card memo (no re-parse)');
      assert.equal(cardFor(second.value, repoPath), firstCard, 'and the very same card object is reused');

      const third = countParses(() => registry.snapshot());
      assert.equal(third.count, 0, 'the memo keeps holding across snapshots');
      assert.equal(cardFor(third.value, repoPath), firstCard);
    } finally { registry.close(); }
  });

  test('a changed status_at re-parses and serves the new values', async () => {
    const repoPath = '/repos/memo-b';
    let clock = 10;
    const gitRead = async (op) => {
      if (op === 'statusV2') {
        return { branch: 'main', upstream: '', ahead: 0, behind: 0, changed: 2, untracked: 0, wtSig: 'sig-1', staged: 0, unstaged: 0 };
      }
      if (op === 'getDefaultDiffStat') return { diffStat: { files: [{ path: 'a.js', additions: 1, deletions: 0 }] } };
      throw new Error(`unexpected gitRead op ${op}`);
    };
    const registry = buildRegistry({ rows: [reviewRow(repoPath, statusJsonFor(1), 10)], gitRead, clock: () => clock });
    try {
      const warm = registry.snapshot();
      const warmCard = cardFor(warm, repoPath);
      assert.equal(warmCard.fileCount, 1, 'sanity: the row starts at changed=1');
      const repeat = countParses(() => registry.snapshot());
      assert.equal(repeat.count, 0, 'sanity: the memo is warm before the status moves');

      // The 30 s sweep refreshes the row: new status_json AND a new status_at (the registry's
      // injected clock), which is exactly the pair the memo key is built from.
      clock = 20;
      await registry.refresh({ project: repoPath, force: true });

      const afterRefresh = countParses(() => registry.snapshot());
      assert.equal(afterRefresh.count, 1, 'a changed status_at must re-parse the row');
      const refreshedCard = cardFor(afterRefresh.value, repoPath);
      assert.notEqual(refreshedCard, warmCard, 'a changed row must not reuse the stale card');
      assert.equal(refreshedCard.fileCount, 2, 'the refreshed card carries the new changed count');
      assert.equal(refreshedCard.statusAt, 20, 'and the new status_at');

      const resealed = countParses(() => registry.snapshot());
      assert.equal(resealed.count, 0, 'the refreshed card memoizes under its new key');
      assert.equal(cardFor(resealed.value, repoPath), refreshedCard);
    } finally { registry.close(); }
  });

  test('cards are pruned to the rows the mirror currently holds (bounded memo)', () => {
    // Source guard for the prune step: the memo must be reconciled on every snapshot(), or a
    // long-lived process accumulates one dead entry per row a sweep/discover removes. Every memo
    // helper is a FILE-SCOPE function (the registry factory's own-line budget is a ratchet, so the
    // memo rule must not live inside createReviewRepoRegistry — it only holds the per-instance Map).
    const source = readLogicalSource(require('node:path').resolve(__dirname, '..', 'lib', 'review-repo-registry.js'));
    const bodyOf = (needle) => {
      const start = source.indexOf(needle);
      assert.notEqual(start, -1, `${needle.trim()} exists at file scope`);
      return source.slice(start, source.indexOf('\n}', start));
    };
    assert.match(bodyOf('function snapshot() {'), /_snapshotCards\(cardMemo, /,
      'snapshot() builds its card list through the memo helper');
    assert.match(bodyOf('function _snapshotCards('), /_pruneCardMemo\(memo, rows\)/,
      'the snapshot helper reconciles the memo with the rows the mirror holds');
    for (const helper of ['function _cardKey(', 'function _buildCard(', 'function _memoCard(', 'function _pruneCardMemo(', 'function _snapshotCards(']) {
      assert.notEqual(source.indexOf(`\n${helper}`), -1, `${helper} is a module-level helper`);
    }
    assert.match(bodyOf('function _pruneCardMemo('), /memo\.delete\(/, 'the prune step deletes entries');
  });

  test('a row dropped from the mirror (hide) leaves the snapshot and does not disturb the survivors', async () => {
    const keep = '/repos/memo-keep';
    const drop = '/repos/memo-drop';
    const rows = [reviewRow(keep, statusJsonFor(1)), reviewRow(drop, statusJsonFor(1))];
    const registry = buildRegistry({ rows });
    try {
      const both = countParses(() => registry.snapshot());
      assert.equal(both.count, 2, 'sanity: two admitted rows, two parses on the first snapshot');

      // The real removal path: setSources({ hide }) drops the mirror entry (lib/review-repo-registry.js).
      await registry.setSources({ hide: drop });

      const removed = countParses(() => registry.snapshot());
      assert.equal(cardFor(removed.value, drop), undefined, 'the dropped row is gone from the snapshot');
      assert.equal(removed.count, 0, 'and the surviving row is still served from the memo');
      assert.equal(cardFor(removed.value, keep), cardFor(both.value, keep), 'the survivor keeps its card identity');
    } finally { registry.close(); }
  });
});

// ---------------------------------------------------------------------------
// The real maintenance tick calls the registry snapshot exactly once.
// ---------------------------------------------------------------------------

function loadMaintenanceTick(overrides = {}) {
  const source = readLogicalSource(require('node:path').resolve(__dirname, '..', 'server.js'));
  const start = source.indexOf("namedInterval('timer:maintenance'");
  assert.notEqual(start, -1, 'the maintenance tick exists in the logical server source');
  const end = source.indexOf('}, 30000);', start);
  assert.notEqual(end, -1, 'the maintenance tick is a 30 s namedInterval');
  const slice = source.slice(start, end + '}, 30000);'.length);

  const intervals = [];
  const calls = { snapshot: 0, refresh: 0, checkForChanges: 0, sent: [], refreshes: [] };
  const sessions = new Map();
  const clients = new Set();
  const context = {
    Map, Set, Number, JSON, Promise, console,
    namedInterval: (label, fn, ms) => { intervals.push({ label, fn, ms }); },
    _isStartupMaintenanceQuiet: () => false,
    _heartbeatStartupTasksOnDbOwner: () => {},
    _runLifecycleSweep: () => Promise.resolve(),
    sessions,
    wss: { clients },
    _attributedTerminate: () => {},
    _wsCloseBeacon: {},
    CTM_SOCKET_LIVENESS_PONG_ENABLED: false,
    require: () => ({ reaperDecision: () => ({ terminate: false, missedPongs: 0 }) }),
    _wsSend: (client, payload) => calls.sent.push(payload),
    _reviewRepoRegistry: {
      refresh: async (args) => { calls.refresh += 1; calls.refreshes.push(args); return { matched: true, matchedKey: null }; },
      snapshot: () => { calls.snapshot += 1; return { projects: [] }; },
    },
    _workTreeSweepPolicy: { shouldScanWorkTree: () => false },
    checkForChanges: async () => { calls.checkForChanges += 1; return { fileCount: 0, untracked: 0, files: [] }; },
    _lastKnownFileCounts: new Map(),
    _branchRefreshRunning: false,
    refreshSessionBranch: async () => false,
    broadcastSessionList: () => {},
    _invalidateInventoryCache: () => {},
    _refreshSessionWorktreeStatusCache: async () => {},
    ...overrides,
  };
  vm.runInNewContext(slice, context);
  assert.equal(intervals.length, 1, 'the slice registers exactly one interval');
  return { tick: intervals[0].fn, interval: intervals[0], calls, sessions, clients, context };
}

function addSessions(sessions, count) {
  for (let i = 1; i <= count; i += 1) sessions.set(`s${i}`, { cwd: `/proj/${i}` });
}

describe('timer:maintenance takes one review snapshot per tick', () => {
  test('5 tracked projects run one snapshot() and one refresh() each', async () => {
    const { tick, interval, calls, sessions, clients } = loadMaintenanceTick();
    addSessions(sessions, 5);
    clients.add({ readyState: 1, isAlive: true, _missedPongs: 0, ping: () => {} });

    assert.equal(interval.label, 'timer:maintenance');
    assert.equal(interval.ms, 30_000);

    await tick();

    assert.equal(calls.refresh, 5, 'sanity: every tracked project is refreshed this tick');
    assert.equal(calls.snapshot, 1, 'one snapshot for the whole tick, not one per project');
    assert.equal(calls.checkForChanges, 0, 'the registry matched, so the fallback never runs');

    await tick();
    assert.equal(calls.snapshot, 2, 'exactly one more snapshot for the next tick');
    assert.equal(calls.refresh, 10);
  });

  test('the one snapshot serves every project in the tick (its cards are what is broadcast)', async () => {
    const card = { path: '/proj/5', fileCount: 7, untracked: 3, files: [{ path: 'x.js' }] };
    const { tick, calls, sessions, clients } = loadMaintenanceTick({
      _reviewRepoRegistry: {
        refresh: async () => { calls.refresh += 1; return { matched: true, matchedKey: '/proj/5' }; },
        snapshot: () => { calls.snapshot += 1; return { projects: [card] }; },
      },
    });
    addSessions(sessions, 5);
    clients.add({ readyState: 1, isAlive: true, _missedPongs: 0, ping: () => {} });

    await tick();

    assert.equal(calls.snapshot, 1, 'still exactly one snapshot');
    assert.equal(calls.sent.length, 5, 'each of the 5 projects broadcasts the card it looked up');
    for (const payload of calls.sent) {
      const frame = JSON.parse(payload);
      assert.equal(frame.type, 'files-changed');
      assert.equal(frame.fileCount, 7, 'the hoisted snapshot is the source of the broadcast counts');
      assert.equal(frame.untracked, 3);
      assert.deepEqual(frame.files, ['x.js']);
    }
  });
});
