'use strict';

// red-first unit coverage for
// the individual per-site fixes, complementing the fixture-corpus ratchet gate
// (tests/main-sync-io-budget.test.js) and the source-string guards
// (tests/main-sync-io-wp4-source-guards.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCompactBakSizeCache } = require('../lib/transcript-cursor');
const { readFirstSlug, readFirstSlugAsync } = require('../lib/session-lineage');

function tmpDir(prefix = 'wp4-units-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- compactBakSizeCache.seed() ---

test('compactBakSizeCache.seed() populates from a batch stat map with zero fs calls', () => {
  const cache = createCompactBakSizeCache();
  const statMap = new Map([
    ['/fixture/a.jsonl.bak', { exists: true, size: 4096 }],
    ['/fixture/b.jsonl.bak', { exists: false, size: 0 }],
  ]);
  cache.seed(statMap);
  // get() with offlineOnly must never touch disk -- these paths don't exist on disk at all,
  // so a real statSync would throw/return 0 either way, but this proves the seeded value
  // (not a stat) is what's returned.
  assert.equal(cache.get('/fixture/a.jsonl', '/fixture/a.jsonl', { offlineOnly: true }), 4096);
  assert.equal(cache.get('/fixture/b.jsonl', '/fixture/b.jsonl', { offlineOnly: true }), 0);
});

test('compact backup fresh peek distinguishes known zero, expiry and miss without IO or TTL refresh', (t) => {
  const source = require('../lib/transcript-source');
  let clock = 100;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(source, 'statTranscriptSync', () => { assert.fail('fresh peek must never stat a transcript'); });
  const cache = createCompactBakSizeCache({ ttlMs: 5000 });
  const statPath = '/fixture/canonical.jsonl';
  const virtualPath = 'claude-desktop://project/session';
  cache.seed(new Map([
    [`${statPath}.bak`, { exists: true, size: 125 }],
    ['/fixture/zero.jsonl.bak', { exists: true, size: 0 }],
  ]));
  const entry = cache._entries.get(`${statPath}.bak`);
  const before = [...cache._entries].map(([key, value]) => [key, { ...value }]);
  assert.equal(cache.peekFresh(virtualPath, statPath), 125, 'physical stat path is the key for a virtual URI');
  assert.equal(cache.peekFresh('/fixture/zero.jsonl'), 0, 'zero is a fresh known observation');
  assert.equal(cache.peekFresh('/fixture/missing.jsonl'), undefined);
  assert.equal(cache.peekFresh(''), undefined);
  clock = 5099;
  assert.equal(cache.peekFresh(virtualPath, statPath), 125, 'entry remains fresh until its existing TTL boundary');
  assert.equal(cache._entries.get(`${statPath}.bak`), entry, 'peek retains the original entry object');
  assert.deepEqual([...cache._entries], before, 'peek does not refresh timestamps, reseed or mutate the map');
  clock = 5100;
  assert.equal(cache.peekFresh(virtualPath, statPath), undefined, 'TTL equality is expired');
  assert.equal(cache.peekFresh('/fixture/zero.jsonl'), undefined, 'expired zero is unknown');
  assert.deepEqual([...cache._entries], before, 'expired peek does not evict or extend entries');
  cache.clear(virtualPath, statPath);
  assert.equal(cache.peekFresh(virtualPath, statPath), undefined);
  assert.equal(cache._entries.has(`${statPath}.bak`), false, 'clear invalidates the normalized stat key');
  const disabled = createCompactBakSizeCache({ ttlMs: 0 });
  disabled.seed(new Map([['/fixture/zero.jsonl.bak', { exists: true, size: 0 }]]));
  const disabledBefore = [...disabled._entries];
  assert.equal(disabled.peekFresh('/fixture/zero.jsonl'), undefined, 'disabled TTL never publishes a fresh observation');
  assert.deepEqual([...disabled._entries], disabledBefore);
});

test('get({ offlineOnly: true }) on an un-seeded entry returns 0, never statSync', () => {
  const cache = createCompactBakSizeCache();
  // No seed() call at all -- a real file that DOES exist on disk, to prove offlineOnly
  // skips the statSync that would otherwise find it.
  const dir = tmpDir();
  const jsonlPath = path.join(dir, 'x.jsonl');
  const bakPath = `${jsonlPath}.bak`;
  fs.writeFileSync(bakPath, 'x'.repeat(999));
  assert.equal(cache.get(jsonlPath, jsonlPath, { offlineOnly: true }), 0, 'un-seeded + offlineOnly must not stat the real .bak file');
  // Sanity: without offlineOnly, the same cache DOES find it (proves the file is real).
  assert.equal(cache.get(jsonlPath, jsonlPath), 999);
});

test('seed() respects the TTL like a normal get() would', () => {
  const cache = createCompactBakSizeCache({ ttlMs: 5000 });
  cache.seed(new Map([['/fixture/c.jsonl.bak', { exists: true, size: 111 }]]));
  assert.equal(cache.get('/fixture/c.jsonl', '/fixture/c.jsonl', { offlineOnly: true }), 111);
});

// --- readFirstSlugAsync parity with readFirstSlug ---

test('readFirstSlugAsync matches readFirstSlug on a file without a slug', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'no-slug.jsonl');
  fs.writeFileSync(p, JSON.stringify({ type: 'user', sessionId: 'sid-1', message: { role: 'user', content: 'hi' } }) + '\n');
  const syncResult = readFirstSlug(p);
  const asyncResult = await readFirstSlugAsync(p);
  assert.deepEqual(asyncResult, syncResult);
  assert.equal(asyncResult.slug, null);
  assert.equal(asyncResult.sessionId, 'sid-1');
});

test('readFirstSlugAsync matches readFirstSlug on a fixture with a >64KB first row before the slug row', async () => {
  const dir = tmpDir();
  const p = path.join(dir, 'big-row.jsonl');
  // A single JSON row whose serialized line exceeds the 64KB chunk size readFirstSlug(Async)
  // reads in -- forces both implementations to span multiple chunks/reads before the slug row.
  const bigRow = { type: 'file-history-snapshot', messageId: 'x', blob: 'y'.repeat(80 * 1024) };
  const slugRow = { type: 'user', sessionId: 'sid-2', slug: 'quiet-drifting-comet', message: { role: 'user', content: 'hi' } };
  fs.writeFileSync(p, [JSON.stringify(bigRow), JSON.stringify(slugRow)].join('\n') + '\n');
  const syncResult = readFirstSlug(p);
  const asyncResult = await readFirstSlugAsync(p);
  assert.deepEqual(asyncResult, syncResult);
  assert.equal(asyncResult.slug, 'quiet-drifting-comet');
  assert.equal(asyncResult.sessionId, 'sid-2');
});

test('readFirstSlugAsync tolerates a missing file the same way readFirstSlug does', async () => {
  const missing = '/no/such/path-wp4.jsonl';
  const syncResult = readFirstSlug(missing);
  const asyncResult = await readFirstSlugAsync(missing);
  assert.deepEqual(asyncResult, syncResult);
  assert.deepEqual(asyncResult, { slug: null, sessionId: null, parentUuid: null, cwd: null, timestamp: null });
});

// --- two-pass off-thread resolution (module-level behavior, not the scheduler job) ---

test('resolvePersistAgentSessionRows records paths in pass 1 and resolves via the batch map in pass 2', async () => {
  const { resolvePersistAgentSessionRows } = require('../lib/persist-agent-session-offthread-resolve');
  const dir = tmpDir();
  const jsonlPath = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(jsonlPath, '{}\n');

  const rows = [{ ctm_session_id: 'ctm-1', cmd: 'claude', cwd: dir, args: '[]' }];
  const askedByOffThread = [];
  const agentRow = {
    agent_session_id: 'agent-1',
    ctm_session_id: 'ctm-1',
    provider: 'claude',
    provider_resume_id: '',
    jsonl_path: jsonlPath,
    file_size: 0,
    modified_at: '2026-09-11T10:00:00.000Z',
    updated_at: '', created_at: '',
  };
  const dbModule = {
    getDomainDb: () => ({
      prepare: () => ({
        get: () => agentRow,
        all: () => [agentRow],
        run: () => ({}),
      }),
    }),
    updateStartupTaskAgentSession: () => {},
  };
  const result = await resolvePersistAgentSessionRows({
    rows,
    cols: new Set(['ctm_session_id', 'cmd', 'args', 'cwd']),
    coreDb: dbModule.getDomainDb('core'),
    dbModule,
    getSession: () => null,
    detectAgentType: (cmd) => (String(cmd).includes('claude') ? 'claude' : ''),
    normalizeAgentType: (t) => t || '',
    resolveRestoreArgsFromAgentSessions: require('../lib/session-restore').resolveRestoreArgsFromAgentSessions,
    resolveRestoreCwdFromAgentSession: require('../lib/session-restore').resolveRestoreCwdFromAgentSession,
    statFilesOffThread: async (paths) => {
      askedByOffThread.push(...paths);
      return new Map(paths.map((p) => [p, { exists: p === jsonlPath, size: p === jsonlPath ? 3 : 0, isDirectory: false }]));
    },
    dispatchOwnerMutation: async () => {},
    yieldToEventLoop: async () => {},
  });
  assert.ok(askedByOffThread.includes(jsonlPath), 'pass 1 must have recorded the jsonl_path it later resolves in pass 2');
  assert.equal(result.skipped, undefined, 'must not skip when the batch stat succeeds');
  assert.equal(result.synced, 1);
});

test('resolvePersistAgentSessionRows skips the whole tick (never falls back to a sync stat) when the batch is unavailable', async () => {
  const { resolvePersistAgentSessionRows } = require('../lib/persist-agent-session-offthread-resolve');
  const dir = tmpDir();
  const jsonlPath = path.join(dir, 'agent2.jsonl');
  fs.writeFileSync(jsonlPath, '{}\n');
  const rows = [{ ctm_session_id: 'ctm-2', cmd: 'claude', cwd: dir, args: '[]' }];
  const agentRow2 = { agent_session_id: 'agent-2', ctm_session_id: 'ctm-2', provider: 'claude', provider_resume_id: '', jsonl_path: jsonlPath, file_size: 0, modified_at: '', updated_at: '', created_at: '' };
  const dbModule = {
    getDomainDb: () => ({
      prepare: () => ({
        get: () => agentRow2,
        all: () => [agentRow2],
        run: () => ({}),
      }),
    }),
    updateStartupTaskAgentSession: () => {},
  };
  const result = await resolvePersistAgentSessionRows({
    rows,
    cols: new Set(['ctm_session_id', 'cmd', 'args', 'cwd']),
    coreDb: dbModule.getDomainDb('core'),
    dbModule,
    getSession: () => null,
    detectAgentType: () => 'claude',
    normalizeAgentType: (t) => t || '',
    resolveRestoreArgsFromAgentSessions: require('../lib/session-restore').resolveRestoreArgsFromAgentSessions,
    resolveRestoreCwdFromAgentSession: require('../lib/session-restore').resolveRestoreCwdFromAgentSession,
    statFilesOffThread: undefined, // pool unavailable
    dispatchOwnerMutation: async () => { throw new Error('must not be called when the tick is skipped'); },
    yieldToEventLoop: async () => {},
  });
  assert.equal(result.skipped, 'stat_offthread_unavailable');
  assert.equal(result.synced, 0);
});
