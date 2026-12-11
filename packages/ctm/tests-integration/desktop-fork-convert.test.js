'use strict';

/*
 * desktop-fork-convert.test.js — Steps 2+3 of the Claude Desktop snapshot-and-fork.
 *
 * convertDesktopConversation() is the server-side orchestrator behind POST
 * /api/claude-desktop/convert. It ties Step 1 (materialize a resumable transcript) and
 * Step 2 (db dedup link) together:
 *   - new conversation        → fresh fork id, materialized .jsonl, linked in the DB,
 *   - already-converted        → returns the SAME fork id, no duplicate (existing:true),
 *   - converted but file gone   → re-materializes at the SAME fork id (self-heal),
 *   - no usable cached messages → throws (Desktop only cached the recent-list stub).
 *
 * Merged with the former desktop-fork-db-link.test.js
 * (the db dedup-link column/lookup that Step 2 backs) — both files shared the identical
 * loadFreshDb() helper and the same lib/desktop-fork.js surface, just split by seam.
 * Every assertion from both files is preserved; loadFreshDb() now clones the pre-migrated
 * template instead of running initDb()'s full DDL ladder per test.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const dbModulePath = path.join(repoRoot, 'db.js');
const tempDb = require('../tests/helpers/temp-db');
const desktopFork = require('../lib/desktop-fork');
const resumeCwd = require('../lib/resume-cwd');

let cleanupFns = [];

function mkRoots() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-desktop-fork-convert-'));
  cleanupFns.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  return { root, claudeConfigDir: path.join(root, '.claude'), work };
}

function loadFreshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-desktop-fork-convert-db-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  try { require(dbModulePath).closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve(dbModulePath)];
  process.env.CTM_DATA_DIR = dir;
  const db = require(dbModulePath);
  // cloneDb() still calls initDb() on the copy, but skips the createTables()
  // DDL because the cloned template already has the current schema.
  tempDb.cloneDb(dir, { dbModule: db });
  cleanupFns.push(() => { try { db.closeDb({ checkpointMode: 'NONE' }); } catch {} });
  return db;
}

const SESSION = {
  uuid: 'desktop-conv-xyz',
  model: 'claude-opus-4-8',
  messages: [
    { role: 'user', text: 'Plan a rider app', timestamp: '2026-06-21T10:00:00.000Z' },
    { role: 'assistant', text: 'Here is the plan.', timestamp: '2026-06-21T10:00:05.000Z' },
  ],
};

let forkCounter = 0;
function convert(db, roots, session = SESSION) {
  return desktopFork.convertDesktopConversation({
    session,
    cwd: roots.work,
    db,
    homeDir: roots.root,
    claudeConfigDir: roots.claudeConfigDir,
    forkUuidFn: () => `00000000-0000-4000-8000-${String(forkCounter++).padStart(12, '0')}`,
    lineUuidFn: (() => { let n = 0; return () => `ln-${n++}`; })(),
  });
}

afterEach(() => {
  while (cleanupFns.length) { const fn = cleanupFns.pop(); try { fn(); } catch {} }
});

describe('convertDesktopConversation', () => {
  it('materializes a fork and links it in the DB on first conversion', async () => {
    const db = loadFreshDb();
    const roots = mkRoots();
    const out = await convert(db, roots);

    assert.equal(out.existing, false);
    assert.ok(out.forkSessionId, 'returns a fork id');
    assert.ok(fs.existsSync(out.jsonlPath), 'transcript written');
    assert.equal(out.jsonlPath,
      path.join(resumeCwd.claudeProjectDirForCwd(roots.work, { homeDir: roots.root, claudeConfigDir: roots.claudeConfigDir }), `${out.forkSessionId}.jsonl`));

    const link = db.getForkForDesktopUuid('desktop-conv-xyz');
    assert.ok(link, 'db link recorded');
    assert.equal(link.agent_session_id, out.forkSessionId);
    assert.equal(link.jsonl_path, out.jsonlPath);
  });

  it('is idempotent — a second conversion returns the same fork, no duplicate', async () => {
    const db = loadFreshDb();
    const roots = mkRoots();
    const first = await convert(db, roots);
    const mtime = fs.statSync(first.jsonlPath).mtimeMs;

    const second = await convert(db, roots);
    assert.equal(second.existing, true);
    assert.equal(second.forkSessionId, first.forkSessionId);
    assert.equal(fs.statSync(second.jsonlPath).mtimeMs, mtime, 'file not rewritten');
  });

  it('self-heals — re-materializes at the same fork id when the transcript was deleted', async () => {
    const db = loadFreshDb();
    const roots = mkRoots();
    const first = await convert(db, roots);
    fs.rmSync(first.jsonlPath);

    const healed = await convert(db, roots);
    assert.equal(healed.forkSessionId, first.forkSessionId, 'same fork id reused');
    assert.ok(fs.existsSync(healed.jsonlPath), 'transcript recreated');
  });

  it('throws when the Desktop conversation has no usable cached messages', async () => {
    const db = loadFreshDb();
    const roots = mkRoots();
    await assert.rejects(convert(db, roots, { uuid: 'empty-conv', messages: [{ role: 'system', text: 'note' }] }),
      /no .*message/i);
  });
});

describe('Claude Desktop fork DB linkage', () => {
  it('migration adds the forked_from_desktop_uuid column to agent_sessions', () => {
    const db = loadFreshDb();
    const cols = db.dbFor('agent_sessions').prepare('PRAGMA table_info(agent_sessions)').all().map((c) => c.name);
    assert.ok(cols.includes('forked_from_desktop_uuid'), 'column present after migration');
  });

  it('getForkForDesktopUuid round-trips the link and returns null for unknown uuids', () => {
    const db = loadFreshDb();
    db.upsertAgentSessionIdentity('fork-session-1', {
      provider: 'claude',
      jsonlPath: '/tmp/projects/x/fork-session-1.jsonl',
      forkedFromDesktopUuid: 'desktop-uuid-abc',
    });

    const fork = db.getForkForDesktopUuid('desktop-uuid-abc');
    assert.ok(fork, 'fork found for the originating desktop uuid');
    assert.equal(fork.agent_session_id, 'fork-session-1');
    assert.equal(fork.jsonl_path, '/tmp/projects/x/fork-session-1.jsonl');

    assert.equal(db.getForkForDesktopUuid('desktop-uuid-unknown'), null);
    assert.equal(db.getForkForDesktopUuid(''), null);
  });

  it('keeps each Desktop conversation linked to its own fork (dedup isolation)', () => {
    const db = loadFreshDb();
    db.upsertAgentSessionIdentity('fork-A', { provider: 'claude', forkedFromDesktopUuid: 'desk-A' });
    db.upsertAgentSessionIdentity('fork-B', { provider: 'claude', forkedFromDesktopUuid: 'desk-B' });

    assert.equal(db.getForkForDesktopUuid('desk-A').agent_session_id, 'fork-A');
    assert.equal(db.getForkForDesktopUuid('desk-B').agent_session_id, 'fork-B');
  });

  it('listDesktopForks returns every linked fork and excludes unlinked sessions', () => {
    const db = loadFreshDb();
    db.upsertAgentSessionIdentity('fork-A', { provider: 'claude', jsonlPath: '/p/fork-A.jsonl', projectPath: '/work/a', forkedFromDesktopUuid: 'desk-A' });
    db.upsertAgentSessionIdentity('fork-B', { provider: 'claude', jsonlPath: '/p/fork-B.jsonl', projectPath: '/work/b', forkedFromDesktopUuid: 'desk-B' });
    db.upsertAgentSessionIdentity('plain', { provider: 'claude', jsonlPath: '/p/plain.jsonl' }); // not a fork

    const forks = db.listDesktopForks();
    assert.equal(forks.length, 2);
    const byDesktop = Object.fromEntries(forks.map((f) => [f.desktopUuid, f]));
    assert.equal(byDesktop['desk-A'].forkSessionId, 'fork-A');
    assert.equal(byDesktop['desk-A'].jsonlPath, '/p/fork-A.jsonl');
    assert.equal(byDesktop['desk-B'].projectPath, '/work/b');
    assert.ok(!forks.some((f) => f.forkSessionId === 'plain'));
  });
});
