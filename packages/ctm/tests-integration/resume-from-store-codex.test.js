'use strict';

/*
 * resume-from-store-codex.test.js -- resume a session from its stored transcript.
 *
 * The plan the Claude writer takes becomes a Codex rollout that Codex resumes natively, registered
 * in Codex's own state database by one app-server thread/read call. Every path is injected under
 * os.tmpdir(); the real ~/.codex and ~/.codex-local are never touched.
 *
 * The `real codex app-server` block and its CODEX_VERSION/SKIP_REAL probe were removed, not
 * re-gated -- those assertions need a live `codex` app-server, which release mode cannot
 * supply. `registerCodexThread` keeps its
 * fake-transport coverage below.
 */

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const resumeLineage = require('../lib/resume-lineage');
const resumeApi = require('../lib/api/resume-from-store');
const { ingestJsonlFile, ensureTranscriptTables } = require('../lib/transcript-store');
const {
  writeCodexRollout, buildCodexRolloutLines, registerCodexThread, uuidV7, MAX_SEED_BYTES,
} = require('../lib/resume-transcript-writers');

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

const V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MESSAGES = [
  { role: 'user', text: '[CTM] preface\n\nPlan a rider app', timestamp: '2026-06-21T10:00:00.000Z' },
  { role: 'assistant', text: 'Here is the plan.', timestamp: '2026-06-21T10:00:05.000Z' },
  { role: 'user', text: 'Now add surge pricing', timestamp: '2026-06-21T10:01:00.000Z' },
];

const cleanups = [];
let savedCodexHome;
before(() => {
  // The suite never reads CODEX_HOME; it only unsets it so lib defaults cannot reach a real home.
  savedCodexHome = Object.prototype.hasOwnProperty.call(process.env, 'CODEX_HOME') ? process.env.CODEX_HOME : undefined;
  delete process.env.CODEX_HOME;
});
after(() => {
  if (savedCodexHome !== undefined) process.env.CODEX_HOME = savedCodexHome;
});
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()(); } catch { /* expected: best-effort test cleanup */ } }
  resumeLineage._resetVerdictCacheForTests();
});

function mkRoots() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-codex-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  // homeDir = root => lib codexHome(root) = root/.codex, the same dir injected as codexHome.
  return { root, work, codexHome: path.join(root, '.codex') };
}

function openDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-codex-db-'));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  assert.ok(dbModule.getDbPath().startsWith(dir), 'test DB must live under the tmp dir');
  cleanups.push(() => {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(dbModule.getDb());
  return dbModule.getDb();
}

describe('writeCodexRollout', () => {
  it('uuidV7 generates version-7 variant-correct ids', () => {
    for (let i = 0; i < 20; i += 1) assert.match(uuidV7(), V7_RE);
  });

  it('writes the record shapes byte-for-byte at the dated rollout path', async () => {
    const roots = mkRoots();
    const threadId = uuidV7();
    let n = 0;
    const turnIdFn = () => `turn-${n++}`;
    const out = await writeCodexRollout({ messages: MESSAGES }, {
      cwd: roots.work, cliVersion: '0.156.1', threadId, codexHome: roots.codexHome, turnIdFn,
    });
    assert.equal(out.rolloutPath, path.join(roots.codexHome, 'sessions', '2026', '06', '21', `rollout-2026-06-21T10-00-00-${threadId}.jsonl`));
    const ts = (s) => s;
    const rec = (timestamp, type, payload) => JSON.stringify({ timestamp: ts(timestamp), type, payload });
    const expected = [
      rec('2026-06-21T10:00:00.000Z', 'session_meta', {
        session_id: threadId, id: threadId, timestamp: '2026-06-21T10:00:00.000Z', cwd: roots.work, originator: 'codex_cli_rs',
        cli_version: '0.156.1', source: 'cli', thread_source: 'user', model_provider: 'openai', history_mode: 'legacy',
      }),
      rec('2026-06-21T10:00:00.000Z', 'event_msg', { type: 'task_started', turn_id: 'turn-0' }),
      rec('2026-06-21T10:00:00.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: MESSAGES[0].text }] }),
      rec('2026-06-21T10:00:00.000Z', 'event_msg', { type: 'user_message', message: MESSAGES[0].text, images: [], local_images: [], text_elements: [] }),
      rec('2026-06-21T10:00:05.000Z', 'event_msg', { type: 'agent_message', message: 'Here is the plan.', phase: 'final_answer' }),
      rec('2026-06-21T10:00:05.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Here is the plan.' }] }),
      rec('2026-06-21T10:01:00.000Z', 'event_msg', { type: 'task_complete', turn_id: 'turn-0', last_agent_message: 'Here is the plan.' }),
      rec('2026-06-21T10:01:00.000Z', 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      rec('2026-06-21T10:01:00.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Now add surge pricing' }] }),
      rec('2026-06-21T10:01:00.000Z', 'event_msg', { type: 'user_message', message: 'Now add surge pricing', images: [], local_images: [], text_elements: [] }),
      rec('2026-06-21T10:01:00.000Z', 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '' }),
    ];
    const bytes = fs.readFileSync(out.rolloutPath);
    assert.equal(bytes.toString('utf8'), expected.join('\n') + '\n');
    assert.equal(out.seedBytes, bytes.length);
    assert.equal(out.seedSha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(out.lineCount, expected.length);
    assert.deepEqual(fs.readdirSync(path.dirname(out.rolloutPath)), [path.basename(out.rolloutPath)], 'no temp file left');
  });

  it('caps last_agent_message at 2000 chars and uses v7 turn ids by default', () => {
    const lines = buildCodexRolloutLines([
      { role: 'user', text: 'q', timestamp: '2026-06-21T10:00:00.000Z' },
      { role: 'assistant', text: 'a'.repeat(5000), timestamp: '2026-06-21T10:00:01.000Z' },
    ], { threadId: uuidV7(), cwd: '/w' }).map((l) => JSON.parse(l));
    const done = lines.find((l) => l.payload.type === 'task_complete');
    assert.equal(done.payload.last_agent_message.length, 2000);
    assert.match(done.payload.turn_id, V7_RE);
  });

  it('refuses an existing target and leaves it untouched', async () => {
    const roots = mkRoots();
    const opts = { cwd: roots.work, cliVersion: '1', threadId: uuidV7(), codexHome: roots.codexHome };
    const first = await writeCodexRollout({ messages: MESSAGES }, opts);
    const before = fs.readFileSync(first.rolloutPath);
    await assert.rejects(writeCodexRollout({ messages: MESSAGES }, opts), { code: 'seed_target_exists' });
    assert.deepEqual(fs.readFileSync(first.rolloutPath), before);
  });

  it('refuses output above the 4 MiB cap, a bad id and an empty plan; writes nothing', async () => {
    const roots = mkRoots();
    const opts = { cwd: roots.work, cliVersion: '1', threadId: uuidV7(), codexHome: roots.codexHome };
    const huge = [{ role: 'user', text: 'x'.repeat(MAX_SEED_BYTES + 1), timestamp: '2026-06-21T10:00:00.000Z' }];
    await assert.rejects(writeCodexRollout({ messages: huge }, opts), { code: 'seed_too_large' });
    await assert.rejects(writeCodexRollout({ messages: MESSAGES }, { ...opts, threadId: '../evil' }), { code: 'invalid_thread_id' });
    await assert.rejects(writeCodexRollout({ messages: [] }, opts), { code: 'no_history' });
    assert.equal(fs.existsSync(roots.codexHome), false);
  });
});

describe('registerCodexThread (fake transport)', () => {
  function fakeSpawn(script) {
    const calls = [];
    const fn = (command, args, options) => {
      const { EventEmitter } = require('node:events');
      const { PassThrough } = require('node:stream');
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => { child.killed = true; };
      calls.push({ command, args, options, child, sent: [] });
      child.stdin.on('data', (d) => {
        for (const line of d.toString().split('\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          calls[calls.length - 1].sent.push(msg);
          script(msg, child);
        }
      });
      return child;
    };
    return { fn, calls };
  }
  const reply = (child, obj) => child.stdout.write(JSON.stringify(obj) + '\n');

  it('sends initialize, initialized, thread/read { threadId, includeTurns:false } with an isolated env; kills the child', async () => {
    const id = uuidV7();
    const { fn, calls } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize') reply(child, { id: msg.id, result: {} });
      if (msg.method === 'thread/read') reply(child, { id: msg.id, result: { thread: { id } } });
    });
    await registerCodexThread(id, { codexHome: '/iso/home', spawnFn: fn, baseEnv: { PATH: '/bin', CODEX_SQLITE_HOME: '/leak' } });
    const c = calls[0];
    assert.deepEqual(c.args, ['app-server']);
    assert.equal(c.options.env.CODEX_HOME, '/iso/home');
    assert.equal('CODEX_SQLITE_HOME' in c.options.env, false);
    assert.deepEqual(c.sent.map((m) => m.method), ['initialize', 'initialized', 'thread/read']);
    assert.deepEqual(c.sent[0].params.capabilities, { experimentalApi: true });
    assert.deepEqual(c.sent[2].params, { threadId: id, includeTurns: false });
    assert.equal(c.child.killed, true);
  });

  it('rejects on an rpc error, a mismatched thread, a timeout and an early exit', async () => {
    const id = uuidV7();
    const run = (script, opts = {}) => registerCodexThread(id, { codexHome: '/iso', spawnFn: fakeSpawn(script).fn, ...opts });
    await assert.rejects(run((m, c) => { if (m.method === 'initialize') reply(c, { id: m.id, result: {} }); if (m.method === 'thread/read') reply(c, { id: m.id, error: { message: 'no' } }); }), { code: 'register_rpc_error' });
    await assert.rejects(run((m, c) => { if (m.method === 'initialize') reply(c, { id: m.id, result: {} }); if (m.method === 'thread/read') reply(c, { id: m.id, result: { thread: { id: uuidV7() } } }); }), { code: 'register_mismatch' });
    await assert.rejects(run(() => {}, { timeoutMs: 30 }), { code: 'register_timeout' });
    await assert.rejects(run((m, c) => { if (m.method === 'initialize') c.emit('exit', 1, null); }), { code: 'register_child_exit' });
  });
});

describe('resume-from-store route (codex)', () => {
  function setup({ registerCodexThread: register } = {}) {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const roots = mkRoots();
    dbModule.getDomainDb('core').prepare("INSERT INTO ctm_sessions (id, provider, cwd, project_path, title) VALUES (?, 'codex', ?, ?, 'Rider app')")
      .run('ctm-src', roots.work, roots.work);
    dbModule.upsertAgentSessionIdentity('agent-src', {
      provider: 'codex', ctmSessionId: 'ctm-src', projectPath: roots.work, model: 'gpt-5.5',
      firstMessage: 'Plan a rider app', jsonlPath: path.join(roots.root, 'gone.jsonl'),
    });
    const registered = [];
    const deps = {
      db: dbModule,
      getDbPath: () => dbModule.getDbPath(),
      readJsonRequestBody: async (req) => req.body,
      sendJsonResponse: (res, status, body) => { res.status = status; res.body = body; },
      buildResumeContext: async () => ({ messages: MESSAGES, coverage: { turnsIncluded: 2, turnsTotal: 2 }, owner: {} }),
      // The route resolves the ladder before it rebuilds. These cases exercise the
      // writer, so the ladder must say the original is gone (rung 'store').
      resolveResumeRung: async () => ({ rung: 'store' }),
      homeDir: roots.root,
      codexHome: roots.codexHome,
      registerCodexThread: register || (async (id) => { registered.push(id); }),
    };
    return { db, roots, deps, registered, call: async (body) => { const res = { status: 0, body: null }; await resumeApi.handleResumeFromStore({ body }, res, deps); return res; } };
  }

  it('200: rollout under the injected home, identity keeps provider codex and the source ctm session, lineage row present', async () => {
    const { db, roots, call, registered } = setup();
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'codex' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['agentSessionId', 'coverage', 'cwd', 'path', 'registered']);
    assert.equal(res.body.registered, true);
    assert.match(res.body.agentSessionId, V7_RE);
    assert.deepEqual(registered, [res.body.agentSessionId]);
    assert.ok(res.body.path.endsWith('.jsonl'));
    assert.ok(res.body.path.startsWith(path.join(roots.codexHome, 'sessions')));
    assert.equal(fs.existsSync(res.body.path), true);
    const agent = dbModule.getDomainDb('core').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(res.body.agentSessionId);
    assert.equal(agent.provider, 'codex');
    assert.equal(agent.ctm_session_id, 'ctm-src');
    assert.equal(agent.jsonl_path, res.body.path);
    const lineage = db.prepare('SELECT * FROM session_resume_lineage WHERE agent_session_id = ?').get(res.body.agentSessionId);
    assert.equal(lineage.provider, 'codex');
    assert.equal(lineage.source_ctm_session_id, 'ctm-src');
    assert.equal(lineage.seed_path, res.body.path);
    assert.equal(lineage.seed_bytes, fs.statSync(res.body.path).size);
  });

  it('no body provider on a codex identity writes a codex rollout and a codex lineage row', async () => {
    const { db, roots, call } = setup();
    const res = await call({ ctmSessionId: 'ctm-src' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.path.startsWith(path.join(roots.codexHome, 'sessions')));
    const lineage = db.prepare('SELECT * FROM session_resume_lineage WHERE agent_session_id = ?').get(res.body.agentSessionId);
    assert.equal(lineage.provider, 'codex');
  });

  it('an explicit body provider still wins over the identity, and a bad one is 400 after the 404 check', async () => {
    const { call } = setup();
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'claude' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.path.includes(path.join('.claude', 'projects')), res.body.path);
    assert.equal((await call({ ctmSessionId: 'ctm-src', provider: 'gemini' })).status, 400);
    assert.equal((await call({ ctmSessionId: 'nope', provider: 'gemini' })).status, 404);
  });

  it('a failed registration still answers 200 with registered:false and registerError', async () => {
    const { call, db } = setup({ registerCodexThread: async () => { throw new Error('codex missing'); } });
    const res = await call({ ctmSessionId: 'ctm-src', provider: 'codex' });
    assert.equal(res.status, 200);
    assert.equal(res.body.registered, false);
    assert.match(res.body.registerError, /codex missing/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM session_resume_lineage').get().n, 1);
  });
});

describe('import seed skip for the Codex projector path', () => {
  it('adds 0 items for the seed and 1 after an appended assistant line', async () => {
    const db = openDb();
    db.exec(LINEAGE_DDL);
    const roots = mkRoots();
    const threadId = uuidV7();
    const out = await writeCodexRollout({ messages: MESSAGES }, { cwd: roots.work, cliVersion: '1', threadId, codexHome: roots.codexHome });
    await resumeLineage.recordResumeLineage(dbModule, {
      agentSessionId: threadId, provider: 'codex', sourceCtmSessionId: 'ctm-src',
      seedPath: out.rolloutPath, seedBytes: out.seedBytes, seedSha256: out.seedSha256, coverage: {},
    });
    const ingest = () => ingestJsonlFile(db, { filePath: out.rolloutPath, agentSessionId: threadId, ctmSessionId: 'ctm-src', provider: 'codex' });
    assert.equal(ingest().inserted, 0, 'the seed ingests nothing');
    fs.appendFileSync(out.rolloutPath, `${JSON.stringify({
      timestamp: '2026-06-21T11:00:00.000Z', type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'appended after the seed' }] },
    })}\n`);
    assert.equal(ingest().inserted, 1);
    // Control: without the lineage row the same seed is ingested.
    db.prepare('DELETE FROM session_resume_lineage').run();
    db.prepare("UPDATE transcript_files SET offset = 0, partial_line = ''").run();
    resumeLineage._resetVerdictCacheForTests();
    assert.ok(ingest().inserted >= 1);
  });
});
