'use strict';

// runOpencodeConversationImport resolves a CTM opencode session to its row in opencode.db (by
// cwd+time on the first pass, pinning the ses_ id into agent_sessions), commits it through the
// provider-neutral row kernel (model_provider from the opencode model), and skips an unchanged
// second pass. Runs against an ISOLATED CTM_DATA_DIR (never the live database — hard rule). The
// fixture exchange below is synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

function writeOpencodeDb(dbPath, { sessionId, directory, createdMs }) {
  const d = new Database(dbPath);
  try {
    d.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, slug TEXT, title TEXT, model TEXT, agent TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    d.prepare('INSERT INTO session (id,directory,slug,title,model,agent,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)')
      .run(sessionId, directory, 'slug', 'Synthetic import fixture', JSON.stringify({ id: 'kimi-k2.7-code-highspeed', providerID: 'moonshotai' }), 'build', createdMs, createdMs + 9000);
    d.prepare('INSERT INTO message (id,session_id,time_created,data) VALUES (?,?,?,?)')
      .run('msg_0', sessionId, createdMs, JSON.stringify({ role: 'user' }));
    d.prepare('INSERT INTO part (id,message_id,session_id,time_created,data) VALUES (?,?,?,?,?)')
      .run('prt_0', 'msg_0', sessionId, createdMs, JSON.stringify({ type: 'text', text: 'summarise the sample log' }));
    d.prepare('INSERT INTO message (id,session_id,time_created,data) VALUES (?,?,?,?)')
      .run('msg_1', sessionId, createdMs + 1000, JSON.stringify({
        role: 'assistant',
        tokens: { input: 120, output: 30, reasoning: 9, cache: { read: 400, write: 20 } },
        cost: 0.125,
      }));
    d.prepare('INSERT INTO part (id,message_id,session_id,time_created,data) VALUES (?,?,?,?,?)')
      .run('prt_1', 'msg_1', sessionId, createdMs + 1000, JSON.stringify({ type: 'text', text: 'the sample log has three entries' }));
    d.prepare('INSERT INTO part (id,message_id,session_id,time_created,data) VALUES (?,?,?,?,?)')
      .run('prt_step_start', 'msg_1', sessionId, createdMs + 1100, JSON.stringify({ type: 'step-start' }));
    d.prepare('INSERT INTO part (id,message_id,session_id,time_created,data) VALUES (?,?,?,?,?)')
      .run('prt_tool', 'msg_1', sessionId, createdMs + 1200, JSON.stringify({
        type: 'tool', callID: 'oc-read-1', tool: 'read',
        state: { status: 'completed', input: { filePath: 'settings.json' }, output: 'settings read' },
      }));
    d.prepare('INSERT INTO part (id,message_id,session_id,time_created,data) VALUES (?,?,?,?,?)')
      .run('prt_step_finish', 'msg_1', sessionId, createdMs + 1300, JSON.stringify({
        type: 'step-finish', reason: 'stop', tokens: { input: 120, output: 30 },
      }));
  } finally { d.close(); }
}

test('runOpencodeConversationImport imports an opencode session + pins id + skips unchanged', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oc-import-')));
  const oldEnv = { HOME: process.env.HOME, CTM_DATA_DIR: process.env.CTM_DATA_DIR };
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;

  const db = require('../db');
  const { runOpencodeConversationImport } = require('../api-prompts');
  const runtimeProviderImports = require('../lib/runtime-provider-import-recorder');
  try {
    db.initDb(path.join(tmp, 'task-manager.db'));
    assert.ok(String(db.getDbPath()).startsWith(tmp), 'must use the isolated test DB');

    const cwd = path.join(tmp, 'worktree');
    fs.mkdirSync(cwd, { recursive: true });
    const opencodeHome = path.join(tmp, '.local', 'share');
    fs.mkdirSync(path.join(opencodeHome, 'opencode'), { recursive: true });
    writeOpencodeDb(path.join(opencodeHome, 'opencode', 'opencode.db'), {
      sessionId: 'ses_real1', directory: cwd, createdMs: Date.UTC(2026, 5, 26, 19, 54),
    });

    const ctmId = 'oc-sess-1';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, project_path, created_at, updated_at) VALUES (?, 'opencode', ?, ?, '2026-06-26T19:54:00Z', '2026-06-26T19:55:00Z')"
    ).run(ctmId, cwd, cwd);

    const r1 = await runOpencodeConversationImport({ opencodeHome, deferAgentWebEvents: true });
    assert.equal(r1.imported, 1, 'first pass imports the opencode session');
    assert.equal(r1.agentWebEvents.length, 1, 'worker-style import returns one bounded event packet');
    assert.ok(JSON.stringify(r1.agentWebEvents).length < 30000, 'worker handoff stays bounded');
    assert.equal(db.listRuntimeEvents(ctmId, { eventType: 'canonical_ui_event' }).length, 0,
      'worker-style import leaves canonical sequence ownership to the primary process');
    assert.equal(runtimeProviderImports.recordImportedAgentWebEvents(db, r1, { adapter: 'opencode' }), 3);

    const conv = db.getSessionRowConversation(ctmId);
    assert.ok(conv, 'canonical row projection created');
    assert.equal(conv.model_provider, 'moonshotai');
    const msgs = JSON.parse(conv.messages);
    // Tool rows are not conversation rows: the read
    // tool call leaves no durable row, only the prompt and the answer remain.
    assert.deepEqual(msgs.filter(m => !m.metadata?.kind).map(m => [m.role, m.text]),
      [['user', 'summarise the sample log'], ['assistant', 'the sample log has three entries']]);
    assert.equal(conv.user_msg_count, 1);
    assert.equal(conv.assistant_msg_count, 1, 'the answer only');

    const nativeEvents = r1.agentWebEvents.flatMap((packet) => packet.events || []);
    assert.deepEqual(nativeEvents.map((event) => event.type), [
      'turn.started', 'tool.completed', 'turn.completed',
    ], 'recorded OpenCode parts traverse the production normalizer into the bounded handoff');
    assert.equal(nativeEvents[1].ids.toolCallId, 'oc-read-1');
    assert.equal(nativeEvents[1].data.name, 'Read');
    assert.ok(nativeEvents.every((event) => event.fidelity === 'native'));
    assert.equal(db.listRuntimeEvents(ctmId, { eventType: 'canonical_ui_event' }).length, 0,
      'non-input canonical UI events remain intentionally minimized from telemetry storage');

    // A CTM self-link may also exist for this session. Assert the OpenCode pin
    // itself, not whichever linked row SQLite happens to return first.
    const link = db.dbFor('agent_sessions').prepare(
      'SELECT agent_session_id, provider FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?'
    ).get(ctmId, 'ses_real1');
    assert.equal(link && link.agent_session_id, 'ses_real1', 'opencode session id captured');
    assert.equal(link.provider, 'opencode', 'the provider-specific pin is retained');

    const tokenRow = db.dbFor('agent_sessions').prepare(
      `SELECT tokens_total, tokens_ctx, tokens_window, tokens_exact, tokens_breakdown
         FROM agent_sessions
        WHERE ctm_session_id = ?
          AND tokens_total IS NOT NULL
        ORDER BY COALESCE(NULLIF(tokens_updated_at, ''), updated_at, created_at) DESC
        LIMIT 1`
    ).get(ctmId);
    assert.equal(tokenRow.tokens_exact, 1, 'OpenCode exact metadata marks the session row exact');
    assert.equal(tokenRow.tokens_total, 179, 'total excludes cache-read and includes cache-write/reasoning');
    assert.equal(tokenRow.tokens_ctx, 520, 'ctx is latest assistant occupancy excluding cache-read');
    assert.equal(tokenRow.tokens_window, 0, 'unknown future models fail closed until capacity is registered');
    assert.deepEqual(JSON.parse(tokenRow.tokens_breakdown), {
      input: 120,
      output: 30,
      cacheRead: 400,
      cacheCreate: 20,
      reasoning: 9,
      costUsd: 0.125,
      costSource: 'provider_reported',
    });

    // Second pass over the unchanged DB short-circuits on the whole-DB stat gate.
    const r2 = await runOpencodeConversationImport({ opencodeHome });
    assert.equal(r2.imported, 0, 'unchanged opencode db is not re-imported');
  } finally {
    try { db.closeDb && db.closeDb(); } catch {}
    delete process.env.CTM_DUAL_WRITE_BLOB;
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.CTM_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = oldEnv.CTM_DATA_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runOpencodeConversationImport bounds each worker slice and reports continuation', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oc-slice-')));
  const oldEnv = { HOME: process.env.HOME, CTM_DATA_DIR: process.env.CTM_DATA_DIR };
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  const db = require('../db');
  const { runOpencodeConversationImport } = require('../api-prompts');
  try {
    db.initDb(path.join(tmp, 'task-manager.db'));
    const opencodeHome = path.join(tmp, '.local', 'share');
    fs.mkdirSync(path.join(opencodeHome, 'opencode'), { recursive: true });
    const cwdA = path.join(tmp, 'a');
    const cwdB = path.join(tmp, 'b');
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });
    const storePath = path.join(opencodeHome, 'opencode', 'opencode.db');
    writeOpencodeDb(storePath, { sessionId: 'ses_a', directory: cwdA, createdMs: Date.UTC(2026, 5, 26, 19, 54) });
    const store = new Database(storePath);
    try {
      store.prepare('INSERT INTO session (id,directory,slug,title,model,agent,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)')
        .run('ses_b', cwdB, 'b', 'B', JSON.stringify({ id: 'test', providerID: 'test' }), 'build', Date.UTC(2026, 5, 26, 20, 0), Date.UTC(2026, 5, 26, 20, 1));
    } finally { store.close(); }
    const insert = db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, project_path, created_at, updated_at) VALUES (?, 'opencode', ?, ?, ?, ?)"
    );
    insert.run('a', cwdA, cwdA, '2026-06-26T19:54:00Z', '2026-06-26T19:55:00Z');
    insert.run('b', cwdB, cwdB, '2026-06-26T20:00:00Z', '2026-06-26T20:01:00Z');

    const first = await runOpencodeConversationImport({ opencodeHome, offset: 0, limit: 1 });
    assert.equal(first.scanned, 1);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 1);
    const second = await runOpencodeConversationImport({ opencodeHome, offset: first.nextOffset, limit: 1 });
    assert.equal(second.scanned, 1);
    assert.equal(second.hasMore, false);
  } finally {
    try { db.closeDb && db.closeDb(); } catch {}
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.CTM_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = oldEnv.CTM_DATA_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureOpencodeSessionPinned resolves+pins the ses_ id at resume time, then no-ops', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oc-pin-')));
  const oldEnv = { HOME: process.env.HOME, CTM_DATA_DIR: process.env.CTM_DATA_DIR };
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;

  const db = require('../db');
  const { ensureOpencodeSessionPinned } = require('../api-prompts');
  try {
    db.initDb(path.join(tmp, 'task-manager.db'));
    assert.ok(String(db.getDbPath()).startsWith(tmp), 'must use the isolated test DB');

    const cwd = path.join(tmp, 'worktree');
    fs.mkdirSync(cwd, { recursive: true });
    const opencodeHome = path.join(tmp, '.local', 'share');
    fs.mkdirSync(path.join(opencodeHome, 'opencode'), { recursive: true });
    writeOpencodeDb(path.join(opencodeHome, 'opencode', 'opencode.db'), {
      sessionId: 'ses_real2', directory: cwd, createdMs: Date.UTC(2026, 5, 26, 19, 54),
    });

    const ctmId = 'oc-pin-1';
    db.dbFor('ctm_sessions').prepare(
      "INSERT INTO ctm_sessions (id, provider, cwd, project_path, created_at, updated_at) VALUES (?, 'opencode', ?, ?, '2026-06-26T19:54:00Z', '2026-06-26T19:55:00Z')"
    ).run(ctmId, cwd, cwd);

    // No agent_sessions row yet (async sweep hasn't run) — the eager pin must create it.
    const before = db.dbFor('agent_sessions').prepare('SELECT COUNT(*) c FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId);
    assert.equal(before.c, 0, 'no link before the eager pin');

    const r1 = ensureOpencodeSessionPinned(ctmId, { opencodeHome });
    assert.equal(r1 && r1.sessionId, 'ses_real2', 'resolves the real opencode session id by cwd+time');
    assert.equal(r1.pinned, false, 'first call performed the pin (was previously unpinned)');
    const link = db.dbFor('agent_sessions').prepare('SELECT agent_session_id, provider FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId);
    assert.equal(link && link.agent_session_id, 'ses_real2', 'ses_ id is now linked in agent_sessions');
    assert.equal(link.provider, 'opencode');

    // Second call sees the already-pinned ses_ id and is a no-op (still exactly one link).
    const r2 = ensureOpencodeSessionPinned(ctmId, { opencodeHome });
    assert.equal(r2 && r2.sessionId, 'ses_real2');
    assert.equal(r2.pinned, true, 'second call is a no-op against the already-pinned id');
    const count = db.dbFor('agent_sessions').prepare('SELECT COUNT(*) c FROM agent_sessions WHERE ctm_session_id = ?').get(ctmId);
    assert.equal(count.c, 1, 'no duplicate link rows');
  } finally {
    try { db.closeDb && db.closeDb(); } catch {}
    if (oldEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = oldEnv.HOME;
    if (oldEnv.CTM_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = oldEnv.CTM_DATA_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
