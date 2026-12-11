'use strict';

// The restart-inhibitor registry
// unit tests — liveness, the deadline + holder-only renew, registry-dir isolation
// and malformed/unreadable registries, plus the two meta-tests (1,000 stale files +
// 3 live returns exactly the 3 live ids, probing each entry once; a holder that never renews expires
// at its deadline).
//
// Unit tier on purpose (tools/classify-test-tier.js): no child_process, no real process, no sleep.
// Holder exit is exercised by injecting `isAlive`; the one mkdtemp is literally
// `fs.mkdtempSync(path.join(os.tmpdir(), …))`, everything else is `fs.mkdirSync` beneath it.
// CTM_RESTART_INHIBITOR_DIR / CTM_DATA_DIR are set in test.before and restored in test.after.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = require('../lib/restart-inhibitors');

let tmpRoot = '';
let registryRoot = '';
let dataRoot = '';
let saved = {};
let dirSeq = 0;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-inhibitors-'));
  registryRoot = path.join(tmpRoot, 'registry');
  dataRoot = path.join(tmpRoot, 'data');
  saved = {
    CTM_RESTART_INHIBITOR_DIR: process.env.CTM_RESTART_INHIBITOR_DIR,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  process.env.CTM_RESTART_INHIBITOR_DIR = registryRoot;
  process.env.CTM_DATA_DIR = dataRoot;
});

test.after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* expected: best-effort temp cleanup */ }
});

// A fresh registry dir under the one mkdtemp root (no second mkdtemp, so the file stays unit-tier).
const freshDir = () => {
  dirSeq += 1;
  const dir = path.join(tmpRoot, `reg-${dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// ── Acquire → list shows live ────────────────────────────────────────────────────────────
test('acquire then list shows the entry live', async () => {
  const dir = freshDir();
  const entry = lib.acquire({ scopes: ['restart'], reason: 'a probe', dir });
  assert.match(entry.id, /^inh_[0-9a-f]{16}$/);
  assert.equal(entry.v, 1);
  assert.deepEqual(entry.scopes, ['restart']);
  assert.equal(entry.reason, 'a probe');
  assert.equal(entry.holder.pid, process.pid);
  assert.ok(entry.holder.start_token, 'this process has a readable start token');
  assert.equal(entry.session_id, null);

  const entries = await lib.list({ dir });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, entry.id);
  assert.equal(entries[0].state, 'live');
  assert.equal(entries[0].stale_reason, undefined);
});

// ── A dead holder is stale/holder_exit ────────────────────────────────────────────────────
test('a holder that is gone reads stale/holder_exit', async () => {
  const dir = freshDir();
  lib.acquire({
    scopes: ['build'],
    reason: 'holder gone',
    dir,
    holder: { pid: 4294967000, start_token: 'ticks:1', host: 'h', cmd: 'node -e …' },
  });

  const entries = await lib.list({ dir, isAlive: async () => null });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].state, 'stale');
  assert.equal(entries[0].stale_reason, 'holder_exit');
});

// ── A reused pid with a different token is stale/pid_reused ───────────────────────────────
test('a PID reused with a different start token reads stale/pid_reused', async () => {
  const dir = freshDir();
  lib.acquire({
    scopes: ['build'],
    reason: 'reused pid',
    dir,
    holder: { pid: process.pid, start_token: 'ticks:1', host: 'h', cmd: 'x' },
  });
  const entries = await lib.list({ dir, isAlive: async () => 'ticks:2' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].state, 'stale');
  assert.equal(entries[0].stale_reason, 'pid_reused');
});

// ── holdMs > 24h throws; an unreadable holder token is refused ────────────────────────────
test('acquire throws TypeError above the 24h maximum', () => {
  const dir = freshDir();
  assert.throws(() => lib.acquire({ scopes: ['build'], reason: 'too long', holdMs: lib.MAX_HOLD_MS + 1, dir }), TypeError);
  assert.throws(() => lib.acquire({ scopes: ['nope'], reason: 'bad scope', dir }), TypeError);
  assert.throws(() => lib.acquire({ scopes: ['build'], reason: '   ', dir }), TypeError);
});

test('acquire refuses a holder whose start token is unreadable and writes nothing', () => {
  const dir = freshDir();
  assert.throws(
    () => lib.acquire({
      scopes: ['restart'],
      reason: 'no token',
      dir,
      holder: { pid: process.pid, start_token: null, host: 'h', cmd: 'x' },
    }),
    (error) => error instanceof TypeError && /holder start token unreadable/.test(error.message),
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'a refused hold leaves no file behind');
});

// ── Renew by a non-holder refuses ─────────────────────────────────────────────────────────
test('renew by a non-holder returns not_holder', () => {
  const dir = freshDir();
  const entry = lib.acquire({ scopes: ['build'], reason: 'owned', dir });
  const result = lib.renew(entry.id, { dir, holder: { pid: process.pid, start_token: 'ticks:not-me', host: 'h', cmd: 'x' } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_holder');
  const byHolder = lib.renew(entry.id, { dir });
  assert.equal(byHolder.ok, true);
});

// ── A past expires_at reads expired ───────────────────────────────────────────────────────
test('an entry past its expires_at reads expired', async () => {
  const dir = freshDir();
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  const entry = lib.acquire({ scopes: ['restart'], reason: 'short', holdMs: 1000, now: t0, dir });
  assert.equal(entry.expires_at, new Date(t0 + 1000).toISOString());

  const live = await lib.list({ dir, now: t0 + 500 });
  assert.equal(live[0].state, 'live');
  const expired = await lib.list({ dir, now: t0 + 1001 });
  assert.equal(expired[0].state, 'expired');
});

// ── Registry dir resolves from the configured path ──────────────────────────────────────────
test('CTM_RESTART_INHIBITOR_DIR overrides; two data dirs give two keyed registries', () => {
  assert.equal(
    lib.registryDir({ env: { CTM_RESTART_INHIBITOR_DIR: '/tmp/inhib-xyz' }, dataDir: '/whatever' }),
    path.resolve('/tmp/inhib-xyz'),
  );
  const a = lib.registryDir({ env: { XDG_STATE_HOME: tmpRoot }, dataDir: path.join(tmpRoot, 'd1') });
  const b = lib.registryDir({ env: { XDG_STATE_HOME: tmpRoot }, dataDir: path.join(tmpRoot, 'd2') });
  assert.notEqual(a, b);
  assert.ok(a.startsWith(tmpRoot) && b.startsWith(tmpRoot));
  // Same data dir → same registry (deterministic key).
  const a2 = lib.registryDir({ env: { XDG_STATE_HOME: tmpRoot }, dataDir: path.join(tmpRoot, 'd1') });
  assert.equal(a, a2);
  // The key is the first 12 hex of sha256 of the resolved data dir.
  const key = crypto.createHash('sha256').update(path.resolve(path.join(tmpRoot, 'd1'))).digest('hex').slice(0, 12);
  assert.ok(a.endsWith(path.join('ctm-memda', 'restart-inhibitors', key)));
});

// ── Nothing is written under the data dir ─────────────────────────────────────────────────
test('declaring a hold writes nothing under the data dir', () => {
  const dir = freshDir();
  lib.acquire({ scopes: ['build'], reason: 'outside the data dir', dir });
  assert.equal(fs.existsSync(dataRoot), false, 'the data dir is never created or written by this feature');
});

// ── A malformed file lists as invalid, never throws ───────────────────────────────────────
test('malformed files list as invalid and never throw', async () => {
  const dir = freshDir();
  fs.writeFileSync(path.join(dir, 'garbage.json'), '{ this is not json');
  fs.writeFileSync(path.join(dir, 'wrongversion.json'), JSON.stringify({ v: 99, id: 'inh_0000000000000000' }));
  fs.writeFileSync(path.join(dir, 'notobject.json'), JSON.stringify([1, 2, 3]));
  lib.acquire({ scopes: ['restart'], reason: 'good', dir });

  const entries = await lib.list({ dir });
  assert.equal(entries.length, 4);
  const states = entries.map((entry) => entry.state).sort();
  assert.deepEqual(states, ['invalid', 'invalid', 'invalid', 'live']);
  for (const entry of entries) {
    if (entry.state === 'invalid') {
      assert.ok(typeof entry.error === 'string' && entry.error.length > 0);
      assert.ok(typeof entry.file === 'string');
    }
  }
});

// ── An absent dir is "no holds"; an unreadable one is a reported fault, never [] ──────────
test('an unreadable registry dir lists as one invalid entry, never as empty', async () => {
  const notADir = path.join(tmpRoot, 'registry-is-a-file');
  fs.writeFileSync(notADir, 'not a directory\n');

  const entries = await lib.list({ dir: notADir });
  assert.equal(entries.length, 1, 'a fault must not read as "no holds"');
  assert.equal(entries[0].state, 'invalid');
  assert.equal(entries[0].file, notADir);
  assert.match(entries[0].error, /^registry unreadable: /);

  const absent = await lib.list({ dir: path.join(tmpRoot, 'never-created') });
  assert.deepEqual(absent, [], 'an absent dir is genuinely no holds');
});

// ── covered: covering() scopes + session survival ─────────────────────────────────────────
test('covering() honours kind, buildChange, and proven session survival', async () => {
  const dir = freshDir();
  lib.acquire({ scopes: ['restart'], reason: 'ctm restart', dir });
  lib.acquire({ scopes: ['memda'], reason: 'memda', dir });
  lib.acquire({ scopes: ['build'], reason: 'build', dir });
  lib.acquire({ scopes: ['restart'], reason: 'session-tied', sessionId: 'sess-1', dir });

  const ctm = await lib.covering({ kind: 'ctm', buildChange: false }, { dir });
  assert.deepEqual(ctm.map((e) => e.reason).sort(), ['ctm restart', 'session-tied']);

  const ctmBuild = await lib.covering({ kind: 'ctm', buildChange: true }, { dir });
  assert.deepEqual(ctmBuild.map((e) => e.reason).sort(), ['build', 'ctm restart', 'session-tied']);

  const memda = await lib.covering({ kind: 'memda', buildChange: false }, { dir });
  assert.deepEqual(memda.map((e) => e.reason), ['memda']);

  const survived = await lib.covering({ kind: 'ctm', buildChange: false }, {
    dir,
    survivalProven: (sessionId) => sessionId === 'sess-1',
  });
  assert.deepEqual(survived.map((e) => e.reason), ['ctm restart']);
});

// ── meta-test: 1,000 stale + 3 live — exactly the 3 live ids, one probe per entry ────────────
// ── shared classifier: listSync/coveringSync are the SYNCHRONOUS twins of list/covering ───────────
// The restart doors (server/parts/52-restart-guard.js, lib/api/worktrees.js) must decide a refusal in
// the SAME tick as the request -- the watchdog reads restartCtmInProcess's return value synchronously
// and apiRestartMemda reaches its supervisor without awaiting -- so they call listSync/coveringSync.
// These pin that the sync twins see a registry exactly as the async readers see it, so the two
// can never drift: same file set, same validation, same classification, same order, same error text.

const byFile = (rows) => rows.slice().sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

const rawEntry = (id, holder, { scopes = ['restart'], expiresInMs = 60 * 60 * 1000 } = {}) => ({
  v: 1,
  id,
  scopes,
  reason: id,
  holder: { pid: holder.pid, start_token: holder.start_token, host: 'h', cmd: 'c' },
  session_id: null,
  created_at: new Date().toISOString(),
  renewed_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + expiresInMs).toISOString(),
});

// The classifications the doors care about, one file each: live, holder_exit, pid_reused, expired, a
// different-scope live entry, and an unreadable/invalid one -- literals, so no real process is needed.
function writeMixedRegistry(dir) {
  const livePid = 4242;
  const entries = [
    rawEntry('inh_aaaaaaaaaaaaaaaa', { pid: livePid, start_token: 'tok-live' }, { scopes: ['restart'] }),
    rawEntry('inh_bbbbbbbbbbbbbbbb', { pid: 4294967000, start_token: 'tok-live' }),
    rawEntry('inh_cccccccccccccccc', { pid: livePid, start_token: 'tok-other' }),
    rawEntry('inh_dddddddddddddddd', { pid: livePid, start_token: 'tok-live' }, { expiresInMs: -60_000 }),
    rawEntry('inh_eeeeeeeeeeeeeeee', { pid: livePid, start_token: 'tok-live' }, { scopes: ['build'] }),
  ];
  for (const entry of entries) fs.writeFileSync(path.join(dir, `${entry.id}.json`), JSON.stringify(entry));
  fs.writeFileSync(path.join(dir, 'broken.json'), 'nope'); // unreadable/invalid (not JSON)
  return { livePid, tokens: new Map([[livePid, 'tok-live']]) };
}

test('listSync and list classify the same registry identically', async () => {
  const dir = freshDir();
  const { tokens } = writeMixedRegistry(dir);
  const isAliveSync = (pid) => tokens.get(pid) ?? null;
  const isAliveAsync = async (pid) => isAliveSync(pid);

  const sync = lib.listSync({ dir, isAlive: isAliveSync });
  const asyncRows = await lib.list({ dir, isAlive: isAliveAsync });

  // The sync twin returns the EXACT array the async twin resolves to -- same objects, same order.
  assert.deepEqual(byFile(sync), byFile(asyncRows), 'the sync twin mirrors list() row for row');

  // ...and that array is the classification the doors rely on (live / stale / expired / invalid).
  const classified = sync.filter((row) => row.state !== 'invalid').map((row) => [row.id, row.state]).sort();
  assert.deepEqual(classified, [
    ['inh_aaaaaaaaaaaaaaaa', 'live'],
    ['inh_bbbbbbbbbbbbbbbb', 'stale'], // holder_exit: the pid is gone
    ['inh_cccccccccccccccc', 'stale'], // pid_reused: same pid, a different start token
    ['inh_dddddddddddddddd', 'expired'],
    ['inh_eeeeeeeeeeeeeeee', 'live'], // a `build` hold is live too; its SCOPE decides covering
  ]);
  assert.equal(sync.find((row) => row.id === 'inh_bbbbbbbbbbbbbbbb').stale_reason, 'holder_exit');
  assert.equal(sync.find((row) => row.id === 'inh_cccccccccccccccc').stale_reason, 'pid_reused');

  // The invalid row is reported identically (file + error text), never as "no holds".
  const syncInvalid = sync.filter((row) => row.state === 'invalid');
  assert.equal(syncInvalid.length, 1);
  assert.deepEqual(byFile(syncInvalid), byFile(asyncRows.filter((row) => row.state === 'invalid')));
  assert.match(syncInvalid[0].error, /malformed JSON/);
});

test('coveringSync and covering return the same verdict (kind, buildChange, proven survival)', async () => {
  const dir = freshDir();
  const { tokens } = writeMixedRegistry(dir);
  const memda = lib.acquire({ scopes: ['memda'], reason: 'memda', dir, holder: { pid: 4242, start_token: 'tok-live', host: 'h', cmd: 'c' } });
  const isAliveSync = (pid) => tokens.get(pid) ?? null;
  const isAliveAsync = async (pid) => isAliveSync(pid);
  const ids = (rows) => rows.map((entry) => entry.id).sort();
  const syncOf = (restart) => lib.coveringSync(restart, { dir, isAlive: isAliveSync });
  const asyncOf = (restart) => lib.covering(restart, { dir, isAlive: isAliveAsync });

  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: false })), ['inh_aaaaaaaaaaaaaaaa']);
  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: false })), ids(await asyncOf({ kind: 'ctm', buildChange: false })));

  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: true })), ['inh_aaaaaaaaaaaaaaaa', 'inh_eeeeeeeeeeeeeeee']);
  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: true })), ids(await asyncOf({ kind: 'ctm', buildChange: true })));

  assert.deepEqual(ids(syncOf({ kind: 'memda', buildChange: false })), [memda.id]);
  assert.deepEqual(ids(syncOf({ kind: 'memda', buildChange: false })), ids(await asyncOf({ kind: 'memda', buildChange: false })));
  // ...and the SCOPES still separate the doors: a `memda` hold never covers a CTM restart, and the
  // restart-scoped hold never covers a Memda one.
  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: false })), ['inh_aaaaaaaaaaaaaaaa']);

  // A session-tied hold covers until its survival is PROVEN -- sync and async agree.
  const tied = lib.acquire({
    scopes: ['restart'], reason: 'session-tied', sessionId: 'sess-1', dir,
    holder: { pid: 4242, start_token: 'tok-live', host: 'h', cmd: 'c' },
  });
  assert.deepEqual(ids(syncOf({ kind: 'ctm', buildChange: false })), ['inh_aaaaaaaaaaaaaaaa', tied.id].sort());
  const proven = (sessionId) => sessionId === 'sess-1';
  const proveSync = lib.coveringSync({ kind: 'ctm', buildChange: false }, { dir, isAlive: isAliveSync, survivalProven: proven });
  const proveAsync = await lib.covering({ kind: 'ctm', buildChange: false }, { dir, isAlive: isAliveAsync, survivalProven: proven });
  assert.deepEqual(ids(proveSync), ['inh_aaaaaaaaaaaaaaaa']);
  assert.deepEqual(ids(proveSync), ids(proveAsync));
});

test('listSync reads an ABSENT dir as "no holds" and an unreadable one as a fault', async () => {
  const absentDir = path.join(tmpRoot, 'never-created');
  assert.deepEqual(lib.listSync({ dir: absentDir }), []);
  assert.deepEqual(lib.listSync({ dir: absentDir }), await lib.list({ dir: absentDir }));

  const notADir = path.join(tmpRoot, 'registry-is-a-file');
  fs.writeFileSync(notADir, 'not a directory\n');
  const syncFault = lib.listSync({ dir: notADir });
  assert.equal(syncFault.length, 1, 'a fault must not read as "no holds"');
  assert.equal(syncFault[0].state, 'invalid');
  assert.equal(syncFault[0].file, notADir);
  assert.match(syncFault[0].error, /^registry unreadable: /);
  assert.deepEqual(syncFault, await lib.list({ dir: notADir }), 'the async twin reports the same fault');
});

test('meta: 1,000 stale files + 3 live — covering() returns exactly the 3 live ids, probing each entry once', async () => {
  const dir = freshDir();
  const staleHolder = { pid: 4294967000, start_token: 'ticks:1', host: 'h', cmd: 'x' };
  for (let i = 0; i < 1000; i += 1) {
    const id = `inh_${String(i).padStart(16, '0')}`;
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
      v: 1, id, scopes: ['restart'], reason: `stale ${i}`, holder: staleHolder, session_id: null,
      created_at: new Date(0).toISOString(), renewed_at: new Date(0).toISOString(),
      expires_at: new Date(Date.UTC(2030, 0, 1)).toISOString(),
    }));
  }
  const liveTokens = new Map();
  const liveIds = [];
  for (let i = 0; i < 3; i += 1) {
    const entry = lib.acquire({
      scopes: ['restart'],
      reason: `live ${i}`,
      dir,
      holder: { pid: 100000 + i, start_token: `ticks:live-${i}`, host: 'h', cmd: 'x' },
    });
    liveTokens.set(entry.holder.pid, entry.holder.start_token);
    liveIds.push(entry.id);
  }
  let calls = 0;
  const isAlive = async (pid) => {
    calls += 1;
    return liveTokens.has(pid) ? liveTokens.get(pid) : null;
  };

  const covered = await lib.covering({ kind: 'ctm', buildChange: false }, { dir, isAlive });

  assert.equal(covered.length, 3);
  assert.deepEqual(covered.map((entry) => entry.id).sort(), liveIds.slice().sort());
  assert.ok(covered.every((entry) => entry.state === 'live'));
  assert.equal(calls, 1003, 'isAlive is called exactly once per valid entry (1,000 stale + 3 live)');
});

// ── meta-test: a holder that never renews expires at the deadline ────────────────────────────
test('meta: a holder that never renews expires exactly at its deadline', async () => {
  const dir = freshDir();
  const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
  const entry = lib.acquire({ scopes: ['restart'], reason: 'no renew', holdMs: lib.DEFAULT_HOLD_MS, now: t0, dir });
  const deadline = Date.parse(entry.expires_at);

  const before = await lib.covering({ kind: 'ctm', buildChange: false }, { dir, now: deadline - 1 });
  assert.equal(before.length, 1);

  const at = await lib.covering({ kind: 'ctm', buildChange: false }, { dir, now: deadline });
  assert.equal(at.length, 0, 'at the deadline the entry no longer covers');
  const listed = await lib.list({ dir, now: deadline });
  assert.equal(listed[0].state, 'expired');
});
