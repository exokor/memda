'use strict';
// @test-inputs: ../db.js ../db/
// Automatic identity deletes happen only for a TRUE ghost.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { isTrueGhost } = require('../lib/session-identity-guard');
const { queryGhostReaperCandidates } = require('../lib/ghost-reaper-query');
const sessionIntegrity = require('../session-integrity');
const { withClonedDb } = require('../tests/helpers/temp-db');

const ROOT = path.resolve(__dirname, '..');
const Database = loadSqliteDriver({ source: 'session-identity-guard-test' });
let scratch;
let priorDataDir;

test.before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-identity-guard-'));
  priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = path.join(scratch, 'data');
  fs.mkdirSync(process.env.CTM_DATA_DIR, { recursive: true });
});
test.after(() => {
  if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = priorDataDir;
  fs.rmSync(scratch, { recursive: true, force: true });
});

function makeDb({ withText = true, withManifest = false } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude',
      jsonl_path TEXT DEFAULT '', file_size INTEGER DEFAULT 0, slug TEXT DEFAULT '',
      modified_at TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE startup_tasks (ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT);
  `);
  if (withText) db.exec('CREATE TABLE conversation_text_items_v2 (session_id TEXT NOT NULL, stable_key TEXT)');
  if (withManifest) db.exec('CREATE TABLE source_archive_manifest (source_path TEXT PRIMARY KEY)');
  return db;
}

function seedSession(db, { ctm, agent, jsonlPath, textRows = 0 }) {
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(ctm);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?, ?, ?)').run(agent, ctm, jsonlPath);
  for (let i = 0; i < textRows; i++) {
    db.prepare('INSERT INTO conversation_text_items_v2 (session_id, stable_key) VALUES (?, ?)').run(ctm, `k${i}`);
  }
}

function guardOpts(extra = {}) {
  return {
    dataDir: path.join(scratch, 'data'),
    projectsRoot: path.join(scratch, 'projects'),
    trashRoot: path.join(scratch, 'data', 'transcript-trash'),
    ...extra,
  };
}

// ---- isTrueGhost: each evidence kind ----

test('isTrueGhost: no evidence at all (and no manifest table) is a ghost', () => {
  const db = makeDb();
  try {
    const v = isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'a1', jsonlPath: path.join(scratch, 'projects', 'p', 'a1.jsonl') }, guardOpts());
    assert.deepEqual(v, { ghost: true, reasons: [] });
  } finally { db.close(); }
});

test('isTrueGhost: stored text under the ctm id, or the agent id, keeps identity', () => {
  const db = makeDb();
  try {
    seedSession(db, { ctm: 'c1', agent: 'a1', jsonlPath: '/x/a1.jsonl', textRows: 1 });
    db.prepare('INSERT INTO conversation_text_items_v2 (session_id, stable_key) VALUES (?, ?)').run('a2', 'k');
    assert.deepEqual(isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'zz', jsonlPath: '/x/a1.jsonl' }, guardOpts()).reasons, ['stored_text']);
    assert.deepEqual(isTrueGhost(db, { ctmSessionId: 'zz', agentSessionId: 'a2', jsonlPath: '/x/a2.jsonl' }, guardOpts()).reasons, ['stored_text']);
  } finally { db.close(); }
});

test('isTrueGhost: a source_archive_manifest row for the path keeps identity', () => {
  const db = makeDb({ withManifest: true });
  try {
    db.prepare('INSERT INTO source_archive_manifest (source_path) VALUES (?)').run('/x/a1.jsonl');
    const v = isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'a1', jsonlPath: '/x/a1.jsonl' }, guardOpts());
    assert.deepEqual(v, { ghost: false, reasons: ['manifest_row'] });
    assert.equal(isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'a1', jsonlPath: '/x/other.jsonl' }, guardOpts()).ghost, true);
  } finally { db.close(); }
});

test('isTrueGhost: a trash manifest entry with the same basename keeps identity', () => {
  const db = makeDb();
  try {
    const trashDir = path.join(scratch, 'data', 'transcript-trash', '2026-09-30T00-00-00Z-abc');
    fs.mkdirSync(trashDir, { recursive: true });
    fs.writeFileSync(path.join(trashDir, 'manifest.json'), JSON.stringify({ entries: [{ originalPath: '/old/place/trashed-1.jsonl', trashPath: 'x' }] }));
    fs.mkdirSync(path.join(scratch, 'data', 'transcript-trash', 'corrupt'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'data', 'transcript-trash', 'corrupt', 'manifest.json'), '{not json');
    assert.deepEqual(isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'trashed-1', jsonlPath: '/a/b/trashed-1.jsonl' }, guardOpts()), { ghost: false, reasons: ['trash'] });
    assert.equal(isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'n', jsonlPath: '/a/b/not-trashed.jsonl' }, guardOpts()).ghost, true);
  } finally { db.close(); }
});

test('A: a handle without conversation_text_items_v2 fails closed (guard_error:no_text_store)', () => {
  const db = makeDb({ withText: false });
  try {
    const v = isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'a1', jsonlPath: '/x/a1.jsonl' }, guardOpts());
    assert.deepEqual(v, { ghost: false, reasons: ['guard_error:no_text_store'] });
  } finally { db.close(); }
});

test('B: core-only handle + separate text handle: stored session kept; omitting textDb also keeps it', () => {
  const core = makeDb({ withText: false });
  const text = new Database(':memory:');
  try {
    text.exec('CREATE TABLE conversation_text_items_v2 (session_id TEXT NOT NULL, stable_key TEXT)');
    text.prepare('INSERT INTO conversation_text_items_v2 VALUES (?, ?)').run('ctm-s', 'k');
    seedSession(core, { ctm: 'ctm-s', agent: 'agent-s', jsonlPath: path.join(scratch, 'projects', '-p', 'agent-s.jsonl') });
    const issue = { type: 'missing_file', severity: 'error', sessionId: 'ctm-s', details: { expected_file_id: 'agent-s', provider: 'claude' } };
    const withText = sessionIntegrity.recoverMismatches(core, [issue], () => [], { textDb: text });
    assert.ok(core.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-s'").get());
    assert.ok(withText.actions.some((a) => a.includes('stored_text')), withText.actions.join('|'));
    const without = sessionIntegrity.recoverMismatches(core, [issue], () => []);
    assert.ok(core.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-s'").get(), 'no text store -> kept');
    assert.ok(without.actions.some((a) => a.includes('no_text_store')), without.actions.join('|'));
  } finally { core.close(); text.close(); }
});

test('D: default trash root equals the server.js SESSION_TRANSCRIPT_TRASH_ROOT source', () => {
  const { defaultTrashRoot } = require('../lib/session-identity-guard');
  const { CONFIG_DIR } = require('../lib/server-config');
  assert.equal(defaultTrashRoot(), path.join(CONFIG_DIR, 'transcript-trash'));
  assert.match(require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js'), /SESSION_TRANSCRIPT_TRASH_ROOT = path\.join\(CONFIG_DIR, 'transcript-trash'\)/);
});

test('D: loadTrashIndex returns basenames once; isTrueGhost accepts opts.trashIndex', () => {
  const { loadTrashIndex } = require('../lib/session-identity-guard');
  const root = path.join(scratch, 'idx-trash');
  fs.mkdirSync(path.join(root, 'trashdir'), { recursive: true });
  fs.writeFileSync(path.join(root, 'trashdir', 'manifest.json'), JSON.stringify({ entries: [{ originalPath: '/o/x.jsonl' }] }));
  const index = loadTrashIndex(root);
  assert.deepEqual([...index], ['x.jsonl']);
  const db = makeDb();
  try {
    assert.deepEqual(isTrueGhost(db, { ctmSessionId: 'c', agentSessionId: 'a', jsonlPath: '/q/x.jsonl' }, guardOpts({ trashIndex: index })).reasons, ['trash']);
  } finally { db.close(); }
});

test('E: reapGhostRows caps skipped at 50 and reports the full ghostsSkipped count', () => {
  const { reapGhostRows } = require('../lib/session-identity-guard');
  const db = makeDb();
  try {
    for (let i = 0; i < 60; i++) {
      db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(`c${i}`);
      db.prepare('INSERT INTO conversation_text_items_v2 VALUES (?, ?)').run(`c${i}`, 'k');
    }
    const out = reapGhostRows(db, db, { agentIds: ['none'] }, guardOpts());
    assert.equal(out.ownersDeleted, 0);
    assert.equal(out.skipped.length, 50);
    assert.equal(out.ghostsSkipped, 60);
  } finally { db.close(); }
});

test('C: reapStubAgentRows deletes a true-ghost stub and keeps a stub with stored text', () => {
  const { reapStubAgentRows } = require('../lib/session-identity-guard');
  const db = makeDb();
  try {
    db.exec('ALTER TABLE agent_sessions ADD COLUMN model_provider TEXT DEFAULT \'\'');
    db.exec("UPDATE agent_sessions SET provider = ''");
    seedSession(db, { ctm: 'cs-keep', agent: 'as-keep', jsonlPath: '', textRows: 1 });
    seedSession(db, { ctm: 'cs-gone', agent: 'as-gone', jsonlPath: '' });
    db.exec("UPDATE agent_sessions SET provider = ''");
    const out = { skipped: [] };
    const n = db.transaction(() => reapStubAgentRows(db, db, new Set(['as-keep', 'as-gone']), out, guardOpts()))();
    assert.equal(n, 1);
    assert.ok(db.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'as-keep'").get());
    assert.equal(db.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'as-gone'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM ctm_sessions WHERE id = 'cs-gone'").get(), undefined);
    assert.ok(db.prepare("SELECT 1 FROM ctm_sessions WHERE id = 'cs-keep'").get());
  } finally { db.close(); }
});

test('C: deleteAgentSessionForCtm keeps a row with stored text and reports kept', async () => {
  await withClonedDb(async () => {
    const dbm = require('../db');
    const core = dbm.getDomainDb('core');
    core.prepare("INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES ('ctm-9', 'codex', datetime('now'), datetime('now'))").run();
    core.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, created_at, updated_at) VALUES ('agent-9', 'ctm-9', '/gone/a9.jsonl', datetime('now'), datetime('now'))").run();
    dbm.dbFor('conversation_text_items_v2').prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
      VALUES ('k', 'ctm-9', 't', 'user_prompt', 'hi', x'00', 'codex', 1)`).run();
    const kept = dbm.deleteAgentSessionForCtm('ctm-9', 'agent-9');
    assert.equal(kept.kept, true);
    assert.equal(kept.deleted, 0);
    assert.ok(core.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-9'").get());
    core.prepare("INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES ('ctm-8', 'codex', datetime('now'), datetime('now'))").run();
    core.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, created_at, updated_at) VALUES ('agent-8', 'ctm-8', '/gone/a8.jsonl', datetime('now'), datetime('now'))").run();
    const gone = dbm.deleteAgentSessionForCtm('ctm-8', 'agent-8');
    assert.deepEqual([gone.kept, gone.deleted], [false, 1]);
  });
});

test('isTrueGhost fails closed: an unexpected SQL error is ghost:false with guard_error', () => {
  const db = makeDb();
  try {
    db.exec('DROP TABLE conversation_text_items_v2');
    db.exec('CREATE TABLE conversation_text_items_v2 (unrelated TEXT)');
    const v = isTrueGhost(db, { ctmSessionId: 'c1', agentSessionId: 'a1', jsonlPath: '/x/a1.jsonl' }, guardOpts());
    assert.equal(v.ghost, false);
    assert.match(v.reasons[0], /^guard_error:/);
  } finally { db.close(); }
});

// ---- query + reap

test('a session with stored text and a missing file is skipped by the query and kept by the reap', async () => {
  await withClonedDb(async () => {
    const dbm = require('../db');
    const core = dbm.getDomainDb('core');
    const jsonl = path.join(scratch, 'projects', '-p', 'agent-1.jsonl');
    core.prepare("INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES ('ctm-1', 'claude', datetime('now'), datetime('now'))").run();
    core.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, created_at, updated_at) VALUES ('agent-1', 'ctm-1', ?, datetime('now'), datetime('now'))").run(jsonl);
    const text = dbm.dbFor('conversation_text_items_v2');
    const ins = text.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
      VALUES (?, 'ctm-1', 't1', 'user_prompt', 'hello', x'00', 'claude', 1)`);
    for (let i = 0; i < 3; i++) ins.run(`k${i}`);

    const q = queryGhostReaperCandidates(core, { limit: 50 }, { textDb: dbm.getDb() });
    assert.deepEqual(q.agentIds, []);
    assert.equal(q.ghostsSkipped, 1);
    assert.deepEqual(q.skipped, [{ id: 'agent-1', reasons: ['stored_text'] }]);

    const reaped = dbm.reapGhostSessions({ agentIds: ['agent-1'] });
    assert.equal(reaped.agentsDeleted, 0);
    assert.equal(reaped.ownersDeleted, 0);
    assert.deepEqual(reaped.skipped[0], { id: 'agent-1', reasons: ['stored_text'] });
    assert.ok(core.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-1'").get());
    assert.ok(core.prepare("SELECT 1 FROM ctm_sessions WHERE id = 'ctm-1'").get());
  });
});

test('a true ghost (no text, manifest, pin, trash) is returned by the query and deleted with its orphan owner', async () => {
  await withClonedDb(async () => {
    const dbm = require('../db');
    const core = dbm.getDomainDb('core');
    const jsonl = path.join(scratch, 'projects', '-p', 'agent-2.jsonl');
    core.prepare("INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES ('ctm-2', 'claude', datetime('now'), datetime('now'))").run();
    core.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, created_at, updated_at) VALUES ('agent-2', 'ctm-2', ?, datetime('now'), datetime('now'))").run(jsonl);
    const q = queryGhostReaperCandidates(core, { limit: 50 }, { textDb: dbm.getDb() });
    assert.deepEqual(q.agentIds, ['agent-2']);
    assert.equal(q.ghostsSkipped, 0);
    const reaped = dbm.reapGhostSessions({ agentIds: ['agent-2'] });
    assert.equal(reaped.agentsDeleted, 1);
    assert.equal(reaped.ownersDeleted, 1);
    assert.deepEqual(reaped.skipped, []);
    assert.equal(core.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-2'").get(), undefined);
    assert.equal(core.prepare("SELECT 1 FROM ctm_sessions WHERE id = 'ctm-2'").get(), undefined);
  });
});

// ---- integrity repair, attach, clean-empty leave the fixture in place

test('session-integrity missing_file repair keeps a session that has stored text, deletes a true ghost', () => {
  const db = makeDb();
  try {
    seedSession(db, { ctm: 'ctm-kept', agent: 'agent-kept', jsonlPath: path.join(scratch, 'projects', '-p', 'agent-kept.jsonl'), textRows: 3 });
    seedSession(db, { ctm: 'ctm-ghost', agent: 'agent-ghost', jsonlPath: path.join(scratch, 'projects', '-p', 'agent-ghost.jsonl') });
    const issue = (ctm, agent) => ({ type: 'missing_file', severity: 'error', sessionId: ctm, details: { expected_file_id: agent, provider: 'claude' } });
    const result = sessionIntegrity.recoverMismatches(db, [issue('ctm-kept', 'agent-kept'), issue('ctm-ghost', 'agent-ghost')], () => []);
    assert.ok(db.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-kept'").get(), 'row with stored text kept');
    assert.ok(db.prepare("SELECT 1 FROM ctm_sessions WHERE id = 'ctm-kept'").get());
    assert.equal(db.prepare("SELECT 1 FROM agent_sessions WHERE agent_session_id = 'agent-ghost'").get(), undefined, 'true ghost deleted');
    assert.ok(result.skipped >= 1);
    assert.ok(result.actions.some((a) => a.startsWith('Kept identity of agent-ke') && a.includes('stored_text')), result.actions.join('|'));
  } finally { db.close(); }
});

test('attach 404 path no longer deletes identity (source) and the clean-empty decision keeps stored-text rows', () => {
  // The attach 404 body is produced by apiAttachSession, which moved VERBATIM into
  // lib/api/session-attach.js (its server.js bindings now read as `_deps.<name>`). The clean-empty
  // decision this test also pins (identityKept++ / isTrueGhost) stayed in server.js, so append the
  // module after server.js and the two lookups keep resolving to the same production text.
  const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
    + fs.readFileSync(path.join(ROOT, 'lib', 'api', 'session-attach.js'), 'utf8')
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');
  const at = src.indexOf("error: 'Session JSONL not found on disk', session_id, identityKept: true");
  assert.ok(at > 0, 'attach 404 body carries identityKept:true');
  const block = src.slice(Math.max(0, at - 900), at + 200);
  assert.doesNotMatch(block, /deleteAgentSessionIdentity|rowCursorRegistry\.remove/);
  const clean = src.indexOf('identityKept++');
  assert.ok(clean > 0 && src.slice(clean - 400, clean).includes('isTrueGhost('), 'clean-empty consults isTrueGhost before deleteCtmSession');
  assert.ok(src.slice(clean, clean + 400).includes('deleteCtmSession(row.id)'));
  // The decision clean-empty makes for the fixture (same arguments the handler builds).
  const db = makeDb();
  try {
    seedSession(db, { ctm: 'ctm-1', agent: 'agent-1', jsonlPath: '/gone/agent-1.jsonl', textRows: 3 });
    const v = isTrueGhost(db, { ctmSessionId: 'ctm-1', agentSessionId: '', jsonlPath: '/gone/agent-1.jsonl' }, guardOpts());
    assert.deepEqual(v, { ghost: false, reasons: ['stored_text'] });
  } finally { db.close(); }
});

// ---- identity-delete contract

const DELETE_RE = /DELETE\s+FROM\s+(agent_sessions|ctm_sessions|sessions)\b/;
const GUARD_WINDOW = 40;
// Every unguarded site needs a one-line reason. `near` must appear on the DELETE line or within the
// 14 lines before it. Explicit user deletes and non-automatic repairs are not covered by.
const ALLOW = [
  { file: 'lib/delete-ctm-session-saga.js', near: 'deleteCoreDomainRows', why: 'explicit user delete saga: the user asked to erase the session and its stored conversation' },
  { file: 'db.js', near: 'CASCADE delete: deleting from ctm_sessions', why: 'deleteCtmSession: explicit user delete, conversation rows are removed by the same request' },
  { file: 'db.js', near: 'function deleteAgentSessionIdentity', why: 'exported single-row helper with no automatic caller (attach no longer calls it); explicit callers only' },
  { file: 'db.js', near: '_cleanupDetachedProviderChildCtmSession', why: 'provider-child detach: the agent row is detached and re-owned first, so no stored conversation loses its identity' },
  { file: 'db.js', near: 'shouldCopyStar', why: 'alias merge: the alias ctm row is folded into the canonical row after its title/star are copied; sessions keep their agent rows' },
  { file: 'db.js', near: 'const deleteStale', why: 'codex agent-id re-key: the stale row is replaced by the canonical row in the same transaction; the identity survives under the new id' },
  { file: 'session-integrity.js', near: 'let removedSelfRows', why: 'empty self row (jsonl_path empty, file_size 0): a row with no path cannot own a stored transcript' },
  { file: 'session-integrity.js', near: 'unlinkLosers', why: 'duplicate-claim resolution unlinks a losing ctm tab from an agent id; the keeper retains the agent row and its stored conversation' },
  { file: 'workers/db-owner-worker/parts/02-run-op.js', near: 'orphan.user_renamed || orphan.starred', why: 'import ownership transfer: the orphan ctm row is folded into the owner (title/star copied) and the conversation is re-keyed to the owner' },
];

function listJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Returns [{ file, line, text }] for every identity delete that is neither guarded nor allow-listed.
function readIdentityDeleteSource(file) {
  // Keep the original DB allow-list identities and guard windows over the complete
  // canonical logical family after its functions move into physical members.
  return file === 'db.js'
    ? require('../tests/helpers/source-slice').readLogicalSource(`${projectDirs().ctm}/db.js`)
    : fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function findUnguardedIdentityDeletes(files, readText = readIdentityDeleteSource, allow = ALLOW) {
  const found = [];
  for (const file of files) {
    const lines = readText(file).split('\n');
    lines.forEach((text, i) => {
      if (!DELETE_RE.test(text)) return;
      const before = lines.slice(Math.max(0, i - GUARD_WINDOW), i + 1);
      if (before.some((l) => /\b(isTrueGhost|agentRowGhostVerdict)\(/.test(l))) return;
      const near = lines.slice(Math.max(0, i - 14), i + 1).join('\n');
      if (allow.some((a) => a.file === file && near.includes(a.near))) return;
      found.push({ file, line: i + 1, text: text.trim() });
    });
  }
  return found;
}

function scannedFiles() {
  const files = ['db.js', 'session-integrity.js', 'server.js'];
  for (const dir of ['lib', 'workers']) for (const f of listJs(path.join(ROOT, dir))) files.push(path.relative(ROOT, f));
  return files;
}

test('every DELETE FROM agent_sessions/ctm_sessions/sessions is guarded by isTrueGhost or allow-listed', () => {
  const found = findUnguardedIdentityDeletes(scannedFiles());
  assert.deepEqual(found.map((f) => `${f.file}:${f.line} ${f.text}`), [], 'unguarded identity delete(s); add isTrueGhost or an allow-list reason');
});

test('the scanner names file:line of an unguarded statement and accepts a guarded one', () => {
  const bad = ['function reap(db) {', '  const rows = db.prepare(\'SELECT 1\').all();', "  db.prepare('DELETE FROM agent_sessions WHERE agent_session_id = ?').run(id);", '}'].join('\n');
  const good = ['function reap(db) {', '  if (!isTrueGhost(db, ident).ghost) return;', "  db.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);", '}'].join('\n');
  const found = findUnguardedIdentityDeletes(['fake/bad.js', 'fake/good.js'], (f) => (f.includes('bad') ? bad : good), []);
  assert.equal(found.length, 1);
  assert.equal(`${found[0].file}:${found[0].line}`, 'fake/bad.js:3');
});

test('allow-list entries still match a real statement (no stale allow-list rows)', () => {
  for (const a of ALLOW) {
    const lines = readIdentityDeleteSource(a.file).split('\n');
    const hit = lines.some((l, i) => DELETE_RE.test(l) && lines.slice(Math.max(0, i - 14), i + 1).join('\n').includes(a.near));
    assert.ok(hit, `stale allow-list entry: ${a.file} near "${a.near}"`);
  }
});
