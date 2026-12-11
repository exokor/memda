'use strict';

// Native model collection reads provider truth by exact session/thread identity.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { collectNativeModelObservations } = require('../workers/read-pool-model-collector');
const { reduceModelObservation } = require('../lib/coding-session-model-state');
const { OPENCODE_DB_PATH } = require('../lib/opencode-conversation-store');
const { resolveModelToRegistry } = require('../lib/coding-agent-models');

let tmpDir;
let dbPath;
let prevEnv;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-opencode-'));
  dbPath = path.join(tmpDir, 'opencode.db');

  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE session (
      id text PRIMARY KEY,
      parent_id text,
      directory text NOT NULL,
      title text NOT NULL,
      model text,
      time_updated integer NOT NULL
    );`);
    db.exec(`CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL, time_created integer NOT NULL);`);
    const ins = db.prepare('INSERT INTO session (id, parent_id, directory, title, model, time_updated) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('ses_old', null, '/work/wt', 'old', JSON.stringify({ id: 'glm-5.2', providerID: 'zai' }), 1000);
    ins.run('ses_new', null, '/work/wt', 'new', JSON.stringify({ id: 'kimi-k2.7-code-highspeed', providerID: 'moonshotai' }), 2000);
    ins.run('ses_other', null, '/work/other', 'other', JSON.stringify({ id: 'gpt-5.3-codex', providerID: 'openai' }), 3000);
    ins.run('ses_str', null, '/work/str', 'str', 'claude-opus-4-8', 1500);
    ins.run('ses_null', null, '/work/nul', 'nul', null, 9999);
    db.prepare('INSERT INTO message (id, session_id, data, time_created) VALUES (?, ?, ?, ?)').run('msg-new', 'ses_new', JSON.stringify({
      role: 'assistant', modelID: 'kimi-k2.7-code-highspeed', providerID: 'moonshotai', time: { completed: 3000 },
    }), 3000);
  } finally {
    db.close();
  }

  prevEnv = process.env.CTM_OPENCODE_DB_PATH;
  process.env.CTM_OPENCODE_DB_PATH = dbPath;
});

after(() => {
  if (prevEnv === undefined) delete process.env.CTM_OPENCODE_DB_PATH;
  else process.env.CTM_OPENCODE_DB_PATH = prevEnv;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function opencodeItem(id) {
  return { id: `ctm-${id}`, agentType: 'opencode', owner: { ctmSessionId: `ctm-${id}`, agentType: 'opencode', providerSessionId: id, processGeneration: 0 } };
}
function codexSessionMeta(id, bytes = 20177) {
  const record = { type: 'session_meta', payload: { id, padding: '' } };
  record.payload.padding = 'x'.repeat(Math.max(0, bytes - Buffer.byteLength(JSON.stringify(record))));
  const line = JSON.stringify(record);
  assert.equal(Buffer.byteLength(line), bytes);
  return record;
}

/*
 * OpenCode 2.x store DDL, copied verbatim from a real 2.2.4 opencode.db. The FOREIGN KEY
 * constraints reference `project`/`session_v2` and better-sqlite3 enables `PRAGMA foreign_keys` by
 * default, so the DDL is kept verbatim and a minimal `project` table + row is created to satisfy the
 * `session_v2.project_id` reference (rather than trimming the constraint lines out).
 */
const V2_SESSION_MESSAGE_DDL = `CREATE TABLE \`session_message\` (
  \`id\` text PRIMARY KEY,
  \`session_id\` text NOT NULL,
  \`type\` text NOT NULL,
  \`seq\` integer NOT NULL,
  \`time_created\` integer NOT NULL,
  \`time_updated\` integer NOT NULL,
  \`data\` text NOT NULL,
  CONSTRAINT \`fk_session_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
)`;
const V2_SESSION_DDL = `CREATE TABLE \`session_v2\` (
  \`id\` text PRIMARY KEY, \`project_id\` text NOT NULL, \`workspace_id\` text, \`parent_id\` text, \`fork_session_id\` text, \`fork_boundary\` text,
  \`slug\` text NOT NULL, \`directory\` text NOT NULL, \`path\` text, \`title\` text, \`version\` text NOT NULL, \`share_url\` text,
  \`summary_additions\` integer, \`summary_deletions\` integer, \`summary_files\` integer, \`summary_diffs\` text, \`metadata\` text,
  \`cost\` real DEFAULT 0 NOT NULL, \`tokens_input\` integer DEFAULT 0 NOT NULL, \`tokens_output\` integer DEFAULT 0 NOT NULL,
  \`tokens_reasoning\` integer DEFAULT 0 NOT NULL, \`tokens_cache_read\` integer DEFAULT 0 NOT NULL, \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
  \`revert\` text, \`permission\` text, \`agent\` text, \`model\` text, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL,
  \`time_busy\` integer, \`time_idle\` integer, \`time_viewed\` integer, \`idle_outcome\` text, \`time_compacting\` integer, \`time_archived\` integer,
  \`time_suspended\` integer, \`resume_attempts\` integer DEFAULT 0 NOT NULL,
  CONSTRAINT \`fk_session_v2_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
)`;

function writeOpenCodeV2Db(dbFile, { sessions = [], messages = [] } = {}) {
  const Database = require('better-sqlite3');
  const db = new Database(dbFile);
  try {
    db.exec(V2_SESSION_MESSAGE_DDL);
    db.exec(V2_SESSION_DDL);
    db.exec('CREATE TABLE `project` (`id` text PRIMARY KEY)');
    const insProject = db.prepare('INSERT INTO project (id) VALUES (?)');
    for (const projectId of new Set(sessions.map((s) => s.project_id ?? 'proj'))) insProject.run(projectId);
    const insSession = db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, version, model, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const s of sessions) insSession.run(s.id, s.project_id ?? 'proj', s.parent_id ?? null, s.slug ?? 'slug', s.directory ?? '/work/v2', s.version ?? '2.2.4', s.model ?? null, s.time_created ?? 1, s.time_updated ?? 2);
    const insMessage = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
    let seq = 0;
    for (const m of messages) insMessage.run(m.id, m.session_id, m.type ?? 'assistant', m.seq ?? ++seq, m.time_created ?? 1, m.time_updated ?? 2, m.data);
  } finally { db.close(); }
  return dbFile;
}
function v2Item(id, dataRoot) {
  return { ...opencodeItem(id), providerEnv: { OPENCODE_DATA_DIR: dataRoot } };
}

test('two sessions in the same directory resolve by exact provider session id', async () => {
  const results = await collectNativeModelObservations([opencodeItem('ses_old'), opencodeItem('ses_new')]);
  const oldModel = results[0].observations.find((fact) => fact.kind === 'resolved');
  const newModel = results[1].observations.find((fact) => fact.kind === 'resolved');
  assert.equal(oldModel.value, 'glm-5.2');
  assert.equal(newModel.value, 'kimi-k2.7-code-highspeed');
  assert.deepEqual(resolveModelToRegistry(newModel.value), {
    model_id: 'kimi-k2.7-code-highspeed',
    model_provider: 'moonshot',
  });
  const completedTurn = results[1].observations.find((fact) => fact.kind === 'completed-turn');
  assert.equal(completedTurn.value, 'kimi-k2.7-code-highspeed');
  assert.equal(completedTurn.sourceRevision, 'msg-new');
  assert.ok(results[1].sourceRevision);
});

test('unknown OpenCode session is unknown and a child session is refused', async () => {
  const unknown = await collectNativeModelObservations([opencodeItem('missing')]);
  assert.equal(unknown[0].reason, 'session_missing');
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  try { db.prepare('UPDATE session SET parent_id=? WHERE id=?').run('ses_new', 'ses_old'); } finally { db.close(); }
  const child = await collectNativeModelObservations([opencodeItem('ses_old')]);
  assert.equal(child[0].reason, 'child_session');
});

test('later OpenCode session activity advances the snapshot watermark without changing choice time or completed turn', async () => {
  const item = opencodeItem('ses_new');
  const first = (await collectNativeModelObservations([item]))[0];
  let state = null;
  for (const fact of first.observations) state = reduceModelObservation(state, fact).state;
  const selectionBefore = state.selection;
  const turnBefore = state.lastCompletedTurn;
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  try { db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(8000, 'ses_new'); } finally { db.close(); }
  const later = (await collectNativeModelObservations([item]))[0];
  const updatedSelection = later.observations.find((fact) => fact.kind === 'selection');
  state = reduceModelObservation(state, updatedSelection).state;
  assert.equal(state.selection.observedAtMs, selectionBefore.observedAtMs);
  assert.notEqual(state.selection.sourceRevision, selectionBefore.sourceRevision);
  assert.equal(state.lastCompletedTurn.observedAtMs, turnBefore.observedAtMs);
  assert.equal(state.lastCompletedTurn.value, turnBefore.value);
});

test('an unrelated OpenCode tab changes the batch signature without changing this session fact cursor', async () => {
  const item = opencodeItem('ses_new');
  const first = (await collectNativeModelObservations([item]))[0];
  const firstSelection = first.observations.find((fact) => fact.kind === 'selection');
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  try { db.prepare('UPDATE session SET time_updated=? WHERE id=?').run(9000, 'ses_other'); } finally { db.close(); }
  const later = (await collectNativeModelObservations([item]))[0];
  const laterSelection = later.observations.find((fact) => fact.kind === 'selection');
  assert.notEqual(later.sourceRevision, first.sourceRevision);
  assert.equal(laterSelection.sourceRevision, firstSelection.sourceRevision);
  assert.equal(laterSelection.observedAtMs, firstSelection.observedAtMs);
});

test('one readonly connection is shared per database path in a batch', async () => {
  const opens = [];
  let closes = 0;
  const results = await collectNativeModelObservations([opencodeItem('ses_new'), opencodeItem('ses_other')], {
    openDatabase: (file, options) => {
      opens.push([file, options]);
      const db = new (require('better-sqlite3'))(file, options);
      const close = db.close.bind(db);
      db.close = () => { closes += 1; return close(); };
      return db;
    },
  });
  assert.equal(results.length, 2);
  assert.equal(opens.length, 1);
  assert.equal(opens[0][1].readonly, true);
  assert.equal(opens[0][1].fileMustExist, true);
  assert.equal(closes, 1);
});

test('provider data roots override defaults and custom OpenCode provider/model identity is preserved', async () => {
  const dataRoot = path.join(tmpDir, 'alternate-opencode-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const alternateDb = path.join(dataRoot, 'opencode.db');
  const Database = require('better-sqlite3');
  const db = new Database(alternateDb);
  try {
    db.exec('CREATE TABLE session (id text PRIMARY KEY, parent_id text, model text, time_updated integer)');
    db.exec('CREATE TABLE message (id text PRIMARY KEY, session_id text, data text, time_created integer)');
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('custom-session', null, JSON.stringify({ id: 'default', providerID: 'custom' }), 10);
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('plain-session', null, JSON.stringify({ modelID: 'custom/raw' }), 20);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m-custom', 'custom-session', JSON.stringify({
      role: 'assistant', modelID: 'default', providerID: 'custom', time: { completed: 25 },
    }), 25);
  } finally { db.close(); }
  assert.equal(OPENCODE_DB_PATH(undefined, { OPENCODE_DATA_DIR: dataRoot }), alternateDb);
  assert.equal(OPENCODE_DB_PATH(undefined, { XDG_DATA_HOME: path.join(tmpDir, 'xdg-home') }), path.join(tmpDir, 'xdg-home', 'opencode', 'opencode.db'));
  assert.equal(OPENCODE_DB_PATH(undefined, { HOME: tmpDir }), path.join(tmpDir, '.local', 'share', 'opencode', 'opencode.db'));
  assert.equal(OPENCODE_DB_PATH(path.join(tmpDir, 'xdg'), { HOME: tmpDir }), path.join(tmpDir, 'xdg', 'opencode', 'opencode.db'));
  const customOwner = { ctmSessionId: 'ctm-custom', agentType: 'opencode', providerSessionId: 'custom-session', processGeneration: 0 };
  const plainOwner = { ...customOwner, ctmSessionId: 'ctm-plain', providerSessionId: 'plain-session' };
  const results = await collectNativeModelObservations([
    { id: 'ctm-custom', agentType: 'opencode', owner: customOwner, providerEnv: { OPENCODE_DATA_DIR: dataRoot } },
    { id: 'ctm-plain', agentType: 'opencode', owner: plainOwner, providerEnv: { OPENCODE_DATA_DIR: dataRoot } },
  ]);
  assert.deepEqual(results[0].observations.map((fact) => [fact.kind, fact.value, fact.providerId]), [
    ['selection', 'default', 'custom'], ['resolved', 'default', 'custom'], ['completed-turn', 'default', 'custom'],
  ]);
  assert.deepEqual(results[1].observations.map((fact) => [fact.kind, fact.value, fact.providerId]), [
    ['selection', 'custom/raw', null], ['resolved', 'custom/raw', null],
  ]);
});

test('an OpenCode 2.x session_v2/session_message store yields session-store + completed-turn facts', async () => {
  const dataRoot = path.join(tmpDir, 'v2-opencode-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  writeOpenCodeV2Db(path.join(dataRoot, 'opencode.db'), {
    sessions: [{ id: 'ses_v2probe', model: JSON.stringify({ id: 'm3', providerID: 'probe' }), time_updated: 200 }],
    messages: [
      { id: 'msg-1', session_id: 'ses_v2probe', type: 'assistant', seq: 1, time_created: 1793394668257, time_updated: 1793394668264, data: JSON.stringify({
        time: { created: 1793394668257, streamed: 1793394668263, completed: 1793394668264 }, agent: 'build',
        model: { id: 'm3', providerID: 'probe', variant: 'default' }, content: [{ type: 'text', text: 'probe-ok' }],
      }) },
      // Non-assistant and unparseable rows must be ignored without dropping the assistant turn.
      { id: 'msg-user', session_id: 'ses_v2probe', type: 'user', seq: 2, time_created: 1793394668265, time_updated: 1793394668266, data: JSON.stringify({ role: 'user', content: 'hi' }) },
      { id: 'msg-bad', session_id: 'ses_v2probe', type: 'assistant', seq: 3, time_created: 1793394668267, time_updated: 1793394668268, data: 'not json' },
    ],
  });
  const results = await collectNativeModelObservations([v2Item('ses_v2probe', dataRoot)]);
  assert.equal(results.length, 1);
  assert.equal(results[0].reason, null);
  const completed = results[0].observations.find((fact) => fact.kind === 'completed-turn');
  assert.ok(completed, 'a completed-turn fact is emitted');
  assert.equal(completed.value, 'm3');
  assert.equal(completed.providerId, 'probe');
  assert.equal(completed.source, 'opencode:message');
  const selection = results[0].observations.find((fact) => fact.kind === 'selection');
  const resolved = results[0].observations.find((fact) => fact.kind === 'resolved');
  assert.ok(selection && resolved, 'session-store selection/resolved facts are emitted');
  assert.equal(selection.source, 'opencode:session-store');
  assert.equal(resolved.source, 'opencode:session-store');
  assert.equal(selection.value, 'm3');
  assert.equal(selection.providerId, 'probe');
  assert.ok(selection.sourceRevision);
  assert.ok(results[0].sourceRevision);
});

test('a 2.x session-store fact is as old as the session row, so the newest completed turn outranks it', async () => {
  // Observed on a dev-instance switch (OpenCode 2.2.0): session_v2.time_updated equals the last
  // assistant turn's time.completed, so a session-store fact stamped with it tied that turn and kept
  // model_source 'opencode:session-store' -- the switch, which settles only on opencode:message, never did.
  const { compatibilityModelFact } = require('../lib/coding-session-model-projection');
  const dataRoot = path.join(tmpDir, 'v2-opencode-data-tie');
  fs.mkdirSync(dataRoot, { recursive: true });
  writeOpenCodeV2Db(path.join(dataRoot, 'opencode.db'), {
    sessions: [{ id: 'ses_v2tie', model: JSON.stringify({ id: 'm2', providerID: 'probe' }), time_created: 1793433740700, time_updated: 1793433767885 }],
    messages: [{ id: 'msg-tie', session_id: 'ses_v2tie', type: 'assistant', seq: 1, time_created: 1793433767878, time_updated: 1793433767885, data: JSON.stringify({
      time: { created: 1793433767878, completed: 1793433767885 }, model: { id: 'm2', providerID: 'probe', variant: 'default' },
    }) }],
  });
  const results = await collectNativeModelObservations([v2Item('ses_v2tie', dataRoot)]);
  const selection = results[0].observations.find((fact) => fact.kind === 'selection');
  assert.equal(selection.observedAtMs, 1793433740700, 'stamped with session_v2.time_created');
  const byKind = Object.fromEntries(results[0].observations.map((x) => [x.kind === 'completed-turn' ? 'lastCompletedTurn' : x.kind, x]));
  const fact = compatibilityModelFact(byKind);
  assert.equal(fact && fact.source, 'opencode:message', 'the completed turn is the newest fact');
});

test('a 2.x assistant row that finished with an error yields no completed-turn fact', async () => {
  const dataRoot = path.join(tmpDir, 'v2-opencode-error-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  writeOpenCodeV2Db(path.join(dataRoot, 'opencode.db'), {
    sessions: [{ id: 'ses_v2err', model: JSON.stringify({ id: 'm3', providerID: 'probe' }), time_updated: 300 }],
    messages: [{
      id: 'msg-err', session_id: 'ses_v2err', type: 'assistant', seq: 1, time_created: 1793394700000, time_updated: 1793394700001,
      data: JSON.stringify({ time: { created: 1793394700000, completed: 1793394700001 }, agent: 'build', finish: 'error',
        model: { id: 'm3', providerID: 'probe' }, error: { type: 'provider.auth' }, content: [] }),
    }],
  });
  const results = await collectNativeModelObservations([v2Item('ses_v2err', dataRoot)]);
  assert.equal(results[0].observations.some((fact) => fact.kind === 'completed-turn'), false);
  assert.equal(results[0].observations.filter((fact) => fact.source === 'opencode:session-store').length, 2);
});

test('a 2.x child session reports child_session; a missing id reports session_missing', async () => {
  const dataRoot = path.join(tmpDir, 'v2-opencode-child-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  writeOpenCodeV2Db(path.join(dataRoot, 'opencode.db'), {
    sessions: [
      { id: 'ses_v2parent', model: JSON.stringify({ id: 'm3', providerID: 'probe' }), time_updated: 10 },
      { id: 'ses_v2child', parent_id: 'ses_v2parent', model: JSON.stringify({ id: 'm3', providerID: 'probe' }), time_updated: 11 },
    ],
  });
  const results = await collectNativeModelObservations([v2Item('ses_v2child', dataRoot), v2Item('ses_v2missing', dataRoot)]);
  assert.equal(results[0].reason, 'child_session');
  assert.deepEqual(results[0].observations, []);
  assert.equal(results[1].reason, 'session_missing');
  assert.deepEqual(results[1].observations, []);
});

test('OpenCode database corruption is returned as a bounded diagnostic, not an empty success', async () => {
  const dataRoot = path.join(tmpDir, 'corrupt-opencode-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'opencode.db'), 'not a sqlite database');
  const item = { ...opencodeItem('broken-session'), providerEnv: { OPENCODE_DATA_DIR: dataRoot } };
  const result = await collectNativeModelObservations([item]);
  assert.deepEqual(result[0].observations, []);
  assert.equal(result[0].reason, 'database_error');
  assert.ok(['SQLITE_NOTADB', 'SQLITE_CORRUPT'].includes(result[0].errorCode));
  assert.equal(result[0].error.length <= 256, true);
});

test('Claude collection is bound to the exact transcript and rejects symlink escapes', async () => {
  const home = path.join(tmpDir, 'claude-home');
  const config = path.join(home, '.claude');
  const projects = path.join(config, 'projects', 'repo');
  fs.mkdirSync(projects, { recursive: true });
  const owner = { ctmSessionId: 'ctm-claude', agentType: 'claude', providerSessionId: 'claude-id', processGeneration: 1 };
  const record = { type: 'attachment', timestamp: '2026-01-01T00:00:00Z', attachment: { type: 'model', identity: { modelId: 'claude-opus-5' } } };
  const transcript = path.join(projects, 'claude-id.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify(record)}\n`);
  const result = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'claude', owner, claudeJsonlPath: transcript, providerEnv: { HOME: home, CLAUDE_CONFIG_DIR: config } }]);
  assert.equal(result[0].observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5');
  const configAlias = path.join(home, '.claude-config-alias');
  fs.symlinkSync(config, configAlias, 'dir');
  const canonicalTranscript = fs.realpathSync(transcript);
  const canonicalRootResult = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'claude', owner, claudeJsonlPath: canonicalTranscript,
    providerEnv: { HOME: home, CLAUDE_CONFIG_DIR: configAlias } }]);
  assert.equal(canonicalRootResult[0].observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5');
  if (typeof zlib.zstdCompressSync === 'function') {
    fs.writeFileSync(`${transcript}.zst`, zlib.zstdCompressSync(fs.readFileSync(transcript)));
    fs.unlinkSync(transcript);
    const archived = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'claude', owner, claudeJsonlPath: transcript, providerEnv: { HOME: home, CLAUDE_CONFIG_DIR: config } }], {
      transcriptSourceOptions: { cacheDir: path.join(tmpDir, 'transcript-cache') },
    });
    assert.equal(archived[0].observations.find((fact) => fact.kind === 'resolved').value, 'claude-opus-5');
  }

  const outside = path.join(tmpDir, 'foreign.jsonl');
  fs.writeFileSync(outside, `${JSON.stringify({ ...record, attachment: { type: 'model', identity: { modelId: 'foreign-model' } } })}\n`);
  const escaped = path.join(projects, 'escape.jsonl');
  fs.symlinkSync(outside, escaped);
  const escapeResult = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'claude', owner, claudeJsonlPath: escaped, providerEnv: { HOME: home, CLAUDE_CONFIG_DIR: config } }]);
  assert.equal(escapeResult[0].reason, 'path_unbound');
});

test('Codex exact state identity and rollout switch/completion evidence are collected read-only', async () => {
  const home = path.join(tmpDir, 'codex-home');
  const codexHome = path.join(home, 'codex');
  const sessions = path.join(codexHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(sessions, { recursive: true });
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  const id = 'codex-thread-a';
  const rolloutPath = path.join(sessions, `rollout-2026-01-01-${id}.jsonl`);
  const records = [
    codexSessionMeta(id),
    { type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE_PROMPT_SENTINEL' } },
    { type: 'event_msg', timestamp: '2026-01-01T00:00:01Z', ordinal: 15, payload: { type: 'thread_settings_applied', thread_id: id, thread_settings: { model: 'gpt-6.1-sol', reasoning_effort: 'high' } } },
    { type: 'turn_context', timestamp: '2026-01-01T00:00:02Z', payload: { model: 'gpt-6.1-sol', effort: 'high', turn_id: 'turn-a' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-a' } },
  ];
  assert.equal(Buffer.byteLength(JSON.stringify(records[0])), 20177);
  fs.writeFileSync(rolloutPath, `${records.map((row) => JSON.stringify(row)).join('\n')}\n`);
  try {
    db.exec(`CREATE TABLE threads (id text PRIMARY KEY, model text, model_provider text, reasoning_effort text, updated_at_ms integer, name text, title text, rollout_path text)`);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'gpt-old', 'openai', 'low', 500, 'Agent title', 'Title', rolloutPath);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('other-thread', 'secret-model', 'other', null, 900, 'Other', 'Other title', '');
  } finally { db.close(); }
  const codexHomeAlias = path.join(home, 'codex-home-alias');
  fs.symlinkSync(codexHome, codexHomeAlias, 'dir');
  const owner = { ctmSessionId: 'ctm-codex', agentType: 'codex', providerSessionId: id, processGeneration: 4 };
  const openCalls = [];
  const result = await collectNativeModelObservations([
    { id: owner.ctmSessionId, agentType: 'codex', owner, codexThreadId: id, wantCodexTitle: true, wantTurnContext: true,
      providerEnv: { HOME: home, CODEX_HOME: codexHomeAlias } },
    { id: 'ctm-other', agentType: 'codex', owner: { ...owner, ctmSessionId: 'ctm-other', providerSessionId: 'other-thread' }, codexThreadId: 'other-thread',
      providerEnv: { HOME: home, CODEX_HOME: codexHomeAlias } },
  ], { openDatabase: (file, options) => { openCalls.push(file); return new Database(file, options); } });
  assert.equal(openCalls.length, 1);
  assert.deepEqual(result[0].observations.map((fact) => [fact.kind, fact.value, fact.source, fact.providerId]), [
    ['selection', 'gpt-6.1-sol', 'codex:thread-settings', 'openai'],
    ['resolved', 'gpt-6.1-sol', 'codex:thread-settings', 'openai'],
    ['completed-turn', 'gpt-6.1-sol', 'codex:turn-context', 'openai'],
  ], JSON.stringify({ reason: result[0].reason, diagnostics: result[0].diagnostics, partial: result[0].partial, turnContext: result[0].turnContext, modelEffort: result[0].modelEffort }));
  assert.equal(result[0].observations.find((fact) => fact.kind === 'completed-turn').sourceRevision, 'turn-a');
  assert.ok(result[0].sourceRevision);
  assert.equal(result[0].codexTitle, 'Agent title');
  assert.equal(result[0].turnContext.outcome, 'completed');
  assert.equal(JSON.stringify(result[0]).includes('PRIVATE_PROMPT_SENTINEL'), false);
  assert.equal(result[1].observations.some((fact) => fact.value === 'secret-model'), true);
});

test('Codex state-only model remains available and a foreign rollout header is rejected', async () => {
  const home = path.join(tmpDir, 'codex-state-only');
  const codexHome = path.join(home, 'codex');
  const sessionDir = path.join(codexHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(sessionDir, { recursive: true });
  const Database = require('better-sqlite3');
  const db = new Database(path.join(codexHome, 'state_5.sqlite'));
  const stateOnlyId = 'codex-state-only'; const foreignId = 'codex-foreign-header'; const boundId = 'codex-header-bound';
  const foreignPath = path.join(sessionDir, `rollout-2026-${foreignId}.jsonl`);
  fs.writeFileSync(foreignPath, `${JSON.stringify(codexSessionMeta('some-other-thread'))}\n`);
  const boundPath = path.join(sessionDir, `rollout-2026-${boundId}.jsonl`);
  fs.writeFileSync(boundPath, `${JSON.stringify(codexSessionMeta(boundId, 1024 * 1024 + 16))}\n`);
  try {
    db.exec('CREATE TABLE threads (id text PRIMARY KEY, model text, model_provider text, updated_at_ms integer, rollout_path text)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(stateOnlyId, 'gpt-state', 'openai', 123, '');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(foreignId, null, null, 456, foreignPath);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(boundId, 'gpt-bound', 'openai', 789, boundPath);
  } finally { db.close(); }
  const results = await collectNativeModelObservations([
    { id: 'state', agentType: 'codex', owner: { ctmSessionId: 'state', agentType: 'codex', providerSessionId: stateOnlyId, processGeneration: 0 }, codexThreadId: stateOnlyId,
      providerEnv: { HOME: home, CODEX_HOME: codexHome } },
    { id: 'foreign', agentType: 'codex', owner: { ctmSessionId: 'foreign', agentType: 'codex', providerSessionId: foreignId, processGeneration: 0 }, codexThreadId: foreignId,
      providerEnv: { HOME: home, CODEX_HOME: codexHome } },
    { id: boundId, agentType: 'codex', owner: { ctmSessionId: boundId, agentType: 'codex', providerSessionId: boundId, processGeneration: 0 }, codexThreadId: boundId,
      providerEnv: { HOME: home, CODEX_HOME: codexHome } },
  ]);
  assert.deepEqual(results[0].observations.map((fact) => [fact.kind, fact.value, fact.source, fact.observedAtMs]), [
    ['selection', 'gpt-state', 'codex:state-db', 123], ['resolved', 'gpt-state', 'codex:state-db', 123],
  ]);
  assert.deepEqual(results[1].observations, []);
  assert.equal(results[1].reason, 'rollout_session_mismatch');
  assert.deepEqual(results[2].observations.map((fact) => [fact.kind, fact.value, fact.source]), [
    ['selection', 'gpt-bound', 'codex:state-db'], ['resolved', 'gpt-bound', 'codex:state-db'],
  ]);
  assert.equal(results[2].partial, true);
  assert.deepEqual(results[2].diagnostics.map((diagnostic) => diagnostic.code), ['CODEX_HEADER_BOUND']);
  assert.equal('error' in results[2], false);
});

test('Codex honors process CODEX_HOME when no descriptor root is supplied and does not mutate it', async () => {
  const configuredHome = path.join(tmpDir, 'codex-process-env');
  fs.mkdirSync(configuredHome, { recursive: true });
  const Database = require('better-sqlite3');
  const db = new Database(path.join(configuredHome, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id text PRIMARY KEY, model text, model_provider text, updated_at_ms integer)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('process-env-thread', 'gpt-process', 'openai', 88);
  } finally { db.close(); }
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = configuredHome;
  try {
    const owner = { ctmSessionId: 'process-env', agentType: 'codex', providerSessionId: 'process-env-thread', processGeneration: 0 };
    const result = await collectNativeModelObservations([{ id: 'process-env', agentType: 'codex', owner, codexThreadId: 'process-env-thread' }]);
    assert.equal(result[0].observations.find((fact) => fact.kind === 'resolved').value, 'gpt-process');
    assert.equal(process.env.CODEX_HOME, configuredHome);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

test('Gemini requires the exact main-session identity, completed response, and bounded JSON file', async () => {
  const home = path.join(tmpDir, 'gemini-home');
  const chats = path.join(home, '.gemini', 'tmp', 'repo', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const owner = { ctmSessionId: 'ctm-gemini', agentType: 'gemini', providerSessionId: 'gemini-id', processGeneration: 0 };
  const transcript = path.join(chats, 'session-2026-gemini.json');
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: 'gemini-id', messages: [
    { type: 'gemini', model: 'gemini-2.5-pro', content: 'answer', id: 'g1', timestamp: '2026-01-01T00:00:00Z' },
    { type: 'gemini', model: 'gemini-2.5-pro', error: { message: 'failure' }, content: 'bad', timestamp: '2026-01-02T00:00:00Z' },
  ] }));
  const result = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'gemini', owner, geminiTranscriptPath: transcript, providerEnv: { HOME: home } }]);
  assert.deepEqual(result[0].observations.map((fact) => [fact.kind, fact.value, fact.sourceRevision]), [['completed-turn', 'gemini-2.5-pro', 'g1']]);
  assert.equal(JSON.stringify(result[0]).includes('answer'), false);
  const geminiRootAlias = path.join(home, 'gemini-home-alias');
  fs.symlinkSync(path.join(home, '.gemini'), geminiRootAlias, 'dir');
  const canonicalGeminiTranscript = fs.realpathSync(transcript);
  const canonicalGemini = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'gemini', owner,
    geminiTranscriptPath: canonicalGeminiTranscript, providerEnv: { HOME: home, GEMINI_CLI_HOME: geminiRootAlias } }]);
  assert.equal(canonicalGemini[0].observations[0].value, 'gemini-2.5-pro');
  const outside = path.join(tmpDir, 'gemini-outside.json');
  fs.writeFileSync(outside, JSON.stringify({ sessionId: owner.providerSessionId, messages: [] }));
  const escaped = path.join(chats, 'escape.json'); fs.symlinkSync(outside, escaped);
  const escapedResult = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'gemini', owner,
    geminiTranscriptPath: escaped, providerEnv: { HOME: home } }]);
  assert.equal(escapedResult[0].reason, 'path_unbound');
  fs.writeFileSync(transcript, JSON.stringify({ sessionId: 'other', messages: [] }));
  const foreign = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'gemini', owner, geminiTranscriptPath: transcript, providerEnv: { HOME: home } }]);
  assert.equal(foreign[0].reason, 'session_mismatch');
  fs.writeFileSync(transcript, ' '.repeat(8 * 1024 * 1024 + 1));
  const oversized = await collectNativeModelObservations([{ id: owner.ctmSessionId, agentType: 'gemini', owner, geminiTranscriptPath: transcript, providerEnv: { HOME: home } }]);
  assert.equal(oversized[0].reason, 'read_bound_exceeded');
});

test('invalid owners and batches above 32 are refused without provider reads', async () => {
  let opens = 0;
  const invalid = await collectNativeModelObservations([{ id: 'bad', agentType: 'opencode', owner: { ctmSessionId: 'x', agentType: 'opencode', providerSessionId: 'y', processGeneration: 0, cwd: '/tmp' } }], {
    openDatabase: () => { opens += 1; throw new Error('must not read for invalid owner'); },
  });
  assert.equal(invalid[0].reason, 'invalid_or_unbound_owner');
  const mismatch = await collectNativeModelObservations([{ ...opencodeItem('other-ctm-id'), id: 'different-ctm-id' }], {
    openDatabase: () => { opens += 1; throw new Error('must not read for mismatched owner'); },
  });
  assert.equal(mismatch[0].reason, 'owner_mismatch');
  assert.equal(opens, 0);
  assert.throws(() => collectNativeModelObservations(Array(33).fill(opencodeItem('ses_new'))), { code: 'CTM_READ_POOL_PAGE_TOO_LARGE' });
});
