// Tests for lib/session-lineage.js — slug-first verification that a Claude
// JSONL legitimately belongs to a given CTM tab, replacing the word-overlap
// heuristic that allowed cross-slug contamination.
//
// Signals (in order of reliability):
//   1. slug match (primary)
//   2. prefix-copy sessionId (--resume lineage)
//   3. lsof on tab PTY (authoritative live check; mocked in tests)
//   4. fallback: cwd + timestamp (backward-compat for older JSONLs w/o slug)

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const {
  readFirstSlug,
  readPrefixSessionIds,
  canonicalSlugForTab,
  verifyLineage,
  verifyLineageAsync,
} = require('../lib/session-lineage');

// ---------- helpers ----------

function tmpDir(prefix = 'ctm-lineage-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(dir, filename, rows) {
  const p = path.join(dir, filename);
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return p;
}

function makeDb() {
  const d = new Database(':memory:');
  const ddl = [
    "CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, project_path TEXT, cwd TEXT, title TEXT, user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)",
    "CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, project_path TEXT, jsonl_path TEXT, first_message TEXT, file_size INTEGER DEFAULT 0, modified_at TEXT, hostname TEXT, model TEXT, git_branch TEXT, user_msg_count INTEGER DEFAULT 0, slug TEXT DEFAULT '', created_at TEXT, updated_at TEXT)",
  ];
  for (const stmt of ddl) d.prepare(stmt).run();
  return d;
}

function insertAgent(d, { agentId, ctmId, slug, createdAt = '2026-04-01' }) {
  d.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, slug, created_at) VALUES (?, ?, ?, ?)')
    .run(agentId, ctmId, slug, createdAt);
}

// Typical Claude Code first-user row with slug populated.
function userRow({ sessionId, slug, parentUuid = null, cwd = '/repo', ts = '2026-04-23T20:51:11.622Z', uuid }) {
  return {
    parentUuid,
    isSidechain: false,
    userType: 'external',
    cwd,
    sessionId,
    version: '2.1.69',
    gitBranch: 'main',
    slug,
    type: 'user',
    message: { role: 'user', content: 'hi' },
    uuid: uuid || 'uuid-' + Math.random().toString(36).slice(2, 10),
    timestamp: ts,
  };
}

// ---------- readFirstSlug ----------

test('readFirstSlug — returns slug from first row that has one', () => {
  const dir = tmpDir();
  const p = writeJsonl(dir, 'a.jsonl', [
    { type: 'file-history-snapshot', messageId: 'x' },
    userRow({ sessionId: 'a-id', slug: 'brave-flying-otter' }),
  ]);
  const got = readFirstSlug(p);
  assert.strictEqual(got.slug, 'brave-flying-otter');
  assert.strictEqual(got.sessionId, 'a-id');
});

test('readFirstSlug — returns null slug when no row has one (backward-compat)', () => {
  const dir = tmpDir();
  const p = writeJsonl(dir, 'a.jsonl', [
    { type: 'user', sessionId: 'a-id', message: { role: 'user', content: 'hi' } },
  ]);
  const got = readFirstSlug(p);
  assert.strictEqual(got.slug, null);
  assert.strictEqual(got.sessionId, 'a-id');
});

test('readFirstSlug — tolerates missing/empty/corrupt files', () => {
  assert.deepStrictEqual(readFirstSlug('/no/such/path.jsonl'), { slug: null, sessionId: null, parentUuid: null, cwd: null, timestamp: null });
  const dir = tmpDir();
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.strictEqual(readFirstSlug(empty).slug, null);
  const garbage = path.join(dir, 'junk.jsonl');
  fs.writeFileSync(garbage, 'not json\n{also not json\n');
  assert.strictEqual(readFirstSlug(garbage).slug, null);
});

// ---------- readPrefixSessionIds ----------

test('readPrefixSessionIds — detects --resume prefix-copy pattern', () => {
  const dir = tmpDir();
  // Mirrors the real .bak observed: old sessionId appears in prefix, then switches.
  const p = writeJsonl(dir, 'child.jsonl', [
    userRow({ sessionId: 'parent-id', slug: 'shared-slug' }),
    { type: 'file-history-snapshot', sessionId: 'parent-id' },
    userRow({ sessionId: 'child-id', slug: 'shared-slug' }),
  ]);
  const ids = readPrefixSessionIds(p, 10);
  assert.deepStrictEqual(new Set(ids), new Set(['parent-id', 'child-id']));
});

test('readPrefixSessionIds — returns only filename id when no prefix copy', () => {
  const dir = tmpDir();
  const p = writeJsonl(dir, 'a.jsonl', [
    userRow({ sessionId: 'a-id', slug: 'x' }),
    userRow({ sessionId: 'a-id', slug: 'x' }),
  ]);
  const ids = readPrefixSessionIds(p, 10);
  assert.deepStrictEqual(ids, ['a-id']);
});

// ---------- canonicalSlugForTab ----------

test('canonicalSlugForTab — returns slug of self-ref row', () => {
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'original-slug', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'cross-link-a', ctmId: 'tab-a', slug: 'wrong-slug', createdAt: '2026-04-02' });
  assert.strictEqual(canonicalSlugForTab(d, 'tab-a'), 'original-slug');
});

test('canonicalSlugForTab — falls back to earliest row when no self-ref exists', () => {
  const d = makeDb();
  insertAgent(d, { agentId: 'later-agent', ctmId: 'tab-b', slug: 'later-slug', createdAt: '2026-04-10' });
  insertAgent(d, { agentId: 'first-agent', ctmId: 'tab-b', slug: 'first-slug', createdAt: '2026-04-01' });
  assert.strictEqual(canonicalSlugForTab(d, 'tab-b'), 'first-slug');
});

test('canonicalSlugForTab — returns null when no agent_sessions exist', () => {
  const d = makeDb();
  assert.strictEqual(canonicalSlugForTab(d, 'unknown-tab'), null);
});

test('canonicalSlugForTab — skips empty slug values (backward-compat for un-backfilled rows)', () => {
  const d = makeDb();
  insertAgent(d, { agentId: 'old-row', ctmId: 'tab-c', slug: '', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'tab-c', ctmId: 'tab-c', slug: 'real-slug', createdAt: '2026-04-02' });
  assert.strictEqual(canonicalSlugForTab(d, 'tab-c'), 'real-slug');
});

// ---------- verifyLineage ----------

test('verifyLineage — accepts when slug matches canonical', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'shared-slug' });
  const cand = writeJsonl(dir, 'candidate.jsonl', [
    userRow({ sessionId: 'candidate', slug: 'shared-slug', cwd: '/repo' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'slug_match');
});

test('verifyLineage — REJECTS when slug differs (the bug we are fixing)', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'starry-churning-glacier' });
  const cand = writeJsonl(dir, 'candidate.jsonl', [
    userRow({ sessionId: 'candidate', slug: 'synchronous-noodling-spindle', cwd: '/repo' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'slug_mismatch');
  assert.strictEqual(result.details.canonical, 'starry-churning-glacier');
  assert.strictEqual(result.details.candidate, 'synchronous-noodling-spindle');
});

test('verifyLineage — accepts via prefix-copy when slug differs but file is a --resume of a known agent', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'original-slug', createdAt: '2026-04-01' });
  insertAgent(d, { agentId: 'parent-id', ctmId: 'tab-a', slug: 'original-slug', createdAt: '2026-04-02' });
  const cand = writeJsonl(dir, 'child.jsonl', [
    userRow({ sessionId: 'parent-id', slug: 'different-slug-somehow' }),
    userRow({ sessionId: 'child', slug: 'different-slug-somehow' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'prefix_copy');
});

test('verifyLineage — REJECTS when prefix-copy sessionId is unknown to this tab', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'my-slug' });
  const cand = writeJsonl(dir, 'child.jsonl', [
    userRow({ sessionId: 'some-other-tabs-session', slug: 'other-slug' }),
    userRow({ sessionId: 'child', slug: 'other-slug' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
});

test('verifyLineage — refuses when candidate has no slug (backward-compat, safe default)', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'my-slug' });
  // Older Claude Code version without slug field.
  const cand = writeJsonl(dir, 'candidate.jsonl', [
    { parentUuid: null, cwd: '/repo', sessionId: 'candidate', type: 'user',
      message: { role: 'user', content: 'hi' }, uuid: 'u', timestamp: '2026-04-23T20:00:00Z' },
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'unverifiable_no_slug');
});

test('verifyLineage — REJECTS when canonical slug unknown AND candidate has slug (refuse rather than cross-link)', () => {
  const dir = tmpDir();
  const d = makeDb();
  d.prepare('INSERT INTO ctm_sessions (id, created_at) VALUES (?, ?)').run('tab-new', '2026-04-01');
  const cand = writeJsonl(dir, 'candidate.jsonl', [
    userRow({ sessionId: 'candidate', slug: 'some-slug' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-new', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
});

test('verifyLineage — rejects when cwd mismatches (basic structural check preserved)', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'tab-a', ctmId: 'tab-a', slug: 'my-slug' });
  const cand = writeJsonl(dir, 'candidate.jsonl', [
    userRow({ sessionId: 'candidate', slug: 'my-slug', cwd: '/different/repo' }),
  ]);
  const result = verifyLineage(cand, { ctmSessionId: 'tab-a', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'cwd_mismatch');
});

// ---------- forked_from ----------

// A compaction fork: 3 slug-less header rows, then a compact_boundary row and user rows that carry
// the top-level `forkedFrom.sessionId` link (row 4 on), and whose top-level sessionId is the NEW id.
// Every row shares the tab's cwd; no row carries a slug.
function forkedJsonl(dir, filename, { newId, forkedFromId, cwd = '/repo' }) {
  const header = (type) => ({ type, sessionId: newId, cwd });
  return writeJsonl(dir, filename, [
    header('file-history-snapshot'),
    header('summary'),
    header('system'),
    { type: 'system', subtype: 'compact_boundary', sessionId: newId, cwd, forkedFrom: { sessionId: forkedFromId, messageUuid: 'm1' } },
    { ...userRow({ sessionId: newId, slug: undefined, cwd }), forkedFrom: { sessionId: forkedFromId, messageUuid: 'm2' } },
  ]);
}

test('verifyLineageAsync — accepts a compaction fork via forkedFrom.sessionId', async () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'old', ctmId: 'tab-T', slug: '' });
  const cand = forkedJsonl(dir, 'new.jsonl', { newId: 'new', forkedFromId: 'old', cwd: '/repo' });
  const result = await verifyLineageAsync(cand, { ctmSessionId: 'tab-T', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'forked_from');
  assert.strictEqual(result.details.matchedAgentId, 'old');
});

test('verifyLineage — the sync path also accepts a compaction fork', () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'old', ctmId: 'tab-T', slug: '' });
  const cand = forkedJsonl(dir, 'new.jsonl', { newId: 'new', forkedFromId: 'old', cwd: '/repo' });
  const result = verifyLineage(cand, { ctmSessionId: 'tab-T', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'forked_from');
});

test('verifyLineageAsync — a forkedFrom id not in the tab known ids is refused', async () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'old', ctmId: 'tab-T', slug: '' });
  const cand = forkedJsonl(dir, 'new.jsonl', { newId: 'new', forkedFromId: 'some-other-tab', cwd: '/repo' });
  const result = await verifyLineageAsync(cand, { ctmSessionId: 'tab-T', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
  assert.notStrictEqual(result.reason, 'forked_from');
});

test('verifyLineageAsync — a cwd mismatch still wins over a matching forkedFrom', async () => {
  const dir = tmpDir();
  const d = makeDb();
  insertAgent(d, { agentId: 'old', ctmId: 'tab-T', slug: '' });
  const cand = forkedJsonl(dir, 'new.jsonl', { newId: 'new', forkedFromId: 'old', cwd: '/other/repo' });
  const result = await verifyLineageAsync(cand, { ctmSessionId: 'tab-T', cwd: '/repo', createdAt: Date.parse('2026-04-01') }, d);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'cwd_mismatch');
});
