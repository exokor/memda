'use strict';

/*
 * resume-from-store-writers.test.js -- session-transcript-storage.
 *
 * Resuming from the CTM store writes a NEW Claude transcript with a random id, records it in
 * session_resume_lineage, attaches it to the SAME CTM session as the source, and the importer
 * skips the seeded prefix. Covers the writer, two resumes, the import seed skip,
 * the identity attach and the HTTP route.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const desktop = require('../lib/claude-desktop-sessions');
const resumePreflight = require('../lib/resume-preflight');
const resumeCwd = require('../lib/resume-cwd');
const resumeLineage = require('../lib/resume-lineage');
const resumeApi = require('../lib/api/resume-from-store');
const { ingestJsonlFile, ensureTranscriptTables } = require('../lib/transcript-store');
const { writeClaudeTranscript, buildClaudeTranscriptLines, MAX_SEED_BYTES } = require('../lib/resume-transcript-writers');

// Exact DDL (migration v33 creates the same table).
const LINEAGE_DDL = `
CREATE TABLE IF NOT EXISTS session_resume_lineage (
  agent_session_id        TEXT NOT NULL PRIMARY KEY,
  provider                TEXT NOT NULL CHECK (provider IN ('claude','codex')),
  source_ctm_session_id   TEXT NOT NULL,
  source_agent_session_id TEXT NOT NULL DEFAULT '',
  seed_path               TEXT NOT NULL,
  seed_bytes              INTEGER NOT NULL,
  seed_sha256             TEXT NOT NULL,
  coverage_json           TEXT NOT NULL,
  created_at_ms           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_source ON session_resume_lineage (source_ctm_session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_path   ON session_resume_lineage (seed_path);`;

const MESSAGES = [
  { role: 'user', text: '[CTM] preface\n\nPlan a rider app', timestamp: '2026-06-21T10:00:00.000Z' },
  { role: 'assistant', text: 'Here is the plan.', timestamp: '2026-06-21T10:00:05.000Z' },
  { role: 'user', text: 'Now add surge pricing', timestamp: '2026-06-21T10:01:00.000Z' },
];

const cleanups = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()(); } catch { /* expected: best-effort test cleanup */ } }
  resumeLineage._resetVerdictCacheForTests();
});

function mkRoots() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-writers-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  return { root, work, claudeConfigDir: path.join(root, '.claude') };
}

function availableClaudeCli(root) {
  const bin = path.join(root, 'test-bin');
  fs.mkdirSync(bin, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(cli, 0o755);
  return { cacheFile: path.join(root, 'agent-cli-cache.json'), env: { PATH: bin }, extraBinDirs: [], now: 1000 };
}

function openDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-writers-db-'));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  assert.ok(dbModule.getDbPath().startsWith(dir), 'test DB must live under the tmp dir');
  cleanups.push(() => {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(dbModule.getDb());
  return dbModule.getDb();
}

function writeOpts(roots, extra = {}) {
  return {
    cwd: roots.work, version: '2.1.0', gitBranch: 'main', sessionId: crypto.randomUUID(),
    homeDir: roots.root, claudeConfigDir: roots.claudeConfigDir, ...extra,
  };
}

describe('writeClaudeTranscript', () => {
  it('the file passes validateResumeTarget and transcriptHasConversation', async () => {
    const roots = mkRoots();
    const opts = writeOpts(roots);
    const out = await writeClaudeTranscript({ messages: MESSAGES }, opts);
    assert.equal(out.jsonlPath, path.join(resumeCwd.claudeProjectDirForCwd(roots.work, opts), `${opts.sessionId}.jsonl`));
    assert.equal(resumePreflight.transcriptHasConversation(out.jsonlPath), true);
    const verdict = resumePreflight.validateResumeTarget({
      agentType: 'claude', resumeId: opts.sessionId, cwd: roots.work, homeDir: roots.root,
      claudeConfigDir: roots.claudeConfigDir, agentCliOpts: availableClaudeCli(roots.root),
    });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
  });

  it('records seedBytes, seedSha256 and lineCount of exactly the written bytes; leaves no temp file', async () => {
    const roots = mkRoots();
    const opts = writeOpts(roots);
    const out = await writeClaudeTranscript({ messages: MESSAGES }, opts);
    const bytes = fs.readFileSync(out.jsonlPath);
    assert.equal(out.seedBytes, bytes.length);
    assert.equal(out.seedSha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(out.lineCount, MESSAGES.length);
    assert.deepEqual(fs.readdirSync(path.dirname(out.jsonlPath)), [`${opts.sessionId}.jsonl`]);
  });

  it('writes the desktop-fork record shape: parentUuid chain, gitBranch, typed content', async () => {
    const roots = mkRoots();
    let n = 0;
    const opts = writeOpts(roots, { uuidFn: () => `u${n++}`, desktopUuid: 'desk-1' });
    const out = await writeClaudeTranscript({ messages: MESSAGES }, opts);
    const lines = fs.readFileSync(out.jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.parentUuid), [null, 'u0', 'u1']);
    assert.ok(lines.every((l) => l.isSidechain === false && l.userType === 'external' && l.sessionId === opts.sessionId));
    assert.equal(lines[0].gitBranch, 'main');
    assert.equal(lines[0].version, '2.1.0');
    assert.equal(lines[0]._ctmForkedFromDesktop, 'desk-1');
    assert.equal(lines[1]._ctmForkedFromDesktop, undefined);
    assert.equal(typeof lines[0].message.content, 'string');
    assert.deepEqual(lines[1].message.content, [{ type: 'text', text: 'Here is the plan.' }]);
    assert.equal(lines[0].cwd, resumeCwd.canonicalizeClaudeProjectPath(roots.work, opts));
  });

  it('refuses an existing target and leaves it untouched', async () => {
    const roots = mkRoots();
    const opts = writeOpts(roots);
    const first = await writeClaudeTranscript({ messages: MESSAGES }, opts);
    const before = fs.readFileSync(first.jsonlPath);
    await assert.rejects(writeClaudeTranscript({ messages: MESSAGES }, opts), { code: 'seed_target_exists' });
    assert.deepEqual(fs.readFileSync(first.jsonlPath), before);
    assert.deepEqual(fs.readdirSync(path.dirname(first.jsonlPath)), [`${opts.sessionId}.jsonl`]);
  });

  it('refuses output above the 4 MiB cap with seed_too_large and writes nothing', async () => {
    const roots = mkRoots();
    const huge = [{ role: 'user', text: 'x'.repeat(MAX_SEED_BYTES + 1), timestamp: '2026-06-21T10:00:00.000Z' }];
    const opts = writeOpts(roots);
    await assert.rejects(writeClaudeTranscript({ messages: huge }, opts), { code: 'seed_too_large' });
    assert.equal(fs.existsSync(resumeCwd.claudeProjectDirForCwd(roots.work, opts)), false);
  });

  it('rejects a non-uuid session id and an empty plan', async () => {
    const roots = mkRoots();
    await assert.rejects(writeClaudeTranscript({ messages: MESSAGES }, writeOpts(roots, { sessionId: '../evil' })), { code: 'invalid_session_id' });
    await assert.rejects(writeClaudeTranscript({ messages: [] }, writeOpts(roots)), { code: 'no_history' });
  });

  it('shares its record shape with materializeForkTranscript', async () => {
    const roots = mkRoots();
    const uuids = () => { let n = 0; return () => `u${n++}`; };
    const forkId = crypto.randomUUID();
    const out = await desktop.materializeForkTranscript(
      { uuid: 'desk', messages: MESSAGES },
      { forkSessionId: forkId, cwd: roots.work, version: '2.1.0', homeDir: roots.root, claudeConfigDir: roots.claudeConfigDir, uuidFn: uuids(), now: '2026-06-21T00:00:00.000Z' },
    );
    const expected = buildClaudeTranscriptLines(MESSAGES, {
      cwd: resumeCwd.canonicalizeClaudeProjectPath(roots.work, { homeDir: roots.root }),
      sessionId: forkId, version: '2.1.0', gitBranch: '', uuidFn: uuids(), now: '2026-06-21T00:00:00.000Z',
    });
    assert.equal(fs.readFileSync(out.jsonlPath, 'utf8'), expected.join('\n') + '\n');
  });
});

describe('resume lineage', () => {
  function lineageRow(overrides = {}) {
    return {
      agentSessionId: crypto.randomUUID(), provider: 'claude', sourceCtmSessionId: 'ctm-src',
      seedPath: '/tmp/x/seed.jsonl', seedBytes: 10, seedSha256: 'ab', coverage: { turnsIncluded: 1 }, ...overrides,
    };
  }

  it('fails with lineage_table_missing (never a crash) when the table does not exist', async () => {
    const db = openDb();
    db.exec('DROP TABLE IF EXISTS session_resume_lineage');
    await assert.rejects(resumeLineage.recordResumeLineage(dbModule, lineageRow()), { code: 'lineage_table_missing' });
    assert.equal(resumeLineage.getLineageBySeedPath(db, '/tmp/x/seed.jsonl'), null);
    assert.equal(resumeLineage.seedSkipFor(db, '/tmp/x/seed.jsonl'), null);
  });

  it('records and reads back a row; rejects an incomplete row', async () => {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const row = lineageRow();
    await resumeLineage.recordResumeLineage(dbModule, row);
    const got = resumeLineage.getLineageBySeedPath(db, row.seedPath);
    assert.equal(got.agent_session_id, row.agentSessionId);
    assert.equal(got.source_ctm_session_id, 'ctm-src');
    assert.deepEqual(JSON.parse(got.coverage_json), { turnsIncluded: 1 });
    await assert.rejects(resumeLineage.recordResumeLineage(dbModule, { ...row, seedSha256: '' }), { code: 'lineage_invalid' });
  });

  it('seedSkipFor returns null without a row, seedBytes with a matching hash, null after corruption', async () => {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const roots = mkRoots();
    const out = await writeClaudeTranscript({ messages: MESSAGES }, writeOpts(roots));
    assert.equal(resumeLineage.seedSkipFor(db, out.jsonlPath), null, 'no lineage row yet');
    await resumeLineage.recordResumeLineage(dbModule, lineageRow({
      seedPath: out.jsonlPath, seedBytes: out.seedBytes, seedSha256: out.seedSha256,
    }));
    assert.deepEqual(resumeLineage.seedSkipFor(db, out.jsonlPath), { seedBytes: out.seedBytes });
    fs.appendFileSync(out.jsonlPath, '{"type":"assistant"}\n');
    assert.deepEqual(resumeLineage.seedSkipFor(db, out.jsonlPath), { seedBytes: out.seedBytes }, 'appending keeps the skip');
    const bytes = fs.readFileSync(out.jsonlPath);
    bytes[20] ^= 0x01;
    fs.writeFileSync(out.jsonlPath, bytes);
    resumeLineage._resetVerdictCacheForTests();
    assert.equal(resumeLineage.seedSkipFor(db, out.jsonlPath), null, 'hash mismatch turns the skip off');
  });
});

describe('resume-from-store route', () => {
  function jsonRes() {
    const res = { status: 0, body: null };
    return res;
  }

  // Every file under `dir`, relative and sorted -- the "nothing was written" evidence.
  function filesUnder(dir) {
    const out = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full); else out.push(path.relative(dir, full));
      }
    };
    if (fs.existsSync(dir)) walk(dir);
    return out;
  }

  function setup({ messages = MESSAGES, coverage = { turnsIncluded: 2, turnsTotal: 2 }, buildResumeContext, resolveResumeRung } = {}) {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const roots = mkRoots();
    dbModule.getDomainDb('core').prepare("INSERT INTO ctm_sessions (id, provider, cwd, project_path, title) VALUES (?, 'claude', ?, ?, 'Rider app')")
      .run('ctm-src', roots.work, roots.work);
    dbModule.upsertAgentSessionIdentity('agent-src', {
      provider: 'claude', ctmSessionId: 'ctm-src', projectPath: roots.work, model: 'claude-opus-4-8',
      firstMessage: 'Plan a rider app', jsonlPath: path.join(roots.root, 'gone.jsonl'),
    });
    let built = 0;
    const deps = {
      db: dbModule,
      getDbPath: () => dbModule.getDbPath(),
      readJsonRequestBody: async (req) => req.body,
      sendJsonResponse: (res, status, body) => { res.status = status; res.body = body; },
      buildResumeContext: buildResumeContext || (async (input) => { built += 1; assert.equal(input.ctmSessionId, 'ctm-src'); return { messages, coverage, owner: {} }; }),
      // The ladder is resolved before the rebuild; rung 'store' is the only rung that lets the
      // writer run, so the cases below keep exercising exactly what they always did.
      resolveResumeRung: resolveResumeRung || (async () => ({ rung: 'store' })),
      homeDir: roots.root,
      claudeConfigDir: roots.claudeConfigDir,
    };
    return { db, roots, deps, call: async (body) => { const res = jsonRes(); await resumeApi.handleResumeFromStore({ body }, res, deps); return res; }, built: () => built };
  }

  it('200 shape; the new agent session belongs to the source CTM session; lineage recorded', async () => {
    const { db, roots, call } = setup();
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['agentSessionId', 'coverage', 'cwd', 'path']);
    assert.equal(res.body.cwd, roots.work);
    assert.equal(fs.existsSync(res.body.path), true);
    const agent = dbModule.getDomainDb('core').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(res.body.agentSessionId);
    assert.equal(agent.ctm_session_id, 'ctm-src');
    assert.equal(agent.jsonl_path, res.body.path);
    assert.equal(agent.model, 'claude-opus-4-8');
    const lineage = db.prepare('SELECT * FROM session_resume_lineage WHERE agent_session_id = ?').get(res.body.agentSessionId);
    assert.equal(lineage.source_ctm_session_id, 'ctm-src');
    assert.equal(lineage.source_agent_session_id, 'agent-src');
    assert.equal(lineage.seed_path, res.body.path);
    assert.equal(lineage.seed_bytes, fs.statSync(res.body.path).size);
  });

  it('two resumes of one session produce two ids, two files, two lineage rows', async () => {
    const { db, call } = setup();
    const a = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    const b = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(a.body.agentSessionId, b.body.agentSessionId);
    assert.notEqual(a.body.path, b.body.path);
    assert.equal(db.prepare("SELECT count(*) AS n FROM session_resume_lineage WHERE source_ctm_session_id='ctm-src'").get().n, 2);
  });

  it('409 no_history when the builder returns no human prompt; nothing is written', async () => {
    const { roots, call } = setup({ messages: [] });
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'no_history');
    assert.equal(fs.existsSync(roots.claudeConfigDir), false);
  });

  it('400 for an unsupported provider or without ctmSessionId, 404 for an unknown session', async () => {
    const { call, built } = setup();
    assert.equal((await call({ ctmSessionId: 'ctm-src', provider: 'gemini' })).status, 400);
    assert.equal((await call({ provider: 'claude' })).status, 400);
    assert.equal((await call({ ctmSessionId: 'nope', provider: 'claude' })).status, 404);
    assert.equal(built(), 0);
  });

  it('500 lineage_table_missing when migration v33 has not run', async () => {
    const { db, call } = setup();
    db.exec('DROP TABLE session_resume_lineage');
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'lineage_table_missing');
  });

  // ---- the rebuild is proven safe, never assumed.

  it('rung native/restore/trash refuses 409 native_transcript_available and writes nothing', async () => {
    const seen = [];
    let rung = 'native';
    const { db, roots, call, built } = setup({
      resolveResumeRung: async (input) => { seen.push(input); return { rung, offerStoreFirst: false }; },
    });
    for (rung of ['native', 'restore', 'trash']) {
      const before = filesUnder(roots.root);
      const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
      assert.equal(res.status, 409, `${rung}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'native_transcript_available', rung);
      assert.equal(res.body.rung, rung, rung);
      assert.match(res.body.message, /still on this machine/, rung);
      assert.deepEqual(filesUnder(roots.root), before, `${rung}: no file was written`);
      assert.equal(fs.existsSync(roots.claudeConfigDir), false, `${rung}: no project dir`);
      assert.equal(db.prepare('SELECT count(*) AS n FROM session_resume_lineage').get().n, 0, `${rung}: no lineage row`);
      assert.equal(built(), 0, `${rung}: the store was never read`);
    }
    // The guard asks about the session's own transcript, off the main thread, with the rung facts.
    assert.equal(seen.length, 3);
    for (const input of seen) {
      assert.equal(input.ctmSessionId, 'ctm-src');
      assert.equal(input.agentSessionId, 'agent-src');
      assert.equal(input.provider, 'claude');
      assert.equal(input.jsonlPath, path.join(roots.root, 'gone.jsonl'));
      assert.equal(typeof input.dbPath, 'string');
    }
  });

  it('a ladder that throws refuses 409 rung_unknown and writes nothing', async () => {
    const { db, roots, call, built } = setup({ resolveResumeRung: async () => { throw new Error('read pool inactive'); } });
    const before = filesUnder(roots.root);
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error, 'rung_unknown');
    assert.match(res.body.message, /could not check/);
    assert.deepEqual(filesUnder(roots.root), before);
    assert.equal(fs.existsSync(roots.claudeConfigDir), false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM session_resume_lineage').get().n, 0);
    assert.equal(built(), 0);
  });

  it('rung store, rung fresh, an unknown/absent rung and native+offerStoreFirst all reach the writer', async () => {
    const ladders = [{ rung: 'store' }, { rung: 'fresh' }, { rung: '' }, {}, { rung: 'native', offerStoreFirst: true }];
    let ladder = ladders[0];
    const { roots, call, built } = setup({ resolveResumeRung: async () => ladder });
    for (ladder of ladders) {
      const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
      const label = JSON.stringify(ladder);
      assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`);
      assert.equal(fs.existsSync(res.body.path), true, label);
      assert.ok(res.body.path.startsWith(path.join(roots.claudeConfigDir, 'projects')), label);
    }
    assert.equal(built(), ladders.length, 'every non-refusing rung read the store exactly once');
  });
});

describe('import seed skip', () => {
  const claudeAssistantLine = (text) => `${JSON.stringify({
    type: 'assistant', timestamp: '2026-06-21T11:00:00.000Z', uuid: crypto.randomUUID(),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`;

  async function seeded() {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const roots = mkRoots();
    const opts = writeOpts(roots);
    const out = await writeClaudeTranscript({ messages: MESSAGES }, opts);
    await resumeLineage.recordResumeLineage(dbModule, {
      agentSessionId: opts.sessionId, provider: 'claude', sourceCtmSessionId: 'ctm-src',
      seedPath: out.jsonlPath, seedBytes: out.seedBytes, seedSha256: out.seedSha256, coverage: {},
    });
    const ingest = () => ingestJsonlFile(db, {
      filePath: out.jsonlPath, agentSessionId: opts.sessionId, ctmSessionId: 'ctm-src', provider: 'claude',
    });
    const resetCursor = () => db.prepare("UPDATE transcript_files SET offset = 0, partial_line = ''").run();
    return { db, out, ingest, resetCursor };
  }

  it('adds 0 items for the seed, only the appended item afterwards, and survives a cursor reset to 0', async () => {
    const { db, out, ingest, resetCursor } = await seeded();
    assert.equal(ingest().inserted, 0, 'seed ingested nothing');
    fs.appendFileSync(out.jsonlPath, claudeAssistantLine('appended after the seed'));
    assert.equal(ingest().inserted, 1);
    resetCursor();
    assert.equal(ingest().inserted, 0, 'items already stored: nothing new');
    const texts = db.prepare('SELECT content FROM transcript_events WHERE ctm_session_id = ?').all('ctm-src').map((r) => r.content);
    assert.deepEqual(texts, ['appended after the seed']);
  });

  it('a corrupted seed byte turns the skip off and the seed lines are ingested', async () => {
    const { db, out, ingest } = await seeded();
    const bytes = fs.readFileSync(out.jsonlPath);
    const at = bytes.indexOf('Plan a rider app');
    bytes[at] = 'X'.charCodeAt(0);
    fs.writeFileSync(out.jsonlPath, bytes);
    resumeLineage._resetVerdictCacheForTests();
    assert.ok(ingest().inserted >= 1, 'seed lines are ingested when the hash no longer matches');
    assert.ok(db.prepare('SELECT count(*) AS n FROM transcript_events WHERE ctm_session_id = ?').get('ctm-src').n >= 1);
  });

  it('without a lineage row the file is ingested unchanged', async () => {
    const { db, out, ingest } = await seeded();
    db.prepare('DELETE FROM session_resume_lineage').run();
    assert.ok(ingest().inserted >= 1);
  });
});
