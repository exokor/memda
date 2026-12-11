'use strict';
// Tests for the Claude/Codex/Gemini model detection logic. A Claude session's model is
// SESSION-OWNED: it comes from that session's own transcript (Claude Code's `attachment`
// identity record, else the last real assistant turn) and NEVER from the global
// ~/.claude/settings.json, whose rewrite on any `/model` used to relabel every other live tab

const { test, describe, afterEach, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const lib = require('../lib/coding-agent-models');
const Database = require('better-sqlite3');

const _dirs = [];
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_CODEX_HOME = process.env.CODEX_HOME;
const ORIGINAL_CODEX_SESSIONS_DIR = process.env.CTM_CODEX_SESSIONS_DIR;
function mkHome() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cam-'));
  _dirs.push(d);
  fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
  return d;
}
function mkCodexHome(rows = []) {
  const home = mkHome();
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const db = new Database(path.join(codexDir, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    title TEXT,
    name TEXT,
    first_user_message TEXT,
    model TEXT,
    cwd TEXT,
    git_branch TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    rollout_path TEXT
  )`);
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of rows) {
    const rolloutDir = path.join(codexDir, 'sessions', '2026', '04', '28');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, `rollout-2026-04-28T13-54-17-${row.id}.jsonl`);
    const records = [
      JSON.stringify({
        timestamp: '2026-04-28T13:54:17.000Z',
        type: 'session_meta',
        payload: {
          id: row.id,
          timestamp: '2026-04-28T13:54:17.000Z',
          cwd: row.cwd || '/repo',
          model: row.rolloutModel !== undefined ? row.rolloutModel : (row.model || 'gpt-5.5'),
          git_branch: row.git_branch || 'main',
        },
      }),
      JSON.stringify({
        timestamp: '2026-04-28T13:54:18.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: row.first_user_message || '' },
      }),
    ];
    if (row.title) {
      records.push(JSON.stringify({
        timestamp: '2026-04-28T13:54:19.000Z',
        type: 'ai-title',
        aiTitle: row.title,
      }));
    }
    fs.writeFileSync(rolloutPath, records.join('\n') + '\n');
    insert.run(
      row.id,
      row.title || '',
      row.name || null,
      row.first_user_message || '',
      // An EXPLICIT own value wins, so `model: ''` really writes an empty provider
      // model (the `||` form silently substituted the default and made the zero-fact fixtures non-empty).
      row.model !== undefined ? row.model : 'gpt-5.5',
      row.cwd || '/repo',
      row.git_branch || 'main',
      row.created_at || 1777384457,
      row.updated_at || row.created_at || 1777384457,
      rolloutPath
    );
  }
  db.close();
  // CODEX_HOME (and CTM's own sessions override) win over the HOME-derived path in
  // lib/codex-paths.js, so an inherited value would point these fixtures at the real ~/.codex.
  delete process.env.CODEX_HOME;
  delete process.env.CTM_CODEX_SESSIONS_DIR;
  process.env.HOME = home;
  return home;
}
afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = ORIGINAL_CODEX_HOME;
  if (ORIGINAL_CODEX_SESSIONS_DIR === undefined) delete process.env.CTM_CODEX_SESSIONS_DIR; else process.env.CTM_CODEX_SESSIONS_DIR = ORIGINAL_CODEX_SESSIONS_DIR;
  for (const d of _dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  _dirs.length = 0;
});

describe('getClaudeCodeModelInfoFromJsonl (transcript scan)', () => {
  // The scanner now returns { identity, turn }; these cases pin the TURN half (and, for the
  // large-file cases, the tail-read / full-read policy).
  const turnModel = (file) => {
    const info = lib.getClaudeCodeModelInfoFromJsonl(file);
    return info && info.turn ? info.turn.model : null;
  };
  test('returns the model from the most recent assistant turn', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6', content: 'hello' } }),
      JSON.stringify({ type: 'user', message: { content: 'switch please' } }),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-7', content: 'sure' } }),
    ].join('\n'));
    assert.strictEqual(turnModel(file), 'claude-opus-4-7');
  });
  test('skips lines that mention "model" but aren\'t assistant turns', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', message: { content: 'what model is this?' } }),  // contains "model" in content
      JSON.stringify({ type: 'user', message: { model: 'claude-opus-4-6', content: 'spoofed' } }),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-7', content: 'opus 4.7' } }),
    ].join('\n'));
    assert.strictEqual(turnModel(file), 'claude-opus-4-7');
  });
  test('returns null for missing file', () => {
    assert.strictEqual(turnModel('/no/such/path.jsonl'), null);
  });
  test('returns null for empty file', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, '');
    assert.strictEqual(turnModel(file), null);
  });
  test('tolerates malformed lines and finds a valid model further back', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6' } }),
      '{not valid json with "model" inside',  // malformed but mentions "model"
      '',  // blank
    ].join('\n'));
    assert.strictEqual(turnModel(file), 'claude-opus-4-6');
  });
  // A padding user line ~50KB; 16 of them => ~800KB, past the 512KB tail window.
  const bigUserLine = () => JSON.stringify({ type: 'user', message: { content: 'x'.repeat(50 * 1024) } });
  test('large transcript (>512KB): finds the model in the last assistant turn via the tail read', () => {
    const home = mkHome();
    const file = path.join(home, 'big.jsonl');
    const lines = [];
    for (let i = 0; i < 16; i++) lines.push(bigUserLine());          // ~800KB of padding first
    lines.push(JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-7', content: 'tail' } }));
    fs.writeFileSync(file, lines.join('\n'));
    assert.ok(fs.statSync(file).size > 512 * 1024, 'file must exceed the tail window');
    assert.strictEqual(turnModel(file), 'claude-opus-4-7');
  });
  test('large transcript whose only model is older than the tail window: full-read fallback still finds it', () => {
    const home = mkHome();
    const file = path.join(home, 'big-early.jsonl');
    const lines = [JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6', content: 'early' } })];
    for (let i = 0; i < 16; i++) lines.push(bigUserLine());          // ~800KB of model-less padding AFTER it
    fs.writeFileSync(file, lines.join('\n'));
    assert.ok(fs.statSync(file).size > 512 * 1024, 'file must exceed the tail window');
    assert.strictEqual(turnModel(file), 'claude-opus-4-6');
  });
  test('reads Claude Code\'s own identity record as the SELECTED model, verbatim', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({
        type: 'attachment',
        attachment: { type: 'model', identity: { modelId: 'claude-opus-5[1m]', marketingName: 'Opus 5' } },
        timestamp: '2026-09-16T17:42:33.562Z',
        isSidechain: false,
      }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-09-16T17:48:55.000Z', message: { model: 'claude-opus-5' } }),
    ].join('\n'));
    const info = lib.getClaudeCodeModelInfoFromJsonl(file);
    assert.strictEqual(info.identity.modelId, 'claude-opus-5[1m]');
    assert.strictEqual(info.identity.marketingName, 'Opus 5');
    assert.strictEqual(info.identity.observedAtMs, Date.parse('2026-09-16T17:42:33.562Z'));
    assert.strictEqual(info.turn.model, 'claude-opus-5');
    assert.strictEqual(info.turn.observedAtMs, Date.parse('2026-09-16T17:48:55.000Z'));
  });
  test('ignores a sidechain assistant row (a subagent turn is not the session\'s model)', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8' } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-4-5' } }),
    ].join('\n'));
    assert.strictEqual(turnModel(file), 'claude-opus-4-8');
  });
  test('never fabricates a concrete id from an alias literal or the synthetic marker', () => {
    const home = mkHome();
    const file = path.join(home, 't.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>' } }),
      JSON.stringify({ type: 'assistant', message: { model: 'sonnet' } }),
    ].join('\n'));
    const info = lib.getClaudeCodeModelInfoFromJsonl(file);
    assert.strictEqual(info.identity, null);
    assert.strictEqual(info.turn, null);
  });
  test('identity older than the 512KB tail with a newer turn inside it: no full read', () => {
    const home = mkHome();
    const file = path.join(home, 'big-identity.jsonl');
    const lines = [JSON.stringify({
      type: 'attachment',
      attachment: { type: 'model', identity: { modelId: 'claude-opus-4-6[1m]' } },
      timestamp: '2026-09-16T10:00:00.000Z',
    })];
    for (let i = 0; i < 16; i++) lines.push(bigUserLine());            // ~800KB of padding
    lines.push(JSON.stringify({ type: 'assistant', timestamp: '2026-09-16T12:00:00.000Z', message: { model: 'claude-opus-4-7' } }));
    fs.writeFileSync(file, lines.join('\n'));
    assert.ok(fs.statSync(file).size > 512 * 1024, 'file must exceed the tail window');
    const transcriptSource = require('../lib/transcript-source');
    const realReadWhole = transcriptSource.readTranscriptBufferSync;
    let fullReads = 0;
    transcriptSource.readTranscriptBufferSync = (...args) => { if (args[0] === file) fullReads += 1; return realReadWhole(...args); };
    let info;
    try { info = lib.getClaudeCodeModelInfoFromJsonl(file); } finally { transcriptSource.readTranscriptBufferSync = realReadWhole; }
    assert.strictEqual(fullReads, 0, 'a tail hit must not trigger the full read');
    assert.strictEqual(info.identity, null, 'the superseded identity stays outside the tail');
    assert.strictEqual(info.turn.model, 'claude-opus-4-7');
    assert.deepStrictEqual(
      lib.getClaudeSessionModelTruth({ jsonlPath: file }),
      {
        selected: null,
        resolved: 'claude-opus-4-7',
        context1m: false,
        lastTurn: 'claude-opus-4-7',
        effort: null,
        source: 'transcript:turn',
        observedAtMs: Date.parse('2026-09-16T12:00:00.000Z'),
        lastTurnAtMs: Date.parse('2026-09-16T12:00:00.000Z'),
        lastTurnFailure: null,
      },
    );
  });
});

describe('resolveModelToRegistry', () => {
  test('classifies provider by model prefix', () => {
    assert.deepStrictEqual(lib.resolveModelToRegistry('claude-opus-4-7'), { model_id: 'claude-opus-4-7', model_provider: 'anthropic' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('gpt-4o'), { model_id: 'gpt-4o', model_provider: 'openai' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('gemini-2.5-flash'), { model_id: 'gemini-2.5-flash', model_provider: 'google' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('o1-mini'), { model_id: 'o1-mini', model_provider: 'openai' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('deepseek-v4-pro'), { model_id: 'deepseek-v4-pro', model_provider: 'deepseek' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('kimi-k2.6'), { model_id: 'kimi-k2.6', model_provider: 'moonshot' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('zai/glm-5.2'), { model_id: 'zai/glm-5.2', model_provider: 'zai' });
    assert.deepStrictEqual(lib.resolveModelToRegistry('glm-5.2'), { model_id: 'glm-5.2', model_provider: 'zai' });
  });
  test('returns null for falsy input', () => {
    assert.strictEqual(lib.resolveModelToRegistry(''), null);
    assert.strictEqual(lib.resolveModelToRegistry(null), null);
  });
});

describe('getSessionAgentModel (claude: the session\'s own transcript is the only source)', () => {
  function writeSettings(home, model, mtime = null) {
    const file = path.join(home, '.claude', 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ model }));
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
  }
  function writeJsonl(home, model, timestamp = null, name = 'transcript.jsonl') {
    const file = path.join(home, name);
    fs.writeFileSync(file, [
      JSON.stringify({ timestamp: timestamp || undefined, type: 'user', message: { content: 'hi' } }),
      JSON.stringify({ timestamp: timestamp || undefined, type: 'assistant', message: { model, content: 'ok' } }),
    ].join('\n'));
    return file;
  }
  function identityRecord(modelId, timestamp) {
    return JSON.stringify({
      type: 'attachment',
      attachment: { type: 'model', identity: { modelId, marketingName: 'Opus 5' } },
      timestamp,
      isSidechain: false,
    });
  }
  // syncCodingSessionModels is what stamps the truth fields (model_selected/model_source/…) onto
  // the live session; getSessionAgentModel alone only resolves model_id.
  function syncFields(sessionMap) {
    const sync = lib.createCodingAgentModelSync({
      sessions: sessionMap,
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
    });
    sync.syncCodingSessionModels();
    return sync;
  }
  function modelFor(session, resolveClaudeJsonlPath) {
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      resolveClaudeJsonlPath,
    });
    return sync.getSessionAgentModel(session);
  }

  test('prefers the JSONL actual model over a (possibly stale) settings.json alias', () => {
    const home = mkHome();
    process.env.HOME = home; // getClaudeCodeModel() reads process.env.HOME
    writeSettings(home, 'opus'); // alias -> CC_ALIAS_MAP, can drift
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8'); // what the API actually ran
    assert.deepStrictEqual(
      modelFor({ id: 'c1', cmd: 'claude', jsonlPath }),
      { model_id: 'claude-opus-4-8', model_provider: 'anthropic' }
    );
  });

  test('JSONL is the source of truth even when settings.json names a different concrete id', () => {
    const home = mkHome();
    process.env.HOME = home;
    writeSettings(home, 'claude-opus-4-8'); // configured default
    const jsonlPath = writeJsonl(home, 'claude-opus-4-7'); // what actually ran (e.g. /model switch)
    assert.deepStrictEqual(
      modelFor({ id: 'c2', cmd: 'claude', jsonlPath }),
      { model_id: 'claude-opus-4-7', model_provider: 'anthropic' }
    );
  });

  test('does not treat OpenCode launch args as model truth without an exact session row', () => {
    assert.equal(modelFor({ id: 'oc1', cmd: 'opencode', args: ['--model', 'zai/glm-5.2'] }), null);
    assert.equal(modelFor({ id: 'oc2', cmd: 'opencode', args: ['-m=openrouter/z-ai/glm-5.2'] }), null);
  });

  test('a newer global settings.json never relabels a running session (c6)', () => {
    const home = mkHome();
    process.env.HOME = home;
    const lastAssistant = new Date('2026-06-10T03:15:00.000Z');
    const switchedToFable = new Date('2026-06-10T03:16:08.000Z');
    writeSettings(home, 'claude-fable-5[1m]', switchedToFable); // /model in SOME OTHER tab
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8', lastAssistant.toISOString());
    const session = { id: 'c6', cmd: 'claude', jsonlPath, lastActivity: switchedToFable.getTime() + 1000 };
    syncFields(new Map([[session.id, session]]));
    assert.strictEqual(session.model_id, 'claude-opus-4-8');
    assert.strictEqual(session.model_source, 'transcript:turn');
    assert.strictEqual(session.model_selected, '');
    assert.strictEqual(session.model_last_turn, 'claude-opus-4-8');
  });

  test('keeps JSONL precedence after a newer assistant turn records the actual model', () => {
    const home = mkHome();
    process.env.HOME = home;
    const switchedToFable = new Date('2026-06-10T03:16:08.000Z');
    const laterAssistant = new Date('2026-06-10T03:17:34.000Z');
    writeSettings(home, 'claude-fable-5[1m]', switchedToFable);
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8', laterAssistant.toISOString());
    assert.deepStrictEqual(
      modelFor({ id: 'c7', cmd: 'claude', jsonlPath }),
      { model_id: 'claude-opus-4-8', model_provider: 'anthropic' }
    );
  });

  test('derives the transcript path when session.jsonlPath is unlinked (idle/restored)', () => {
    const home = mkHome();
    process.env.HOME = home; // settings.json has no model -> JSONL is the only source
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8');
    // session.jsonlPath is empty (watcher hasn't fired); the resolver supplies it.
    let resolverGotSession = null;
    const resolve = (s) => { resolverGotSession = s; return jsonlPath; };
    assert.deepStrictEqual(
      modelFor({ id: 'c4', cmd: 'claude', jsonlPath: '', _claudeSessionId: 'abc', cwd: '/repo' }, resolve),
      { model_id: 'claude-opus-4-8', model_provider: 'anthropic' }
    );
    assert.strictEqual(resolverGotSession.id, 'c4'); // resolver was actually consulted
  });

  test('a linked session.jsonlPath is used as-is without invoking the resolver', () => {
    const home = mkHome();
    process.env.HOME = home;
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8');
    let resolverCalled = false;
    const resolve = () => { resolverCalled = true; return '/should/not/be/used.jsonl'; };
    assert.deepStrictEqual(
      modelFor({ id: 'c5', cmd: 'claude', jsonlPath }, resolve),
      { model_id: 'claude-opus-4-8', model_provider: 'anthropic' }
    );
    assert.strictEqual(resolverCalled, false);
  });

  test('no transcript model yet: returns null so the chip shows "(detecting…)" (c3)', () => {
    const home = mkHome();
    process.env.HOME = home;
    writeSettings(home, 'sonnet'); // the global file is not a source of truth any more
    assert.strictEqual(
      modelFor({ id: 'c3', cmd: 'claude', jsonlPath: '/no/such/transcript.jsonl' }),
      null
    );
  });

  test('a newer settings alias is ignored; the transcript\'s concrete id stands (c9)', () => {
    const home = mkHome();
    process.env.HOME = home;
    const lastAssistant = new Date('2026-06-10T03:15:00.000Z');
    const switchedAlias = new Date('2026-06-10T03:16:08.000Z'); // settings.json newer than the last turn
    writeSettings(home, 'opus[1m]', switchedAlias);
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8', lastAssistant.toISOString());
    assert.deepStrictEqual(
      modelFor({ id: 'c9', cmd: 'claude', jsonlPath, lastActivity: switchedAlias.getTime() + 1000 }),
      { model_id: 'claude-opus-4-8', model_provider: 'anthropic' }
    );
  });

  test('family switch in the global file does not move this session off its transcript model (c10)', () => {
    const home = mkHome();
    process.env.HOME = home;
    const lastAssistant = new Date('2026-06-10T03:15:00.000Z');
    const switchedAlias = new Date('2026-06-10T03:16:08.000Z');
    writeSettings(home, 'opus[1m]', switchedAlias); // some other tab switched TO opus
    const jsonlPath = writeJsonl(home, 'claude-sonnet-5', lastAssistant.toISOString());
    assert.deepStrictEqual(
      modelFor({ id: 'c10', cmd: 'claude', jsonlPath, lastActivity: switchedAlias.getTime() + 1000 }),
      { model_id: 'claude-sonnet-5', model_provider: 'anthropic' }
    );
  });

  test('the identity record is the selected model; a much newer settings.json is ignored', () => {
    const home = mkHome();
    process.env.HOME = home;
    const identityAt = '2026-09-16T17:42:33.562Z';
    const turnAt = '2026-09-16T17:48:55.000Z';
    writeSettings(home, 'claude-fable-5-1[1m]', new Date('2026-09-16T21:15:31.000Z'));
    const jsonlPath = path.join(home, 'sample-session.jsonl');
    fs.writeFileSync(jsonlPath, [
      identityRecord('claude-opus-5[1m]', identityAt),
      JSON.stringify({ type: 'user', timestamp: turnAt, message: { content: 'hi' } }),
      JSON.stringify({ type: 'assistant', timestamp: turnAt, message: { model: 'claude-opus-5' } }),
    ].join('\n'));
    const session = { id: 'ac1b', cmd: 'claude', jsonlPath };
    syncFields(new Map([[session.id, session]]));
    assert.strictEqual(session.model_id, 'claude-opus-5');
    assert.strictEqual(session.model_provider, 'anthropic');
    assert.strictEqual(session.model_selected, 'claude-opus-5[1m]');
    assert.strictEqual(session.model_source, 'transcript:identity');
    assert.strictEqual(session.model_observed_at, Date.parse(identityAt));
    assert.strictEqual(session.model_last_turn, 'claude-opus-5');
  });

  test('a transcript of only <synthetic>/"sonnet" rows resolves to null, not a made-up id', () => {
    const home = mkHome();
    process.env.HOME = home;
    writeSettings(home, 'claude-fable-5-1[1m]');
    const jsonlPath = path.join(home, 'aliases.jsonl');
    fs.writeFileSync(jsonlPath, [
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>' } }),
      JSON.stringify({ type: 'assistant', message: { model: 'sonnet' } }),
    ].join('\n'));
    assert.strictEqual(modelFor({ id: 'ac1c', cmd: 'claude', jsonlPath }), null);
  });

  test('a legacy transcript with no identity record falls to the last real turn', () => {
    const home = mkHome();
    process.env.HOME = home;
    const turnAt = '2026-09-16T17:48:55.000Z';
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8', turnAt);
    const session = { id: 'ac1d', cmd: 'claude', jsonlPath };
    syncFields(new Map([[session.id, session]]));
    assert.strictEqual(session.model_id, 'claude-opus-4-8');
    assert.strictEqual(session.model_source, 'transcript:turn');
    assert.strictEqual(session.model_observed_at, Date.parse(turnAt));
  });

  test('one tab\'s /model changes only that tab', () => {
    const home = mkHome();
    process.env.HOME = home;
    const jsonlA = writeJsonl(home, 'claude-opus-4-8', '2026-09-16T10:00:00.000Z', 'a.jsonl');
    const jsonlB = writeJsonl(home, 'claude-sonnet-5', '2026-09-16T10:00:00.000Z', 'b.jsonl');
    // A settings.json rewrite newer than both transcripts — the old resolver relabelled BOTH.
    writeSettings(home, 'claude-fable-5-1[1m]', new Date('2026-09-16T23:00:00.000Z'));
    const sessionA = { id: 'ga', cmd: 'claude', jsonlPath: jsonlA };
    const sessionB = { id: 'gb', cmd: 'claude', jsonlPath: jsonlB };
    const sessionMap = new Map([[sessionA.id, sessionA], [sessionB.id, sessionB]]);
    const sync = syncFields(sessionMap);
    assert.strictEqual(sessionA.model_id, 'claude-opus-4-8');
    assert.strictEqual(sessionB.model_id, 'claude-sonnet-5');

    // Now B alone switches model: Claude Code appends B's identity record.
    fs.appendFileSync(jsonlB, '\n' + identityRecord('claude-opus-5[1m]', '2026-09-16T11:00:00.000Z'));
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      fakeNow += 6000; // past AGENT_MODEL_CACHE_TTL
      sync.syncCodingSessionModels();
    } finally {
      Date.now = realNow;
    }
    assert.strictEqual(sessionB.model_id, 'claude-opus-5');
    assert.strictEqual(sessionB.model_source, 'transcript:identity');
    assert.strictEqual(sessionA.model_id, 'claude-opus-4-8', 'session A must be untouched');
    assert.strictEqual(sessionA.model_source, 'transcript:turn');
  });

  // on the main-thread sync path (CTM_MODEL_SYNC_OFFLOAD=0), _persistSessionModel reads the
  // provenance off the SESSION, so it must run AFTER the truth fields are applied — otherwise the
  // new model_id is written with the previous (empty / db:restore) provenance and nothing
  // re-persists the right values until the next model change.
  test('the main-thread sync persists the new model WITH its new provenance, not the previous one', () => {
    const home = mkHome();
    process.env.HOME = home;
    const jsonlPath = writeJsonl(home, 'claude-opus-4-8', '2026-09-16T10:00:00.000Z', 'i4.jsonl');
    fs.appendFileSync(jsonlPath, '\n' + identityRecord('claude-opus-5', '2026-09-16T11:00:00.000Z'));
    const session = { id: 'i4', cmd: 'claude', jsonlPath };
    const modelWrites = [];
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule: {
        getSessionTitleNew: () => null,
        setSessionTitleNew: () => {},
        updateCodingSessionModel: (...args) => modelWrites.push(args),
      },
      broadcastSessionList: () => {},
    });
    sync.syncCodingSessionModels();

    assert.strictEqual(session.model_id, 'claude-opus-5');
    assert.strictEqual(modelWrites.length, 1, 'the model change is persisted once');
    const [, , writtenModelId, , provenance] = modelWrites[0];
    assert.strictEqual(writtenModelId, 'claude-opus-5');
    assert.strictEqual(provenance.source, 'transcript:identity', 'the persisted source matches the model just written');
    assert.strictEqual(provenance.selected, session.model_selected);
    assert.strictEqual(provenance.observedAtMs, session.model_observed_at);
    assert.strictEqual(provenance.lastTurn, session.model_last_turn);
  });

  test('codex uses the current state-db model over stale rollout metadata', () => {
    const threadId = '5e55590e-5e55-7788-8272-6b697484118a';
    mkCodexHome([{ id: threadId, model: 'gpt-5.5', rolloutModel: 'gpt-5.3-codex' }]);
    assert.deepStrictEqual(
      modelFor({ id: 'x1', cmd: 'codex', _claudeSessionId: threadId, model_id: 'gpt-5.3-codex' }),
      { model_id: 'gpt-5.5', model_provider: 'openai' }
    );
  });
});

describe('getCodexThreadModelTruth', () => {
  const T1 = '5e55590e-5e55-7788-8272-6b697484118a';
  const T2 = '5e55d599-5e55-734e-8f88-da67f586d591';

  test('state DB row model -> codex:state-db with the row updated_at in ms', () => {
    const home = mkCodexHome([{ id: T1, model: 'gpt-5.5', updated_at: 1777384999 }]);
    assert.deepStrictEqual(lib.getCodexThreadModelTruth(T1, home),
      { model_id: 'gpt-5.5', model_source: 'codex:state-db', model_observed_at: 1777384999000 });
    assert.strictEqual(lib.getCodexThreadModel(T1, home), 'gpt-5.5');
  });

  test('no state model -> the rollout turn_context tail -> codex:turn-context; session_meta alone is null', () => {
    const home = mkCodexHome([{ id: T1, model: '' }]);
    const db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
    db.prepare("UPDATE threads SET model = NULL").run();
    const rollout = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(T1).rollout_path;
    db.close();
    // session_meta carries a model but must NOT be read
    assert.strictEqual(lib.getCodexThreadModelTruth(T1, home), null);
    fs.appendFileSync(rollout, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }) + '\n');
    const truth = lib.getCodexThreadModelTruth(T1, home);
    assert.strictEqual(truth.model_id, 'gpt-5.3-codex');
    assert.strictEqual(truth.model_source, 'codex:turn-context');
    assert.ok(truth.model_observed_at > 0);
    assert.strictEqual(lib.getCodexThreadModelTruth(T2, home), null, 'an unknown thread id is null');
  });

  test('the REAL worker op with codexThreadId null returns no model + no_thread_id even with a newer foreign thread', async () => {
    const home = mkCodexHome([{ id: T1, model: 'gpt-5.5', updated_at: 1777389999 }, { id: T2, model: 'gpt-6.1-sol' }]);
    const { createReadPoolClient } = require('../lib/read-pool-client');
    const rolloutDir = path.join(home, '.codex', 'sessions', '2026', '04', '28');
    const rollout = fs.readdirSync(rolloutDir).find((f) => f.includes(T1));
    fs.appendFileSync(path.join(rolloutDir, rollout), JSON.stringify({ timestamp: '2026-10-09T10:00:00.000Z', type: 'turn_context', payload: { model: 'gpt-5.5', effort: 'high', turn_id: 'u1' } }) + '\n');
    const pool = createReadPoolClient({ size: 1 });
    try {
      await pool.start();
      const res = await pool.request('resolveAgentModels', { homeDir: home, items: [
        { id: 'a', agentType: 'codex', codexThreadId: null },
        { id: 'b', agentType: 'codex', codexThreadId: T1 },
      ] });
      const decoded = res.__resultBuffer ? JSON.parse(Buffer.from(res.__resultBuffer).toString('utf8')) : res; // the pool hands large results back as a framed JSON buffer
      const rows = decoded.results;
      const a = rows.find((r) => r.id === 'a');
      assert.strictEqual(a.modelName, null);
      assert.strictEqual(a.reason, 'no_thread_id');
      const b = rows.find((r) => r.id === 'b');
      assert.strictEqual(b.modelName, 'gpt-5.5');
      assert.strictEqual(b.modelSource, 'codex:state-db');
      assert.strictEqual(b.modelEffort, 'high', 'the off-thread op reports the rollout\'s observed effort');
      assert.strictEqual(b.turnContext, undefined, 'turnContext only when asked');
      assert.strictEqual(a.modelEffort, undefined);
    } finally { await pool.close(); }
  });
});

describe('getSessionAgentModel per-key cache TTL (regression for the old global-cache-time bug)', () => {
  test('a stale per-key cache entry expires on its own schedule; another session resolving does not keep it alive', () => {
    const home = mkHome();
    process.env.HOME = home;
    const jsonlA = path.join(home, 'a.jsonl');
    const jsonlB = path.join(home, 'b.jsonl');
    fs.writeFileSync(jsonlA, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-8' } }));
    fs.writeFileSync(jsonlB, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5' } }));

    const sessionA = { id: 'sa', cmd: 'claude', jsonlPath: jsonlA };
    const sessionB = { id: 'sb', cmd: 'claude', jsonlPath: jsonlB };
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[sessionA.id, sessionA], [sessionB.id, sessionB]]),
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
    });

    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const first = sync.getSessionAgentModel(sessionA);
      assert.strictEqual(first.model_id, 'claude-opus-4-8');

      // Advance past AGENT_MODEL_CACHE_TTL (5000ms) and resolve a DIFFERENT session. With the old
      // single global cache timestamp, this refresh would have kept session A's stale entry looking
      // "fresh" forever, because ANY session resolving reset the one shared clock.
      fakeNow += 6000;
      sync.getSessionAgentModel(sessionB);

      // Session A's own transcript changed model in the meantime; its per-key cache entry must have
      // expired on its OWN schedule and be re-resolved, not served stale from the cache.
      fs.writeFileSync(jsonlA, JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5' } }));
      const second = sync.getSessionAgentModel(sessionA);
      assert.strictEqual(second.model_id, 'claude-sonnet-5', 'expired per-key entry re-resolves instead of returning the stale cached model');
    } finally {
      Date.now = realNow;
    }
  });
});

describe('Codex title sync', () => {
  function makeDbModule(titleInfo = null) {
    const writes = [];
    return {
      writes,
      getSessionTitleNew: () => titleInfo,
      setSessionTitleNew: (...args) => writes.push(args),
      // applyProviderTitle (lib/session-title-mirror.js) unconditionally calls
      // db.getSessionTitleMirror(sessionId) first — an unnamed/no-mirror-row session
      // returns null here, matching the real db.js contract for a session with no row.
      getSessionTitleMirror: () => null,
    };
  }

  // session-rename-mirror precedence: a Codex thread's OWN name
  // (threads.name, tier 2 — the agent's own session name) titles a generic tab; the
  // rollout's raw .title (tier 3 — really just the first prompt/ai-title signal) never
  // does. getCodexStateThreadById requires a real UUID thread id, so these two cases use
  // one instead of the old 'thread-1' placeholder.
  const CODEX_THREAD_UUID = '5e55859b-5e55-4057-8049-0ba21be83560';

  test('titles a generic Codex tab from the thread\'s own name (threads.name), not its .title', () => {
    mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'Fix the failing test', name: 'Refactor login flow' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Codex: ~/repo',
      cwd: '/repo',
      _claudeSessionId: CODEX_THREAD_UUID,
    };
    const dbModule = makeDbModule(null);
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    // syncCodingSessionModels sets session.label = `Codex: ${agentName}` itself, right
    // before calling applyProviderTitle (lib/coding-agent-models.js, the `else` branch
    // above the `getCodexThreadAgentName` call) — this is existing, unchanged behavior.
    assert.strictEqual(session.label, 'Codex: Refactor login flow');
    // applyProviderTitle writes via db.setSessionTitleNew(sessionId, agentName, false,
    // providerTitleMeta(provider)) — providerTitleMeta('codex') per
    // lib/session-title-signals.js.
    assert.deepStrictEqual(dbModule.writes, [[
      'ctm-1',
      'Refactor login flow',
      false,
      {
        source: 'provider_title',
        status: 'imported',
        reason: 'provider_native_title',
        provider: 'codex',
      },
    ]]);
  });

  test('.title alone (raw first prompt) does not title a generic Codex tab', () => {
    mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'Fix the failing test' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Codex: ~/repo',
      cwd: '/repo',
      _claudeSessionId: CODEX_THREAD_UUID,
    };
    const dbModule = makeDbModule(null);
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Codex: ~/repo');
    assert.deepStrictEqual(dbModule.writes, []);
  });

  test('does not title a generic Codex tab from the first prompt fallback', () => {
    mkCodexHome([{ id: 'thread-1', title: '', first_user_message: '$example-mode fix the failing test' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Codex: ~/repo',
      cwd: '/repo',
      _claudeSessionId: 'thread-1',
    };
    const dbModule = makeDbModule(null);
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Codex: ~/repo');
    assert.deepStrictEqual(dbModule.writes, []);
  });

  test('does not overwrite a meaningful CTM label with a Codex auto-title', () => {
    mkCodexHome([{ id: 'thread-1', title: '$example-mode investigate unrelated issue' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Memda coding',
      cwd: '/repo',
      _claudeSessionId: 'thread-1',
    };
    const dbModule = makeDbModule({ title: 'Memda coding', userRenamed: false });
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Memda coding');
    // the one-shot `_codexTitleSynced` latch is gone — the name is re-read every tick.
    assert.strictEqual(session._codexTitleSynced, undefined);
    assert.deepStrictEqual(dbModule.writes, []);
  });

  test('repairs a stale non-user Codex auto-title back to the live CTM label', () => {
    mkCodexHome([{ id: 'thread-1', title: '$example-mode investigate unrelated issue' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Memda coding',
      cwd: '/repo',
      _claudeSessionId: 'thread-1',
    };
    const dbModule = makeDbModule({ title: 'Codex: $example-mode investigate unrelated issue', userRenamed: false });
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Memda coding');
    assert.strictEqual(session._codexTitleSynced, undefined); // latch deleted
    assert.deepStrictEqual(dbModule.writes, [['ctm-1', 'Memda coding', false]]);
  });

  test('does not use cwd/time fallback for periodic Codex title sync', () => {
    mkCodexHome([{ id: 'thread-1', title: 'Newest same-cwd thread', cwd: '/repo' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Codex: ~/repo',
      cwd: '/repo',
      createdAt: Date.parse('2026-04-28T13:54:08Z'),
    };
    const dbModule = makeDbModule(null);
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Codex: ~/repo');
    assert.strictEqual(session._codexTitleSynced, undefined);
    assert.deepStrictEqual(dbModule.writes, []);
  });

  test('blocks title sync when DB title is user-renamed', () => {
    mkCodexHome([{ id: 'thread-1', title: 'Codex title' }]);
    const session = {
      id: 'ctm-1',
      cmd: 'codex',
      label: 'Codex: ~/repo',
      cwd: '/repo',
      _claudeSessionId: 'thread-1',
    };
    const dbModule = makeDbModule({ title: 'My pinned name', userRenamed: true });
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });

    sync.syncCodingSessionModels();

    assert.strictEqual(session.label, 'Codex: ~/repo');
    assert.strictEqual(session._codexTitleSynced, undefined); // latch deleted
    assert.deepStrictEqual(dbModule.writes, []);
  });
});

// The Codex thread's OWN name (threads.name) is read
// on EVERY sync tick — there is no one-shot `_codexTitleSynced` latch and no precedence test that
// lets a CTM title block the name — and it is applied through the SAME lib/session-title-mirror.js
// applyProviderTitle the Claude ingest uses. Real DB (temp-db clone) + the real codex state fixture.
describe('Codex name contract', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const dbModuleReal = require('../db');
  // getCodexStateThreadById only matches a real UUID thread id (same fixture id as the
  // "Codex title sync" suite above).
  const CODEX_THREAD_UUID = '5e55859b-5e55-4057-8049-0ba21be83560';

  function insertCtmTitle(id, { title = '', titleSource = '', titleStatus = '', userRenamed = 0 } = {}) {
    dbModuleReal.dbFor('ctm_sessions').prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, user_renamed)
      VALUES (?, 'codex', ?, ?, ?, ?)
    `).run(id, title, titleSource, titleStatus, userRenamed);
  }
  function readTitle(id) {
    return dbModuleReal.dbFor('ctm_sessions').prepare('SELECT title, title_source, user_renamed FROM ctm_sessions WHERE id = ?').get(id);
  }
  function renameCodexThread(home, name) {
    const stateDb = new Database(path.join(home, '.codex', 'state_5.sqlite'));
    stateDb.prepare('UPDATE threads SET name = ?').run(name);
    stateDb.close();
  }
  function makeSync(session) {
    return lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule: dbModuleReal,
      broadcastSessionList: () => {},
    });
  }
  const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

  test('a row titled by a CTM ai_title whose thread gains name "N" shows "N" as provider_title', async () => {
    await tempDb.withClonedDb(async () => {
      mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'AGENTS.md instructions for /repo', name: 'N' }]);
      insertCtmTitle('a', { title: 'AGENTS.md instructions for /repo', titleSource: 'ai_title', titleStatus: 'generated' });
      const session = { id: 'a', cmd: 'codex', label: 'Codex: ~/repo', cwd: '/repo', _claudeSessionId: CODEX_THREAD_UUID };

      makeSync(session).syncCodingSessionModels();
      await flushAsync();

      const row = readTitle('a');
      assert.strictEqual(row.title, 'N', 'the thread name replaces the CTM ai_title');
      assert.strictEqual(row.title_source, 'provider_title');
      assert.strictEqual(session.label, 'Codex: N');
    }, { dbModule: dbModuleReal });
  });

  test('a later Codex rename "N" -> "M" is re-read and re-applied (no one-shot latch)', async () => {
    await tempDb.withClonedDb(async () => {
      const home = mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'First prompt', name: 'N' }]);
      insertCtmTitle('b', { title: 'N', titleSource: 'provider_title', titleStatus: 'imported' });
      const session = { id: 'b', cmd: 'codex', label: 'Codex: N', cwd: '/repo', _claudeSessionId: CODEX_THREAD_UUID };
      const sync = makeSync(session);

      sync.syncCodingSessionModels();
      await flushAsync();
      assert.strictEqual(readTitle('b').title, 'N', 'an equal name writes nothing');

      renameCodexThread(home, 'M');
      sync.syncCodingSessionModels();
      await flushAsync();
      assert.strictEqual(readTitle('b').title, 'M', 'the second observation re-applies the new name');
      assert.strictEqual(session.label, 'Codex: M');
    }, { dbModule: dbModuleReal });
  });

  test('a tier-1 row "U" whose thread name becomes "M" requests exactly ONE re-assert and keeps "U"', async () => {
    await tempDb.withClonedDb(async () => {
      mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'First prompt', name: 'M' }]);
      insertCtmTitle('c', { title: 'U', titleSource: 'user', titleStatus: 'user_renamed', userRenamed: 1 });
      const session = { id: 'c', cmd: 'codex', label: 'U', cwd: '/repo', _claudeSessionId: CODEX_THREAD_UUID };
      const sync = makeSync(session);

      // The mirror attempt itself is the observable: lib/session-title-mirror.js keeps a
      // module-local binding for mirrorSessionTitle, so the attempt is counted where it persists
      // (an unresolvable provider here, so no adapter is ever spawned).
      const attempts = [];
      const realSet = dbModuleReal.setSessionTitleMirror;
      dbModuleReal.setSessionTitleMirror = (...args) => { attempts.push(args); };
      try {
        sync.syncCodingSessionModels();
        await flushAsync();
        assert.strictEqual(attempts.length, 1, 'one re-assert for the observed drift');
        assert.strictEqual(readTitle('c').title, 'U', 'a user rename is never overwritten');
        assert.strictEqual(readTitle('c').user_renamed, 1);

        sync.syncCodingSessionModels(); // the SAME observed name on a later tick
        await flushAsync();
        assert.strictEqual(attempts.length, 1, 'the same observed name never fires a second mirror');
      } finally {
        dbModuleReal.setSessionTitleMirror = realSet;
      }
    }, { dbModule: dbModuleReal });
  });

  test('the link index title (first_user_message) never outranks the thread\'s own name', async () => {
    await tempDb.withClonedDb(async () => {
      mkCodexHome([{ id: CODEX_THREAD_UUID, title: 'AGENTS.md instructions for /repo', first_user_message: 'hello', name: 'hello' }]);
      // Exactly what the link path used to write from the index title before the name was read.
      insertCtmTitle('x1', { title: 'AGENTS.md instructions for /repo', titleSource: 'ai_title', titleStatus: 'generated' });
      const session = { id: 'x1', cmd: 'codex', label: 'Codex: AGENTS.md instructions for /repo', cwd: '/repo', _claudeSessionId: CODEX_THREAD_UUID };

      makeSync(session).syncCodingSessionModels();
      await flushAsync();

      const row = readTitle('x1');
      assert.strictEqual(row.title, 'hello', 'Codex\'s own thread name wins over the raw index title');
      assert.strictEqual(row.title_source, 'provider_title');
    }, { dbModule: dbModuleReal });
  });

  // the boot repair's stale-alias clear is the OTHER writer that used to be able to
  // blank a tier-2 row — a provider_title whose text merely LOOKS like a prompt (starts with `$`/`/`)
  // now survives the keep-vs-clear decision, while the same shape at the tier-3 ai_title tier is
  // still cleared. Functional fixture against the real repairCodexSessionMetadataFromConversations.
  test('the boot repair never blanks a provider_title row', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModuleReal.dbFor('ctm_sessions');
      const firehose = dbModuleReal.dbFor('conversation_text_items_v2');
      const SHAPE = '$investigate the freeze';
      const FIRST_MESSAGE = 'the real first user prompt';

      const insCtm = core.prepare(`
        INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, title_status_reason, user_renamed)
        VALUES (?, 'codex', ?, ?, ?, '', 0)
      `);
      insCtm.run('e-prov', SHAPE, 'provider_title', 'imported');
      insCtm.run('e-ctrl', SHAPE, 'ai_title', 'generated');

      const insAgent = core.prepare(`
        INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count)
        VALUES (?, ?, 'codex', 'a different, older prompt', 1)
      `);
      insAgent.run('e-prov-agent', 'e-prov');
      insAgent.run('e-ctrl-agent', 'e-ctrl');

      const insItem = firehose.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
        VALUES (?, ?, 'turn-1', 'user_prompt', ?, ?, 'codex', 1)
      `);
      const insPlacement = firehose.prepare(`
        INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
        VALUES (?, ?, ?, 1)
      `);
      for (const id of ['e-prov', 'e-ctrl']) {
        const key = `${id}:turn-1:user`;
        insItem.run(key, id, FIRST_MESSAGE, Buffer.from(`h-${id}`));
        insPlacement.run(id, key, '0001');
      }

      const result = dbModuleReal.repairCodexSessionMetadataFromConversations({ dryRun: false });

      // The clear decision itself is unchanged (both rows match the stale-alias shape) — the
      // guard lives in the UPDATE's WHERE, so the tier-2 row is decided-but-untouched.
      assert.strictEqual(result.rows.find(r => r.ctm_session_id === 'e-prov').titleCleared, true);
      assert.strictEqual(result.rows.find(r => r.ctm_session_id === 'e-ctrl').titleCleared, true);

      const prov = core.prepare('SELECT title, title_source, title_status FROM ctm_sessions WHERE id = ?').get('e-prov');
      assert.strictEqual(prov.title, SHAPE, 'a provider_title is never blanked by the boot repair');
      assert.strictEqual(prov.title_source, 'provider_title');

      const ctrl = core.prepare('SELECT title, title_source, title_status_reason FROM ctm_sessions WHERE id = ?').get('e-ctrl');
      assert.strictEqual(ctrl.title, '', 'the same shape at the tier-3 ai_title tier is still cleared');
      assert.strictEqual(ctrl.title_source, 'repair');
      assert.strictEqual(ctrl.title_status_reason, 'stale_alias_mismatch');
    }, { dbModule: dbModuleReal });
  });
});

// persistence of the four
// provenance columns on agent_sessions through the real db.js/updateCodingSessionModel path.
// withClonedDb's callback arg is the raw better-sqlite3 handle (cloneDb's return value); the
// db.js MODULE (dbFor/updateCodingSessionModel/etc) is the shared singleton mutated by
// dbModule.initDb() underneath, so tests use it directly (matches
// tests-integration/canonical-row-write-contract.test.js's pattern).
describe('updateCodingSessionModel provenance persistence (real DB)', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const path = require('path');
  const dbModule = require('../db');

  test('a fresh DB has the four provenance columns on agent_sessions', async () => {
    await tempDb.withClonedDb(() => {
      const cols = new Set(dbModule.getDomainDb('core').prepare('PRAGMA table_info(agent_sessions)').all().map((c) => c.name));
      assert.ok(cols.has('model_selected'), 'model_selected column exists');
      assert.ok(cols.has('model_source'), 'model_source column exists');
      assert.ok(cols.has('model_observed_at'), 'model_observed_at column exists');
      assert.ok(cols.has('model_last_turn'), 'model_last_turn column exists');
    }, { dbModule });
  });

  test('a write with provenance round-trips through agent_sessions', async () => {
    await tempDb.withClonedDb(async () => {
      dbModule._resetAgentSessionColumnCache();
      dbModule.dbFor('ctm_sessions').prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', 'owner')`)
        .run('prov-ctm-1');
      dbModule.dbFor('agent_sessions').prepare(`
        INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider)
        VALUES (?, ?, 'claude')
      `).run('prov-agent-1', 'prov-ctm-1');

      const changed = await dbModule.updateCodingSessionModel('prov-ctm-1', 'anthropic', 'claude-opus-4-8', 'prov-agent-1', {
        selected: 'claude-opus-4-8[1m]',
        source: 'transcript:identity',
        observedAtMs: 1234567890,
        lastTurn: 'claude-opus-4-8',
      });
      assert.ok(Number(changed) > 0, 'updateCodingSessionModel reports a changed row');

      const row = dbModule.dbFor('agent_sessions').prepare(
        'SELECT model, model_selected, model_source, model_observed_at, model_last_turn FROM agent_sessions WHERE agent_session_id = ?'
      ).get('prov-agent-1');
      assert.equal(row.model, 'claude-opus-4-8');
      assert.equal(row.model_selected, 'claude-opus-4-8[1m]');
      assert.equal(row.model_source, 'transcript:identity');
      assert.equal(row.model_observed_at, 1234567890);
      assert.equal(row.model_last_turn, 'claude-opus-4-8');
    }, { dbModule });
  });

  test('a zero-row write (no matching agent_session) returns 0 changes', async () => {
    await tempDb.withClonedDb(async () => {
      const changed = await dbModule.updateCodingSessionModel('no-such-ctm-session', 'anthropic', 'claude-opus-4-8', '', {
        selected: 'claude-opus-4-8', source: 'transcript:identity', observedAtMs: 1, lastTurn: '',
      });
      assert.equal(Number(changed) || 0, 0, 'no matching row means zero changes, not a persisted write');
    }, { dbModule });
  });

  test('an empty agent id updates startup_tasks only and leaves every agent_sessions row untouched', async () => {
    await tempDb.withClonedDb(async () => {
      dbModule._resetAgentSessionColumnCache();
      dbModule.dbFor('ctm_sessions').prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'codex', 'owner')`).run('empty-ctm');
      dbModule.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model) VALUES (?, ?, 'claude', 'keep-me')`).run('empty-agent-1', 'empty-ctm');
      await dbModule.updateCodingSessionModel('empty-ctm', 'openai', 'gpt-5.5', '', { source: 'codex:state-db', observedAtMs: 5 });
      const row = dbModule.dbFor('agent_sessions').prepare('SELECT model, model_source FROM agent_sessions WHERE agent_session_id = ?').get('empty-agent-1');
      assert.equal(row.model, 'keep-me');
      assert.equal(row.model_source || '', '');
    }, { dbModule });
  });

  test('codex source rank — db:restore never overwrites state-db; state-db overwrites link; claude sources unaffected', async () => {
    await tempDb.withClonedDb(async () => {
      dbModule._resetAgentSessionColumnCache();
      dbModule.dbFor('ctm_sessions').prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'codex', 'owner')`).run('rank-ctm');
      dbModule.dbFor('agent_sessions').prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'codex')`).run('rank-agent', 'rank-ctm');
      const read = () => dbModule.dbFor('agent_sessions').prepare('SELECT model, model_source FROM agent_sessions WHERE agent_session_id = ?').get('rank-agent');
      const write = async (model, source) => dbModule.updateCodingSessionModel('rank-ctm', 'openai', model, 'rank-agent', { source, observedAtMs: 9 });
      assert.ok(Number(await write('gpt-link', 'codex:link')) > 0);
      assert.ok(Number(await write('gpt-state', 'codex:state-db')) > 0, 'state-db (2) overwrites link (1)');
      assert.deepEqual(read(), { model: 'gpt-state', model_source: 'codex:state-db' });
      await write('gpt-restore', 'db:restore');
      assert.deepEqual(read(), { model: 'gpt-state', model_source: 'codex:state-db' }, 'db:restore (0) never overwrites state-db');
      await write('gpt-link-2', 'codex:link');
      assert.equal(read().model, 'gpt-state', 'link (1) never overwrites state-db (2)');
      assert.ok(Number(await write('gpt-turn', 'codex:turn-context')) > 0, 'equal rank: last observed wins');
      assert.deepEqual(read(), { model: 'gpt-turn', model_source: 'codex:turn-context' });
      assert.ok(Number(await write('claude-opus-4-8', 'transcript:identity')) > 0, 'a claude source is not subject to the codex rank guard');
      assert.equal(read().model, 'claude-opus-4-8');
    }, { dbModule });
  });

});

// in its own describe: H-4 test hygiene requires a second initDb call (re-running the
// migration ladder against a schema-healed copy, simulating a real upgrade) to live in before(),
// never inside a test() body.
describe('a pre-migration fixture DB heals on boot', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const path = require('path');
  const dbModule = require('../db');
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-legacy-agent-sessions-'));
    tempDb.cloneDb(dir, { dbModule });
    // Simulate a DB that predates this migration: drop the four columns by rebuilding
    // agent_sessions without them, then re-run initDb() to heal it, like a real upgrade does.
    const core = dbModule.dbFor('agent_sessions');
    const legacyCols = core.prepare('PRAGMA table_info(agent_sessions)').all()
      .map((c) => c.name)
      .filter((name) => !['model_selected', 'model_source', 'model_observed_at', 'model_last_turn'].includes(name));
    core.exec(`CREATE TABLE agent_sessions_legacy AS SELECT ${legacyCols.join(', ')} FROM agent_sessions`);
    core.exec('DROP TABLE agent_sessions');
    core.exec('ALTER TABLE agent_sessions_legacy RENAME TO agent_sessions');
    dbModule.dbFor('ctm_sessions').prepare(`INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', 'owner')`)
      .run('legacy-ctm-1');
    core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'claude')`)
      .run('legacy-agent-1', 'legacy-ctm-1');
    dbModule.closeDb();
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    dbModule._resetAgentSessionColumnCache();
  });

  after(() => {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a healed DB reads back model_source=\'\' for a pre-migration row', () => {
    const row = dbModule.dbFor('agent_sessions').prepare(
      'SELECT model_source FROM agent_sessions WHERE agent_session_id = ?'
    ).get('legacy-agent-1');
    assert.equal(row.model_source, '', 'a pre-migration row reads back the column default, not an error');
  });
});

// a restored Claude session is
// seeded from its agent_sessions row BEFORE the first model-sync tick reaches its transcript, and
// a subsequent live observation (a higher-ranked source) replaces the db:restore seed. Unit-level
// the live dev proof (a real restart) is.
describe('seedClaudeModel (restore-seed ledger priming)', () => {
  test('a restored session is seeded with db:restore provenance before any sync tick', () => {
    const session = { id: 'c1', cmd: 'claude' };
    const sessions = new Map([['c1', session]]);
    const sync = lib.createCodingAgentModelSync({ sessions, dbModule: {}, broadcastSessionList: () => {} });

    sync.seedClaudeModel('c1', {
      model_id: 'claude-opus-4-8',
      model_selected: 'claude-opus-4-8',
      model_source: 'transcript:identity',
      model_observed_at: 555,
      model_last_turn: 'claude-opus-4-8',
    });

    assert.equal(session.model_selected, 'claude-opus-4-8');
    assert.equal(session.model_source, 'db:restore', 'seedFromDb always observes with db:restore provenance');
    assert.equal(session.model_id, 'claude-opus-4-8', 'the resolved model is applied so the payload is never blank');
  });

  test('a live observation after the restore seed replaces it (db:restore never outranks a live source)', () => {
    const session = { id: 'c1', cmd: 'claude' };
    const sessions = new Map([['c1', session]]);
    const sync = lib.createCodingAgentModelSync({ sessions, dbModule: {}, broadcastSessionList: () => {} });

    sync.seedClaudeModel('c1', { model_id: 'claude-opus-4-8', model_source: 'transcript:identity', model_observed_at: 100 });
    assert.equal(session.model_source, 'db:restore');

    sync.observeClaudeModel('c1', { kind: 'resolved', value: 'claude-sonnet-4-6', source: 'transcript:identity', observedAtMs: 200 });

    assert.equal(session.model_source, 'transcript:identity', 'a live observation outranks the db:restore seed');
    assert.equal(session.model_id, 'claude-sonnet-4-6');
  });

  // a PostModelSwitch whose requested_model changes (opus -> opusplan) while to_model
  // resolves to the SAME concrete id must still be written. Gating persistence on
  // resolvedChanged lost the alias / "Plan mode" tag on the next RESTART, and the following
  // sync tick saw no diff either, so it never issued an intent to repair it.
  test('a hook that changes only the selection is persisted, not just broadcast', () => {
    const session = { id: 'c1', cmd: 'claude' };
    const sessions = new Map([['c1', session]]);
    const modelWrites = [];
    const sync = lib.createCodingAgentModelSync({
      sessions,
      dbModule: { updateCodingSessionModel: (...args) => modelWrites.push(args) },
      broadcastSessionList: () => {},
    });

    sync.observeClaudeModel('c1', { kind: 'resolved', value: 'claude-opus-5', source: 'hook:PostModelSwitch', observedAtMs: 100 });
    sync.observeClaudeModel('c1', { kind: 'selected', value: 'opus', source: 'hook:PostModelSwitch', observedAtMs: 100 });
    const before = modelWrites.length;

    // Same to_model, new requested_model.
    sync.observeClaudeModel('c1', { kind: 'selected', value: 'opusplan', source: 'hook:PostModelSwitch', observedAtMs: 200 });

    assert.equal(session.model_selected, 'opusplan');
    assert.ok(modelWrites.length > before, 'the selection-only change reached the DB');
    const [, , writtenModelId, , provenance] = modelWrites[modelWrites.length - 1];
    assert.equal(writtenModelId, 'claude-opus-5', 'the unchanged resolved model is carried through');
    assert.equal(provenance.selected, 'opusplan');
  });
});

describe('auditRelink model columns', () => {
  const { auditRelink } = require('../lib/relink-audit');
  const T1 = '5e55590e-5e55-7788-8272-6b697484118a';
  const CLAUDE_AGENT = '11111111-2222-4333-8444-555555555555';

  function mkCtmDb(codexModelId) {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE startup_tasks (ctm_session_id TEXT, cmd TEXT, label TEXT, args TEXT, agent_session_id TEXT, cwd TEXT, created_at TEXT, model_id TEXT);
      CREATE TABLE ctm_sessions (id TEXT, provider TEXT, project_path TEXT);
      CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT, file_size INTEGER, model TEXT, model_source TEXT, model_observed_at INTEGER);
    `);
    db.prepare("INSERT INTO startup_tasks VALUES ('tab-codex', 'codex', 'c', '[]', ?, '/repo', '2026-10-07 00:00:00', ?)").run(T1, codexModelId);
    db.prepare("INSERT INTO startup_tasks VALUES ('tab-claude', 'claude', 'cl', '[]', ?, '/repo', '2026-10-07 00:00:01', 'claude-opus-5')").run(CLAUDE_AGENT);
    db.prepare("INSERT INTO ctm_sessions VALUES ('tab-codex', 'codex', '/repo'), ('tab-claude', 'claude', '/repo')").run();
    db.prepare("INSERT INTO agent_sessions VALUES (?, 'tab-codex', 'codex', 1, ?, 'codex:state-db', 1)").run(T1, codexModelId);
    db.prepare("INSERT INTO agent_sessions VALUES (?, 'tab-claude', 'claude', 1, 'claude-opus-5', 'hook', 1)").run(CLAUDE_AGENT);
    return db;
  }

  test('flags a Codex tab whose persisted model differs from the Codex state DB; clears once they agree; Claude tab never flags', () => {
    mkCodexHome([{ id: T1, model: 'gpt-6.1-sol' }]); // sets process.env.HOME
    const db = mkCtmDb('gpt-5.6-terra');
    try {
      let out = auditRelink({ db, projectsDir: os.tmpdir() });
      let codexTab = out.tabs.find(t => t.ctm_session_id === 'tab-codex');
      let claudeTab = out.tabs.find(t => t.ctm_session_id === 'tab-claude');
      assert.strictEqual(codexTab.ctm_model_id, 'gpt-5.6-terra');
      assert.strictEqual(codexTab.codex_state_model, 'gpt-6.1-sol');
      assert.strictEqual(codexTab.model_mismatch, true);
      assert.strictEqual(codexTab.agents[0].model, 'gpt-5.6-terra');
      assert.strictEqual(codexTab.agents[0].model_source, 'codex:state-db');
      assert.strictEqual(codexTab.agents[0].codex_state_model, 'gpt-6.1-sol');
      assert.strictEqual(codexTab.agents[0].model_mismatch, true);
      assert.strictEqual(claudeTab.ctm_model_id, 'claude-opus-5');
      assert.strictEqual(claudeTab.codex_state_model, '');
      assert.strictEqual(claudeTab.model_mismatch, false);
      assert.strictEqual(out.summary.model_mismatch, 1);

      db.prepare("UPDATE startup_tasks SET model_id = 'gpt-6.1-sol' WHERE ctm_session_id = 'tab-codex'").run();
      db.prepare("UPDATE agent_sessions SET model = 'gpt-6.1-sol' WHERE ctm_session_id = 'tab-codex'").run();
      out = auditRelink({ db, projectsDir: os.tmpdir() });
      codexTab = out.tabs.find(t => t.ctm_session_id === 'tab-codex');
      assert.strictEqual(codexTab.model_mismatch, false);
      assert.strictEqual(codexTab.agents[0].model_mismatch, false);
      assert.strictEqual(out.summary.model_mismatch, 0);
    } finally { db.close(); }
  });

  test('still audits when the model columns are missing', () => {
    mkCodexHome([{ id: T1, model: 'gpt-6.1-sol' }]);
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE startup_tasks (ctm_session_id TEXT, cmd TEXT, agent_session_id TEXT);
      CREATE TABLE ctm_sessions (id TEXT);
      INSERT INTO startup_tasks VALUES ('t', 'codex', '${T1}');`);
    try {
      const out = auditRelink({ db, projectsDir: os.tmpdir() });
      assert.strictEqual(out.tabs[0].model_mismatch, false);
      assert.strictEqual(out.summary.model_mismatch, 0);
    } finally { db.close(); }
  });
});

describe('durable coding-session model state', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const { createCodingSessionModelStore } = require('../lib/storage/coding-session-model-store');
  const { getDbOwnerOpDeclaration } = require('../lib/db-owner-op-registry');
  const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');

  const addOwner = (core, ctmId, agentId, provider = 'claude', model = '', selected = '', lastTurn = '') => {
    core.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ctmId, provider, ctmId);
    core.prepare(`INSERT INTO agent_sessions
      (agent_session_id, ctm_session_id, provider, model, model_selected, model_last_turn)
      VALUES (?, ?, ?, ?, ?, ?)`).run(agentId, ctmId, provider, model, selected, lastTurn);
  };
  const owner = (ctmSessionId, providerSessionId, agentType = 'claude', processGeneration = 0) => ({
    ctmSessionId, agentType, providerSessionId, processGeneration,
  });
  const observation = (o, kind, value, extra = {}) => ({
    ...o, kind, value, providerId: null, selectionKind: kind === 'selection' ? 'policy' : 'concrete',
    effort: null, source: kind === 'selection' ? 'hook:PostModelSwitch' : 'transcript:identity',
    sourceRevision: null, observedAtMs: 100, outcome: null, ...extra,
  });

  test('fresh schema has the strict v42 table and cascading session identity', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const schema = core.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_session_model_state'").get();
      assert.match(schema.sql, /STRICT/i);
      assert.deepEqual(core.prepare('PRAGMA table_info(coding_session_model_state)').all().map((row) => row.name), [
        'ctm_session_id', 'agent_type', 'provider_session_id', 'process_generation', 'revision',
        'selection_json', 'resolved_json', 'completed_turn_json',
      ]);
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion);
      for (const op of ['bindCodingSessionModelState', 'persistCodingSessionModelObservation']) {
        assert.deepEqual({ expectedMs: getDbOwnerOpDeclaration(op).expectedMs, resumable: getDbOwnerOpDeclaration(op).resumable }, {
          expectedMs: 500, resumable: false,
        });
      }
    }, { dbModule });
  });

  test('model owner mapping and persistence remain available after retained-history retirement', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      assert.equal(core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get(), undefined,
        'fixture is already on the post-retirement history schema');
      addOwner(core, 'model-after-history-retirement', 'model-after-history-agent');
      const o = owner('model-after-history-retirement', 'model-after-history-agent');
      const bound = dbModule.bindCodingSessionModelState(o);
      assert.equal(bound.changed, true);
      const saved = dbModule.persistCodingSessionModelObservation(bound.revision, observation(o, 'resolved', 'custom-wire-model', {
        providerId: 'native-provider', selectionKind: null, source: 'transcript:identity',
      }));
      assert.equal(saved.changed, true);
      assert.equal(dbModule.getCodingSessionModelState(o.ctmSessionId).resolved.providerId, 'native-provider');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?')
        .get(o.ctmSessionId, o.providerSessionId).model, 'custom-wire-model');
    }, { dbModule });
  });

  test('v42 backfill skips ambiguous mappings and excludes Gemini launch model stamps', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'ambiguous-model-ctm', 'ambiguous-model-a', 'claude', 'claude-opus-4-8');
      core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model)
        VALUES (?, ?, 'claude', 'claude-sonnet-4-6')`).run('ambiguous-model-b', 'ambiguous-model-ctm');
      addOwner(core, 'legacy-model-ctm', 'legacy-model-agent', 'claude', 'claude-opus-4-8[1m]', 'opusplan[1m]', 'claude-sonnet-4-7[1m]');
      core.prepare('UPDATE agent_sessions SET model_provider=? WHERE agent_session_id=?').run('anthropic', 'legacy-model-agent');
      addOwner(core, 'legacy-policy-ctm', 'legacy-policy-agent', 'claude', 'opusplan', 'opusplan[1m]', 'default');
      addOwner(core, 'legacy-default-ctm', 'legacy-default-agent', 'claude', 'default', 'default[1m]', 'default');
      addOwner(core, 'legacy-fable-ctm', 'legacy-fable-agent', 'claude', 'fable', 'fable');
      addOwner(core, 'legacy-synthetic-selection-ctm', 'legacy-synthetic-selection-agent', 'claude', 'claude-opus-4-8', '<synthetic>');
      const oversized = 'm'.repeat(257);
      addOwner(core, 'legacy-oversized-ctm', 'legacy-oversized-agent', 'claude', oversized, oversized, oversized);
      addOwner(core, 'x'.repeat(257), 'legacy-invalid-owner-agent', 'claude', 'claude-opus-4-8');
      addOwner(core, 'gemini-launch-ctm', 'gemini-launch-agent', 'gemini_cli', 'gemini-2.5-pro', 'gemini-2.5-pro');
      addOwner(core, 'opencode-custom-ctm', 'opencode-custom-agent', 'opencode', 'default', 'auto');
      core.prepare('UPDATE agent_sessions SET model_provider=? WHERE agent_session_id=?').run('moonshotai', 'opencode-custom-agent');
      core.prepare('UPDATE agent_sessions SET model_observed_at=555 WHERE agent_session_id=?').run('legacy-model-agent');
      core.exec('DROP TABLE coding_session_model_state');
      require('../lib/migrations/v42-coding-session-model-state').migrateToV42({ getDb: () => core, setSchemaVersion: () => {} });
      assert.equal(core.prepare('SELECT 1 FROM coding_session_model_state WHERE ctm_session_id = ?').get('ambiguous-model-ctm'), undefined);
      const legacy = JSON.parse(core.prepare('SELECT selection_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-model-ctm').selection_json);
      assert.deepEqual({ value: legacy.value, selectionKind: legacy.selectionKind, source: legacy.source, observedAtMs: legacy.observedAtMs }, {
        value: 'opusplan[1m]', selectionKind: 'policy', source: 'db:restore', observedAtMs: 0,
      });
      const legacyResolved = JSON.parse(core.prepare('SELECT resolved_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-model-ctm').resolved_json);
      const legacyTurn = JSON.parse(core.prepare('SELECT completed_turn_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-model-ctm').completed_turn_json);
      assert.equal(legacyResolved.value, 'claude-opus-4-8');
      assert.equal(legacyResolved.providerId, 'anthropic');
      assert.equal(legacyResolved.observedAtMs, 555);
      assert.equal(legacyTurn.value, 'claude-sonnet-4-7');
      assert.equal(legacyTurn.observedAtMs, 0);
      const policy = core.prepare('SELECT selection_json, resolved_json, completed_turn_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-policy-ctm');
      assert.equal(JSON.parse(policy.selection_json).value, 'opusplan[1m]');
      assert.equal(JSON.parse(policy.selection_json).selectionKind, 'policy');
      assert.equal(policy.resolved_json, null);
      assert.equal(policy.completed_turn_json, null);
      const defaultRow = core.prepare('SELECT selection_json, resolved_json, completed_turn_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-default-ctm');
      assert.equal(JSON.parse(defaultRow.selection_json).selectionKind, 'alias');
      assert.equal(JSON.parse(defaultRow.selection_json).value, 'default[1m]');
      assert.equal(defaultRow.resolved_json, null);
      assert.equal(defaultRow.completed_turn_json, null);
      const fable = core.prepare('SELECT selection_json, resolved_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-fable-ctm');
      assert.equal(JSON.parse(fable.selection_json).selectionKind, 'alias');
      assert.equal(fable.resolved_json, null);
      const synthetic = core.prepare('SELECT selection_json, resolved_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-synthetic-selection-ctm');
      assert.equal(synthetic.selection_json, null);
      assert.equal(JSON.parse(synthetic.resolved_json).value, 'claude-opus-4-8');
      assert.equal(core.prepare('SELECT 1 FROM coding_session_model_state WHERE ctm_session_id=?').get('x'.repeat(257)), undefined);
      const oversizedFacts = core.prepare('SELECT selection_json, resolved_json, completed_turn_json FROM coding_session_model_state WHERE ctm_session_id=?').get('legacy-oversized-ctm');
      assert.deepEqual(oversizedFacts, { selection_json: null, resolved_json: null, completed_turn_json: null });
      const custom = core.prepare('SELECT selection_json, resolved_json FROM coding_session_model_state WHERE ctm_session_id=?').get('opencode-custom-ctm');
      assert.equal(JSON.parse(custom.resolved_json).value, 'default');
      assert.equal(JSON.parse(custom.resolved_json).providerId, 'moonshotai');
      assert.equal(JSON.parse(custom.selection_json).value, 'auto');
      assert.equal(JSON.parse(custom.selection_json).selectionKind, 'concrete');
      const gemini = core.prepare('SELECT selection_json, resolved_json, completed_turn_json FROM coding_session_model_state WHERE ctm_session_id=?').get('gemini-launch-ctm');
      assert.deepEqual(gemini, { selection_json: null, resolved_json: null, completed_turn_json: null });
    }, { dbModule });
  });

  test('same-model policy-only selection persists and reloads without changing revision on duplicate', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-policy-ctm', 'model-policy-agent');
      const o = owner('model-policy-ctm', 'model-policy-agent');
      assert.equal(dbModule.bindCodingSessionModelState(o).changed, true);
      const resolved = dbModule.persistCodingSessionModelObservation(0, observation(o, 'resolved', 'claude-opus-4-8'));
      assert.equal(resolved.revision, 1);
      const selected = observation(o, 'selection', 'opusplan');
      const result = dbModule.persistCodingSessionModelObservation(1, selected);
      assert.equal(result.changed, true);
      assert.equal(result.revision, 2);
      assert.equal(dbModule.getCodingSessionModelState(o.ctmSessionId).selection.value, 'opusplan');
      assert.equal(core.prepare('SELECT model, model_selected FROM agent_sessions WHERE agent_session_id = ?').get(o.providerSessionId).model, 'claude-opus-4-8');
      const duplicate = dbModule.persistCodingSessionModelObservation(2, selected);
      assert.equal(duplicate.changed, false);
      assert.equal(duplicate.revision, 2);
    }, { dbModule });
  });

  test('policy-only selection without a resolved fact updates selection provenance and preserves startup model', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-policy-only-ctm', 'model-policy-only-agent');
      core.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, model_id)
        VALUES (?, 'session', 'claude', '[]', '', 'startup-model')`).run('model-policy-only-ctm');
      const o = owner('model-policy-only-ctm', 'model-policy-only-agent');
      dbModule.bindCodingSessionModelState(o);
      const result = dbModule.persistCodingSessionModelObservation(0, observation(o, 'selection', 'auto[1m]', { selectionKind: 'policy' }));
      assert.equal(result.changed, true);
      const row = core.prepare(`SELECT model, model_selected, model_source, model_observed_at
        FROM agent_sessions WHERE agent_session_id=?`).get(o.providerSessionId);
      assert.deepEqual(row, { model: '', model_selected: 'auto[1m]', model_source: 'hook:PostModelSwitch', model_observed_at: 100 });
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get(o.ctmSessionId).model_id, 'startup-model');
    }, { dbModule });
  });

  test('stale expected revision and a wrong provider session are rejected', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-cas-ctm', 'model-cas-agent');
      const o = owner('model-cas-ctm', 'model-cas-agent');
      dbModule.bindCodingSessionModelState(o);
      const obs = observation(o, 'resolved', 'claude-opus-4-8');
      assert.equal(dbModule.persistCodingSessionModelObservation(7, obs).reason, 'stale');
      assert.equal(dbModule.bindCodingSessionModelState(owner(o.ctmSessionId, 'wrong-agent')).reason, 'owner');
      assert.equal(dbModule.persistCodingSessionModelObservation(0, { ...obs, providerSessionId: 'wrong-agent' }).reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(o.ctmSessionId).revision, 0);
    }, { dbModule });
  });

  test('new process generation restores facts safely and a different mapped provider session resets and clears them', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-rebind-ctm', 'model-rebind-agent-a');
      core.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, model_id)
        VALUES (?, 'session', 'claude', '[]', '', '')`).run('model-rebind-ctm');
      const first = owner('model-rebind-ctm', 'model-rebind-agent-a');
      dbModule.bindCodingSessionModelState(first);
      dbModule.persistCodingSessionModelObservation(0, observation(first, 'resolved', 'claude-opus-4-8'));
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get('model-rebind-ctm').model_id, 'claude-opus-4-8');
      const restored = dbModule.bindCodingSessionModelState(owner(first.ctmSessionId, first.providerSessionId, 'claude', 1));
      assert.equal(restored.revision, 2);
      assert.equal(restored.state.resolved.source, 'db:restore');
      assert.equal(restored.state.resolved.observedAtMs, 100);
      // Thread B starts with stale compatibility fields from an earlier observation.
      core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model, model_provider,
        model_selected, model_source, model_observed_at, model_last_turn)
        VALUES (?, ?, 'claude', 'stale-b', 'stale-provider-b', 'stale-b', 'transcript:identity', 9, 'stale-b')`)
        .run('model-rebind-agent-b', 'model-rebind-ctm');
      assert.equal(dbModule.bindCodingSessionModelState(owner(first.ctmSessionId, 'model-rebind-agent-b', 'claude', 0)).reason, 'stale');
      // A LARGER-generation thread change is still a thread change: the new row + startup
      // headline are cleared, never left pointing at the old thread's model.
      const rebound = dbModule.bindCodingSessionModelState(owner(first.ctmSessionId, 'model-rebind-agent-b', 'claude', 2));
      assert.equal(rebound.changed, true);
      assert.equal(rebound.state.providerSessionId, 'model-rebind-agent-b');
      assert.equal(rebound.state.resolved, null);
      assert.equal(rebound.state.revision, 3);
      assert.deepEqual(core.prepare(`SELECT model, model_provider, model_selected, model_source, model_observed_at, model_last_turn
        FROM agent_sessions WHERE agent_session_id=?`).get('model-rebind-agent-b'),
        { model: '', model_provider: '', model_selected: '', model_source: '', model_observed_at: 0, model_last_turn: '' });
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get('model-rebind-ctm').model_id, '');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-rebind-agent-a').model, 'claude-opus-4-8',
        'the previous thread keeps its own history');
    }, { dbModule });
  });

  test('generation restore preserves fact times so the newest completed turn remains projected', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-restore-order-ctm', 'model-restore-order-agent');
      const o = owner('model-restore-order-ctm', 'model-restore-order-agent');
      dbModule.bindCodingSessionModelState(o);
      dbModule.persistCodingSessionModelObservation(0, observation(o, 'resolved', 'model-resolved-old', { observedAtMs: 10 }));
      const turn = observation(o, 'completed-turn', 'model-turn-new', {
        source: 'transcript:turn', observedAtMs: 20, outcome: 'completed', selectionKind: 'concrete',
      });
      dbModule.persistCodingSessionModelObservation(1, turn);
      const restored = dbModule.bindCodingSessionModelState(owner(o.ctmSessionId, o.providerSessionId, 'claude', 1));
      assert.equal(restored.state.resolved.observedAtMs, 10);
      assert.equal(restored.state.lastCompletedTurn.observedAtMs, 20);
      assert.equal(restored.state.lastCompletedTurn.source, 'db:restore');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get(o.providerSessionId).model, 'model-turn-new');
    }, { dbModule });
  });

  test('live lower-timestamp selection supersedes its restored selection fact', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-live-after-restore-ctm', 'model-live-after-restore-agent');
      const o = owner('model-live-after-restore-ctm', 'model-live-after-restore-agent');
      dbModule.bindCodingSessionModelState(o);
      dbModule.persistCodingSessionModelObservation(0, observation(o, 'selection', 'model-before-restart', {
        selectionKind: 'concrete', observedAtMs: 100,
      }));
      const restored = dbModule.bindCodingSessionModelState(owner(o.ctmSessionId, o.providerSessionId, 'claude', 1));
      assert.equal(restored.state.selection.source, 'db:restore');
      const live = observation(owner(o.ctmSessionId, o.providerSessionId, 'claude', 1), 'selection', 'model-after-restart', {
        selectionKind: 'concrete', observedAtMs: 1,
      });
      const applied = dbModule.persistCodingSessionModelObservation(restored.revision, live);
      assert.equal(applied.changed, true);
      assert.equal(applied.state.selection.value, 'model-after-restart');
      assert.equal(applied.state.selection.observedAtMs, 1);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get(o.providerSessionId).model, 'model-after-restart');
    }, { dbModule });
  });

  test('persist rejects a moved owner and bind rejects equal-generation owner changes and revision overflow', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-moved-ctm', 'model-moved-agent');
      core.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run('model-moved-destination', 'claude', 'destination');
      const o = owner('model-moved-ctm', 'model-moved-agent');
      dbModule.bindCodingSessionModelState(o);
      assert.equal(dbModule.bindCodingSessionModelState(owner(o.ctmSessionId, 'some-other-agent', 'claude', 0)).reason, 'owner');
      assert.equal(dbModule.bindCodingSessionModelState(owner('x'.repeat(257), 'too-long')).reason, 'owner');
      core.prepare('UPDATE coding_session_model_state SET revision=? WHERE ctm_session_id=?').run(Number.MAX_SAFE_INTEGER, o.ctmSessionId);
      assert.equal(dbModule.bindCodingSessionModelState(owner(o.ctmSessionId, o.providerSessionId, 'claude', 1)).reason, 'invalid');
      core.prepare('UPDATE coding_session_model_state SET revision=0 WHERE ctm_session_id=?').run(o.ctmSessionId);
      core.prepare('UPDATE agent_sessions SET ctm_session_id=? WHERE agent_session_id=?').run('model-moved-destination', o.providerSessionId);
      assert.equal(dbModule.persistCodingSessionModelObservation(0, observation(o, 'resolved', 'claude-opus-4-8')).reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(o.ctmSessionId).revision, 0);
    }, { dbModule });
  });

  test('same-generation provider replacement requires a fresh exact-owner CAS and never carries the old thread facts', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-root-rebind-ctm', 'model-root-agent-a');
      // Thread B already carries stale compatibility fields from an earlier observation.
      core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model, model_provider,
        model_selected, model_source, model_observed_at, model_last_turn)
        VALUES (?, ?, 'claude', 'stale-thread-b-model', 'stale-provider', 'stale-thread-b-model', 'transcript:identity', 7, 'stale-thread-b-model')`)
        .run('model-root-agent-b', 'model-root-rebind-ctm');
      core.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, model_id)
        VALUES (?, 'session', 'claude', '[]', '', 'model-a')`).run('model-root-rebind-ctm');
      const first = owner('model-root-rebind-ctm', 'model-root-agent-a', 'claude', 4);
      dbModule.bindCodingSessionModelState(first);
      dbModule.persistCodingSessionModelObservation(0, observation(first, 'resolved', 'model-a'));
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-root-agent-a').model, 'model-a');
      const next = owner(first.ctmSessionId, 'model-root-agent-b', 'claude', 4);
      // Unauthorized same-generation rebind: refused, and it writes NOTHING (state, the new
      // agent row and the startup headline all stay exactly as they were).
      const refused = dbModule.bindCodingSessionModelState(next);
      assert.equal(refused.reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(next.ctmSessionId).revision, refused.revision);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-root-agent-b').model, 'stale-thread-b-model');
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get(next.ctmSessionId).model_id, 'model-a');
      // Exact-owner CAS: the thread changes, so forbids carrying the old thread's facts
      // over, and the NEW owner's compatibility fields + startup headline are cleared with it.
      const rebound = dbModule.bindCodingSessionModelState(next, { previousOwner: first, expectedRevision: refused.revision });
      assert.equal(rebound.changed, true);
      assert.equal(rebound.state.processGeneration, 4);
      assert.equal(rebound.state.providerSessionId, 'model-root-agent-b');
      assert.equal(rebound.state.revision, 2);
      assert.deepEqual([rebound.state.selection, rebound.state.resolved, rebound.state.lastCompletedTurn], [null, null, null],
        'a thread change never copies the previous thread facts as db:restore');
      assert.deepEqual(core.prepare(`SELECT model, model_provider, model_selected, model_source, model_observed_at, model_last_turn
        FROM agent_sessions WHERE agent_session_id=?`).get('model-root-agent-b'),
        { model: '', model_provider: '', model_selected: '', model_source: '', model_observed_at: 0, model_last_turn: '' });
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get(next.ctmSessionId).model_id, '');
      // ...while the OLD linked agent row keeps its own history.
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-root-agent-a').model, 'model-a');
      // The new exact owner's own observation now projects onto the new row + startup headline.
      const observed = dbModule.persistCodingSessionModelObservation(rebound.revision, observation(next, 'resolved', 'model-b'));
      assert.equal(observed.changed, true);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-root-agent-b').model, 'model-b');
      assert.equal(core.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get(next.ctmSessionId).model_id, 'model-b');
      // The retired thread can no longer observe, and it did not touch its own row.
      assert.equal(dbModule.persistCodingSessionModelObservation(observed.revision, observation(first, 'resolved', 'model-a-late')).reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(next.ctmSessionId).revision, observed.revision);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-root-agent-a').model, 'model-a');
      assert.equal(dbModule.bindCodingSessionModelState(first, { previousOwner: first, expectedRevision: 1 }).reason, 'owner', 'the old owner cannot replay against the new binding');
      assert.equal(dbModule.bindCodingSessionModelState(next, { previousOwner: first, expectedRevision: 1 }).reason, 'owner', 'a stale revision cannot replay');
      assert.equal(dbModule.bindCodingSessionModelState(owner(first.ctmSessionId, first.providerSessionId, 'claude', 3)).reason, 'stale');
    }, { dbModule });
  });

  test('compatibility projection accepts null selectionKind and preserves native provider identifiers', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-provider-a', 'model-provider-agent-a', 'opencode');
      addOwner(core, 'model-provider-b', 'model-provider-agent-b', 'opencode');
      core.prepare('UPDATE agent_sessions SET model_provider=? WHERE agent_session_id=?').run('existing-provider', 'model-provider-agent-a');
      core.prepare('UPDATE agent_sessions SET model_provider=? WHERE agent_session_id=?').run('fallback-provider', 'model-provider-agent-b');
      core.prepare('UPDATE agent_sessions SET model=? WHERE agent_session_id=?').run('custom-model', 'model-provider-agent-b');
      const first = owner('model-provider-a', 'model-provider-agent-a', 'opencode');
      const second = owner('model-provider-b', 'model-provider-agent-b', 'opencode');
      dbModule.bindCodingSessionModelState(first);
      dbModule.bindCodingSessionModelState(second);
      const custom = observation(first, 'resolved', 'kimi-k2', {
        selectionKind: null, providerId: 'moonshotai', source: 'opencode:plugin-model',
      });
      assert.equal(dbModule.persistCodingSessionModelObservation(0, custom).changed, true);
      const fallback = observation(second, 'resolved', 'custom-model', {
        selectionKind: null, providerId: null, source: 'opencode:plugin-model',
      });
      assert.equal(dbModule.persistCodingSessionModelObservation(0, fallback).changed, true);
      assert.equal(core.prepare('SELECT model_provider FROM agent_sessions WHERE agent_session_id=?').get(first.providerSessionId).model_provider, 'moonshotai');
      assert.equal(core.prepare('SELECT model_provider FROM agent_sessions WHERE agent_session_id=?').get(second.providerSessionId).model_provider, 'fallback-provider');
    }, { dbModule });
  });

  test('compatibility projection chooses the newest concrete fact and clears provider from an older model', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-projection-order-ctm', 'model-projection-order-agent', 'claude', 'old-startup-model');
      core.prepare('UPDATE agent_sessions SET model_provider=? WHERE agent_session_id=?').run('old-provider', 'model-projection-order-agent');
      const o = owner('model-projection-order-ctm', 'model-projection-order-agent');
      dbModule.bindCodingSessionModelState(o);
      const resolved = observation(o, 'resolved', 'model-a', { providerId: 'provider-a', observedAtMs: 10 });
      const first = dbModule.persistCodingSessionModelObservation(0, resolved);
      const turn = observation(o, 'completed-turn', 'model-b', {
        providerId: null, selectionKind: 'concrete', source: 'transcript:turn', observedAtMs: 20, outcome: 'completed',
      });
      const latest = dbModule.persistCodingSessionModelObservation(first.revision, turn);
      assert.equal(latest.changed, true);
      const row = core.prepare('SELECT model, model_provider FROM agent_sessions WHERE agent_session_id=?').get(o.providerSessionId);
      assert.deepEqual(row, { model: 'model-b', model_provider: '' });
    }, { dbModule });
  });

  test('compatibility projection writes only the exact mapped agent row', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-isolation-a', 'model-isolation-agent-a');
      addOwner(core, 'model-isolation-b', 'model-isolation-agent-b', 'claude', 'keep-model');
      const o = owner('model-isolation-a', 'model-isolation-agent-a');
      dbModule.bindCodingSessionModelState(o);
      dbModule.persistCodingSessionModelObservation(0, observation(o, 'resolved', 'claude-opus-4-8'));
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-isolation-agent-a').model, 'claude-opus-4-8');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get('model-isolation-agent-b').model, 'keep-model');
    }, { dbModule });
  });

  test('projector failure rolls back both state and compatibility writes', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-rollback-ctm', 'model-rollback-agent');
      const o = owner('model-rollback-ctm', 'model-rollback-agent');
      dbModule.bindCodingSessionModelState(o);
      const store = createCodingSessionModelStore({
        getCoreDb: () => core,
        tableExists: (handle, name) => !!handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
        projectCompatibility: (handle, state) => {
          handle.prepare('UPDATE agent_sessions SET model=? WHERE ctm_session_id=? AND agent_session_id=?')
            .run(state.resolved.value, state.ctmSessionId, state.providerSessionId);
          throw new Error('injected projector failure');
        },
      });
      assert.throws(() => store.persist(0, observation(o, 'resolved', 'claude-opus-4-8')), /injected projector failure/);
      assert.equal(store.get(o.ctmSessionId).revision, 0);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get(o.providerSessionId).model, '');
    }, { dbModule });
  });

  test('malformed durable JSON or facts fail closed and hydration never broadcasts them', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-corrupt-ctm', 'model-corrupt-agent');
      const o = owner('model-corrupt-ctm', 'model-corrupt-agent');
      dbModule.bindCodingSessionModelState(o);
      dbModule.persistCodingSessionModelObservation(0, observation(o, 'resolved', 'claude-opus-4-8'));
      core.prepare('UPDATE coding_session_model_state SET resolved_json=? WHERE ctm_session_id=?').run('{', o.ctmSessionId);
      assert.throws(() => dbModule.getCodingSessionModelState(o.ctmSessionId), (error) => error.code === 'INVALID_MODEL_STATE');
      core.prepare('UPDATE coding_session_model_state SET resolved_json=? WHERE ctm_session_id=?').run(JSON.stringify({ value: '<synthetic>' }), o.ctmSessionId);
      assert.throws(() => dbModule.getCodingSessionModelState(o.ctmSessionId), (error) => error.code === 'INVALID_MODEL_STATE');
      const session = { id: o.ctmSessionId, cmd: 'claude', _claudeSessionId: o.providerSessionId, _modelProcessGeneration: o.processGeneration };
      let broadcasts = 0; const diagnostics = [];
      const runtime = require('../lib/coding-session-model-runtime').createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => op === 'bindCodingSessionModelState'
          ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
          : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation),
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: (entry) => diagnostics.push(entry),
      });
      const result = await runtime.hydrate(session);
      assert.equal(result.deferred, true);
      /*
       * (5): the corrupt durable row is a bounded STORE failure for the CURRENT owner, so the
       * legitimate claim is "no malformed/unauthorized model state is displayed", not "nothing was
       * announced" -- the failure health is published once, semantically, and the diagnostic is bounded.
       */
      assert.equal(session.model_state, undefined, 'no malformed model state is ever displayed');
      assert.equal(broadcasts, 1, 'the bounded current-owner store failure is announced exactly once');
      const health = runtime.publicFields(session).model_observation_health;
      assert.equal(health.status, 'unavailable');
      assert.equal(health.reason, 'model_store_unavailable');
      assert.equal(health.lastSuccessRevision, null, 'a corrupt row never manufactures a receipt');
      assert.equal(diagnostics.length, 1);
      await runtime.hydrate(session);
      assert.equal(broadcasts, 1, 'and a repeated identical failure is semantically silent');
    }, { dbModule });
  });

  test('deleting the CTM session cascades to model state', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-cascade-ctm', 'model-cascade-agent');
      dbModule.bindCodingSessionModelState(owner('model-cascade-ctm', 'model-cascade-agent'));
      core.prepare('DELETE FROM ctm_sessions WHERE id=?').run('model-cascade-ctm');
      assert.equal(dbModule.getCodingSessionModelState('model-cascade-ctm'), null);
    }, { dbModule });
  });

  test('custom model-state operations commit and reload through real DB-owner IPC', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('agent_sessions');
      addOwner(core, 'model-ipc-ctm', 'model-ipc-agent');
      const o = owner('model-ipc-ctm', 'model-ipc-agent');
      let worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
      try {
        const bound = await worker.request('bindCodingSessionModelState', { owner: o });
        assert.equal(bound.changed, true);
        assert.equal(bound.revision, 0);
        const saved = await worker.request('persistCodingSessionModelObservation', {
          expectedRevision: bound.revision, observation: observation(o, 'selection', 'opusplan'),
        });
        assert.equal(saved.changed, true);
        assert.equal(saved.revision, 1);
        assert.equal(saved.state.selection.value, 'opusplan');
        await worker.close(); worker = null;
        worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
        const reloaded = await worker.request('bindCodingSessionModelState', { owner: o });
        assert.equal(reloaded.changed, false);
        assert.equal(reloaded.revision, 1);
        assert.equal(reloaded.state.selection.value, 'opusplan');
      } finally { if (worker) await worker.close(); }
    }, { dbModule });
  });
});

// Durable launch generations + the exact-CAS adoption primitive.
// The reported live defect: a surviving Codex process carrying
// a stale CTM_MODEL_PROCESS_GENERATION was rejected against a stored generation written at
// timestamp scale, while the coordinator counter still mixed in wall-clock values, so the
// live owner's observation was dropped and the UI kept showing the wrong model.
describe('durable coding-session launch generations', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const {
    createCodingSessionGenerationStore, LAUNCH_GENERATION_TABLE,
  } = require('../lib/storage/coding-session-generation-store');
  const { createCodingSessionModelStore } = require('../lib/storage/coding-session-model-store');
  // v52 (renumbered from this branch's original v51): launch generations. v51 is now main's native
  // lead transport migration, and v52 installs/validates it before stamping — see the compatibility
  // bridge in the v52 module.
  const { migrateToV52, ensureCodingSessionLaunchGenerationSchema } = require('../lib/migrations/v52-coding-session-launch-generations');
  const {
    migrateToV51: migrateToV51NativeTransport, ensureNativeLeadTransportSchema,
  } = require('../lib/migrations/v51-native-lead-transport');
  const { migrateToV46 } = require('../lib/migrations/v46-session-lead-token');
  const { migrateToV49 } = require('../lib/migrations/v49-coding-model-transitions');
  const { getDbOwnerOpDeclaration } = require('../lib/db-owner-op-registry');
  const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
  // v53: the approved
  // session-model-intent table. The DTO itself is proved in session-surface-preference.test.js; this
  // describe owns the LADDER side — registration, replay/no-backfill, and cold17 retention.
  const {
    migrateToV53, ensureSessionModelIntentSchema, INTENT_TABLE: SESSION_MODEL_INTENT_TABLE,
  } = require('../lib/migrations/v53-session-model-intent');

  const OLD_TIMESTAMP_GENERATION = 1735689600000;
  const SURVIVING_HOST_GENERATION = 7;

  const coreDb = () => dbModule.dbFor(LAUNCH_GENERATION_TABLE);
  // `settings` is the ONE table that PHYSICALLY NEVER EXTRACTS (db-domains.js's
  // BASE_RESIDENT_TABLES), so dbFor('settings') resolves to the BASE handle while `d`
  // (dbFor('coding_session_launch_generations')) is the flipped core.db sibling — which has no
  // settings table at all. The marker must therefore be written through dbModule.getDb(), exactly
  // as migration-ladder-halt.test.js's fixtures do.
  const setSchemaMarker = (version) => dbModule.getDb()
    .prepare("UPDATE settings SET value = ? WHERE key = 'schema_version'").run(String(version));
  const tokenColumn = (d, name) => d.prepare('PRAGMA table_info(session_lead_token)').all().find((row) => row.name === name);
  // The declared shape of main's v51 native transport triple, read back from the live table.
  const nativeTriple = (d) => ['native_transport', 'native_cert_fingerprint', 'native_settings_ref'].map((name) => {
    const column = tokenColumn(d, name);
    return [name, column ? String(column.type).toUpperCase() : null, column ? column.notnull : null, column ? column.dflt_value : null];
  });
  const EXPECTED_NATIVE_TRIPLE = [
    ['native_transport', 'TEXT', 1, "'legacy-bearer'"],
    ['native_cert_fingerprint', 'TEXT', 0, null],
    ['native_settings_ref', 'TEXT', 0, null],
  ];
  const launchRow = (id, d = coreDb()) => d.prepare(`SELECT generation, retired_through_generation, last_reserved_generation
    FROM ${LAUNCH_GENERATION_TABLE} WHERE ctm_session_id = ?`).get(id) || null;
  const tableExists = (d, name) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
  const makeStore = (d) => createCodingSessionGenerationStore({ getCoreDb: () => d, tableExists });
  const addSession = (d, ctmId, agentId, provider = 'claude') => {
    d.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ctmId, provider, ctmId);
    d.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)').run(agentId, ctmId, provider);
  };
  const ownerOf = (ctmSessionId, providerSessionId, agentType = 'claude', processGeneration = 0) => ({
    ctmSessionId, agentType, providerSessionId, processGeneration,
  });
  const seedModelState = (d, ctmId, agentId, generation) => d.prepare(`INSERT INTO coding_session_model_state
    (ctm_session_id, agent_type, provider_session_id, process_generation, revision) VALUES (?, 'claude', ?, ?, 0)`)
    .run(ctmId, agentId, generation);
  const observation = (o, kind, value, extra = {}) => ({
    ...o, kind, value, providerId: null, selectionKind: kind === 'selection' ? 'policy' : 'concrete',
    effort: null, source: kind === 'selection' ? 'hook:PostModelSwitch' : 'transcript:identity',
    sourceRevision: null, observedAtMs: 100, outcome: null, ...extra,
  });

  test('v52 adds the STRICT launch-generation table, replays idempotently, and registers both owner ops', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const schema = d.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(LAUNCH_GENERATION_TABLE);
      assert.match(schema.sql, /STRICT/i);
      const info = d.prepare(`PRAGMA table_info(${LAUNCH_GENERATION_TABLE})`).all();
      assert.deepEqual(info.map((row) => row.name), [
        'ctm_session_id', 'generation', 'retired_through_generation', 'last_reserved_generation',
      ]);
      assert.deepEqual(info.map((row) => row.type), ['TEXT', 'INTEGER', 'INTEGER', 'INTEGER']);
      assert.deepEqual(info.map((row) => row.pk), [1, 0, 0, 0], 'ctm_session_id is the primary key');
      // The three value columns are explicitly NOT NULL with a 0 default. The PK column's
      // notnull flag is the DECLARATION (STRICT makes the key implicitly NOT NULL), so it is
      // deliberately not asserted here.
      assert.deepEqual(info.slice(1).map((row) => [row.notnull, row.dflt_value]), [[1, null], [1, '0'], [1, '0']]);
      assert.equal(d.prepare(`PRAGMA foreign_key_list(${LAUNCH_GENERATION_TABLE})`).all().length, 0,
        'no foreign key: an id is reserved before its ctm_sessions row exists');
      // The reconciled ladder is main's numbering, one migration per version and no duplicate
      // keys: v50 native launch effort, v51 native lead transport (main), v52 launch generations,
      // v53 approved session-model intent.
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(50), 'main v50 is registered in the ladder');
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(51), 'main v51 native transport is registered in the ladder');
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(52), 'v52 launch generations is registered in the ladder');
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(53), 'v53 approved session-model intent is registered in the ladder');
      assert.ok(dbModule._getMigrationLadderInfo().targetVersion >= 53, 'the ladder target is at least v53');
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion);
      // A replay against the exact current schema is idempotent (no throw, no schema change).
      migrateToV52({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      migrateToV52({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      for (const op of ['reserveCodingSessionGeneration', 'adoptCodingSessionModelOwner']) {
        assert.deepEqual({ expectedMs: getDbOwnerOpDeclaration(op).expectedMs, resumable: getDbOwnerOpDeclaration(op).resumable }, {
          expectedMs: 500, resumable: false,
        });
      }
    }, { dbModule });
  });

  test('v52 rejects a pre-existing table that is not the exact v52 schema', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const run = () => migrateToV52({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      const columns = [
        'ctm_session_id TEXT PRIMARY KEY',
        'generation INTEGER NOT NULL CHECK(generation >= 0)',
        'retired_through_generation INTEGER NOT NULL DEFAULT 0 CHECK(retired_through_generation >= 0)',
        'last_reserved_generation INTEGER NOT NULL DEFAULT 0 CHECK(last_reserved_generation >= 0)',
      ];
      const lookalike = (parts, { strict = true } = {}) =>
        `CREATE TABLE ${LAUNCH_GENERATION_TABLE} (${parts.join(', ')})${strict ? ' STRICT' : ''}`;
      const variants = [
        ['partial table (two columns)', `CREATE TABLE ${LAUNCH_GENERATION_TABLE} (ctm_session_id TEXT PRIMARY KEY, generation INTEGER)`],
        ['wrong value type', lookalike([columns[0], columns[1].replace('INTEGER', 'TEXT'), columns[2], columns[3]])],
        ['no primary key', lookalike(['ctm_session_id TEXT NOT NULL', columns[1], columns[2], columns[3]])],
        ['nullable value column', lookalike([columns[0], columns[1].replace(' NOT NULL', ''), columns[2], columns[3]])],
        ['missing 0 default', lookalike([columns[0], columns[1], columns[2].replace(' DEFAULT 0', ''), columns[3]])],
        ['missing non-negative CHECK', lookalike([columns[0], columns[1].replace(' CHECK(generation >= 0)', ''), columns[2], columns[3]])],
        ['declared foreign key', lookalike([columns[0].replace(' PRIMARY KEY', ' PRIMARY KEY REFERENCES ctm_sessions(id)'), columns[1], columns[2], columns[3]])],
        ['not STRICT', lookalike([columns[0], columns[1], columns[2], columns[3]], { strict: false })],
        ['wrong column order', lookalike([columns[1], columns[0], columns[2], columns[3]])],
      ];
      for (const [label, statement] of variants) {
        d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
        d.exec(statement);
        assert.throws(run, /not the exact v52 schema/, `the v52 replay must reject a lookalike table: ${label}`);
      }
      // ...and the real schema is still accepted afterwards (the replay stays idempotent).
      d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
      run();
      assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(LAUNCH_GENERATION_TABLE));
      assert.equal(d.prepare(`PRAGMA foreign_key_list(${LAUNCH_GENERATION_TABLE})`).all().length, 0);
    }, { dbModule });
  });

  // v53: the approved session-model-intent table. The DTO/approval semantics are proved in
  // session-surface-preference.test.js; what belongs HERE is the LADDER side — registration, exact
  // schema, idempotent replay with no backfill, and the comment-only-lookalike refusal.
  test('v53 adds the STRICT approved-intent table, replays idempotently, refuses comment-only checks, and never backfills approval from legacy evidence', async () => {
    await tempDb.withClonedDb(async () => {
      const d = dbModule.dbFor(SESSION_MODEL_INTENT_TABLE);
      const declared = d.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(SESSION_MODEL_INTENT_TABLE);
      assert.ok(declared, 'the v53 ladder step/boot lane created the approved-intent table');
      assert.match(declared.sql, /STRICT/i);
      assert.deepEqual(
        d.prepare(`PRAGMA table_info(${SESSION_MODEL_INTENT_TABLE})`).all()
          .map((row) => ({ name: row.name, type: row.type, notnull: row.notnull, dflt_value: row.dflt_value, pk: row.pk })),
        [
          // In a STRICT table a non-INTEGER PRIMARY KEY column is implicitly NOT NULL.
          { name: 'ctm_session_id', type: 'TEXT', notnull: 1, dflt_value: null, pk: 1 },
          { name: 'revision', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 0 },
          { name: 'intent_json', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
        ],
      );
      assert.deepEqual(
        d.prepare(`PRAGMA foreign_key_list(${SESSION_MODEL_INTENT_TABLE})`).all()
          .map((row) => ({ table: row.table, from: row.from, to: row.to, on_delete: row.on_delete })),
        [{ table: 'ctm_sessions', from: 'ctm_session_id', to: 'id', on_delete: 'CASCADE' }],
      );
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(53), 'v53 is registered in the ladder');
      assert.ok(dbModule._getMigrationLadderInfo().targetVersion >= 53, 'the ladder target is at least v53');

      // Legacy route/effort/model-state evidence is NOT approval: nothing is seeded or inferred.
      const legacyId = 'v53-ladder-legacy-evidence';
      addSession(d, legacyId, 'v53-ladder-legacy-agent');
      d.prepare(`INSERT INTO session_lead_effort (ctm_session_id, agent, effort, updated_at) VALUES (?, 'claude', 'high', 'now')`).run(legacyId);
      seedModelState(d, legacyId, 'v53-ladder-legacy-agent', 3);
      let stamped = null;
      migrateToV53({ getDb: () => d, setSchemaVersion: (version) => { stamped = version; }, log: { log() {} } });
      assert.equal(stamped, 53, 'the migration stamps exactly 53, only after the schema and rows validated');
      assert.equal(d.prepare(`SELECT COUNT(*) AS n FROM ${SESSION_MODEL_INTENT_TABLE}`).get().n, 0,
        'a legacy effort/route/model-state row is never converted into approved intent');
      // A replay over the exact schema is a stamp-preserving no-op (never a repair, never a re-seed).
      migrateToV53({ getDb: () => d, setSchemaVersion: (version) => { stamped = version; }, log: { log() {} } });
      assert.equal(stamped, 53);

      // A lookalike whose required CHECK clauses appear ONLY inside comments is refused: the column
      // list, types, nullability, PK and cascading FK below are byte-for-byte the real ones.
      for (const [label, statement] of [
        ['a revision floor that is only a block comment', `CREATE TABLE ${SESSION_MODEL_INTENT_TABLE} (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL /* CHECK(revision>=1) */, intent_json TEXT NOT NULL CHECK(json_valid(intent_json))) STRICT`],
        ['a json_valid check that is only a line comment', `CREATE TABLE ${SESSION_MODEL_INTENT_TABLE} (ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK(revision>=1), intent_json TEXT NOT NULL -- CHECK(json_valid(intent_json))\n) STRICT`],
      ]) {
        d.exec(`DROP TABLE IF EXISTS ${SESSION_MODEL_INTENT_TABLE}`);
        d.exec(statement);
        assert.throws(
          () => ensureSessionModelIntentSchema({ getDb: () => d }),
          /not the exact v53 schema/,
          `the v53 schema check must refuse ${label}`,
        );
      }
      // ...and the real schema is recreated and accepted afterwards.
      d.exec(`DROP TABLE IF EXISTS ${SESSION_MODEL_INTENT_TABLE}`);
      ensureSessionModelIntentSchema({ getDb: () => d });
      assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(SESSION_MODEL_INTENT_TABLE));
      assert.equal(d.prepare(`PRAGMA foreign_key_list(${SESSION_MODEL_INTENT_TABLE})`).all().length, 1);
    }, { dbModule });
  });

  // v53 cold split-off: CTM_DB_DOMAIN_SPLIT=0 never stamps 18, so the post-v18 ladder (v53 included)
  // cannot run — yet an empty read must succeed, and a valid retained row must survive both the
  // schema-only boot ensure and the real ladder walk once the split is flipped on.
  test('a cold CTM_DB_DOMAIN_SPLIT=0 boot at 17 keeps only the intent schema, and the split-on walk to the ladder target retains a valid historical intent row', async () => {
    const savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
    const savedTemplateRoot = process.env.CTM_TEST_TEMPLATE_ROOT;
    const savedDataDir = process.env.CTM_DATA_DIR;
    const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v53-flagoff-template-'));
    const retentionId = 'v53-cold-retention-session';
    // An EXPLICITLY VALID historical document: retention, never evidence of a new approval.
    const retentionJson = JSON.stringify({
      revision: 1, selection: 'opus', selectionKind: 'alias', routeId: null, effort: null, authority: 'ctm-action',
      evidenceId: `transition:v53-cold-retention:${'a'.repeat(64)}`,
      userActionId: '5e558b50-5e55-4823-8a34-e6a9cd040258', changedAtMs: 1760000000000,
    });
    try {
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      process.env.CTM_TEST_TEMPLATE_ROOT = templateRoot;
      await tempDb.withClonedDb(async () => {
        const base = dbModule.getDb();
        assert.equal(dbModule.getSchemaVersion(), 17, 'CTM_DB_DOMAIN_SPLIT=0 never stamps 18, so no post-v18 step ran');
        assert.equal(dbModule.dbFor(SESSION_MODEL_INTENT_TABLE), base, 'flag off: the intent table routes at the base handle');
        assert.ok(base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(SESSION_MODEL_INTENT_TABLE),
          'the boot ensure creates the intent table even though the v53 ladder step cannot run');
        assert.equal(base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coding_model_transitions'").get(), undefined,
          'a cold17 boot must not fabricate the v49 journal as a side effect of the intent ensure');
        assert.deepEqual(dbModule.getSessionModelIntent(retentionId), { revision: 0, intent: null },
          'a cold boot reports successful absence, not unavailability');
        // The row needs its REAL cascading parent, so the parent is created first.
        base.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(retentionId, 'claude', 'v53 retention');
        base.prepare(`INSERT INTO ${SESSION_MODEL_INTENT_TABLE} (ctm_session_id, revision, intent_json) VALUES (?,?,?)`)
          .run(retentionId, 1, retentionJson);
        assert.deepEqual(dbModule.getSessionModelIntent(retentionId), { revision: 1, intent: JSON.parse(retentionJson) },
          'the retained historical row reads back verbatim at schema 17');

        // Flipping the split ON runs the REAL ladder; the intent row must survive it untouched.
        process.env.CTM_DB_DOMAIN_SPLIT = '1';
        const ladder = dbModule._getMigrationLadderInfo();
        assert.ok(ladder.ladderVersions.includes(53), 'v53 approved session-model intent is registered in the ladder');
        assert.ok(ladder.targetVersion >= 53, 'the ladder target is at least v53');
        dbModule.migrateSchemaIfNeeded();
        assert.equal(dbModule.getSchemaVersion(), ladder.targetVersion, 'the post-18 walk now reaches the ladder target');
        assert.deepEqual(
          dbModule.dbFor(SESSION_MODEL_INTENT_TABLE)
            .prepare(`SELECT ctm_session_id, revision, intent_json FROM ${SESSION_MODEL_INTENT_TABLE}`).all(),
          [{ ctm_session_id: retentionId, revision: 1, intent_json: retentionJson }],
          'the real ladder neither rewrites nor discards the retained approved-intent row',
        );
        assert.deepEqual(dbModule.getSessionModelIntent(retentionId), { revision: 1, intent: JSON.parse(retentionJson) });
      }, { dbModule });
    } finally {
      if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
      if (savedTemplateRoot === undefined) delete process.env.CTM_TEST_TEMPLATE_ROOT; else process.env.CTM_TEST_TEMPLATE_ROOT = savedTemplateRoot;
      if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
      fs.rmSync(templateRoot, { recursive: true, force: true });
    }
  });

  // The v51 extraction behind the bridge has to keep BOTH halves honest — the schema-only ensure
  // (which v52 calls) must install/validate the triple and stamp NOTHING, and main's own v51
  // migration must still stamp exactly 51. Main's own focused v51 suite stays at 51; this is the
  // ladder-side guard that the two exported halves did not get swapped.
  test('v51 native transport: the schema-only ensure stamps nothing and migrateToV51 still stamps 51', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      d.exec('DROP TABLE IF EXISTS session_lead_token');
      migrateToV46({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      migrateToV49({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      assert.equal(tokenColumn(d, 'native_transport'), undefined, 'the recreated table starts with no native columns');
      const markerBefore = dbModule.getSchemaVersion();

      const returned = ensureNativeLeadTransportSchema({ getDb: () => d });
      assert.equal(returned, d, 'the ensure returns the handle it validated, so a caller can continue on it');
      assert.deepEqual(nativeTriple(d), EXPECTED_NATIVE_TRIPLE, 'the ensure installs the exact v51 triple');
      assert.equal(dbModule.getSchemaVersion(), markerBefore, 'the schema-only ensure stamps no version at all');

      let stamped = null;
      migrateToV51NativeTransport({ getDb: () => d, setSchemaVersion: (version) => { stamped = version; }, log: { log() {} } });
      assert.equal(stamped, 51, "main's v51 migration still stamps exactly 51");
      assert.equal(dbModule.getSchemaVersion(), markerBefore, 'a direct call writes no marker of its own');
      assert.deepEqual(nativeTriple(d), EXPECTED_NATIVE_TRIPLE, 'and the replay changed nothing');
    }, { dbModule });
  });

  // The merge contract: main shipped v50 (native subagent launch effort) and v51 (native lead
  // transport) while this branch shipped the launch-generation migration at the collision slot.
  // They are ONE ladder in main's numbering — 50 effort, 51 transport, 52 generations, 53 intent —
  // so a database that predates all of them walks 49 -> 50 -> 51 -> 52 -> 53 in a single
  // migrateSchemaIfNeeded() and ends at 53. This drives the REAL ladder (not the migration module
  // directly), because the defect being guarded is a slot collision the direct-call tests
  // structurally cannot see.
  test('the combined v50+v51+v52+v53 ladder upgrades a pre-49 database: main\'s column stays unknown for old rows, the native transport columns land, the v52 floor is seeded without authorizing a reservation, and v53 keeps the intent schema', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'combined-ladder-ctm';
      const agent = 'combined-ladder-agent';
      addSession(d, ctmId, agent);
      const launchTable = 'session_subagent_pick_launch';
      const effortColumn = () => d.prepare(`PRAGMA table_info(${launchTable})`).all().find((row) => row.name === 'effort');
      const nativeColumn = (name) => tokenColumn(d, name);

      // Rewind the CLONE (never the shared template) to the pre-49 shape: v50's effort column
      // gone, v51's native transport columns gone, v52's generation table gone, marker at 49.
      d.exec(`ALTER TABLE ${launchTable} DROP COLUMN effort`);
      // The native transport columns are REMOVED FOR REAL, not faked by leaving them in place:
      // session_lead_token is dropped and rebuilt by its own v46 migration, which is the exact
      // pre-v51 table this ladder step validates against. (A column-by-column DROP cannot express
      // this fixture: the fingerprint/settings-reference CHECKs name native_transport.)
      d.exec('DROP TABLE IF EXISTS session_lead_token');
      migrateToV46({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      // v47/v48/v49 own the rest of that table's pre-v51 shape; running v49's own (replay-safe)
      // step on the recreated table reproduces the exact v49 declaration a pre-50 database has —
      // native columns absent, every other lead-token column present.
      migrateToV49({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
      // v53's approved-intent table is inherited from the same template, so rewinding THIS CLONE to a
      // pre-49 schema must drop it too: otherwise the "before v53" absence assertion below would fail
      // against a table the rewind never removed. This is the throwaway clone only — the shared
      // template and the real database are never touched.
      d.exec(`DROP TABLE IF EXISTS ${SESSION_MODEL_INTENT_TABLE}`);
      setSchemaMarker(49);
      assert.equal(dbModule.getSchemaVersion(), 49, 'the clone is really rewound to 49 before the ladder runs');
      // A row written by the pre-v50 code, carrying the timestamp-scale generation the live
      // defect was about. It has no effort value at all -- unknown, not a known no-override.
      d.prepare(`INSERT INTO ${launchTable}
        (ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at, process_generation)
        VALUES (?, 'claude', 'native', 'claude-sonnet-4-7', 'lead', 'lead', '', '', 'now', ?)`)
        .run(ctmId, OLD_TIMESTAMP_GENERATION);
      assert.equal(effortColumn(), undefined, 'the clone really starts BEFORE main v50');
      assert.equal(nativeColumn('native_transport'), undefined, 'and before main v51');
      assert.equal(tableExists(d, LAUNCH_GENERATION_TABLE), false, 'and before v52');
      assert.equal(tableExists(d, SESSION_MODEL_INTENT_TABLE), false, 'and before v53');

      const ladder = dbModule._getMigrationLadderInfo();
      assert.ok(ladder.ladderVersions.includes(50), 'main v50 is registered in the ladder');
      assert.ok(ladder.ladderVersions.includes(51), 'main v51 is registered in the ladder');
      assert.ok(ladder.ladderVersions.includes(52), 'v52 is registered in the ladder');
      assert.ok(ladder.ladderVersions.includes(53), 'v53 is registered in the ladder');
      assert.ok(ladder.targetVersion >= 53, 'the ladder target is at least v53');

      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion, 'one walk takes the pre-49 database to the ladder target');
      // Main's column is additive, nullable TEXT with NO default: an old row must stay NULL
      // (unknown) rather than be converted into the '' known-no-role-override claim.
      assert.deepEqual(
        { type: effortColumn()?.type, notnull: effortColumn()?.notnull, dflt: effortColumn()?.dflt_value },
        { type: 'TEXT', notnull: 0, dflt: null }
      );
      assert.equal(d.prepare(`SELECT effort FROM ${launchTable} WHERE ctm_session_id = ?`).get(ctmId).effort, null,
        'a pre-v50 launch row stays UNKNOWN');
      // Main's v51 native transport columns landed additively on the v46 table: the legacy lane is
      // the declared NOT NULL default, and the certificate/settings identity is nullable and
      // defaultless because neither is ever invented for a legacy row.
      assert.deepEqual(
        {
          transport: [nativeColumn('native_transport')?.type, nativeColumn('native_transport')?.notnull, nativeColumn('native_transport')?.dflt_value],
          fingerprint: [nativeColumn('native_cert_fingerprint')?.type, nativeColumn('native_cert_fingerprint')?.notnull, nativeColumn('native_cert_fingerprint')?.dflt_value],
          settingsRef: [nativeColumn('native_settings_ref')?.type, nativeColumn('native_settings_ref')?.notnull, nativeColumn('native_settings_ref')?.dflt_value],
        },
        {
          transport: ['TEXT', 1, "'legacy-bearer'"],
          fingerprint: ['TEXT', 0, null],
          settingsRef: ['TEXT', 0, null],
        },
      );
      // ...and v52 seeded the floor FROM that launch row while minting no reservation for it.
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: 0,
        last_reserved_generation: 0,
      });
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: OLD_TIMESTAMP_GENERATION + 1 },
        'the seeded floor is a lower bound, not an authorization');

      // A second full ladder walk at 53 is a stamp-preserving no-op...
      const afterFirst = launchRow(ctmId);
      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion);
      assert.deepEqual(launchRow(ctmId), afterFirst);
      // ...and rewinding ONLY the marker to 51 makes the real ladder re-execute v52's (and v53's) step
      // against an already-migrated database. That is the replay the renumber must not have
      // changed: no re-seed, no rewrite of the reservation watermark, no effort backfill.
      setSchemaMarker(51);
      assert.equal(dbModule.getSchemaVersion(), 51, 'the replay is really anchored at 51 before the ladder runs');
      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion, 'the replay re-stamps the ladder target');
      assert.deepEqual(launchRow(ctmId), afterFirst, 'replay neither re-seeds nor rewrites the reservation watermark');
      assert.equal(d.prepare(`SELECT effort FROM ${launchTable} WHERE ctm_session_id = ?`).get(ctmId).effort, null,
        'replay never backfills a known effort either');
    }, { dbModule });
  });

  // The 51→52 compatibility bridge, half one: a database migrated by PINNED MAIN. It carries v51's
  // native transport triple and no generation table at all, so v52 must validate the transport
  // schema it already has (never re-writing or normalizing a real identity) and then create/seed the
  // generations from it. The walk then continues to v53, which only adds the approved-intent schema.
  test('a main-style 51 database (native transport present, no generation table) walks to the ladder target with its transport identity byte-identical', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'main51-ctm';
      const legacyId = 'main51-legacy-ctm';
      addSession(d, ctmId, 'main51-agent');
      addSession(d, legacyId, 'main51-legacy-agent');
      const fingerprint = 'a1'.repeat(32);
      const settingsRef = 'b1'.repeat(16);
      // A REAL mTLS owner (64-hex certificate, 32-hex public settings locator) and a legacy owner.
      d.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation,
         native_transport, native_cert_fingerprint, native_settings_ref)
        VALUES (?, 'claude', 'route-mtls', 'alias', 'model', ?, 'now', ?, 'mtls-v1', ?, ?)`)
        .run(ctmId, `ctml_${'c'.repeat(32)}`, OLD_TIMESTAMP_GENERATION, fingerprint, settingsRef);
      d.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', ?, 'now', 0)`).run(legacyId, `ctml_${'d'.repeat(32)}`);
      const rowOf = (id) => d.prepare('SELECT * FROM session_lead_token WHERE ctm_session_id = ?').get(id);
      const mtlsBefore = rowOf(ctmId);
      const legacyBefore = rowOf(legacyId);
      assert.equal(mtlsBefore.native_cert_fingerprint, fingerprint);
      assert.equal(mtlsBefore.native_settings_ref, settingsRef);

      d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
      setSchemaMarker(51);
      assert.equal(dbModule.getSchemaVersion(), 51, 'the clone really is a main-style 51 before the ladder runs');
      assert.equal(tableExists(d, LAUNCH_GENERATION_TABLE), false, 'a main-style 51 has no generation table yet');

      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion, 'a main-style 51 walks to the ladder target');
      // The transport identity is preserved EXACTLY: no normalization, no re-mint, no added
      // certificate/settings identity for the legacy row, and no approval invented anywhere.
      assert.deepEqual(rowOf(ctmId), mtlsBefore, 'the mTLS carrier/certificate/settings identity survives the walk byte-identical');
      assert.deepEqual(rowOf(legacyId), legacyBefore, 'a legacy row gains no fabricated certificate or settings reference');
      assert.equal(rowOf(legacyId).native_cert_fingerprint, null);
      assert.equal(rowOf(legacyId).native_settings_ref, null);
      assert.deepEqual(nativeTriple(d), EXPECTED_NATIVE_TRIPLE, 'the v51 triple is left exactly as main wrote it');
      // The generation half is created and seeded from that token's own process_generation.
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: 0,
        last_reserved_generation: 0,
      });
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: OLD_TIMESTAMP_GENERATION + 1 });
      // A further walk at 53 is a no-op: no re-seed, no identity rewrite, no intent rewrite.
      const afterWalk = launchRow(ctmId);
      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion);
      assert.deepEqual(launchRow(ctmId), afterWalk);
      assert.deepEqual(rowOf(ctmId), mtlsBefore);
    }, { dbModule });
  });

  // The 51→52 compatibility bridge, half two — the state RENUMBERING ALONE would break. A database
  // stamped 51 by THIS branch carries the generation table with real floors and a real reservation
  // watermark and NO native transport columns, so main's v51 is skipped for it on the merged ladder.
  // The bridge in v52 is the only thing that installs the native schema, and it must do so without
  // moving a single generation value; the walk then reaches v53.
  test('our-style 51 (generation table with a reservation, no native transport columns) walks to the ladder target, installing the native schema and preserving every generation value', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'our51-ctm';
      addSession(d, ctmId, 'our51-agent');
      // Real REMOVAL, never a faked marker: session_lead_token is rebuilt as the exact v46+v49
      // table (no native columns) and the generation row below is one our branch's v51 left behind, with
      // a floor, a retirement watermark and a reservation watermark that all differ.
      d.exec('DROP TABLE IF EXISTS session_lead_token');
      migrateToV46({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      // v49 owns the remaining pre-v51 columns on that table, so the recreated pre-v51 table is the
      // exact v49 shape this branch's 51 actually had: process_generation and friends present,
      // native columns absent.
      migrateToV49({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      d.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', ?, 'now', ?)`)
        .run(ctmId, `ctml_${'e'.repeat(32)}`, SURVIVING_HOST_GENERATION);
      assert.equal(tokenColumn(d, 'native_transport'), undefined, 'the clone really has no native transport columns');
      // Three DISTINCT values, deliberately: a fixture whose last_reserved_generation equalled its
      // generation could not tell a correct replay from one that rewrote the reservation watermark
      // (or dropped the retirement fence). The three values keep every value legal
      // (retired < reserved < counter) AND make any such rewrite visible.
      d.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation)
        VALUES (?, ?, ?, ?)`).run(ctmId, OLD_TIMESTAMP_GENERATION, OLD_TIMESTAMP_GENERATION - 2, OLD_TIMESTAMP_GENERATION - 1);
      const before = launchRow(ctmId);
      assert.deepEqual(before, {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: OLD_TIMESTAMP_GENERATION - 2,
        last_reserved_generation: OLD_TIMESTAMP_GENERATION - 1,
      }, 'the our-style 51 row really holds three distinct values before the walk');
      assert.equal(new Set(Object.values(before)).size, 3,
        'all three stored values are distinct, so a replay that reset last_reserved_generation to the counter — or cleared the fence — cannot pass');
      setSchemaMarker(51);

      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion, 'the our-style 51 walks to the ladder target through the bridge');
      assert.deepEqual(nativeTriple(d), EXPECTED_NATIVE_TRIPLE, 'the bridge installed main v51 native transport');
      assert.deepEqual(launchRow(ctmId), before,
        'generation, retired_through_generation and last_reserved_generation are preserved exactly — no re-seed, no rewrite, no downgrade');
      // The preserved watermark keeps the allocation monotonically above what the flag-off/history
      // boots already handed out.
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: OLD_TIMESTAMP_GENERATION + 1 });
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION + 1,
        retired_through_generation: OLD_TIMESTAMP_GENERATION - 2,
        last_reserved_generation: OLD_TIMESTAMP_GENERATION + 1,
      });
    }, { dbModule });
  });

  // A partial native transport restore (the carrier/ certificate columns landed, the settings
  // reference did not) is COMPLETED by the bridge rather than rejected or stamped as complete: v52
  // runs the same schema-only ensure main's v51 runs, and that ensure adds only what is missing.
  test('the v52 bridge completes a partial native transport restore instead of rejecting it', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'partial-native-ctm';
      addSession(d, ctmId, 'partial-native-agent');
      d.prepare(`INSERT INTO session_lead_token
        (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', ?, 'now', 0)`).run(ctmId, `ctml_${'f'.repeat(32)}`);
      d.exec('ALTER TABLE session_lead_token DROP COLUMN native_settings_ref');
      assert.equal(tokenColumn(d, 'native_settings_ref'), undefined, 'the fixture really is missing the settings reference');
      setSchemaMarker(51);

      dbModule.migrateSchemaIfNeeded();
      assert.equal(dbModule.getSchemaVersion(), dbModule._getMigrationLadderInfo().targetVersion);
      assert.deepEqual(nativeTriple(d), EXPECTED_NATIVE_TRIPLE, 'the missing column is added back with the real v51 declaration');
      const row = d.prepare('SELECT native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?').get(ctmId);
      assert.deepEqual({ ...row }, { native_transport: 'legacy-bearer', native_cert_fingerprint: null, native_settings_ref: null },
        'the completed row keeps the legacy lane and gains no fabricated settings reference');
    }, { dbModule });
  });

  // A malformed native transport schema must never be stamped as 52: the bridge validates v51 FIRST,
  // so a lookalike carrier column stops the walk with the marker still at 51 — never a 52 that claims
  // a transport schema main's token writers could not use.
  test('a malformed native transport schema refuses the v52 bridge without stamping 52', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      d.exec('DROP TABLE IF EXISTS session_lead_token');
      // A lookalike carrier: right name/type/nullability, WRONG default — not the column v51 writes.
      d.exec(`CREATE TABLE session_lead_token (
        ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_id TEXT NOT NULL, alias TEXT NOT NULL,
        model TEXT NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL,
        native_transport TEXT NOT NULL DEFAULT 'mtls-v1' CHECK(native_transport IN ('legacy-bearer','mtls-v1'))
      )`);
      d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
      let stamped = null;
      assert.throws(
        () => migrateToV52({ getDb: () => d, setSchemaVersion: (version) => { stamped = version; }, log: { log() {} } }),
        /native_transport column is incomplete/,
        'a carrier column that is not the v51 column is refused',
      );
      assert.equal(stamped, null, 'the bridge never stamps 52 over an incompatible native schema');
      assert.equal(tableExists(d, LAUNCH_GENERATION_TABLE), false, 'and it stopped before creating the generation table');
    }, { dbModule });
  });

  // ...and the mirror image: a valid native schema with a generation LOOKALIKE is refused by the
  // generation half, both on a direct call and through the real ladder, with the marker left at 51.
  test('a v52 run against a generation lookalike refuses without stamping 52', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      d.exec(`DROP TABLE IF EXISTS ${LAUNCH_GENERATION_TABLE}`);
      d.exec(`CREATE TABLE ${LAUNCH_GENERATION_TABLE} (ctm_session_id TEXT PRIMARY KEY, generation INTEGER)`);
      let stamped = null;
      assert.throws(
        () => migrateToV52({ getDb: () => d, setSchemaVersion: (version) => { stamped = version; }, log: { log() {} } }),
        /not the exact v52 schema/,
      );
      assert.equal(stamped, null, 'no marker is written for a rejected generation schema');
      // The real ladder must refuse too — a boot may not stamp past a schema it did not validate.
      setSchemaMarker(51);
      assert.throws(() => dbModule.migrateSchemaIfNeeded(), /not the exact v52 schema/);
      assert.equal(dbModule.getSchemaVersion(), 51, 'the refused walk leaves the marker at 51, never 52');
    }, { dbModule });
  });

  // Regression (a canonical merge gate that FAILED): durable launch generations arrived
  // as a step of the POST-v18 ladder — v51 on this branch when it shipped, v52 after the renumber
  // onto main's numbering — so the ONLY thing that ever created
  // coding_session_launch_generations was a boot whose version ladder reached that step. But
  // CTM_DB_DOMAIN_SPLIT=0 is a deliberate kill switch: migrateToV18() returns without stamping 18,
  // the post-v18 ladder never runs, and migrateSchemaIfNeeded() ends the boot at 17. A cold
  // flag-off boot therefore had NO counter at all, and reserve() refused every session create with
  // `coding_model_generation_unavailable` ("missing coding_session_launch_generations table") —
  // which tests-integration/client-diag-under-writer-hold.test.js then reported as a 20 s session
  // create timeout instead of the real refusal. The counter is a core-domain schema object the
  // launch path needs on EVERY boot, so the boot-ensure lane (which runs regardless of the ladder)
  // creates it on the flip-aware handle reserve() itself reads.
  test('a cold CTM_DB_DOMAIN_SPLIT=0 boot stays at 17 yet creates the durable launch-generation counter on the base handle (regression)', async () => {
    const savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
    const savedTemplateRoot = process.env.CTM_TEST_TEMPLATE_ROOT;
    const savedDataDir = process.env.CTM_DATA_DIR;
    // A PRIVATE template root. The flag-off topology is NOT the one the shared template holds
    // (temp-db.js namespaces templates by topology, and this test is about exactly that topology),
    // and it is created under os.tmpdir() only: never a repo-relative literal.
    const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flagoff-template'));
    const ctmId = 'flagoff-cold-boot';
    try {
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      process.env.CTM_TEST_TEMPLATE_ROOT = templateRoot;
      await tempDb.withClonedDb(async (opened, dir) => {
        const base = dbModule.getDb();
        assert.equal(opened, base, 'withClonedDb hands back the module handle it opened');
        // Flag off collapses every domain onto the base handle, so this is BOTH the routing
        // assertion and the reason the counter must live here: a counter on a sibling file nobody
        // routes to would be structurally invisible to reserve().
        assert.equal(dbModule.dbFor(LAUNCH_GENERATION_TABLE), base,
          'flag off: the core-domain counter routes at the base handle');
        assert.equal(dbModule.getSchemaVersion(), 17,
          'CTM_DB_DOMAIN_SPLIT=0 never stamps 18, so the v52 ladder step cannot have run');

        const declared = base.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(LAUNCH_GENERATION_TABLE);
        assert.ok(declared, 'the boot ensure created the counter even though the v52 ladder step never ran');
        assert.match(declared.sql, /STRICT/i);
        assert.equal(
          base.prepare("SELECT strict FROM pragma_table_list WHERE name=? AND type='table'").get(LAUNCH_GENERATION_TABLE).strict,
          1, 'the boot-created counter is the real STRICT table',
        );
        assert.equal(base.prepare(`PRAGMA foreign_key_list(${LAUNCH_GENERATION_TABLE})`).all().length, 0,
          'no foreign key: an id is reserved before its ctm_sessions row exists');
        // Schema-only: no floor was seeded (there is no session) and no reservation was minted.
        assert.equal(launchRow(ctmId, base), null);

        // The launch path's real allocator works on that base handle — this is the call that was
        // refused outright before the boot ensure existed.
        assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: 1 });
        assert.deepEqual(launchRow(ctmId, base), {
          generation: 1, retired_through_generation: 0, last_reserved_generation: 1,
        });

        // A restart of the SAME file (flag still off) proves the counter is durable, not re-minted:
        // the reservation survives and the next lifetime continues above it.
        process.env.CTM_DATA_DIR = dir;
        assert.equal(tempDb.restartClonedDb(dbModule, path.join(dir, 'task-manager.db')), dbModule.getDb());
        assert.equal(dbModule.getSchemaVersion(), 17, 'a flag-off restart still never stamps 18');
        assert.deepEqual(launchRow(ctmId), {
          generation: 1, retired_through_generation: 0, last_reserved_generation: 1,
        }, 'the reservation survives the restart');
        assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: 2 });

        // Re-running the ensure — exactly what the boot-ensure lane does on every boot — is
        // schema-only: it must not re-seed a floor, rewrite the watermark, or stamp a version.
        ensureCodingSessionLaunchGenerationSchema({ getDb: () => dbModule.dbFor(LAUNCH_GENERATION_TABLE) });
        assert.deepEqual(launchRow(ctmId), {
          generation: 2, retired_through_generation: 0, last_reserved_generation: 2,
        }, 'a repeated ensure preserves the reservation watermark');
        assert.equal(dbModule.getSchemaVersion(), 17);

        // Only flipping the split ON lets the real ladder reach v18+, and the counter these flag-off
        // boots already made is the SAME object v52 validates and replays — so the post-18 walk
        // (main's v50 included) neither resets the counter nor renumbers the reservation.
        process.env.CTM_DB_DOMAIN_SPLIT = '1';
        const ladder = dbModule._getMigrationLadderInfo();
        assert.ok(ladder.ladderVersions.includes(50), "main's v50 stays registered in the ladder");
        assert.ok(ladder.ladderVersions.includes(53), 'v53 approved session-model intent is registered in the ladder');
        assert.ok(ladder.targetVersion >= 53, 'the ladder target is at least v53');
        dbModule.migrateSchemaIfNeeded();
        assert.equal(dbModule.getSchemaVersion(), ladder.targetVersion, 'the ladder now walks to its target');
        const launchCore = dbModule.dbFor(LAUNCH_GENERATION_TABLE);
        assert.equal(
          launchCore.prepare('PRAGMA table_info(session_subagent_pick_launch)').all()
            .some((row) => row.name === 'effort' && String(row.type).toUpperCase() === 'TEXT' && row.notnull === 0),
          true, "main's v50 effort column landed in the same walk",
        );
        // The same walk reaches main's v51 on the session_lead_token table. The flag-off boots
        // above never had that table at all (v46 is post-18), so this is also the proof that the
        // v52 bridge waits for the real v46 prerequisite instead of being run from the cold17 boot
        // ensure — which is why the boot ensure stays generation-only.
        assert.equal(
          launchCore.prepare('PRAGMA table_info(session_lead_token)').all()
            .some((row) => row.name === 'native_transport' && String(row.type).toUpperCase() === 'TEXT' && row.notnull === 1
              && String(row.dflt_value) === "'legacy-bearer'"),
          true, "main's v51 native transport carrier landed in the same walk",
        );
        assert.deepEqual(launchRow(ctmId, launchCore), {
          generation: 2, retired_through_generation: 0, last_reserved_generation: 2,
        }, 'the ladder walk neither resets nor rewrites the reservation the flag-off boots made');
        assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: 3 },
          'reservations continue above the flag-off watermark instead of restarting at 1');
      }, { dbModule });
    } finally {
      if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
      if (savedTemplateRoot === undefined) delete process.env.CTM_TEST_TEMPLATE_ROOT; else process.env.CTM_TEST_TEMPLATE_ROOT = savedTemplateRoot;
      if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
      fs.rmSync(templateRoot, { recursive: true, force: true });
    }
  });

  test('a new lifetime allocates above the stored historical generation and a fresh store continues upward', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      addSession(d, 'restart-ctm', 'restart-agent');
      seedModelState(d, 'restart-ctm', 'restart-agent', OLD_TIMESTAMP_GENERATION);
      assert.deepEqual(dbModule.reserveCodingSessionGeneration('restart-ctm'), { generation: OLD_TIMESTAMP_GENERATION + 1 });
      // A CTM restart is a fresh store instance over the same file: the allocation continues
      // from the persisted counter, not from a process-local counter reset.
      assert.deepEqual(makeStore(d).reserve('restart-ctm'), { generation: OLD_TIMESTAMP_GENERATION + 2 });
      assert.deepEqual(launchRow('restart-ctm'), {
        generation: OLD_TIMESTAMP_GENERATION + 2,
        retired_through_generation: 0,
        last_reserved_generation: OLD_TIMESTAMP_GENERATION + 2,
      });
    }, { dbModule });
  });

  test('two reservations are unique and ordered per session, and independent across sessions', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      addSession(d, 'unique-a', 'unique-agent-a');
      addSession(d, 'unique-b', 'unique-agent-b');
      const first = dbModule.reserveCodingSessionGeneration('unique-a');
      const second = dbModule.reserveCodingSessionGeneration('unique-a');
      assert.equal(second.generation, first.generation + 1);
      assert.deepEqual(dbModule.reserveCodingSessionGeneration('unique-b'), { generation: 1 },
        'a different session starts from its own (empty) floor');
    }, { dbModule });
  });

  test('reservation honours every persisted floor: model state, route, active/staged token, transition and launch owner', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'floors-ctm';
      addSession(d, ctmId, 'floors-agent');
      seedModelState(d, ctmId, 'floors-agent', 40);
      d.prepare(`INSERT INTO session_lead_route (ctm_session_id, agent, route_id, model, updated_at, process_generation)
        VALUES (?, 'claude', 'route', 'model', 'now', 41)`).run(ctmId);
      d.prepare(`INSERT INTO session_lead_token (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', 'ctml_active', 'now', 42)`).run(ctmId);
      d.prepare(`INSERT INTO session_lead_token_staging
        (ctm_session_id, agent, route_id, alias, model, token, bindings_json, provider_thread_id, process_generation, transition_id, created_at)
        VALUES (?, 'claude', 'route', 'alias', 'model', 'ctml_staged', '[]', 'thread', 43, 'transition-a', 'now')`).run(ctmId);
      d.prepare(`INSERT INTO session_subagent_pick_launch (ctm_session_id, agent, kind, launched_at, process_generation)
        VALUES (?, 'claude', 'native', 'now', 44)`).run(ctmId);
      d.prepare(`INSERT INTO coding_model_transitions
        (transition_id, ctm_session_id, revision, source_generation, target_generation, source_recipe_id,
         source_recipe_json, target_recipe_id, target_recipe_json, state, created_at, updated_at)
        VALUES ('transition-a', ?, 1, 44, 45, 'source', '{}', 'target', '{}', 'committed', 'now', 'now')`).run(ctmId);
      // The highest floor wins — including the prepared transition target.
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: 46 });
      // A caller-supplied live/host floor raises the allocation instead of being ignored.
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId, 5000), { generation: 5001 });
    }, { dbModule });
  });

  test('invalid input and overflow fail closed with the typed code and no write', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      addSession(d, 'invalid-ctm', 'invalid-agent');
      const store = makeStore(d);
      const invalidCode = (fn) => {
        try { fn(); } catch (error) { return error.code; }
        return null;
      };
      assert.equal(invalidCode(() => store.reserve('invalid-ctm', -1)), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.reserve('invalid-ctm', 1.5)), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.reserve('   ')), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.reserve(42)), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.reserve('x'.repeat(257))), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.reserve('invalid-ctm', Number.MAX_SAFE_INTEGER)), 'coding_model_generation_invalid');
      assert.equal(launchRow('invalid-ctm'), null, 'no reservation row was written by any failed call');
      // Overflow of a PERSISTED floor fails closed too — it never silently resets to 0.
      addSession(d, 'overflow-ctm', 'overflow-agent');
      seedModelState(d, 'overflow-ctm', 'overflow-agent', Number.MAX_SAFE_INTEGER);
      assert.equal(invalidCode(() => store.reserve('overflow-ctm')), 'coding_model_generation_invalid');
      assert.equal(launchRow('overflow-ctm'), null);
      // A malformed persisted floor from a source the v49 ALTERs left un-CHECKed (a negative or
      // non-numeric token generation) is malformed, not "reset to zero".
      addSession(d, 'malformed-ctm', 'malformed-agent');
      d.prepare(`INSERT INTO session_lead_token (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', 'ctml_negative', 'now', -5)`).run('malformed-ctm');
      assert.equal(invalidCode(() => store.reserve('malformed-ctm')), 'coding_model_generation_invalid');
      assert.equal(launchRow('malformed-ctm'), null);
      d.prepare('UPDATE session_lead_token SET process_generation = ? WHERE ctm_session_id = ?').run('not-a-number', 'malformed-ctm');
      assert.equal(invalidCode(() => store.reserve('malformed-ctm')), 'coding_model_generation_invalid');
      assert.equal(launchRow('malformed-ctm'), null);
    }, { dbModule });
  });

  test('a missing table or a dead handle is coding_model_generation_unavailable, never a timestamp fallback', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const codeOf = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };
      const missingTable = createCodingSessionGenerationStore({ getCoreDb: () => d, tableExists: () => false });
      assert.equal(codeOf(() => missingTable.reserve('unavailable-ctm')), 'coding_model_generation_unavailable');
      const deadHandle = createCodingSessionGenerationStore({
        getCoreDb: () => { throw new Error('core handle unavailable'); }, tableExists,
      });
      assert.equal(codeOf(() => deadHandle.reserve('unavailable-ctm')), 'coding_model_generation_unavailable');
      // The existence PROBE failing (unreadable sqlite_master, closed handle) is the same typed
      // unavailability — it must never surface as a bare driver error a caller could read as
      // "no floor" and launch past.
      const throwingProbe = createCodingSessionGenerationStore({
        getCoreDb: () => d,
        tableExists: () => { throw new Error('sqlite_master unreadable'); },
      });
      assert.equal(codeOf(() => throwingProbe.reserve('unavailable-ctm')), 'coding_model_generation_unavailable');
      assert.equal(launchRow('unavailable-ctm'), null, 'a failed existence probe wrote nothing');
    }, { dbModule });
  });

  test('malformed relational counter values are typed invalid, with no write and no repair', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const store = makeStore(d);
      const ctmId = 'relational-ctm';
      const agent = 'relational-agent';
      addSession(d, ctmId, agent);
      const invalidCode = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };
      // Watermark above the counter: reading this as a floor would hand out 11 for a fence of 99
      // — a generation that can never bind.
      d.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation) VALUES (?, 10, 99, 0)`).run(ctmId);
      assert.equal(invalidCode(() => store.reserve(ctmId)), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => store.read(ctmId)), 'coding_model_generation_invalid');
      assert.equal(invalidCode(() => dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', 5))),
        'coding_model_generation_invalid');
      assert.equal(dbModule.getCodingSessionModelState(ctmId), null, 'a malformed counter row wrote no model state');
      assert.deepEqual(launchRow(ctmId), {
        generation: 10, retired_through_generation: 99, last_reserved_generation: 0,
      }, 'the malformed row is left exactly as found (no silent repair)');
      // Reservation above the counter is malformed for the same reason.
      d.prepare(`UPDATE ${LAUNCH_GENERATION_TABLE} SET retired_through_generation = 0, last_reserved_generation = 11
        WHERE ctm_session_id = ?`).run(ctmId);
      assert.equal(invalidCode(() => store.reserve(ctmId)), 'coding_model_generation_invalid');
      assert.equal(launchRow(ctmId).last_reserved_generation, 11);
    }, { dbModule });
  });

  test('ordinary bind keeps numerical stale rejection and never allocates a generation', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      addSession(d, 'legacy-bind-ctm', 'legacy-bind-agent');
      const agent = 'legacy-bind-agent';
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf('legacy-bind-ctm', agent, 'claude', 0)).changed, true);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf('legacy-bind-ctm', agent, 'claude', 0)).changed, false);
      // No launch row exists for this session (it was created after the v52 migration), so the
      // legacy numerical path is untouched: a higher generation still binds...
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf('legacy-bind-ctm', agent, 'claude', 5)).changed, true);
      // ...and a lower one is still stale.
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf('legacy-bind-ctm', agent, 'claude', 4)).reason, 'stale');
      assert.equal(launchRow('legacy-bind-ctm'), null, 'bind never writes a reservation row');
    }, { dbModule });
  });

  test('verified host adoption repairs the stored high generation, then a newer observation persists', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'adopt-ctm';
      const agent = 'adopt-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      assert.equal(bound.changed, true);
      dbModule.persistCodingSessionModelObservation(bound.revision, observation(high, 'resolved', 'gpt-6-astra', {
        providerId: 'openai', source: 'transcript:identity',
      }));
      const before = dbModule.getCodingSessionModelState(ctmId);
      // The surviving host's physical generation is LOWER than the stored historical value —
      // an ordinary bind can never repair that; the exact-CAS adoption can.
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.bindCodingSessionModelState(low).reason, 'stale');
      const adopted = dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: before.revision });
      assert.equal(adopted.changed, true);
      assert.equal(adopted.state.processGeneration, SURVIVING_HOST_GENERATION);
      assert.equal(adopted.revision, before.revision + 1);
      assert.equal(adopted.state.resolved.source, 'db:restore', 'same-thread facts survive as restored evidence');
      assert.equal(adopted.state.resolved.observedAtMs, 100);
      // The counter keeps the historical floor; the fence advances only through the REPLACED
      // generation; the adoption itself is not a reservation.
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: OLD_TIMESTAMP_GENERATION,
        last_reserved_generation: 0,
      });
      // A newer observation from the ADOPTED owner persists normally.
      const observed = dbModule.persistCodingSessionModelObservation(adopted.revision, observation(low, 'resolved', 'gpt-6-astra-high', {
        providerId: 'openai', source: 'transcript:identity', observedAtMs: 200,
      }));
      assert.equal(observed.changed, true);
      assert.equal(observed.state.processGeneration, SURVIVING_HOST_GENERATION);
      assert.equal(d.prepare('SELECT model FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?').get(ctmId, agent).model, 'gpt-6-astra-high');
    }, { dbModule });
  });

  test('adoption requires the exact previous tuple, revision and mapped agent row; replays mutate nothing', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'cas-ctm';
      const agent = 'cas-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      // Wrong revision / wrong previous tuple / unmapped agent row / malformed owner: no mutation.
      assert.equal(dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: bound.revision + 7 }).reason, 'owner');
      assert.equal(dbModule.adoptCodingSessionModelOwner(low, {
        previousOwner: ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION + 1), expectedRevision: bound.revision,
      }).reason, 'owner');
      assert.equal(dbModule.adoptCodingSessionModelOwner(ownerOf(ctmId, 'cas-foreign', 'claude', 1), {
        previousOwner: high, expectedRevision: bound.revision,
      }).reason, 'owner');
      assert.equal(dbModule.adoptCodingSessionModelOwner(ownerOf(ctmId, agent, 'claude', 1), {
        previousOwner: high, expectedRevision: bound.revision + 1,
      }).reason, 'owner', 'a stale revision is rejected even for a real owner');
      assert.equal(dbModule.adoptCodingSessionModelOwner(ownerOf(ctmId, agent, 'nope', 1), {
        previousOwner: high, expectedRevision: bound.revision,
      }).reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).revision, bound.revision, 'no failed CAS wrote anything');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, OLD_TIMESTAMP_GENERATION);
      // The real adoption, then a replay of the pre-adoption tuple/revision.
      const adopted = dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: bound.revision });
      assert.equal(adopted.changed, true);
      assert.equal(dbModule.adoptCodingSessionModelOwner(high, { previousOwner: high, expectedRevision: bound.revision }).reason, 'owner',
        'the retired tuple cannot replay its own adoption');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).revision, adopted.revision);
      // Same current owner is idempotent.
      assert.equal(dbModule.adoptCodingSessionModelOwner(low, { previousOwner: low, expectedRevision: adopted.revision }).changed, false);
    }, { dbModule });
  });

  test('after adoption the retired owner can neither bind nor observe, and only a real reservation binds', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'retired-ctm';
      const agent = 'retired-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      const adopted = dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: bound.revision });
      assert.equal(adopted.changed, true);
      // Late ORDINARY bind of the former high owner: rejected, adopted state intact.
      assert.equal(dbModule.bindCodingSessionModelState(high).reason, 'stale');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).revision, adopted.revision);
      // Late OBSERVATION from the former high owner: rejected, adopted state intact.
      assert.equal(dbModule.persistCodingSessionModelObservation(adopted.revision, observation(high, 'resolved', 'late-model')).reason, 'owner');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).revision, adopted.revision);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, SURVIVING_HOST_GENERATION);
      // A reserved future generation above the retired watermark binds; an unreserved larger one does not.
      const reserved = dbModule.reserveCodingSessionGeneration(ctmId);
      assert.equal(reserved.generation, OLD_TIMESTAMP_GENERATION + 1);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', reserved.generation)).changed, true);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, reserved.generation);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', reserved.generation + 1)).reason, 'stale',
        'an unreserved larger generation is not authorized');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, reserved.generation);
    }, { dbModule });
  });

  test('a pending reservation made before an adoption stays admissible while the retired owner does not', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'race-ctm';
      const agent = 'race-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      // A new lifetime reserves its generation BEFORE the host adoption is finalized.
      const reserved = dbModule.reserveCodingSessionGeneration(ctmId);
      assert.equal(reserved.generation, OLD_TIMESTAMP_GENERATION + 1);
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: bound.revision }).changed, true);
      const afterAdoption = launchRow(ctmId);
      assert.equal(afterAdoption.generation, OLD_TIMESTAMP_GENERATION + 1, 'all known floors are retained');
      assert.equal(afterAdoption.retired_through_generation, OLD_TIMESTAMP_GENERATION, 'only the REPLACED generation is retired');
      assert.equal(afterAdoption.last_reserved_generation, OLD_TIMESTAMP_GENERATION + 1, 'the pending reservation is untouched');
      // The future reservation still binds...
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', reserved.generation)).changed, true);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, reserved.generation);
      // ...while the former historical timestamp owner must not.
      assert.equal(dbModule.bindCodingSessionModelState(high).reason, 'stale');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, reserved.generation);
    }, { dbModule });
  });

  test('a migration-seeded floor row keeps legacy ordinary bind behavior: retired = 0 is not a fence', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'seed-legacy-ctm';
      const agent = 'seed-legacy-agent';
      addSession(d, ctmId, agent);
      seedModelState(d, ctmId, agent, SURVIVING_HOST_GENERATION);
      // A historical floor only a token/route/transition row knows about — no reservation was
      // ever made for it.
      d.prepare(`INSERT INTO session_lead_token (ctm_session_id, agent, route_id, alias, model, token, created_at, process_generation)
        VALUES (?, 'claude', 'route', 'alias', 'model', 'ctml_seed', 'now', ?)`).run(ctmId, OLD_TIMESTAMP_GENERATION);
      d.exec(`DROP TABLE ${LAUNCH_GENERATION_TABLE}`);
      migrateToV52({ getDb: () => d, setSchemaVersion: () => {}, log: { log() {} } });
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: 0,
        last_reserved_generation: 0,
      });
      // The seeded counter is a floor, NOT a restriction: with no retirement watermark yet, a
      // legitimate numerically-newer owner still binds through the ordinary legacy path (the
      // behavior must not have to fight, and the harness case the seed exists for).
      const bound = dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION));
      assert.equal(bound.changed, true);
      assert.equal(bound.state.processGeneration, OLD_TIMESTAMP_GENERATION);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, OLD_TIMESTAMP_GENERATION);
      // The seed was never a reservation, so the next lifetime still allocates above it.
      assert.deepEqual(dbModule.reserveCodingSessionGeneration(ctmId), { generation: OLD_TIMESTAMP_GENERATION + 1 });
    }, { dbModule });
  });

  test('a floored/seeded generation is not an authorization once a retirement watermark exists', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'seed-fence-ctm';
      const agent = 'seed-fence-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      const adopted = dbModule.adoptCodingSessionModelOwner(ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION), {
        previousOwner: high, expectedRevision: bound.revision,
      });
      assert.equal(adopted.changed, true);
      // The counter keeps the historical floor, but it authorizes nothing: the owner AT the
      // floor is retired, and an unreserved owner just above the watermark is not admissible.
      assert.equal(launchRow(ctmId).generation, OLD_TIMESTAMP_GENERATION);
      assert.equal(launchRow(ctmId).last_reserved_generation, 0);
      assert.equal(dbModule.bindCodingSessionModelState(high).reason, 'stale');
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION + 1)).reason, 'stale');
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).revision, adopted.revision);
      // Only the latest ACTUAL reservation is admissible.
      const reserved = dbModule.reserveCodingSessionGeneration(ctmId);
      assert.equal(reserved.generation, OLD_TIMESTAMP_GENERATION + 1);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', reserved.generation)).changed, true);
    }, { dbModule });
  });

  test('the fence still admits the exact current tuple and a same-generation exact-CAS rebind', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'fence-exempt-ctm';
      const agent = 'fence-exempt-agent';
      const altAgent = 'fence-exempt-agent-alt';
      addSession(d, ctmId, agent);
      d.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'claude')`).run(altAgent, ctmId);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      dbModule.persistCodingSessionModelObservation(bound.revision, observation(high, 'resolved', 'gpt-6-astra', { providerId: 'openai' }));
      const before = dbModule.getCodingSessionModelState(ctmId);
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      const adopted = dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: before.revision });
      assert.equal(adopted.changed, true);
      // The exact already-current tuple stays idempotent (no change, no "stale").
      const same = dbModule.bindCodingSessionModelState(low);
      assert.equal(same.changed, false);
      assert.equal(same.reason, undefined);
      assert.equal(same.revision, adopted.revision);
      assert.equal(same.state.processGeneration, SURVIVING_HOST_GENERATION);
      // A same-generation provider rebind (different thread, same generation) still works with
      // the exact previousOwner/revision CAS — and per it CLEARS the previous thread's
      // facts and the new thread's compatibility fields instead of carrying them over.
      const rebound = dbModule.bindCodingSessionModelState(ownerOf(ctmId, altAgent, 'claude', SURVIVING_HOST_GENERATION), {
        previousOwner: low, expectedRevision: adopted.revision,
      });
      assert.equal(rebound.changed, true);
      assert.equal(rebound.state.providerSessionId, altAgent);
      assert.equal(rebound.state.processGeneration, SURVIVING_HOST_GENERATION);
      assert.deepEqual([rebound.state.selection, rebound.state.resolved, rebound.state.lastCompletedTurn], [null, null, null]);
      assert.equal(d.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get(agent).model, 'gpt-6-astra',
        'the previous thread keeps its own history');
      // ...while the same rebind with a stale revision is still refused.
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION), {
        previousOwner: low, expectedRevision: adopted.revision,
      }).reason, 'owner');
    }, { dbModule });
  });

  test('a retirement watermark with no model state fails closed against retired and unreserved owners', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'fence-nostate-ctm';
      const agent = 'fence-nostate-agent';
      addSession(d, ctmId, agent);
      // A surviving-session counter row whose model state was never recreated. The watermark
      // must still bite: a bind may not re-create state below it, nor mint an unreserved value.
      d.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation) VALUES (?, 100, 100, 0)`).run(ctmId);
      assert.equal(dbModule.getCodingSessionModelState(ctmId), null);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', 50)).reason, 'stale', 'below the watermark');
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', 100)).reason, 'stale', 'at the watermark');
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', 200)).reason, 'stale', 'above it but unreserved');
      assert.equal(dbModule.getCodingSessionModelState(ctmId), null, 'no failed bind created state');
      // The first real reservation above the watermark is admissible and creates the state.
      const reserved = dbModule.reserveCodingSessionGeneration(ctmId);
      assert.equal(reserved.generation, 101);
      const bound = dbModule.bindCodingSessionModelState(ownerOf(ctmId, agent, 'claude', reserved.generation));
      assert.equal(bound.changed, true);
      assert.equal(bound.state.processGeneration, 101);
    }, { dbModule });
  });

  test('same-agent different-thread adoption clears stale facts and the new owner headline', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'thread-ctm';
      const oldAgent = 'thread-agent-old';
      const newAgent = 'thread-agent-new';
      addSession(d, ctmId, oldAgent, 'codex');
      d.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model, model_provider,
        model_selected, model_source, model_observed_at, model_last_turn)
        VALUES (?, ?, 'codex', 'stale-deepseek', 'deepseek', 'stale-deepseek', 'codex:link', 11, 'stale-deepseek')`).run(newAgent, ctmId);
      d.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, model_id)
        VALUES (?, 'session', 'codex', '[]', '', 'stale-deepseek')`).run(ctmId);
      const high = ownerOf(ctmId, oldAgent, 'codex', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      dbModule.persistCodingSessionModelObservation(bound.revision, observation(high, 'resolved', 'stale-deepseek', {
        providerId: 'deepseek', source: 'codex:link',
      }));
      const before = dbModule.getCodingSessionModelState(ctmId);
      assert.equal(before.resolved.value, 'stale-deepseek');
      const adopted = dbModule.adoptCodingSessionModelOwner(ownerOf(ctmId, newAgent, 'codex', 7), {
        previousOwner: high, expectedRevision: before.revision,
      });
      assert.equal(adopted.changed, true);
      // Same harness, DIFFERENT thread: all three facts are cleared, not carried over.
      assert.deepEqual([adopted.state.selection, adopted.state.resolved, adopted.state.lastCompletedTurn], [null, null, null]);
      assert.equal(adopted.state.providerSessionId, newAgent);
      assert.equal(adopted.state.processGeneration, 7);
      // The new owner's headline is cleared; the previous owner's row is untouched.
      assert.equal(d.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id=?').get(ctmId).model_id, '');
      assert.deepEqual(d.prepare(`SELECT model, model_provider, model_selected, model_source, model_observed_at, model_last_turn
        FROM agent_sessions WHERE agent_session_id=?`).get(newAgent),
        { model: '', model_provider: '', model_selected: '', model_source: '', model_observed_at: 0, model_last_turn: '' });
      assert.equal(d.prepare('SELECT model FROM agent_sessions WHERE agent_session_id=?').get(oldAgent).model, 'stale-deepseek');
      // The counter keeps the historical floor; the fence advances only to the replaced generation.
      assert.deepEqual(launchRow(ctmId), {
        generation: OLD_TIMESTAMP_GENERATION,
        retired_through_generation: OLD_TIMESTAMP_GENERATION,
        last_reserved_generation: 0,
      });
      const reserved = dbModule.reserveCodingSessionGeneration(ctmId);
      assert.equal(reserved.generation, OLD_TIMESTAMP_GENERATION + 1);
      assert.equal(dbModule.bindCodingSessionModelState(ownerOf(ctmId, newAgent, 'codex', reserved.generation)).changed, true);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, reserved.generation);
    }, { dbModule });
  });

  test('the extracted model-selection batch still persists and titles through the real worker', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'batch-ctm';
      const agent = 'batch-agent';
      addSession(d, ctmId, agent, 'codex');
      d.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, model_id)
        VALUES (?, 'session', 'codex', '[]', '', 'old-model')`).run(ctmId);
      let worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
      try {
        // The batch body moved into lib/storage/coding-session-model-store.js; this exercises the
        // real worker dispatch + real db (no stubbed producer/consumer) so the move is proven
        // behavior-preserving where it matters.
        const result = await worker.request('persistModelSelections', {
          generation: 3,
          intents: [{
            id: ctmId,
            agentType: 'codex',
            agentSessionId: agent,
            modelId: 'gpt-6-astra-high',
            modelProvider: 'openai',
            modelSelected: 'gpt-6-astra-high',
            modelSource: 'codex:link',
            modelObservedAt: 5,
            modelLastTurn: 'gpt-6-astra-high',
            liveLabel: '',
            title: '',
            capturedSignature: 'sig-1',
          }],
        });
        assert.equal(result.generation, 3);
        assert.equal(result.entries.length, 1);
        assert.equal(result.entries[0].modelPersisted, true);
        assert.equal(result.entries[0].capturedSignature, 'sig-1');
        assert.equal(result.entries[0].modelId, 'gpt-6-astra-high');
        assert.equal(result.entries[0].modelSource, 'codex:link');
        // The batch persists through db.updateCodingSessionModel, which writes the agent row's
        // model/model_selected/model_source/model_observed_at and the startup headline — it does
        // NOT write the agent row's provider (the typed model-state projector owns that column),
        // so the agent provider must stay at its legacy untouched value. Assert the ACTUAL
        // behavior; do not widen production semantics to satisfy a test.
        const row = d.prepare('SELECT * FROM agent_sessions WHERE agent_session_id=?').get(agent);
        assert.equal(row.model, 'gpt-6-astra-high');
        assert.equal(row.model_selected, 'gpt-6-astra-high');
        assert.equal(row.model_source, 'codex:link');
        assert.equal(row.model_observed_at, 5);
        assert.equal(row.model_provider, '', 'the batch never writes the agent-row provider');
        const startup = d.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id=?').get(ctmId);
        assert.equal(startup.model_id, 'gpt-6-astra-high');
        // startup_tasks.model_provider is an optional legacy column (db.js guards every write with
        // `columns.has('model_provider')`): assert the value only where the column exists.
        if (Object.hasOwn(startup, 'model_provider')) assert.equal(startup.model_provider, 'openai');
        // An empty batch is still a no-op that reports only the generation.
        assert.deepEqual(await worker.request('persistModelSelections', { generation: 4, intents: [] }), { generation: 4, entries: [] });
      } finally { if (worker) await worker.close(); }
    }, { dbModule });
  });

  test('the launch-generation operations commit and reload through real DB-owner IPC', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'ipc-ctm';
      const agent = 'ipc-agent';
      addSession(d, ctmId, agent, 'codex');
      const high = ownerOf(ctmId, agent, 'codex', OLD_TIMESTAMP_GENERATION);
      let worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
      try {
        const bound = await worker.request('bindCodingSessionModelState', { owner: high });
        assert.equal(bound.changed, true);
        const adopted = await worker.request('adoptCodingSessionModelOwner', {
          owner: ownerOf(ctmId, agent, 'codex', SURVIVING_HOST_GENERATION),
          options: { previousOwner: high, expectedRevision: bound.revision },
        });
        assert.equal(adopted.changed, true);
        assert.equal(adopted.state.processGeneration, SURVIVING_HOST_GENERATION);
        const reserved = await worker.request('reserveCodingSessionGeneration', { ctmSessionId: ctmId });
        assert.equal(reserved.generation, OLD_TIMESTAMP_GENERATION + 1);
        assert.deepEqual(launchRow(ctmId), {
          generation: OLD_TIMESTAMP_GENERATION + 1,
          retired_through_generation: OLD_TIMESTAMP_GENERATION,
          last_reserved_generation: OLD_TIMESTAMP_GENERATION + 1,
        });
        await worker.close(); worker = null;
        // A restarted owner thread reads the same durable counter.
        worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
        assert.equal((await worker.request('reserveCodingSessionGeneration', { ctmSessionId: ctmId })).generation,
          OLD_TIMESTAMP_GENERATION + 2);
      } finally { if (worker) await worker.close(); }
    }, { dbModule });
  });

  test('RED control (pre-v52 path): without the launch row the retired owner would still be accepted', async () => {
    await tempDb.withClonedDb(async () => {
      const d = coreDb();
      const ctmId = 'red-ctm';
      const agent = 'red-agent';
      addSession(d, ctmId, agent);
      const high = ownerOf(ctmId, agent, 'claude', OLD_TIMESTAMP_GENERATION);
      const bound = dbModule.bindCodingSessionModelState(high);
      const low = ownerOf(ctmId, agent, 'claude', SURVIVING_HOST_GENERATION);
      assert.equal(dbModule.adoptCodingSessionModelOwner(low, { previousOwner: high, expectedRevision: bound.revision }).changed, true);
      // Production store (launch row present): the retired owner is stale.
      assert.equal(dbModule.bindCodingSessionModelState(high).reason, 'stale');
      // Pre-v52 equivalent — no launch-generation table at all: the SAME late bind is accepted
      // and overwrites the adopted owner. This is the hole the fence closes.
      const preV52Store = createCodingSessionModelStore({
        getCoreDb: () => d,
        tableExists: (handle, name) => name !== LAUNCH_GENERATION_TABLE && tableExists(handle, name),
      });
      assert.equal(preV52Store.bind(high).changed, true);
      assert.equal(dbModule.getCodingSessionModelState(ctmId).processGeneration, OLD_TIMESTAMP_GENERATION);
      assert.equal(makeStore(d).reserve(ctmId).generation, OLD_TIMESTAMP_GENERATION + 1,
        'the durable counter still refuses to go backwards after that overwrite');
    }, { dbModule });
  });
});

describe('coding-session model runtime', () => {
  const modelState = () => ({
    ctmSessionId: 'runtime-ctm', agentType: 'claude', providerSessionId: 'runtime-agent',
    processGeneration: 1, revision: 0, selection: null, resolved: null, lastCompletedTurn: null,
  });
  const makeSession = () => ({
    id: 'runtime-ctm', cmd: 'claude', _claudeSessionId: 'runtime-agent', _modelProcessGeneration: 1,
  });
  const obs = (owner, value = 'claude-opus-4-8') => ({
    ...owner, kind: 'selection', value, providerId: null, selectionKind: 'policy', effort: null,
    source: 'hook:PostModelSwitch', observedAtMs: 100, sourceRevision: null, outcome: null,
  });

  test('serializes same-session commits and broadcasts only after owner commit', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const session = makeSession();
    const sessions = new Map([[session.id, session]]);
    let state = modelState(); let activeWrites = 0; let maxWrites = 0; let releasePersist;
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    const events = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        activeWrites += 1; maxWrites = Math.max(maxWrites, activeWrites); events.push('persist-start'); signalStarted();
        if (payload.observation.value === 'claude-opus-4-8') await new Promise((resolve) => { releasePersist = resolve; });
        state = { ...state, selection: { value: payload.observation.value, providerId: null, selectionKind: 'policy', effort: null,
          source: payload.observation.source, observedAtMs: payload.observation.observedAtMs, sourceRevision: null }, revision: state.revision + 1 };
        activeWrites -= 1; events.push('persist-commit');
        return { changed: true, revision: state.revision, state };
      },
      broadcast: () => events.push('broadcast'), reportDiagnostic: () => {},
    });
    const owner = runtime.snapshot(session, 'claude');
    const first = runtime.applyResult(session, { id: session.id, owner, observations: [obs(owner)] });
    await started;
    const second = runtime.applyResult(session, { id: session.id, owner, observations: [obs(owner, 'opusplan')] });
    assert.deepEqual(events, ['persist-start']);
    releasePersist();
    const [result, secondResult] = await Promise.all([first, second]);
    assert.equal(result.changed, true); assert.equal(secondResult.changed, true);
    assert.equal(maxWrites, 1);
    assert.deepEqual(events, ['persist-start', 'persist-commit', 'broadcast', 'persist-start', 'persist-commit', 'broadcast']);
    assert.equal(session.model_state.revision, 2);
  });

  test('explicit generation zero wins over createdAt and admits matching generation-zero hooks', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const session = { id: 'zero-runtime', cmd: 'claude', _claudeSessionId: 'zero-agent', _modelProcessGeneration: 0, createdAt: 99 };
    let state = { ctmSessionId: session.id, agentType: 'claude', providerSessionId: 'zero-agent', processGeneration: 0,
      revision: 0, selection: null, resolved: null, lastCompletedTurn: null };
    const seen = [];
    const runtime = createCodingSessionModelRuntime({ getSession: () => session,
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        const observation = payload.observation; const target = observation.kind === 'selection' ? 'selection' : observation.kind === 'resolved' ? 'resolved' : 'lastCompletedTurn';
        state = { ...state, [target]: { value: observation.value, providerId: observation.providerId, selectionKind: observation.selectionKind,
          effort: observation.effort, source: observation.source, observedAtMs: observation.observedAtMs, sourceRevision: observation.sourceRevision }, revision: state.revision + 1 };
        seen.push(observation); return { changed: true, revision: state.revision, state };
      }, broadcast: () => {}, reportDiagnostic: () => {},
    });
    assert.equal(runtime.snapshot(session, 'claude').processGeneration, 0);
    const outcome = await runtime.observeHook(session.id, 'claude', 'model', {
      session_id: 'zero-agent', process_generation: 0, hook_event_name: 'PostModelSwitch', requested_model: 'fable', to_model: 'claude-fable-5',
    });
    assert.equal(outcome.changed, true);
    assert.ok(seen.length > 0);
    assert.equal(seen[0].processGeneration, 0);
    assert.equal(runtime.snapshot({ ...session, _modelProcessGeneration: '', createdAt: undefined }, 'claude'), null);
  });

  test('latest observed concrete fact projects ahead of older resolved and turn facts', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const { reduceModelObservation } = require('../lib/coding-session-model-state');
    const session = makeSession(); let state = modelState();
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        const reduced = reduceModelObservation(state, payload.observation);
        state = reduced.state;
        return { changed: reduced.changed, revision: state.revision, state };
      },
      broadcast: (broadcastSession) => { broadcasts.push(broadcastSession); }, reportDiagnostic: () => {},
    });
    const owner = runtime.snapshot(session, 'claude');
    const resolved = { ...obs(owner, 'claude-opus-4-8'), selectionKind: 'concrete', providerId: 'old-provider', observedAtMs: 10 };
    const turn = { ...obs(owner, 'claude-sonnet-4-7'), kind: 'completed-turn', selectionKind: 'concrete', providerId: null,
      source: 'transcript:turn', observedAtMs: 20, outcome: 'completed', effort: 'high' };
    await runtime.applyResult(session, { id: session.id, owner, observations: [resolved, turn] });
    assert.equal(session.model_id, 'claude-sonnet-4-7');
    assert.equal(session.model_provider, '');
    assert.equal(session.model_source, 'transcript:turn');
    assert.equal(session.model_effort, 'high');
    const selected = { ...obs(owner, 'claude-opus-5'), selectionKind: 'concrete', providerId: null, observedAtMs: 30 };
    await runtime.applyResult(session, { id: session.id, owner, observations: [selected] });
    assert.equal(session.model_id, 'claude-opus-5');
    assert.equal(session.model_provider, '');
    assert.equal(session.model_source, 'hook:PostModelSwitch');
  });

  test('stale transcript identity facts do not block an independent newer completed turn', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const { reduceModelObservation } = require('../lib/coding-session-model-state');
    const session = makeSession(); const owner = { ...modelState() }; let state = modelState();
    for (const observation of [
      { ...obs(owner), value: 'claude-opus-4-8', observedAtMs: 100 },
      { ...obs(owner), kind: 'resolved', value: 'claude-opus-4-8', selectionKind: 'concrete', observedAtMs: 100 },
    ]) state = reduceModelObservation(state, observation).state;
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        const reduced = reduceModelObservation(state, payload.observation);
        if (reduced.changed) state = reduced.state;
        return { changed: reduced.changed, reason: reduced.rejected, revision: state.revision, state };
      },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
    const selection = { ...obs(owner, 'claude-sonnet-4-7'), source: 'transcript:identity', observedAtMs: 50 };
    const resolved = { ...selection, kind: 'resolved', selectionKind: 'concrete' };
    const completed = { ...selection, kind: 'completed-turn', selectionKind: 'concrete', source: 'transcript:turn',
      observedAtMs: 120, outcome: 'completed' };
    const result = await runtime.applyResult(session, { id: session.id, owner, observations: [selection, resolved, completed] });
    assert.equal(result.deferred, false);
    assert.equal(state.selection.value, 'claude-opus-4-8');
    assert.equal(state.resolved.value, 'claude-opus-4-8');
    assert.equal(state.lastCompletedTurn.value, 'claude-sonnet-4-7');
    assert.equal(state.revision, 3);
  });

  test('does not persist errored reads or observations from an old owner object/generation', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const first = makeSession(); const current = makeSession(); const sessions = new Map([[first.id, first]]);
    const ops = [];
    let reports = 0;
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op) => { ops.push(op); return { changed: false, revision: 0, state: modelState() }; },
      broadcast: () => {}, reportDiagnostic: () => { reports += 1; },
    });
    const owner = runtime.snapshot(first, 'claude');
    assert.equal((await runtime.applyResult(first, { id: first.id, owner, error: 'read unavailable', observations: [] })).deferred, true);
    assert.equal((await runtime.applyResult(first, { id: first.id, owner, error: 'read unavailable', observations: [] })).deferred, true);
    assert.equal(reports, 1, 'duplicate read failures are reported once until reconciliation succeeds');
    const oldOwner = runtime.snapshot(first, 'claude');
    current._modelProcessGeneration = 2; sessions.set(current.id, current);
    assert.equal((await runtime.applyResult(first, { id: first.id, owner: oldOwner, observations: [obs(oldOwner)] })).deferred, true);
    assert.deepEqual(ops, []);
    assert.equal(current.model_state, undefined);
  });

  test('queued observations recheck the captured session object and generation before committing', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const first = makeSession(); const current = makeSession(); const sessions = new Map([[first.id, first]]);
    let releasePersist; let persistCalls = 0;
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: 0, state: modelState() };
        persistCalls += 1;
        await new Promise((resolve) => { releasePersist = resolve; });
        return { changed: true, revision: 1, state: { ...modelState(), revision: 1, selection: { value: payload.observation.value,
          providerId: null, selectionKind: 'policy', effort: null, source: payload.observation.source, observedAtMs: 100, sourceRevision: null } } };
      },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
    const owner = runtime.snapshot(first, 'claude');
    const active = runtime.applyResult(first, { id: first.id, owner, observations: [obs(owner)] });
    await Promise.resolve();
    let queuedDone = false;
    const queued = runtime.applyResult(first, { id: first.id, owner, observations: [obs(owner, 'opusplan')] }).then((value) => { queuedDone = true; return value; });
    await Promise.resolve();
    assert.equal(queuedDone, false, 'the valid same-owner operation waits behind the active transaction');
    current._modelProcessGeneration = 2;
    sessions.set(current.id, current);
    releasePersist();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    assert.equal(activeResult.reason, 'superseded');
    assert.equal(queuedResult.reason, 'superseded');
    assert.equal(persistCalls, 1);
    assert.equal(current.model_state, undefined);
  });

  test('hook observations reject child and stale-generation payloads', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const session = makeSession(); const ops = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op) => { ops.push(op); return { changed: false, revision: 0, state: modelState() }; },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
    const stale = await runtime.observeHook(session.id, 'claude', 'model', {
      session_id: 'runtime-agent', process_generation: 0, hook_event_name: 'PostModelSwitch', requested_model: 'opusplan', to_model: 'claude-opus-4-8',
    });
    const child = await runtime.observeHook(session.id, 'claude', 'model', {
      session_id: 'runtime-agent', process_generation: 1, agent_id: 'child-agent', hook_event_name: 'PostModelSwitch', requested_model: 'opusplan',
    });
    assert.equal(stale.deferred, true);
    assert.equal(child.deferred, true);
    assert.equal((await runtime.observeHook(session.id, 'codex', 'model', { session_id: 'runtime-agent' })).reason, 'owner');
    assert.deepEqual(ops, []);
  });

  test('eight worst-case bounded native results fit the finite read-pool response budget', () => {
    const { MODEL_RESULT_PAGE_SIZE, MAX_MODEL_RESULT_BYTES } = require('../lib/coding-session-model-projection');
    const long = '\u0001'.repeat(256);
    const results = Array.from({ length: MODEL_RESULT_PAGE_SIZE }, (_, i) => ({
      id: long,
      sourceRevision: long,
      observations: Array.from({ length: 3 }, () => ({
        ctmSessionId: long, agentType: 'opencode', providerSessionId: long, processGeneration: 9007199254740000,
        kind: 'completed-turn', value: long, providerId: long, selectionKind: 'concrete', effort: long,
        source: long, observedAtMs: 9007199254740000, sourceRevision: long, outcome: 'completed',
      })),
      turnContext: { turnId: long, model: long, effort: long, outcome: 'completed', error: long,
        writableRoots: Array(16).fill(long), allowedDomains: Array(32).fill(long) },
      owner: { ctmSessionId: long, agentType: 'opencode', providerSessionId: long, processGeneration: i },
    }));
    assert.equal(MODEL_RESULT_PAGE_SIZE, 8);
    assert.ok(Buffer.byteLength(JSON.stringify({ results }), 'utf8') <= MAX_MODEL_RESULT_BYTES);
  });

  test('typed concrete custom wire IDs named auto/default remain projectable', () => {
    const { compatibilityModelFact } = require('../lib/coding-session-model-projection');
    const fact = { value: 'default', providerId: 'moonshotai', selectionKind: 'concrete', effort: null,
      source: 'opencode:session-store', observedAtMs: 20, sourceRevision: null };
    assert.equal(compatibilityModelFact({ resolved: fact, lastCompletedTurn: null, selection: null }), fact);
  });

  test('a policy or alias selection never headlines; only a concrete fact does', () => {
    const { compatibilityModelFact } = require('../lib/coding-session-model-projection');
    const asSelection = (selectionKind) => ({ value: 'opusplan', providerId: null, selectionKind, effort: null,
      source: 'hook:PostModelSwitch', observedAtMs: 10, sourceRevision: null });
    for (const selectionKind of ['policy', 'alias']) {
      assert.equal(compatibilityModelFact({ resolved: null, lastCompletedTurn: null, selection: asSelection(selectionKind) }), null,
        `${selectionKind}: a non-concrete selection must never become the compatibility headline`);
    }
    const concrete = { value: 'claude-astra-5', providerId: null, selectionKind: 'concrete', effort: null,
      source: 'hook:PostModelSwitch', observedAtMs: 10, sourceRevision: null };
    assert.equal(compatibilityModelFact({ resolved: null, lastCompletedTurn: null, selection: concrete }), concrete);
  });

  test('partial provider results commit valid facts, report bounded diagnostics, and remain deferred', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const session = makeSession(); let state = modelState(); let writes = 0; let broadcasts = 0; const diagnostics = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        writes += 1;
        state = { ...state, revision: state.revision + 1, selection: { value: payload.observation.value, providerId: null,
          selectionKind: 'policy', effort: null, source: payload.observation.source, observedAtMs: payload.observation.observedAtMs, sourceRevision: null } };
        return { changed: true, revision: state.revision, state };
      },
      broadcast: () => { broadcasts += 1; }, reportDiagnostic: (entry) => diagnostics.push(entry),
    });
    const owner = runtime.snapshot(session, 'claude');
    const outcome = await runtime.applyResult(session, {
      id: session.id, owner, partial: true,
      diagnostics: [{ errorCode: 'TRANSCRIPT_UNREADABLE', error: 'bounded detail' }],
      observations: [obs(owner, 'opusplan')],
    });
    assert.equal(outcome.deferred, true);
    assert.equal(outcome.reason, 'partial');
    assert.equal(state.selection.value, 'opusplan');
    assert.equal(session.model_state.revision, 1);
    assert.equal(writes, 1);
    assert.equal(diagnostics.length, 1);
    /*
     * (5): a partial read is now a PUBLIC semantic health state, so the write/broadcast
     * counters are no longer the contract. The load-bearing claims are: no model fact moved, no
     * malformed/unauthorized state is displayed, and a repeated identical failure is semantically silent.
     */
    const broadcastsAfterPartial = broadcasts;
    assert.ok(broadcastsAfterPartial >= 1, 'the partial read announced its bounded health state');
    await runtime.applyResult(session, { id: session.id, owner, error: 'fatal read', observations: [] });
    assert.equal(writes, 1, 'a fatal read writes nothing');
    assert.equal(state.selection.value, 'opusplan', 'and no malformed/unauthorized model state is displayed');
    assert.equal(session.model_state.revision, 1);
    const healthAfterFailure = runtime.publicFields(session).model_observation_health;
    assert.equal(healthAfterFailure.status, 'unavailable', 'the bounded current-owner failure health is published');
    assert.equal(healthAfterFailure.reason, 'provider_read_failed');
    const broadcastsAfterFailure = broadcasts;
    await runtime.applyResult(session, { id: session.id, owner, error: 'fatal read', observations: [] });
    assert.equal(broadcasts, broadcastsAfterFailure, 'a repeated identical failure publishes nothing new');
    assert.equal(runtime.publicFields(session).model_observation_health.reason, 'provider_read_failed');
  });

  test('repeated owner errors are diagnosed once until successful hydration clears the key', async () => {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const session = makeSession(); const diagnostics = []; let failed = true;
    const runtime = createCodingSessionModelRuntime({ getSession: () => session,
      requestOwner: async () => failed ? { reason: 'owner', state: null } : { changed: false, revision: 0, state: modelState() },
      reportDiagnostic: (entry) => diagnostics.push(entry), broadcast: () => {},
    });
    await runtime.hydrate(session); await runtime.hydrate(session);
    assert.equal(diagnostics.length, 1);
    failed = false; await runtime.hydrate(session); failed = true; await runtime.hydrate(session);
    assert.equal(diagnostics.length, 2);
  });

  test('durable model sync routes all four exact owners and keeps Codex titles model-write-free', async () => {
    const adoptedModelRoots = require('../lib/host-handoff').modelStorageRootsMetadata({ HOME: '/adopted/home', CODEX_HOME: '/adopted/codex', OPENCODE_DATA_DIR: '/adopted/opencode', API_KEY: 'private' }).modelStorageRoots;
    const sessions = new Map([
      ['sync-claude', { id: 'sync-claude', cmd: 'claude', _claudeSessionId: 'claude-root', _modelProcessGeneration: 3, jsonlPath: '/private/claude.jsonl' }],
      ['sync-codex', { id: 'sync-codex', cmd: 'codex', _claudeSessionId: 'codex-root', _providerResumeId: 'codex-resume', _modelProcessGeneration: 3, _codexTitleSynced: false }],
      ['sync-gemini', { id: 'sync-gemini', cmd: 'gemini', sessionToken: 'gemini-root', _modelProcessGeneration: 3,
        args: ['--model', 'launch-request-must-not-become-fact'], _launchEnvOverrides: { GEMINI_CLI_HOME: '/private/gemini', SECRET: 'private' } }],
      ['sync-opencode', { id: 'sync-opencode', cmd: 'opencode', agentSessionId: 'opencode-root', _modelProcessGeneration: 3,
        _launchEnvOverrides: adoptedModelRoots }],
    ]);
    const received = []; const committedResults = []; const titleBatches = [];
    const modelStateRuntime = {
      snapshot(session, agentType) {
        return { ctmSessionId: session.id, agentType,
          providerSessionId: session._claudeSessionId || session.agentSessionId || session.sessionToken,
          processGeneration: session._modelProcessGeneration };
      },
      async applyResult(session, result) {
        committedResults.push(result);
        session.model_state = { ctmSessionId: session.id, revision: 1 };
        session.model_id = 'ledger-model'; session.model_provider = 'native-provider';
        return { changed: true, deferred: false };
      },
    };
    const sync = lib.createCodingAgentModelSync({
      sessions, dbModule: {}, broadcastSessionList: () => {}, modelStateRuntime,
      resolveAgentModelsOffThread: async (items) => {
        received.push(...items);
        return items.map((item) => ({ id: item.id, owner: item.owner, observations: [], reason: 'unknown',
          ...(item.id === 'sync-codex' ? { codexTitle: 'Codex-owned-title' } : {}) }));
      },
      persistModelSelections: async (intents, options) => {
        titleBatches.push({ intents, options });
        return { generation: options.generation, entries: intents.map((intent) => ({ id: intent.id,
          generation: options.generation, capturedSignature: intent.capturedSignature,
          modelPersisted: false, titleApplied: true, title: intent.title, titleKind: 'provider', titleSynced: true })) };
      },
    });
    assert.deepEqual(sync.getSessionAgentModel(sessions.get('sync-gemini')), null);
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(received.length, 4);
    assert.deepEqual(received.map((item) => item.owner.agentType).sort(), ['claude', 'codex', 'gemini', 'opencode']);
    const codex = received.find((item) => item.id === 'sync-codex');
    assert.equal(codex.owner.providerSessionId, 'codex-root');
    assert.equal(codex.codexThreadId, 'codex-resume');
    const gemini = received.find((item) => item.id === 'sync-gemini');
    assert.equal(gemini.geminiTranscriptPath, '');
    assert.equal(gemini.modelName, undefined);
    assert.equal(gemini.providerEnv.GEMINI_CLI_HOME, '/private/gemini');
    assert.equal(gemini.providerEnv.SECRET, undefined);
    assert.equal(received.find((item) => item.id === 'sync-opencode').providerEnv.OPENCODE_DATA_DIR, '/adopted/opencode');
    assert.equal(received.find((item) => item.id === 'sync-opencode').providerEnv.HOME, '/adopted/home');
    assert.equal(received.find((item) => item.id === 'sync-opencode').providerEnv.API_KEY, undefined);
    assert.equal(committedResults.length, 4);
    assert.equal(titleBatches.length, 1);
    assert.equal(titleBatches[0].intents[0].title, 'Codex-owned-title');
    assert.equal(titleBatches[0].intents[0].modelId, undefined, 'title owner op carries no legacy model write');
    assert.equal(sessions.get('sync-codex').label, 'Codex: Codex-owned-title');
  });

  test('durable model sync retries provider errors on the next tick without signature caching', async () => {
    const session = { id: 'sync-error', cmd: 'codex', _claudeSessionId: 'codex-error-root', _modelProcessGeneration: 5, _codexTitleSynced: true };
    const sessions = new Map([[session.id, session]]); let reads = 0; let applies = 0;
    const modelStateRuntime = {
      snapshot(s, agentType) { return { ctmSessionId: s.id, agentType, providerSessionId: s._claudeSessionId, processGeneration: s._modelProcessGeneration }; },
      async applyResult() { applies += 1; return { changed: false, deferred: true, reason: 'read' }; },
    };
    const sync = lib.createCodingAgentModelSync({
      sessions, dbModule: {}, modelStateRuntime, broadcastSessionList: () => {},
      resolveAgentModelsOffThread: async (items) => { reads += 1; return items.map((item) => ({ id: item.id, owner: item.owner, observations: [], reason: 'database_error', error: 'read failed' })); },
    });
    await sync.syncCodingSessionModelsOffThread();
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(reads, 2);
    assert.equal(applies, 2);
    assert.equal(session.model_id, undefined);
  });

  test('durable model sync does not cache partial provider reads as complete', async () => {
    const session = makeSession(); const sessions = new Map([[session.id, session]]);
    let reads = 0; let applies = 0;
    const owner = { ctmSessionId: session.id, agentType: 'claude', providerSessionId: 'runtime-agent', processGeneration: 1 };
    const sync = lib.createCodingAgentModelSync({
      sessions, dbModule: {}, broadcastSessionList: () => {},
      modelStateRuntime: {
        snapshot: () => owner,
        async applyResult() { applies += 1; return { changed: applies > 1, deferred: applies === 1, reason: applies === 1 ? 'partial' : undefined }; },
      },
      resolveAgentModelsOffThread: async (items) => {
        reads += 1;
        return items.map((item) => ({ id: item.id, owner: item.owner, observations: [], reason: 'unknown',
          ...(reads === 1 ? { partial: true, diagnostics: [{ errorCode: 'TURN_SOURCE_UNAVAILABLE', error: 'bounded' }] } : {}) }));
      },
    });
    await sync.syncCodingSessionModelsOffThread();
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(reads, 2);
    assert.equal(applies, 2);
  });
});

/*
 * Captured host adoption. The scenario is the live defect — a SURVIVING provider
 * process whose real generation is a small counter (257) against a historical timestamp-scale
 * model-state value (1791984112324) — driven through the REAL store (db.js) and the REAL runtime,
 * with the only permitted repair being the privately registered host-adoption grant.
 */
describe('captured host adoption', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const { LAUNCH_GENERATION_TABLE } = require('../lib/storage/coding-session-generation-store');

  const OLD_TIMESTAMP_GENERATION = 1735689600000;
  const HOST_GENERATION = 257;

  const recipe = (ctmSessionId, processGeneration, providerThreadId, harness = 'claude-code') => ({
    version: 1, ctmSessionId, processGeneration, harness, providerThreadId,
    routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId: null,
  });

  function addAgentRow(core, ctmId, agentId, provider = 'claude', model = '') {
    core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, model) VALUES (?, ?, ?, ?)')
      .run(agentId, ctmId, provider, model);
  }

  function addSession(core, ctmId, agentId, provider = 'claude') {
    core.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ctmId, provider, ctmId);
    addAgentRow(core, ctmId, agentId, provider);
  }

  /*
   * A live host session carrying BOTH halves of one exact session/generation/thread receipt (the
   * adapter's copy and the session's own copy) plus the generation the runtime snapshots. Valid
   * adoption requires the pair to agree, so a fixture that omits either half is not a valid
   * positive case.
   */
  function hostSession(id, thread, generation, { agent = 'claude', recipeOverrides = {}, adapterOverrides = {}, sessionOverrides = {} } = {}) {
    const harness = agent === 'codex' ? 'codex-cli' : 'claude-code';
    const receipt = { ...recipe(id, generation, thread, harness), ...recipeOverrides };
    return {
      id, cmd: agent,
      ptyProcess: { modelProcessGeneration: generation, modelExecutionRecipe: receipt, ...adapterOverrides },
      _modelProcessGeneration: generation, _launchPlanGeneration: generation,
      _modelExecutionRecipe: receipt, createdAt: 5,
      ...(agent === 'codex' ? { _providerResumeId: thread } : { _claudeSessionId: thread }),
      ...sessionOverrides,
    };
  }

  // The runtime talks to the owner through exactly the two raw, synchronous db.js exports the
  // design names — never through a main-thread SQL handle.
  function ownerRequests(sessionId) {
    const ops = [];
    return {
      ops,
      requestOwner: async (op, payload) => {
        ops.push(op);
        if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
        if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
        if (op === 'persistCodingSessionModelObservation') return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        throw new Error(`unexpected owner op ${op} for ${sessionId}`);
      },
    };
  }

  // A CONCRETE fact with a source this harness really emits: `selectionKind: 'policy'/'alias'`
  // never headlines (lib/coding-session-model-projection.js), so a policy-only fixture would make
  // every compatibility assertion below vacuous.
  const observation = (owner, value, { source = 'hook:PostModelSwitch', observedAtMs = 100, selectionKind = 'concrete' } = {}) => ({
    ...owner, kind: 'selection', value, providerId: null, selectionKind, effort: null,
    source, observedAtMs, sourceRevision: null, outcome: null,
  });

  /*
   * gap 2: the REAL applier composition for these cases -- `syncCodingSessionModelsOffThread`
   * -> runtime.applyResult -> the real db owner exports -> the main-thread progress observer. The collector
   * and the store are the production ones; the only injected behaviour is a park point on an ACTUAL owner
   * request so a privileged proof can be revoked/replaced while it is genuinely in flight.
   */
  function applierHarness(host, { onOwner } = {}) {
    const { collectNativeModelObservations } = require('../workers/read-pool-model-collector');
    const sessions = new Map([[host.id, host]]);
    const ops = []; const broadcasts = []; const ticks = []; const outcomes = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: (sessionId) => sessions.get(sessionId),
      requestOwner: async (op, payload) => {
        ops.push(op);
        if (typeof onOwner === 'function') await onOwner(op, payload);
        if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
        if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
        return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
      },
      broadcast: (sessionArg) => broadcasts.push(sessionArg),
      reportDiagnostic: () => {},
    });
    const apply = runtime.applyResult.bind(runtime);
    runtime.applyResult = async (sessionArg, result, ...rest) => {
      const outcome = await apply(sessionArg, result, ...rest);
      outcomes.push({ result, outcome });
      return outcome;
    };
    const sync = lib.createCodingAgentModelSync({
      sessions,
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      modelStateRuntime: runtime,
      modelSyncNow: () => 1000,
      persistModelSelections: async () => ({ entries: [], generation: 0 }),
      mustResolve: () => true,
      resolveAgentModelsOffThread: async (items) => {
        const results = collectNativeModelObservations(items, { homeDir: host._launchEnvOverrides.HOME });
        ticks.push({ items: JSON.parse(JSON.stringify(items)), results: JSON.parse(JSON.stringify(results)) });
        return results;
      },
    });
    return { sessions, ops, broadcasts, ticks, outcomes, runtime, sync };
  }

  // A REAL claude source for a host session, so the collector produces a page for it.
  function hostSource(hostThread) {
    const home = mkHome();
    const configDir = path.join(home, '.claude');
    const projects = path.join(configDir, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    const transcript = path.join(projects, `${hostThread}.jsonl`);
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'attachment', sessionId: hostThread, timestamp: '2026-04-01T00:00:00.000Z', uuid: 'id-1',
        attachment: { type: 'model', identity: { modelId: 'claude-opus-5' } } }),
      JSON.stringify({ type: 'assistant', sessionId: hostThread, timestamp: '2026-04-01T00:00:01.000Z', uuid: 'turn-1',
        message: { model: 'claude-sonnet-5' } }),
    ].join('\n') + '\n');
    return { home, configDir, transcript };
  }

  test('a surviving host (257) adopts over a legacy timestamp owner, and the retired owner stays refused', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-survivor';
      const hostThread = 'host-thread-257';
      addSession(core, id, hostThread);
      // bind() refuses an owner whose provider thread has no agent_sessions row, so the retired
      // thread must be seeded too — otherwise the "legacy owner" setup below is silently a no-op.
      addAgentRow(core, id, 'legacy-thread');
      const legacyOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'legacy-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      const legacyBound = dbModule.bindCodingSessionModelState(legacyOwner);
      assert.equal(legacyBound.changed, true, 'the historical timestamp-scale owner is the starting state');
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION);

      const session = hostSession(id, hostThread, HOST_GENERATION);
      const adapter = session.ptyProcess;
      const sessions = new Map([[id, session]]);
      const broadcasts = [];
      const { ops, requestOwner } = ownerRequests(id);
      const runtime = createCodingSessionModelRuntime({
        getSession: (sessionId) => sessions.get(sessionId), requestOwner,
        broadcast: () => broadcasts.push('broadcast'), reportDiagnostic: () => {},
      });

      // the grant is PRIVATE — there is no session field, no client payload, and no way
      // for an ordinary resolver result to mint one.
      assert.equal(runtime.registerAdoptedOwner(session, { adapter, isCurrentOwner: () => true }), true);
      assert.equal(Object.keys(session).some((key) => /adopt/i.test(key)), false, 'no serializable adoption flag may exist on the session');

      const hostOwner = runtime.snapshot(session, 'claude');
      assert.equal(hostOwner.processGeneration, HOST_GENERATION);
      const outcome = await runtime.applyResult(session, { id, owner: hostOwner, observations: [observation(hostOwner, 'claude-astra-5')] });
      assert.equal(outcome.changed, true);
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), true, 'the surviving host adopts through the exact-CAS owner op');
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, HOST_GENERATION);
      assert.equal(session.model_id, 'claude-astra-5', 'the adopted owner projects');
      assert.equal(broadcasts.length, 1, 'adoption still publishes through the ordinary broadcast path');

      // The retired timestamp owner can never take the session back — not by numerical size.
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).reason, 'stale');
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, HOST_GENERATION);
      // A NEW provider lifetime must use a real reservation above the retired watermark…
      const reserved = dbModule.reserveCodingSessionGeneration(id);
      assert.ok(reserved.generation > HOST_GENERATION, 'a new lifetime reserves above the surviving host');
      assert.equal(dbModule.bindCodingSessionModelState({ ...legacyOwner, processGeneration: reserved.generation }).changed, true);
      // …while an un-reserved bigger number is not authority.
      const afterReserved = dbModule.reserveCodingSessionGeneration(id);
      assert.equal(dbModule.bindCodingSessionModelState({ ...legacyOwner, processGeneration: afterReserved.generation + 1000 }).reason, 'stale');
      assert.equal(core.prepare(`SELECT 1 FROM ${LAUNCH_GENERATION_TABLE} WHERE ctm_session_id = ?`).get(id) !== undefined, true);
    }, { dbModule });
  });

  test('ordinary polling with no grant NEVER calls adoption', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-no-grant';
      addSession(core, id, 'no-grant-thread');
      assert.equal(dbModule.bindCodingSessionModelState({
        ctmSessionId: id, agentType: 'claude', providerSessionId: 'no-grant-thread', processGeneration: OLD_TIMESTAMP_GENERATION,
      }).changed, true);
      const session = hostSession(id, 'no-grant-thread', HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => {}, reportDiagnostic: () => {} });
      const owner = runtime.snapshot(session, 'claude');
      const outcome = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-5')] });
      assert.equal(outcome.deferred, true, 'the numerical fence still refuses a lower unqualified owner');
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), false, 'no grant means no adoption call, ever');
    }, { dbModule });
  });

  test('a forged or foreign host receipt is rejected and leaves no authority behind', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-forged';
      const thread = 'forged-thread';
      addSession(core, id, thread);
      // A stored HIGH owner, so an un-granted apply for this session is genuinely stale: the only
      // thing that could publish here is a VALID adoption, and every case below must fail the ONE
      // condition it names rather than being rejected by an unrelated adapter-identity mismatch.
      assert.equal(dbModule.bindCodingSessionModelState({
        ctmSessionId: id, agentType: 'claude', providerSessionId: thread, processGeneration: OLD_TIMESTAMP_GENERATION,
      }).changed, true);
      const sessionLookup = new Map();
      const { ops, requestOwner } = ownerRequests(id);
      const runtime = createCodingSessionModelRuntime({ getSession: (sessionId) => sessionLookup.get(sessionId), requestOwner, broadcast: () => {}, reportDiagnostic: () => {} });
      const live = hostSession(id, thread, HOST_GENERATION);
      // A session object that is NOT what the runtime resolves for this id is not the live session.
      sessionLookup.set(id, live);
      const foreignObject = hostSession(id, thread, HOST_GENERATION);
      sessionLookup.set(id, live);
      assert.equal(runtime.registerAdoptedOwner(foreignObject, { adapter: foreignObject.ptyProcess, isCurrentOwner: () => true }), false, 'a foreign session object must grant nothing');
      // Every case builds its OWN valid session and then breaks exactly ONE condition, so the
      // grant is rejected by the named guard rather than by an unrelated identity mismatch. The
      // adapter passed in is always that session's own ptyProcess except where the case is
      // explicitly about a foreign adapter object.
      const brokenAdapter = (mutate) => () => {
        const session = hostSession(id, thread, HOST_GENERATION);
        mutate(session.ptyProcess, session);
        return { session, adapter: session.ptyProcess };
      };
      const brokenSession = (sessionOverrides) => () => {
        const session = hostSession(id, thread, HOST_GENERATION, { sessionOverrides });
        return { session, adapter: session.ptyProcess };
      };
      const cases = [
        ['a foreign adapter object', () => ({ session: live, adapter: { ...live.ptyProcess } })],
        ['a missing adapter', () => ({ session: live, adapter: null })],
        ['a revoked owner callback', () => ({ session: live, adapter: live.ptyProcess, isCurrentOwner: () => false })],
        ['a throwing owner callback', () => ({ session: live, adapter: live.ptyProcess, isCurrentOwner: () => { throw new Error('revoked'); } })],
        ['a zero adapter generation', brokenAdapter((adapter) => { adapter.modelProcessGeneration = 0; })],
        ['a fractional adapter generation', brokenAdapter((adapter) => { adapter.modelProcessGeneration = 1.5; })],
        ['a missing adapter recipe', brokenAdapter((adapter) => { delete adapter.modelExecutionRecipe; })],
        ['an adapter recipe for another CTM session', brokenAdapter((adapter) => { adapter.modelExecutionRecipe = recipe('someone-else', HOST_GENERATION, thread); })],
        ['an adapter recipe for another generation', brokenAdapter((adapter) => { adapter.modelExecutionRecipe = recipe(id, HOST_GENERATION + 1, thread); })],
        ['an adapter recipe for another harness', brokenAdapter((adapter) => { adapter.modelExecutionRecipe = recipe(id, HOST_GENERATION, thread, 'codex-cli'); })],
        ['an adapter recipe with a null provider thread', brokenAdapter((adapter) => { adapter.modelExecutionRecipe = recipe(id, HOST_GENERATION, null); })],
        ['a missing session recipe', brokenSession({ _modelExecutionRecipe: null })],
        ['a session receipt that disagrees with the adapter', () => {
          // Same owner tuple, valid receipt — only the transition differs from the adapter's copy.
          const session = hostSession(id, thread, HOST_GENERATION);
          session._modelExecutionRecipe = { ...session._modelExecutionRecipe, transitionId: 't-replaced' };
          return { session, adapter: session.ptyProcess };
        }],
        ['a session generation that disagrees with the receipt', brokenSession({ _modelProcessGeneration: HOST_GENERATION + 1 })],
        ['a session thread that disagrees with the receipt', brokenSession({ _claudeSessionId: 'other-thread' })],
      ];
      for (const [label, build] of cases) {
        const input = build();
        // Each case's session must be the one the runtime resolves for this id, so the failing
        // condition is the receipt/adapter/callback itself — never a foreign session object.
        sessionLookup.set(id, input.session);
        assert.equal(runtime.registerAdoptedOwner(input.session, { adapter: input.adapter, isCurrentOwner: input.isCurrentOwner || (() => true) }), false, `${label} must grant nothing`);
        const owner = runtime.snapshot(input.session, 'claude');
        const outcome = await runtime.applyResult(input.session, { id, owner, observations: [observation(owner, 'forged-model')] });
        assert.equal(outcome.changed, false, `${label}: nothing may be published`);
        assert.equal(ops.includes('adoptCodingSessionModelOwner'), false, `${label}: no adoption request may be issued`);
      }
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION, 'no case may move the stored owner');
    }, { dbModule });
  });

  test('a replacement of the session object or adapter during the await voids the grant and publishes nothing', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-replaced';
      const thread = 'replaced-thread';
      addSession(core, id, thread);
      addAgentRow(core, id, 'replaced-old-thread');
      dbModule.bindCodingSessionModelState({ ctmSessionId: id, agentType: 'claude', providerSessionId: 'replaced-old-thread', processGeneration: OLD_TIMESTAMP_GENERATION });
      const session = hostSession(id, thread, HOST_GENERATION);
      const sessions = new Map([[id, session]]);
      let broadcastCount = 0;
      let releaseBind;
      const bindGate = new Promise((resolve) => { releaseBind = resolve; });
      let enterBind;
      const bindEntered = new Promise((resolve) => { enterBind = resolve; });
      const ops = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (sessionId) => sessions.get(sessionId),
        requestOwner: async (op, payload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') { enterBind(); await bindGate; return dbModule.bindCodingSessionModelState(payload.owner, payload.options); }
          if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
          return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        },
        broadcast: () => { broadcastCount += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');
      const inFlight = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-5')] });
      // The replacement lands only AFTER the owner request has actually been ENTERED — never
      // racing a queue that may not have started at all.
      await bindEntered;
      session.ptyProcess = { ...session.ptyProcess };
      releaseBind();
      const outcome = await inFlight;
      assert.equal(outcome.changed, false);
      assert.equal(outcome.deferred, true);
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), false, 'a replaced adapter voids the grant before any adoption request');
      assert.equal(broadcastCount, 0, 'no late broadcast after the owner changed');
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION);
    }, { dbModule });
  });

  test('an already-current exact owner consumes the grant without a needless rebind', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-already-current';
      const thread = 'already-current-thread';
      addSession(core, id, thread);
      const owner = { ctmSessionId: id, agentType: 'claude', providerSessionId: thread, processGeneration: HOST_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(owner).changed, true);
      const session = hostSession(id, thread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => {}, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const outcome = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-6')] });
      assert.equal(outcome.changed, true);
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), false, 'an exact already-current owner needs no adoption write');
      assert.equal(session.model_id, 'claude-astra-6');
    }, { dbModule });
  });

  test('a same-harness different-thread owner clears the previous thread model facts', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-same-agent-new-thread';
      addSession(core, id, 'new-thread');
      addAgentRow(core, id, 'deepseek-thread', 'claude', 'deepseek-v4p1-flash');
      const oldOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'deepseek-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      dbModule.bindCodingSessionModelState(oldOwner);
      const saved = dbModule.persistCodingSessionModelObservation(
        dbModule.getCodingSessionModelState(id).revision,
        observation(oldOwner, 'deepseek-v4p1-flash'),
      );
      assert.equal(saved.changed, true);
      assert.equal(dbModule.getCodingSessionModelState(id).selection.value, 'deepseek-v4p1-flash');
      const adopted = dbModule.adoptCodingSessionModelOwner(
        { ctmSessionId: id, agentType: 'claude', providerSessionId: 'new-thread', processGeneration: HOST_GENERATION },
        { previousOwner: oldOwner, expectedRevision: saved.revision },
      );
      assert.equal(adopted.changed, true);
      assert.equal(adopted.state.selection, null, 'the old thread\'s model fact must not headline the new owner');
      assert.equal(adopted.state.processGeneration, HOST_GENERATION);
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?').get(id, 'new-thread').model, '');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?').get(id, 'deepseek-thread').model, 'deepseek-v4p1-flash',
        'the historical linked agent row is untouched');
    }, { dbModule });
  });

  test('a grant that is already invalid refuses BEFORE any owner request, so zero owner ops are issued', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-bad-grant';
      const thread = 'bad-grant-thread';
      addSession(core, id, thread);
      addAgentRow(core, id, 'bad-grant-old-thread');
      assert.equal(dbModule.bindCodingSessionModelState({
        ctmSessionId: id, agentType: 'claude', providerSessionId: 'bad-grant-old-thread', processGeneration: OLD_TIMESTAMP_GENERATION,
      }).changed, true);
      const session = hostSession(id, thread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      // The adapter is swapped BEFORE the apply even begins: the captured proof is already void.
      session.ptyProcess = { ...session.ptyProcess, modelProcessGeneration: HOST_GENERATION + 1 };
      const owner = runtime.snapshot(session, 'claude');
      const outcome = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-9')] });
      assert.equal(outcome.changed, false);
      assert.equal(outcome.deferred, true);
      assert.equal(outcome.reason, 'superseded');
      assert.deepEqual(ops, [], 'an invalid grant must issue ZERO owner requests — not even a bind');
      assert.equal(broadcasts, 0, 'an invalid grant publishes nothing');
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION);
    }, { dbModule });
  });

  test('a changed adapter receipt or adapter generation invalidates the grant after the bind, with no adoption and no publish', async () => {
    const mutators = [
      ['receipt', 'the adapter receipt was replaced', (session) => { session.ptyProcess.modelExecutionRecipe = recipe(session.id, HOST_GENERATION, 'different-thread'); }],
      ['generation', 'the adapter generation moved', (session) => { session.ptyProcess.modelProcessGeneration = HOST_GENERATION + 1; }],
    ];
    for (const [suffix, label, mutate] of mutators) {
      await tempDb.withClonedDb(async () => {
        const core = dbModule.dbFor('coding_session_model_state');
        const id = `adopt-adapter-change-${suffix}`;
        const thread = 'adapter-change-thread';
        addSession(core, id, thread);
        addAgentRow(core, id, 'adapter-change-old-thread');
        assert.equal(dbModule.bindCodingSessionModelState({
          ctmSessionId: id, agentType: 'claude', providerSessionId: 'adapter-change-old-thread', processGeneration: OLD_TIMESTAMP_GENERATION,
        }).changed, true);
        const session = hostSession(id, thread, HOST_GENERATION);
        const sessions = new Map([[id, session]]);
        let broadcasts = 0;
        let releaseBind;
        const bindGate = new Promise((resolve) => { releaseBind = resolve; });
        let enterBind;
        const bindEntered = new Promise((resolve) => { enterBind = resolve; });
        const ops = [];
        const runtime = createCodingSessionModelRuntime({
          getSession: (sessionId) => sessions.get(sessionId),
          requestOwner: async (op, payload) => {
            ops.push(op);
            if (op === 'bindCodingSessionModelState') { enterBind(); await bindGate; return dbModule.bindCodingSessionModelState(payload.owner, payload.options); }
            if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
            return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
          },
          broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
        });
        assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
        const owner = runtime.snapshot(session, 'claude');
        const inFlight = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-7')] });
        await bindEntered;
        mutate(session);
        releaseBind();
        const outcome = await inFlight;
        assert.equal(outcome.changed, false, label);
        assert.equal(outcome.deferred, true, label);
        assert.equal(ops.includes('adoptCodingSessionModelOwner'), false, `${label}: no adoption request may be issued`);
        assert.equal(broadcasts, 0, `${label}: no late broadcast`);
        assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION, `${label}: the stored owner is untouched`);
      }, { dbModule });
    }
  });

  test('a replacement that lands while an observation is being persisted never late-broadcasts', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-replaced-during-persist';
      const thread = 'persist-thread';
      addSession(core, id, thread);
      const owner = { ctmSessionId: id, agentType: 'claude', providerSessionId: thread, processGeneration: HOST_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(owner).changed, true);
      const session = hostSession(id, thread, HOST_GENERATION);
      const sessions = new Map([[id, session]]);
      let broadcasts = 0;
      let releasePersist;
      const persistGate = new Promise((resolve) => { releasePersist = resolve; });
      let enterPersist;
      const persistEntered = new Promise((resolve) => { enterPersist = resolve; });
      const ops = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (sessionId) => sessions.get(sessionId),
        requestOwner: async (op, payload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
          enterPersist(); await persistGate;
          return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        },
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const inFlight = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-8')] });
      await persistEntered;
      // A replacement PTY lands while the persistence await is in flight.
      session.ptyProcess = { ...session.ptyProcess };
      releasePersist();
      const outcome = await inFlight;
      assert.equal(outcome.changed, false);
      assert.equal(outcome.deferred, true);
      assert.equal(outcome.reason, 'superseded');
      assert.equal(ops.filter((op) => op === 'persistCodingSessionModelObservation').length, 1);
      assert.equal(broadcasts, 0, 'the consumed proof still vetoes the final publish');
    }, { dbModule });
  });

  test('a refused adoption CAS never retargets an ordinary bind at the unrelated owner stored now', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-cas-refused';
      const thread = 'cas-host-thread';
      addSession(core, id, thread);
      addAgentRow(core, id, 'cas-legacy-thread');
      addAgentRow(core, id, 'cas-unrelated-thread');
      const legacyOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'cas-legacy-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).changed, true);
      const session = hostSession(id, thread, HOST_GENERATION);
      const ops = [];
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'adoptCodingSessionModelOwner') {
            // An UNRELATED same-generation owner write lands between the bind and the CAS: the
            // exact prior tuple + revision the runtime captured no longer matches the store.
            const unrelated = dbModule.adoptCodingSessionModelOwner(
              { ctmSessionId: id, agentType: 'claude', providerSessionId: 'cas-unrelated-thread', processGeneration: HOST_GENERATION },
              { previousOwner: legacyOwner, expectedRevision: payload.options.expectedRevision },
            );
            assert.equal(unrelated.changed, true, 'the interleaved write must itself succeed');
            return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
          }
          return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        },
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');
      const outcome = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-4')] });
      assert.equal(outcome.changed, false);
      assert.equal(outcome.deferred, true);
      assert.equal(outcome.reason, 'owner');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner'],
        'a refused CAS must never fall through to a second ordinary bind');
      // (5): the refused CAS is a bounded STORE failure for the CURRENT owner -- announced
      // once, with no malformed/unauthorized model state displayed and no privileged retry.
      assert.equal(broadcasts, 1, 'the bounded current-owner store failure is announced exactly once');
      const casHealth = runtime.publicFields(session).model_observation_health;
      assert.equal(casHealth.status, 'unavailable');
      assert.equal(casHealth.reason, 'model_store_unavailable',
        'a bounded store classification, never a malformed provider observation');
      const stored = dbModule.getCodingSessionModelState(id);
      assert.equal(stored.providerSessionId, 'cas-unrelated-thread', 'the unrelated owner is not overwritten by a fallback');
      assert.equal(stored.processGeneration, HOST_GENERATION);
    }, { dbModule });
  });

  test('a Codex host receipt adopts and its newer model fact headlines over the retired thread fact', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-codex';
      const hostThread = 'codex-host-thread';
      addSession(core, id, hostThread, 'codex');
      addAgentRow(core, id, 'codex-legacy-thread', 'codex', 'gpt-6.1-sol');
      const legacyOwner = { ctmSessionId: id, agentType: 'codex', providerSessionId: 'codex-legacy-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).changed, true);
      const saved = dbModule.persistCodingSessionModelObservation(
        dbModule.getCodingSessionModelState(id).revision,
        observation(legacyOwner, 'gpt-6.1-sol', { source: 'codex:thread-settings' }),
      );
      assert.equal(saved.changed, true);
      const session = hostSession(id, hostThread, HOST_GENERATION, { agent: 'codex' });
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'codex');
      assert.equal(owner.providerSessionId, hostThread);
      const outcome = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'gpt-6-astra', { source: 'codex:thread-settings' })] });
      assert.equal(outcome.changed, true);
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), true);
      assert.equal(broadcasts, 1);
      const stored = dbModule.getCodingSessionModelState(id);
      assert.equal(stored.processGeneration, HOST_GENERATION);
      assert.equal(stored.providerSessionId, hostThread);
      assert.equal(stored.selection.value, 'gpt-6-astra');
      assert.equal(session.model_id, 'gpt-6-astra', 'the adopted Codex owner headlines its own model');
      assert.equal(core.prepare('SELECT model, model_source FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?').get(id, hostThread).model, 'gpt-6-astra',
        'the adopted Codex thread row carries its own new model fact');
      assert.equal(core.prepare('SELECT model FROM agent_sessions WHERE ctm_session_id=? AND agent_session_id=?').get(id, 'codex-legacy-thread').model, 'gpt-6.1-sol',
        'the retired Codex thread keeps its own history');
    }, { dbModule });
  });

  test('a reservation made before an adoption stays admissible afterwards', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-pending-reservation';
      const thread = 'pending-reservation-thread';
      addSession(core, id, thread);
      addAgentRow(core, id, 'pending-legacy-thread');
      const legacyOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'pending-legacy-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).changed, true);
      // A NEWER lifetime reserved its generation BEFORE the surviving host was adopted.
      const reserved = dbModule.reserveCodingSessionGeneration(id);
      assert.ok(reserved.generation > OLD_TIMESTAMP_GENERATION);
      const session = hostSession(id, thread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => {}, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');
      assert.equal((await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-3')] })).changed, true);
      assert.equal(ops.includes('adoptCodingSessionModelOwner'), true);
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, HOST_GENERATION);
      // The pending reservation is still the authorized next owner …
      assert.equal(dbModule.bindCodingSessionModelState({
        ctmSessionId: id, agentType: 'claude', providerSessionId: thread, processGeneration: reserved.generation,
      }).changed, true, 'a pending future reservation survives the adoption it precedes');
      // … while the retired thread can never take the session back.
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).reason, 'stale');
    }, { dbModule });
  });

  test('a temporarily missing target agent mapping defers the adoption, and a later tick repairs it', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-missing-mapping';
      const hostThread = 'missing-mapping-host-thread';
      addSession(core, id, 'missing-mapping-hist-thread');
      const legacyOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'missing-mapping-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).changed, true);
      const session = hostSession(id, hostThread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');

      // The surviving host's agent_sessions row has NOT been written yet: the refusal changes
      // nothing (same prior tuple + revision), so the authority must survive for a later tick.
      const deferred = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-2')] });
      assert.equal(deferred.changed, false);
      assert.equal(deferred.deferred, true);
      assert.equal(deferred.reason, 'owner');
      assert.equal(broadcasts, 0, 'a deferred adoption publishes nothing');
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 1);
      assert.equal(dbModule.getCodingSessionModelState(id).processGeneration, OLD_TIMESTAMP_GENERATION, 'the historical owner is untouched');

      // The mapping lands; the next ordinary tick (no new grant, no new reservation) repairs it.
      addAgentRow(core, id, hostThread);
      const repaired = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-2')] });
      assert.equal(repaired.changed, true);
      assert.equal(broadcasts, 1);
      const stored = dbModule.getCodingSessionModelState(id);
      assert.equal(stored.processGeneration, HOST_GENERATION);
      assert.equal(stored.providerSessionId, hostThread);
      assert.equal(stored.selection.value, 'claude-astra-2');
      assert.equal(session.model_id, 'claude-astra-2');
    }, { dbModule });
  });

  // a prior tuple WITHOUT a top-level revision is not a
  // CAS. The store's ownerRow-absent branch answers `owner` with the historical state but no
  // top-level revision, and a session with no model state at all answers with no state either —
  // writing adopt({previousOwner:null,expectedRevision:null}) for those would be an INVALID
  // operation. The qualified proof is retained and the ordinary scheduler converges on a later
  // tick instead; the unrelated-CAS-conflict test above stays terminal.
  test('a store with NO prior model state defers without issuing an invalid CAS, and converges once the host is mapped', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-missing-state';
      const hostThread = 'missing-state-host-thread';
      // A linked agent row exists for the historical thread, but NOTHING has ever bound a model
      // state for this session — so bind() has no prior tuple AND no prior revision to CAS on.
      addSession(core, id, 'missing-state-hist-thread');
      assert.equal(dbModule.getCodingSessionModelState(id), null, 'the fixture must start with no model state');
      const session = hostSession(id, hostThread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');

      const deferred = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-5')] });
      assert.equal(deferred.changed, false);
      assert.equal(deferred.deferred, true);
      assert.equal(deferred.reason, 'owner');
      assert.equal(broadcasts, 0);
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 0,
        'no prior state/revision means no valid CAS — the runtime must not issue one');
      assert.deepEqual(ops, ['bindCodingSessionModelState']);

      // The host's agent row lands; the next ordinary tick repairs it with the SAME retained grant.
      addAgentRow(core, id, hostThread);
      const repaired = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-5')] });
      assert.equal(repaired.changed, true);
      assert.equal(broadcasts, 1);
      const stored = dbModule.getCodingSessionModelState(id);
      assert.equal(stored.processGeneration, HOST_GENERATION);
      assert.equal(stored.providerSessionId, hostThread);
      assert.equal(stored.selection.value, 'claude-astra-5');
      assert.equal(session.model_id, 'claude-astra-5');
    }, { dbModule });
  });

  test('a same-generation missing target row defers without an invalid CAS, and its later mapping repairs through adopt', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-same-generation-missing-row';
      const hostThread = 'same-generation-host-thread';
      addSession(core, id, 'same-generation-hist-thread');
      // The stored owner is at the SAME generation as the surviving host, so bind() does not take
      // its `stale` branch; the missing agent_sessions row makes it answer `owner` with the state
      // but no top-level revision.
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'same-generation-hist-thread', processGeneration: HOST_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true);
      const session = hostSession(id, hostThread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');

      const deferred = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-6')] });
      assert.equal(deferred.changed, false);
      assert.equal(deferred.deferred, true);
      assert.equal(deferred.reason, 'owner');
      assert.equal(broadcasts, 0);
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 0,
        'a prior tuple with no top-level revision is not a CAS — defer instead of writing one');
      assert.equal(dbModule.getCodingSessionModelState(id).providerSessionId, 'same-generation-hist-thread', 'the historical owner is untouched');

      // The mapping lands: the retained proof drives ONE exact-CAS adoption and the fact persists.
      addAgentRow(core, id, hostThread);
      const repaired = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-6')] });
      assert.equal(repaired.changed, true);
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 1,
        'the deferred proof is still valid, so the retry adopts exactly once');
      assert.equal(broadcasts, 1);
      const stored = dbModule.getCodingSessionModelState(id);
      assert.equal(stored.providerSessionId, hostThread);
      assert.equal(stored.processGeneration, HOST_GENERATION);
      assert.equal(stored.selection.value, 'claude-astra-6');
      assert.equal(session.model_id, 'claude-astra-6');
    }, { dbModule });
  });

  // only the TRANSIENT `owner` refusal with an unchanged
  // prior tuple/revision may retain the captured proof. A terminal refusal — the store's revision
  // overflow answers `invalid` with the same prior tuple/revision — must consume it, or every later
  // ordinary tick re-issues a privileged adoption that can never succeed.
  test('a terminal (revision-overflow) adoption refusal consumes the grant, and the next ordinary poll issues no adoption', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-revision-overflow';
      const hostThread = 'overflow-host-thread';
      addSession(core, id, 'overflow-hist-thread');
      addAgentRow(core, id, hostThread);
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'overflow-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true);
      // The row is at the top of the integer range: adopt's `revision + 1` can never be safe, so the
      // store refuses with reason 'invalid' and the SAME prior tuple/revision it was handed.
      core.prepare('UPDATE coding_session_model_state SET revision = ? WHERE ctm_session_id = ?')
        .run(Number.MAX_SAFE_INTEGER, id);
      const session = hostSession(id, hostThread, HOST_GENERATION);
      const { ops, requestOwner } = ownerRequests(id);
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');

      const refused = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-7')] });
      assert.equal(refused.changed, false);
      assert.equal(refused.deferred, true);
      assert.equal(refused.reason, 'invalid', 'the terminal refusal is reported, not retried');
      // (5): the bounded CURRENT-owner store failure is announced once; no model headline.
      assert.equal(broadcasts, 1, 'the bounded store failure is announced exactly once');
      assert.equal(runtime.publicFields(session).model_observation_health.status, 'unavailable');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'model_store_unavailable');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner']);
      assert.equal(dbModule.getCodingSessionModelState(id).revision, Number.MAX_SAFE_INTEGER, 'the refused adoption wrote nothing');
      assert.equal(dbModule.getCodingSessionModelState(id).providerSessionId, 'overflow-hist-thread');

      // The next ordinary tick has no grant left: it binds, then reports the numeric fence. No second
      // privileged attempt, and still nothing published.
      const next = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-7')] });
      assert.equal(next.changed, false);
      assert.equal(next.deferred, true);
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 1,
        'a consumed grant is never retried by ordinary polling');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner', 'bindCodingSessionModelState']);
      // (5): one bounded current-owner store-failure announcement, and the identical repeated
      // refusal is semantically silent (so the counter does not grow on the poll).
      assert.equal(broadcasts, 1, 'the bounded store failure is announced exactly once');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'model_store_unavailable');
      assert.equal(session.model_id, undefined, 'a refused adoption publishes no model headline');
    }, { dbModule });
  });

  test('a THROWN terminal generation-invalid from adoption consumes the grant, rolls the write back and is never retried', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const launchCore = dbModule.dbFor(LAUNCH_GENERATION_TABLE);
      const id = 'adopt-generation-invalid';
      const hostThread = 'generation-invalid-host-thread';
      addSession(core, id, 'generation-invalid-hist-thread');
      addAgentRow(core, id, hostThread);
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'generation-invalid-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true);
      // A malformed RELATIONAL counter: the retirement watermark sits ABOVE the row's own counter,
      // so readLaunchGenerationRow() throws coding_model_generation_invalid. The ordinary lower bind
      // still answers `stale` from the numerical branch (it never reads this row for a lower
      // generation), but adopt() reaches applyGenerationAdoption() INSIDE its transaction, so the
      // throw rolls the whole model-state write back.
      launchCore.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation) VALUES (?, ?, ?, ?)`)
        .run(id, 10, 99, 0);
      const session = hostSession(id, hostThread, HOST_GENERATION);
      const ops = [];
      let thrownCode = '';
      const requestOwner = async (op, payload) => {
        ops.push(op);
        try {
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'adoptCodingSessionModelOwner') return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
          return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        } catch (error) {
          if (op === 'adoptCodingSessionModelOwner') thrownCode = String(error?.code || '');
          throw error;
        }
      };
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({ getSession: () => session, requestOwner, broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {} });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: session.ptyProcess, isCurrentOwner: () => true }), true);
      const owner = runtime.snapshot(session, 'claude');
      const before = dbModule.getCodingSessionModelState(id);

      const refused = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-8')] });
      assert.equal(refused.changed, false);
      assert.equal(refused.deferred, true);
      assert.equal(refused.reason, 'invalid', 'the thrown terminal code is reported as invalid, never as a retryable owner blip');
      assert.equal(thrownCode, 'coding_model_generation_invalid');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner']);
      assert.equal(broadcasts, 1, 'the bounded store failure is announced exactly once');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'model_store_unavailable');
      const after = dbModule.getCodingSessionModelState(id);
      assert.equal(after.providerSessionId, before.providerSessionId, 'the rolled-back adoption left the historical owner in place');
      assert.equal(after.processGeneration, before.processGeneration);
      assert.equal(after.revision, before.revision);
      assert.equal(launchCore.prepare(`SELECT generation, retired_through_generation FROM ${LAUNCH_GENERATION_TABLE} WHERE ctm_session_id = ?`).get(id).generation,
        10, 'the malformed launch row is untouched too');

      // The grant is spent: the next ordinary poll binds, reports the numeric fence and never issues
      // another privileged adoption.
      const next = await runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-8')] });
      assert.equal(next.changed, false);
      assert.equal(next.deferred, true);
      assert.equal(ops.filter((op) => op === 'adoptCodingSessionModelOwner').length, 1, 'a thrown terminal refusal is never retried');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner', 'bindCodingSessionModelState']);
      assert.equal(broadcasts, 1, 'the bounded store failure is announced exactly once');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'model_store_unavailable');
      assert.equal(session.model_id, undefined);
    }, { dbModule });
  });

  test('a revoked adoption callback cannot publish a failure for the await it was holding', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-revoked-proof';
      const hostThread = 'revoked-proof-thread';
      addSession(core, id, hostThread);
      addAgentRow(core, id, 'revoked-proof-legacy-thread');
      const legacyOwner = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'revoked-proof-legacy-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(legacyOwner).changed, true, 'the historical owner is the starting state');

      const session = hostSession(id, hostThread, HOST_GENERATION);
      const adapter = session.ptyProcess;
      let proofLive = true;
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      const ops = [];
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op) => {
          ops.push(op);
          if (op !== 'bindCodingSessionModelState') return dbModule.persistCodingSessionModelObservation(0, {});
          // The privileged attempt parks; the captured proof is revoked while it is in flight.
          entered(); await held;
          throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
        },
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter, isCurrentOwner: () => proofLive }), true);
      const owner = runtime.snapshot(session, 'claude');
      const pending = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-9')] });
      await reached;
      proofLive = false;
      release();
      const outcome = await pending;
      // (5): with the captured proof revoked, the outcome is truthfully SUPERSEDED -- it carries
      // no publishable failure category at all.
      assert.equal(outcome.reason, 'superseded', 'a revoked captured proof yields a superseded outcome');
      assert.equal(broadcasts, 0, 'a REVOKED privileged proof publishes no failure and no broadcast');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'owner_unavailable',
        'the session keeps its default unknown health, never a store failure from a dead proof');
      assert.deepEqual(ops, ['bindCodingSessionModelState'], 'and no privilege was re-minted or retried');
    }, { dbModule });
  });

  test('a terminal ADOPT rejection after the grant callback was revoked publishes no health', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const launchCore = dbModule.dbFor(LAUNCH_GENERATION_TABLE);
      const id = 'adopt-revoked-terminal';
      const hostThread = 'revoked-terminal-host-thread';
      addSession(core, id, hostThread);
      addAgentRow(core, id, 'revoked-terminal-hist-thread');
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'revoked-terminal-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true, 'the historical owner is the starting state');
      // A malformed relational counter makes adopt() throw the TERMINAL generation-invalid code.
      launchCore.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation) VALUES (?, ?, ?, ?)`)
        .run(id, 10, 99, 0);

      const session = hostSession(id, hostThread, HOST_GENERATION);
      const adapter = session.ptyProcess;
      let proofLive = true;
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      const ops = [];
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          // The ADOPT parks; the captured callback is revoked; then the store's TERMINAL refusal arrives
          // (whose catch CONSUMES the WeakMap entry before publishing).
          entered(); await held;
          return dbModule.adoptCodingSessionModelOwner(payload.owner, payload.options);
        },
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter, isCurrentOwner: () => proofLive }), true);
      const owner = runtime.snapshot(session, 'claude');
      const pending = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-10')] });
      await reached;
      proofLive = false;
      release();
      const outcome = await pending;
      // (5): a REVOKED captured proof makes the whole outcome superseded (the terminal refusal
      // is still consumed, but it is no longer a publishable failure for this owner).
      assert.equal(outcome.reason, 'superseded', 'a revoked captured proof yields a superseded outcome');
      assert.deepEqual(ops, ['bindCodingSessionModelState', 'adoptCodingSessionModelOwner']);
      assert.equal(broadcasts, 0,
        'a REVOKED captured grant publishes no failure even though the terminal catch consumed the map entry');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'owner_unavailable',
        'the session keeps its default unknown health');
    }, { dbModule });
  });

  test('a REPLACEMENT grant cannot authorize an OLD await failure', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-replacement-grant';
      const hostThread = 'replacement-grant-thread';
      addSession(core, id, hostThread);
      addAgentRow(core, id, 'replacement-grant-hist-thread');
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'replacement-grant-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true, 'the historical owner is the starting state');

      const session = hostSession(id, hostThread, HOST_GENERATION);
      const firstAdapter = session.ptyProcess;
      let firstLive = true;
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      const ops = [];
      let broadcasts = 0;
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op) => {
          ops.push(op);
          if (op !== 'bindCodingSessionModelState') return dbModule.persistCodingSessionModelObservation(0, {});
          entered(); await held;
          throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
        },
        broadcast: () => { broadcasts += 1; }, reportDiagnostic: () => {},
      });
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: firstAdapter, isCurrentOwner: () => firstLive }), true);
      const owner = runtime.snapshot(session, 'claude');
      const pending = runtime.applyResult(session, { id, owner, observations: [observation(owner, 'claude-astra-11')] });
      await reached;
      /*
       * A NEW adapter + a NEW live grant for the SAME core owner land while the old await is still in
       * flight. Only the object captured at ENTRY may authorize the old await's failure, so the
       * replacement must not rescue it.
       */
      const replacementAdapter = { modelProcessGeneration: HOST_GENERATION, modelExecutionRecipe: firstAdapter.modelExecutionRecipe };
      session.ptyProcess = replacementAdapter;
      firstLive = false;
      assert.equal(runtime.registerAdoptedOwner(session, { adapter: replacementAdapter, isCurrentOwner: () => true }), true,
        'the replacement grant is itself valid');
      release();
      const outcome = await pending;
      // (5): the old await is SUPERSEDED -- only the object captured at entry could have
      // authorized a failure, and it is no longer the map's grant.
      assert.equal(outcome.reason, 'superseded');
      assert.equal(broadcasts, 0, 'a REPLACEMENT grant never authorizes the old await: zero stale publication');
      assert.equal(runtime.publicFields(session).model_observation_health.reason, 'owner_unavailable');
      assert.deepEqual(ops, ['bindCodingSessionModelState'], 'and no privilege was re-minted for the old await');
    }, { dbModule });
  });

  test('REAL applier: a revoked captured proof is not republished by the collector health handoff (gap 2)', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const launchCore = dbModule.dbFor(LAUNCH_GENERATION_TABLE);
      const id = 'adopt-applier-revoked';
      const hostThread = 'applier-revoked-host-thread';
      addSession(core, id, hostThread);
      addAgentRow(core, id, 'applier-revoked-hist-thread');
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'applier-revoked-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true, 'the historical owner is the starting state');
      // A malformed relational counter: the ADOPT throws the TERMINAL generation-invalid code, whose catch
      // consumes the WeakMap entry before publishing.
      launchCore.prepare(`INSERT INTO ${LAUNCH_GENERATION_TABLE}
        (ctm_session_id, generation, retired_through_generation, last_reserved_generation) VALUES (?, ?, ?, ?)`)
        .run(id, 10, 99, 0);

      const source = hostSource(hostThread);
      const host = hostSession(id, hostThread, HOST_GENERATION, { sessionOverrides: {
        cwd: source.home, jsonlPath: source.transcript, type: 'pty',
        _launchEnvOverrides: { HOME: source.home, CLAUDE_CONFIG_DIR: source.configDir },
      } });
      const adapter = host.ptyProcess;
      let proofLive = true;
      let enteredFn = null; const reached = new Promise((resolve) => { enteredFn = resolve; });
      let releaseFn = null; const held = new Promise((resolve) => { releaseFn = resolve; });
      let parked = false;
      const h = applierHarness(host, {
        onOwner: async (op) => {
          if (parked || op !== 'adoptCodingSessionModelOwner') return;
          parked = true;
          enteredFn(); await held;
        },
      });
      assert.equal(h.runtime.registerAdoptedOwner(host, { adapter, isCurrentOwner: () => proofLive }), true,
        'precondition: a real qualified host grant is registered');
      const tick = h.sync.syncCodingSessionModelsOffThread();
      await reached;
      proofLive = false;                    // the captured proof is revoked while the adopt is in flight
      releaseFn();
      await tick;

      const outcome = h.outcomes.length ? h.outcomes[h.outcomes.length - 1].outcome : null;
      assert.ok(outcome, 'the applier observed a real outcome');
      /*
       * The OLD await: NOTHING may publish for it -- neither the immediate failure nor the collector
       * health handoff. (A NEW ordinary read after this point may legitimately publish a current-owner
       * store failure, so the zero claim is scoped to the held tick.)
       */
      assert.equal(h.broadcasts.length, 0,
        'ZERO OLD-context publication: neither the immediate failure nor the later collector handoff may publish');
      assert.equal(h.runtime.publicFields(host).model_observation_health.reason, 'owner_unavailable',
        'the session keeps its default unknown health');
      assert.equal(dbModule.getCodingSessionModelState(id).providerSessionId, 'applier-revoked-hist-thread',
        'and no adoption write landed');
      // No cursor / completion-cache change for the superseded OLD context.
      const broadcastsAfterOldTick = h.broadcasts.length;
      await h.sync.syncCodingSessionModelsOffThread();
      assert.ok(h.ticks.length >= 2, 'the ordinary follow-up probe really dispatched');
      assert.equal(h.ticks[1].items[0].modelScanCheckpoint, undefined, 'the old await stored no cursor');
      assert.ok(h.broadcasts.length >= broadcastsAfterOldTick,
        'a NEW ordinary read is allowed to publish for the current owner (only the OLD await is barred)');
    }, { dbModule });
  });

  test('REAL applier: a REPLACEMENT grant never authorizes the old await (gap 2)', async () => {
    await tempDb.withClonedDb(async () => {
      const core = dbModule.dbFor('coding_session_model_state');
      const id = 'adopt-applier-replaced';
      const hostThread = 'applier-replaced-host-thread';
      addSession(core, id, hostThread);
      addAgentRow(core, id, 'applier-replaced-hist-thread');
      const historical = { ctmSessionId: id, agentType: 'claude', providerSessionId: 'applier-replaced-hist-thread', processGeneration: OLD_TIMESTAMP_GENERATION };
      assert.equal(dbModule.bindCodingSessionModelState(historical).changed, true, 'the historical owner is the starting state');

      const source = hostSource(hostThread);
      const host = hostSession(id, hostThread, HOST_GENERATION, { sessionOverrides: {
        cwd: source.home, jsonlPath: source.transcript, type: 'pty',
        _launchEnvOverrides: { HOME: source.home, CLAUDE_CONFIG_DIR: source.configDir },
      } });
      const firstAdapter = host.ptyProcess;
      let firstLive = true;
      let enteredFn = null; const reached = new Promise((resolve) => { enteredFn = resolve; });
      let releaseFn = null; const held = new Promise((resolve) => { releaseFn = resolve; });
      let parked = false;
      const h = applierHarness(host, {
        onOwner: async (op) => {
          if (parked || op !== 'adoptCodingSessionModelOwner') return;
          parked = true;
          enteredFn(); await held;
          // The parked privileged request then fails as a TRANSPORT error.
          throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
        },
      });
      assert.equal(h.runtime.registerAdoptedOwner(host, { adapter: firstAdapter, isCurrentOwner: () => firstLive }), true,
        'precondition: the original grant is registered');
      const tick = h.sync.syncCodingSessionModelsOffThread();
      await reached;
      /*
       * A NEW adapter + a NEW live grant for the SAME core owner land while the old await is in flight.
       * The owner tuple, source and batch are all left untouched on purpose: only the privileged proof
       * changes, so no ordinary source fence may be credited with saving this.
       */
      const replacementAdapter = { modelProcessGeneration: HOST_GENERATION, modelExecutionRecipe: firstAdapter.modelExecutionRecipe };
      host.ptyProcess = replacementAdapter;
      firstLive = false;
      assert.equal(h.runtime.registerAdoptedOwner(host, { adapter: replacementAdapter, isCurrentOwner: () => true }), true,
        'the replacement grant is itself valid');
      releaseFn();
      await tick;

      // The OLD await may not adopt, project or publish anything...
      assert.equal(h.broadcasts.length, 0, 'the replacement grant never authorizes the OLD await: zero publication');
      assert.equal(h.runtime.publicFields(host).model_observation_health.reason, 'owner_unavailable',
        'and no store failure is published for the OLD await');
      assert.equal(dbModule.getCodingSessionModelState(id).providerSessionId, 'applier-replaced-hist-thread',
        'the OLD await performed no adoption write');
      /*
       * ...but the REPLACEMENT grant must SURVIVE that old await. An ordinary NEW probe has to find it still
       * qualified and perform a REAL adoption with real observations -- this is the positive half that
       * exposes an unconditional cleanup deletion of the map entry.
       */
      await h.sync.syncCodingSessionModelsOffThread();
      assert.ok(h.ticks.length >= 2, 'the ordinary follow-up probe really dispatched');
      assert.equal(h.ticks[1].items[0].modelScanCheckpoint, undefined, 'the OLD await stored no cursor');
      assert.ok(h.ops.filter((op) => op === 'adoptCodingSessionModelOwner').length >= 2,
        'the NEW probe really attempted the privileged adoption');
      const adopted = dbModule.getCodingSessionModelState(id);
      assert.equal(adopted.providerSessionId, hostThread, 'the still-qualified REPLACEMENT grant adopted');
      assert.equal(adopted.processGeneration, HOST_GENERATION);
      assert.ok(adopted.selection, 'and the follow-up committed real observations');
      assert.equal(h.runtime.publicFields(host).model_observation_health.status, 'current',
        'which makes the current owner healthy again');
      assert.ok(h.broadcasts.length > 0, 'and that legitimate current-owner publication is announced');
    }, { dbModule });
  });
});

// ── durable receipt + model evidence ──
// A native PostModelSwitch becomes a bounded durable receipt (its own telemetry write, on the
// EXISTING per-session queue) and, separately, model evidence whose cursor is that receipt's row
// id. Nothing here approves a model: requested_model:null creates no selection and no intent.
describe('native model switch receipts (real runtime + cloned DB/owner writer)', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const switchEvent = require('../lib/model-switch-event');
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const { buildOwner } = require('../lib/coding-session-model-owner');

  const addOwner = (core, ctmId, agentId, provider = 'claude') => {
    core.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ctmId, provider, ctmId);
    core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
      .run(agentId, ctmId, provider);
  };
  const ownerOf = (ctmSessionId, providerSessionId) => ({ ctmSessionId, agentType: 'claude', providerSessionId, processGeneration: 0 });
  const sessionOf = (o) => ({ id: o.ctmSessionId, cmd: 'claude', _claudeSessionId: o.providerSessionId, _modelProcessGeneration: o.processGeneration });

  // The production bridge + receiver boundary, minus the transport: capture, then stamp.
  function stamped(fields) {
    return switchEvent.stampModelSwitchReceipt(switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', ...fields,
    }));
  }

  function harness(o, overrides = {}) {
    const session = overrides.session || sessionOf(o);
    const sessions = new Map([[session.id, session]]);
    const broadcasts = []; const diagnostics = []; const selections = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => (op === 'bindCodingSessionModelState'
        ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
        : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation)),
      // The real extracted diagnostic writer, through the existing db export.
      persistSwitchEvent: overrides.persistSwitchEvent
        || ((event) => dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event)),
      broadcast: (s) => broadcasts.push(s),
      reportDiagnostic: (entry) => diagnostics.push(entry),
      onNativeSelection: (id, observation) => selections.push({ id, observation }),
    });
    return { session, sessions, broadcasts, diagnostics, selections, runtime };
  }

  const storedRows = (ctmId) => dbModule.getDomainDb('telemetry')
    .prepare("SELECT id, details_json FROM session_diagnostics WHERE session_id = ? AND event = 'model-switch' ORDER BY id ASC")
    .all(ctmId)
    .map((row) => ({ id: row.id, ...JSON.parse(row.details_json) }));

  test('a null-requested switch persists exactly one canonical receipt, keeps the nulls, and is safe when the adapter decodes nothing', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-1', 'agent-1');
      const o = ownerOf('ctm-1', 'agent-1');
      const h = harness(o);
      // `opusplan` is a POLICY, not a concrete model: the decoder emits ZERO observations. The
      // native evidence must still be persisted, with revision null.
      // The SAME stamped payload object is replayed below, so the receipt identity (and therefore the
      // canonical row id) is genuinely equal.
      const payload = stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        requested_model: null, from_model: null, to_model: 'opusplan', source: 'auto',
      });
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
      const stored = storedRows(o.ctmSessionId);
      assert.equal(stored.length, 1, 'valid no-observation switch evidence is persisted');
      assert.strictEqual(stored[0].requestedModel, null, 'requested_model:null survives durable storage');
      assert.strictEqual(stored[0].fromModel, null);
      assert.equal(stored[0].toModel, 'opusplan');
      assert.equal(stored[0].providerSource, 'auto');
      assert.equal(stored[0].hook, 'PostModelSwitch');
      assert.deepEqual(stored[0].owner, buildOwner(o), 'the captured canonical owner, not a client field');
      assert.strictEqual(stored[0].observationRevision, null);
      assert.ok(Number.isSafeInteger(stored[0].id) && stored[0].id > 0, 'a positive safe-integer row id');
      assert.equal(outcome.event.id, stored[0].id);
      assert.equal(h.session.model_switch_event.id, stored[0].id, 'the canonical row is the projected headline');
      assert.equal(h.session.model_switch_event.observationRevision, null);
      assert.equal(h.session.model_selected, undefined, 'requested_model:null creates no selection fact');
      assert.equal(h.selections.length, 0, 'and therefore no native-selection notification');
      /*
       * An ACCEPTED current-owner receipt with no model observation is a real
       * semantic change to the public EVENT, so it publishes exactly once -- while still projecting no
       * model selection and notifying nothing. An equal replay is silent.
       */
      assert.equal(h.broadcasts.length, 1, 'the accepted event publishes once');
      const replayOutcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
      assert.ok(replayOutcome, 'the replay settled');
      assert.equal(h.session.model_switch_event.id, stored[0].id, 'and the projected row is unchanged');
      assert.equal(h.broadcasts.length, 1, 'an equal replay is silent');
      assert.equal(h.selections.length, 0, 'still no native-selection notification');
    }, { dbModule });
  });

  test('a decoded switch uses the canonical row-id cursor and associates the resulting observationRevision', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-2', 'agent-2');
      const o = ownerOf('ctm-2', 'agent-2');
      const h = harness(o);
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: 'opus', source: 'command',
      }));
      const stored = storedRows(o.ctmSessionId);
      assert.equal(stored.length, 1);
      const state = dbModule.getCodingSessionModelState(o.ctmSessionId);
      assert.ok(Number.isSafeInteger(stored[0].observationRevision) && stored[0].observationRevision > 0,
        'the still-null revision was associated with the result revision the canonical cursor produced');
      assert.equal(stored[0].observationRevision, state.revision);
      assert.equal(state.selection.value, 'opus');
      assert.equal(state.selection.sourceRevision, String(stored[0].id), 'each PostModelSwitch observation carries the row-id cursor');
      assert.equal(state.resolved.value, 'claude-opus-5');
      assert.equal(state.resolved.sourceRevision, String(stored[0].id));
      assert.equal(h.session.model_switch_event.observationRevision, stored[0].observationRevision);
      assert.equal(h.session.model_switch_event.receivedAtMs, stored[0].receivedAtMs, 'the canonical receipt drives the headline');
      // A later replay must preserve the first non-null association.
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: 'opus', source: 'command',
        model_event_id: stored[0].evidenceId,
      }));
      assert.equal(storedRows(o.ctmSessionId).length, 1, 'the replay added no row');
    }, { dbModule });
  });

  test('a duplicate receipt returns the first retained row, a conflicting reuse is a typed refusal with no overwrite', async () => {
    await tempDb.withClonedDb(async () => {
      const base = {
        owner: ownerOf('ctm-3', 'agent-3'), hook: 'PostModelSwitch', providerSource: 'command',
        fromModel: 'claude-sonnet-5', toModel: 'claude-opus-5', requestedModel: 'opus',
        receivedAtMs: 1_700_000_000_000, observationRevision: null, evidenceId: '5e557374-5e55-4d77-87d0-91bf3da4c00a',
      };
      const first = dbModule.addSessionDiagnostic('ctm-3', 'model-switch', base);
      assert.equal(dbModule.getDomainDb('telemetry')
        .prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'ctm-3' AND event = 'model-switch'").get().n, 1);
      // A later delivery of the same id with the same semantics may fill only a NULL revision, and
      // it never moves the first receipt time.
      const replay = dbModule.addSessionDiagnostic('ctm-3', 'model-switch', {
        ...base, receivedAtMs: base.receivedAtMs + 60_000, observationRevision: 4,
      });
      assert.equal(replay.id, first.id);
      assert.equal(replay.receivedAtMs, base.receivedAtMs, 'replay never changes the first receipt time');
      assert.equal(replay.observationRevision, 4);
      assert.equal(dbModule.getDomainDb('telemetry')
        .prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'ctm-3' AND event = 'model-switch'").get().n, 1);
      // A nonnull association is never changed by a replay.
      const again = dbModule.addSessionDiagnostic('ctm-3', 'model-switch', { ...base, observationRevision: 9 });
      assert.equal(again.observationRevision, 4);
      // A reused id with conflicting semantic fields is a typed conflict, and nothing is overwritten.
      assert.throws(
        () => dbModule.addSessionDiagnostic('ctm-3', 'model-switch', { ...base, toModel: 'claude-haiku-5' }),
        (error) => error.code === 'model_switch_event_conflict',
      );
      assert.equal(storedRows('ctm-3')[0].toModel, 'claude-opus-5');
    }, { dbModule });
  });

  test('an invalid or mismatched special event is a typed refusal with no row; a mixed batch rejects only the bad entry', async () => {
    await tempDb.withClonedDb(async () => {
      const valid = {
        owner: ownerOf('ctm-4', 'agent-4'), hook: 'PostModelSwitch', providerSource: 'sdk',
        fromModel: null, toModel: 'claude-opus-5', requestedModel: null,
        receivedAtMs: 1_700_000_000_001, observationRevision: null, evidenceId: 'c9f0f895-fb98-4c4c-9abcdef01234',
      };
      // Outer sessionId must equal the validated event's own owner session id.
      assert.throws(() => dbModule.addSessionDiagnostic('some-other-session', 'model-switch', valid),
        (error) => error.code === 'model_switch_event_invalid' && error.reason === 'session_mismatch');
      assert.throws(() => dbModule.addSessionDiagnostic('ctm-4', 'model-switch', { ...valid, toModel: '' }),
        (error) => error.code === 'model_switch_event_invalid');
      assert.equal(storedRows('ctm-4').length, 0, 'a refused special event never writes a row');

      const result = dbModule.flushSessionDiagnostics([
        { sessionId: 'ctm-4', event: 'model-switch', details: { ...valid, toModel: '' } },
        { sessionId: 'ctm-4', event: 'model-switch', details: valid },
        { sessionId: 'ctm-4', event: 'model-switch', details: { ...valid, evidenceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', owner: ownerOf('ctm-9', 'agent-9') } },
        { sessionId: 'ctm-4', event: 'ordinary-evidence', details: { seq: 1 } },
      ]);
      assert.equal(result.inserted, 2, 'the valid switch receipt and the unrelated generic diagnostic both land');
      assert.equal(result.rejectedCount, 2);
      assert.ok(result.rejected.length <= 20, 'the rejection summary is bounded');
      assert.deepEqual(storedRows('ctm-4').map((row) => row.toModel), ['claude-opus-5']);
      assert.equal(dbModule.getDomainDb('telemetry')
        .prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'ctm-4' AND event = 'ordinary-evidence'").get().n, 1);
      // Batch and single agree: the same receipt replayed through either path is one row.
      dbModule.addSessionDiagnostic('ctm-4', 'model-switch', valid);
      assert.equal(storedRows('ctm-4').length, 1);
    }, { dbModule });
  });

  test('an older receipt replay cannot revert a newer switch fact or its evidence, even at a HIGHER receipt time', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-5', 'agent-5');
      const o = ownerOf('ctm-5', 'agent-5');
      const h = harness(o);
      const older = stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        to_model: 'claude-opus-5', source: 'command', model_event_id: '11111111-1111-4111-8111-111111111111',
      });
      const newerCaptured = switchEvent.captureNativeHookPayload({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        hook_event_name: 'PostModelSwitch',
        to_model: 'claude-haiku-5', source: 'command', model_event_id: '22222222-2222-4222-8222-222222222222',
      });
      const olderReceipt = switchEvent.getModelSwitchReceipt(older);
      // Deterministic DECREASING receipt time: the LATER durable row is delivered with an EARLIER
      // server receipt (a clock adjustment, or a queued hook that arrived late). Row-id ordering —
      // the same canonical cursor the hooks use — must still decide the fact and the headline.
      const newer = switchEvent.stampModelSwitchReceipt(newerCaptured, { now: () => olderReceipt.receivedAtMs - 60_000 });
      const newerReceipt = switchEvent.getModelSwitchReceipt(newer);
      assert.ok(newerReceipt.receivedAtMs < olderReceipt.receivedAtMs, 'sanity: the later receipt time is EARLIER');
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', older);
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', newer);
      const rows = storedRows(o.ctmSessionId);
      assert.equal(rows.length, 2);
      assert.equal(rows[1].id > rows[0].id, true, 'the later delivery is the later durable row');
      assert.ok(rows[1].receivedAtMs < rows[0].receivedAtMs, 'and it carries the EARLIER receipt time');
      assert.equal(h.session.model_id, 'claude-haiku-5');
      const headline = h.session.model_switch_event.id;
      assert.equal(headline, rows[1].id, 'the headline is the canonical row-id order, not the receipt-time order');
      // Replay the OLDER receipt after the newer one has committed.
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', older);
      assert.equal(storedRows(o.ctmSessionId).length, 2, 'the replay inserted nothing');
      assert.equal(h.session.model_id, 'claude-haiku-5', 'the model fact did not revert');
      assert.equal(h.session.model_source, 'hook:PostModelSwitch');
      assert.equal(h.session.model_switch_event.id, headline, 'the headline is still the newer durable row');
      const state = dbModule.getCodingSessionModelState(o.ctmSessionId);
      assert.equal(state.resolved.value, 'claude-haiku-5');
      assert.equal(state.resolved.sourceRevision, String(rows[1].id));
    }, { dbModule });
  });

  test('a persistence failure is an explicit deferred audit failure with a diagnostic and no projected evidence', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-6', 'agent-6');
      const o = ownerOf('ctm-6', 'agent-6');
      const h = harness(o, { persistSwitchEvent: () => Promise.reject(new Error('telemetry writer unavailable')) });
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        to_model: 'claude-opus-5', source: 'command',
      }));
      assert.equal(outcome.deferred, true);
      assert.equal(outcome.reason, 'audit');
      assert.equal(outcome.event, undefined, 'persistence is never claimed');
      assert.equal(storedRows(o.ctmSessionId).length, 0);
      assert.equal(h.session.model_switch_event, undefined);
      assert.ok(h.diagnostics.some((entry) => entry.reason === 'switch-audit-failed'), 'the failure is diagnosed');
    }, { dbModule });
  });

  test('a switch receipt with no trusted server receipt keeps the existing model behavior with an explicit unavailable-audit diagnostic', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-7', 'agent-7');
      const o = ownerOf('ctm-7', 'agent-7');
      const h = harness(o);
      // A payload that never passed through the receiver: no WeakMap entry exists for it.
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', {
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', source: 'command',
      });
      assert.equal(outcome.changed, true, 'existing model behavior is preserved');
      assert.equal(h.session.model_id, 'claude-opus-5');
      assert.equal(storedRows(o.ctmSessionId).length, 0, 'nothing durable is invented');
      assert.equal(h.session.model_switch_event, undefined);
      assert.ok(h.diagnostics.some((entry) => entry.reason === 'switch-audit-unavailable'));
    }, { dbModule });
  });

  test('a replacement landing during telemetry persistence issues zero bind/persist requests and zero replacement broadcasts', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-8', 'agent-8');
      const o = ownerOf('ctm-8', 'agent-8');
      const first = sessionOf(o);
      const sessions = new Map([[first.id, first]]);
      let releaseAudit; let writes = 0; const broadcasts = []; const diagnostics = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id),
        requestOwner: async (op, payload) => {
          writes += 1;
          return (op === 'bindCodingSessionModelState'
            ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
            : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation));
        },
        persistSwitchEvent: (event) => {
          const pending = new Promise((resolve) => { releaseAudit = () => resolve(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event)); });
          return pending;
        },
        broadcast: (s) => broadcasts.push(s),
        reportDiagnostic: (entry) => diagnostics.push(entry),
      });
      const running = runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        to_model: 'claude-opus-5', source: 'command',
      }));
      await Promise.resolve();
      // The provider process is replaced while the telemetry write is in flight.
      const replacement = { ...sessionOf(o), ptyProcess: { pid: 99 } };
      sessions.set(first.id, replacement);
      releaseAudit();
      const outcome = await running;
      assert.equal(outcome.reason, 'superseded');
      assert.equal(writes, 0, 'no model-owner bind/persist request was issued for the replacement');
      assert.equal(broadcasts.length, 0, 'no replacement broadcast');
      assert.equal(replacement.model_id, undefined);
      assert.equal(replacement.model_switch_event, undefined, 'a different owner is never projected onto a replacement');
      assert.ok(diagnostics.some((entry) => entry.reason === 'switch-superseded'));
      // The historical evidence itself is truthful and retained.
      assert.equal(storedRows(o.ctmSessionId).length, 1);
    }, { dbModule });
  });

  test('a pre-resolved later writer still cannot overtake the earlier queued switch event', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-9', 'agent-9');
      const o = ownerOf('ctm-9', 'agent-9');
      const h = harness(o, { persistSwitchEvent: null });
      let releaseFirst; let calls = 0;
      const order = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (id) => h.sessions.get(id),
        requestOwner: async (op, payload) => (op === 'bindCodingSessionModelState'
          ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
          : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation)),
        persistSwitchEvent: (event) => {
          /*
           * Finding 6: each accepted switch operation makes up to TWO writes — its initial receipt
           * (`observationRevision == null`) and the optional revision association after the model
           * facts commit. The order assertion must tell them apart; the association is NOT disabled.
           */
          const phase = event.observationRevision == null ? 'initial' : 'assoc';
          calls += 1;
          order.push(`start:${event.toModel}:${phase}`);
          if (calls === 1) {
            // Only the very first (initial) write is held; everything else is already resolved, so
            // the later writer's promise must still wait behind the earlier queued operation.
            return new Promise((resolve) => {
              releaseFirst = () => {
                order.push(`commit:${event.toModel}:${phase}`);
                resolve(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event));
              };
            });
          }
          order.push(`commit:${event.toModel}:${phase}`);
          return Promise.resolve(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event));
        },
        broadcast: () => {}, reportDiagnostic: () => {},
      });
      const first = runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0, to_model: 'claude-opus-5', source: 'command',
      }));
      await Promise.resolve();
      const second = runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0, to_model: 'claude-haiku-5', source: 'command',
      }));
      await Promise.resolve(); await Promise.resolve();
      assert.deepEqual(order, ['start:claude-opus-5:initial'], 'the later writer has not even started');
      releaseFirst();
      await Promise.all([first, second]);
      assert.deepEqual(order, [
        'start:claude-opus-5:initial', 'commit:claude-opus-5:initial',
        'start:claude-opus-5:assoc', 'commit:claude-opus-5:assoc',
        'start:claude-haiku-5:initial', 'commit:claude-haiku-5:initial',
        'start:claude-haiku-5:assoc', 'commit:claude-haiku-5:assoc',
      ], 'every first-event write finishes before the second event starts');
      const rows = storedRows(o.ctmSessionId);
      assert.equal(rows.length, 2);
      assert.equal(h.session.model_switch_event.id, rows[1].id, 'the headline is the later durable row');
    }, { dbModule });
  });

  test('the switch receipt rides the existing domain-routed runDbMutation op over real DB-owner IPC', async () => {
    await tempDb.withClonedDb(async () => {
      const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-10', 'agent-10');
      const o = ownerOf('ctm-10', 'agent-10');
      const event = switchEvent.validateModelSwitchEvent({
        owner: o, hook: 'PostModelSwitch', providerSource: 'picker', fromModel: null,
        toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1_700_000_000_002,
        observationRevision: null, evidenceId: '5e553539-5e55-4918-8c11-e2ffdbb2a827',
      });
      let worker = createDbOwnerWorkerClient({ dbPath: dbModule.getDbPath() });
      try {
        const row = await worker.request('runDbMutation', {
          action: 'addSessionDiagnostic', args: [o.ctmSessionId, 'model-switch', event],
        });
        assert.ok(Number.isSafeInteger(row.id) && row.id > 0, 'a real IPC round trip returns the canonical row');
        assert.strictEqual(row.requestedModel, null, 'explicit nulls survive the worker boundary');
        assert.strictEqual(row.fromModel, null);
        assert.equal(row.providerSource, 'picker');
        assert.deepEqual(row.owner, buildOwner(o));
        const replay = await worker.request('runDbMutation', {
          action: 'addSessionDiagnostic',
          args: [o.ctmSessionId, 'model-switch', {
            owner: row.owner, hook: row.hook, providerSource: row.providerSource, fromModel: row.fromModel,
            toModel: row.toModel, requestedModel: row.requestedModel, receivedAtMs: row.receivedAtMs,
            observationRevision: row.observationRevision, evidenceId: row.evidenceId,
          }],
        });
        assert.equal(replay.id, row.id, 'a replayed receipt is the same retained row, not a second one');
      } finally { if (worker) await worker.close(); }
      assert.equal(storedRows(o.ctmSessionId).length, 1);
    }, { dbModule });
  });

  test('a switch never promotes itself into approved intent, and requested_model:null creates no selection', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-11', 'agent-11');
      const o = ownerOf('ctm-11', 'agent-11');
      const h = harness(o);
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        requested_model: null, to_model: 'claude-opus-5', source: 'command',
      }));
      // A resolved fact is evidence, not a user instruction: no selection fact, no intent field.
      // The EXISTING projector contract reports "no selection" as null / '' — it is not changed here.
      assert.strictEqual(h.session.model_state.selection, null);
      assert.strictEqual(h.session.model_selected, '');
      assert.equal(h.selections.length, 0, 'no native-selection notification for a null request');
      assert.equal(h.session.model_intent, undefined);
      assert.equal(h.session.approved_model, undefined);
      // A real selection still reaches the EXISTING callback, unchanged in shape (owns intent).
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        requested_model: 'opus', to_model: 'claude-opus-5', source: 'picker',
      }));
      assert.equal(h.selections.length, 1);
      assert.equal(h.selections[0].id, o.ctmSessionId);
      assert.equal(h.selections[0].observation.kind, 'selection');
      assert.equal(h.selections[0].observation.value, 'opus');
      assert.equal(h.selections[0].observation.source, 'hook:PostModelSwitch');
    }, { dbModule });
  });

  test('the batched writer stores real canonical receipts: replay, fill-only-null revision, conflict isolation and mixed entries', async () => {
    await tempDb.withClonedDb(async () => {
      const o = ownerOf('ctm-12', 'agent-12');
      const base = {
        owner: o, hook: 'PostModelSwitch', providerSource: 'sdk', fromModel: null,
        toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1_700_000_000_100,
        observationRevision: null, evidenceId: 'aaaa1111-bbbb-4ccc-8ddd-eeee22223333',
      };
      const countEvent = (event) => dbModule.getDomainDb('telemetry')
        .prepare('SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = ? AND event = ?').get(o.ctmSessionId, event).n;

      const first = dbModule.flushSessionDiagnostics([
        { sessionId: o.ctmSessionId, event: 'model-switch', details: base },
        { sessionId: o.ctmSessionId, event: 'unrelated-evidence', details: { note: 'kept' } },
      ]);
      assert.equal(first.inserted, 2);
      assert.equal(first.sessionsSwept, 1);
      const stored = storedRows(o.ctmSessionId);
      assert.deepEqual(stored.map((row) => row.toModel), ['claude-opus-5'],
        'the batch persisted a canonical receipt, not the diagnostic event-name string');
      assert.deepEqual(stored[0].owner, buildOwner(o), 'the canonical owner is persisted by the batch');
      assert.strictEqual(stored[0].fromModel, null, 'nullable fields survive the batch');
      assert.strictEqual(stored[0].requestedModel, null);
      assert.equal(stored[0].providerSource, 'sdk');
      assert.equal(stored[0].receivedAtMs, base.receivedAtMs);
      assert.equal(countEvent('unrelated-evidence'), 1);

      // Identical replay: no second row, first receipt time preserved, only a NULL revision filled.
      const replay = dbModule.flushSessionDiagnostics([{
        sessionId: o.ctmSessionId, event: 'model-switch',
        details: { ...base, receivedAtMs: base.receivedAtMs + 5_000, observationRevision: 3 },
      }]);
      assert.equal(replay.inserted, 0, 'a replayed receipt inserts nothing');
      const replayRow = storedRows(o.ctmSessionId)[0];
      assert.equal(replayRow.id, stored[0].id);
      assert.equal(replayRow.receivedAtMs, base.receivedAtMs, 'the first receipt time is never moved');
      assert.equal(replayRow.observationRevision, 3);
      // A non-null association is never changed by a further replay.
      dbModule.flushSessionDiagnostics([{ sessionId: o.ctmSessionId, event: 'model-switch', details: { ...base, observationRevision: 9 } }]);
      assert.equal(storedRows(o.ctmSessionId)[0].observationRevision, 3);

      // Conflicting reuse is rejected inside the batch and never overwrites; the unrelated entry lands.
      const conflict = dbModule.flushSessionDiagnostics([
        { sessionId: o.ctmSessionId, event: 'model-switch', details: { ...base, toModel: 'claude-haiku-5' } },
        { sessionId: o.ctmSessionId, event: 'later-evidence', details: { note: 'kept' } },
      ]);
      assert.equal(conflict.inserted, 1, 'only the unrelated entry inserts');
      assert.equal(conflict.rejectedCount, 1);
      assert.equal(conflict.rejected[0].code, 'model_switch_event_conflict');
      assert.equal(storedRows(o.ctmSessionId).length, 1);
      assert.equal(storedRows(o.ctmSessionId)[0].toModel, 'claude-opus-5');
      assert.equal(countEvent('later-evidence'), 1);

      // Batch and single agree: the same receipt through the single path resolves to the same row.
      const single = dbModule.addSessionDiagnostic(o.ctmSessionId, 'model-switch', base);
      assert.equal(single.id, stored[0].id);
      assert.equal(single.toModel, 'claude-opus-5');
      assert.equal(single.observationRevision, 3);
    }, { dbModule });
  });

  test('a malformed or foreign canonical receipt is an explicit deferred audit failure with no bind, persist or projection', async () => {
    await tempDb.withClonedDb(async () => {
      const o = ownerOf('ctm-13', 'agent-13');
      const payload = stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        to_model: 'claude-opus-5', source: 'command',
      });
      const cases = [
        ['foreign-owner', (row) => ({ ...row, owner: buildOwner(ownerOf('ctm-98', 'agent-98')) })],
        // Same id, same semantics — but a DIFFERENT evidence id, which the semantic key alone
        // cannot detect because dedup deliberately excludes it.
        ['wrong-evidence-id', (row) => ({ ...row, evidenceId: 'ffffffff-0000-4000-8000-000000000000' })],
        ['no-row', () => null],
        ['zero-id', (row) => ({ ...row, id: 0 })],
        ['not-a-row', () => 'model-switch'],
        ['missing-field', (row) => { const { evidenceId: _drop, ...rest } = row; return rest; }],
      ];
      for (const [label, override] of cases) {
        const session = sessionOf(o);
        const sessions = new Map([[session.id, session]]);
        const ops = []; const broadcasts = []; const selections = []; const diagnostics = [];
        const runtime = createCodingSessionModelRuntime({
          getSession: (id) => sessions.get(id),
          requestOwner: async (op, requestPayload) => {
            ops.push(op);
            return (op === 'bindCodingSessionModelState'
              ? dbModule.bindCodingSessionModelState(requestPayload.owner, requestPayload.options)
              : dbModule.persistCodingSessionModelObservation(requestPayload.expectedRevision, requestPayload.observation));
          },
          // The writer replies with a row a buggy/hostile writer could plausibly produce.
          persistSwitchEvent: async (event) => override(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event)),
          broadcast: () => broadcasts.push(1),
          reportDiagnostic: (entry) => diagnostics.push(entry),
          onNativeSelection: (id, observation) => selections.push({ id, observation }),
        });
        const outcome = await runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
        assert.equal(outcome.reason, 'audit', `${label}: an unusable canonical receipt is an audit failure`);
        assert.equal(outcome.event, undefined, `${label}: nothing is decoded or projected`);
        assert.deepEqual(ops, [], `${label}: no model-owner bind/persist request is issued`);
        assert.equal(broadcasts.length, 0, `${label}: no broadcast`);
        assert.equal(selections.length, 0, `${label}: no native-selection notification`);
        assert.equal(session.model_id, undefined, `${label}: no model field on the session`);
        assert.equal(session.model_state, undefined, `${label}: no model state on the session`);
        assert.equal(session.model_switch_event, undefined, `${label}: no headline`);
        assert.ok(diagnostics.some((entry) => entry.reason === 'switch-audit-failed'), `${label}: diagnosed`);
      }
      // Every rejected reply was a copy: the FIRST canonical row is intact and unmoved.
      const retained = storedRows(o.ctmSessionId);
      assert.equal(retained.length, 1, 'exactly the first canonical row is retained');
      assert.equal(retained[0].evidenceId, switchEvent.getModelSwitchReceipt(payload).evidenceId);
      assert.deepEqual(retained[0].owner, buildOwner(o));
    }, { dbModule });
  });

  test('a PTY replacement during the owner bind issues no persist, projection or broadcast', async () => {
    await tempDb.withClonedDb(async () => {
      const { waitFor } = require('../../../tools/wait-for.js');
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-14', 'agent-14');
      const o = ownerOf('ctm-14', 'agent-14');
      const session = { ...sessionOf(o), ptyProcess: { pid: 1 } };
      const sessions = new Map([[session.id, session]]);
      let releaseBind; const ops = []; const broadcasts = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id),
        requestOwner: (op, requestPayload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') {
            return new Promise((resolve) => { releaseBind = () => resolve(dbModule.bindCodingSessionModelState(requestPayload.owner, requestPayload.options)); });
          }
          return Promise.resolve(dbModule.persistCodingSessionModelObservation(requestPayload.expectedRevision, requestPayload.observation));
        },
        persistSwitchEvent: (event) => dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event),
        broadcast: () => broadcasts.push(1),
        reportDiagnostic: () => {},
      });
      const running = runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        requested_model: 'opus', to_model: 'claude-opus-5', source: 'command',
      }));
      await waitFor(() => typeof releaseBind === 'function', { label: 'bind in flight' });
      // Same session object, same owner tuple, same generation — ONLY the PTY adapter is replaced.
      session.ptyProcess = { pid: 2 };
      releaseBind();
      const outcome = await running;
      assert.equal(outcome.reason, 'superseded');
      assert.deepEqual(ops, ['bindCodingSessionModelState'], 'no persist request is issued for the replacement');
      assert.equal(broadcasts.length, 0);
      assert.equal(session.model_id, undefined);
      assert.equal(session.model_switch_event, undefined, 'the evidence is retained but never projected');
      assert.equal(storedRows(o.ctmSessionId).length, 1, 'the durable switch receipt itself survives');
    }, { dbModule });
  });

  test('a replacement during the observation persist leaves committed evidence but issues no projection, broadcast or selection notification', async () => {
    await tempDb.withClonedDb(async () => {
      const { waitFor } = require('../../../tools/wait-for.js');
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-15', 'agent-15');
      const o = ownerOf('ctm-15', 'agent-15');
      const session = { ...sessionOf(o), ptyProcess: { pid: 1 } };
      const sessions = new Map([[session.id, session]]);
      let releasePersist; const ops = []; const broadcasts = []; const selections = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id),
        requestOwner: (op, requestPayload) => {
          ops.push(op);
          if (op === 'bindCodingSessionModelState') {
            return Promise.resolve(dbModule.bindCodingSessionModelState(requestPayload.owner, requestPayload.options));
          }
          return new Promise((resolve) => {
            releasePersist = () => resolve(dbModule.persistCodingSessionModelObservation(requestPayload.expectedRevision, requestPayload.observation));
          });
        },
        persistSwitchEvent: (event) => dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event),
        broadcast: () => broadcasts.push(1),
        reportDiagnostic: () => {},
        onNativeSelection: (id, observation) => selections.push({ id, observation }),
      });
      const running = runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        requested_model: 'opus', to_model: 'claude-opus-5', source: 'picker',
      }));
      await waitFor(() => typeof releasePersist === 'function', { label: 'persist in flight' });
      session.ptyProcess = { pid: 9 };
      releasePersist();
      const outcome = await running;
      assert.equal(outcome.reason, 'superseded');
      assert.equal(ops.filter((op) => op === 'persistCodingSessionModelObservation').length, 1,
        'the already-issued persist completed and is not rolled back');
      assert.equal(broadcasts.length, 0, 'no replacement broadcast');
      assert.equal(selections.length, 0, 'no selection notification for the replacement');
      assert.equal(session.model_state, undefined, 'the replacement is never projected');
      assert.equal(session.model_id, undefined);
      assert.equal(storedRows(o.ctmSessionId).length, 1, 'the durable switch evidence itself is retained');
    }, { dbModule });
  });

  test('evidence association requires the PostModelSwitch source, not just a matching row-id cursor', async () => {
    await tempDb.withClonedDb(async () => {
      addOwner(dbModule.dbFor('agent_sessions'), 'ctm-16', 'agent-16');
      const o = ownerOf('ctm-16', 'agent-16');
      const h = harness(o);
      const payload = stamped({
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
        to_model: 'claude-opus-5', source: 'command',
      });
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
      const row = storedRows(o.ctmSessionId)[0];
      assert.ok(Number.isSafeInteger(row.observationRevision) && row.observationRevision > 0,
        'sanity: hook evidence associates its result revision');
      // `storedRows` flattens the row as `{ id, ...canonicalEvent }`; the stored JSON is the
      // canonical event ALONE, so the outer id must be stripped before writing it back — leaving
      // it in would make the retained row fail its own whitelist and the replay would be refused
      // as `retained_corrupt` before ever reaching the guard under test.
      const { id: rowId, ...canonicalEvent } = row;
      const telemetry = dbModule.getDomainDb('telemetry');
      telemetry.prepare('UPDATE session_diagnostics SET details_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...canonicalEvent, observationRevision: null }), rowId);
      // A fact whose cursor happens to equal the row id, but whose SOURCE is not this hook.
      // `transcript:identity` is a legitimate resolved source, so the state stays readable and the
      // reducer (not a malformed-prior rejection) is what decides — the guard under test is the
      // source comparison in switchRevisionFor.
      const core = dbModule.dbFor('coding_session_model_state');
      const resolved = JSON.parse(core.prepare('SELECT resolved_json FROM coding_session_model_state WHERE ctm_session_id = ?').get(o.ctmSessionId).resolved_json);
      core.prepare('UPDATE coding_session_model_state SET resolved_json = ? WHERE ctm_session_id = ?')
        .run(JSON.stringify({ ...resolved, source: 'transcript:identity', sourceRevision: String(rowId), observedAtMs: 9e15 }), o.ctmSessionId);
      const replay = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
      // The replay must genuinely run — a valid canonical event, no audit/invalid deferral — or the
      // final assertion could pass merely because the retained row was rejected.
      assert.notEqual(replay.reason, 'audit', 'the replay did not fail canonical receipt validation');
      assert.notEqual(replay.reason, 'invalid');
      assert.equal(replay.deferred, false, 'the replay was accepted');
      assert.ok(replay.event && Number.isSafeInteger(replay.event.id) && replay.event.id === rowId,
        'a valid canonical event came back for the retained row');
      assert.ok(!h.diagnostics.some((entry) => entry.reason === 'switch-audit-failed'),
        'the retained row is valid, so no audit failure was emitted');
      // It reached the state: the NON-HOOK source really is the fact sitting at this cursor.
      const afterState = dbModule.getCodingSessionModelState(o.ctmSessionId);
      assert.equal(afterState.resolved.source, 'transcript:identity');
      assert.equal(afterState.resolved.sourceRevision, String(rowId));
      assert.equal(storedRows(o.ctmSessionId)[0].observationRevision, null,
        'a non-PostModelSwitch fact carrying the same cursor is not this receipt’s decoded result');
    }, { dbModule });
  });

  test('a malformed association reply is a bounded diagnostic while the committed facts and the null association both survive', async () => {
    await tempDb.withClonedDb(async () => {
      const cases = [
        ['wrong-evidence-id', true, (row) => ({ ...row, evidenceId: 'ffffffff-0000-4000-8000-000000000000' })],
        ['wrong-row-id', true, (row) => ({ ...row, id: row.id + 1000 })],
        ['no-row', false, () => null],
      ];
      for (let i = 0; i < cases.length; i += 1) {
        const [label, writeFill, corruptFill] = cases[i];
        const o = ownerOf(`ctm-2${i}`, `agent-2${i}`);
        addOwner(dbModule.dbFor('agent_sessions'), o.ctmSessionId, o.providerSessionId);
        const session = sessionOf(o);
        const sessions = new Map([[session.id, session]]);
        const diagnostics = []; const selections = [];
        let fills = 0;
        const runtime = createCodingSessionModelRuntime({
          getSession: (id) => sessions.get(id),
          requestOwner: async (op, payload) => (op === 'bindCodingSessionModelState'
            ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
            : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation)),
          persistSwitchEvent: (event) => {
            // The INITIAL receipt is persisted truthfully; only the optional association reply is junk.
            if (event.observationRevision == null) {
              return dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event);
            }
            fills += 1;
            // `writeFill: false` models a writer that failed to persist AND returned nothing.
            if (!writeFill) return corruptFill(null);
            return corruptFill(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event));
          },
          broadcast: () => {},
          reportDiagnostic: (entry) => diagnostics.push(entry),
          onNativeSelection: (id, observation) => selections.push({ id, observation }),
        });
        const outcome = await runtime.observeHook(o.ctmSessionId, 'claude', 'model', stamped({
          ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: 0,
          requested_model: 'opus', to_model: 'claude-opus-5', source: 'command',
        }));
        assert.equal(fills, 1, `${label}: the association write was attempted exactly once`);
        assert.equal(outcome.deferred, false, `${label}: a junk association reply is not a deferral`);
        assert.equal(outcome.changed, true, `${label}: the accepted observations still committed`);
        // The already-committed model facts survive untouched.
        const state = dbModule.getCodingSessionModelState(o.ctmSessionId);
        assert.equal(state.selection.value, 'opus', `${label}: selection fact survives`);
        assert.equal(state.resolved.value, 'claude-opus-5', `${label}: resolved fact survives`);
        assert.equal(session.model_id, 'claude-opus-5', `${label}: projection survives`);
        assert.equal(session.model_selected, 'opus');
        assert.equal(selections.length, 1, `${label}: the committed selection still notifies`);
        /*
         * …but the runtime claims no association, and the failure is explicit and bounded. The
         * assertion is on the RUNTIME's canonical view: when the store did perform the fill the
         * durable row legitimately carries it (that write is the store's, not this operation's),
         * and the runtime must simply refuse to adopt a reply it could not validate.
         */
        const rows = storedRows(o.ctmSessionId);
        assert.equal(rows.length, 1, `${label}: exactly one canonical row`);
        assert.ok(outcome.event && outcome.event.id === rows[0].id, `${label}: the original canonical receipt is preserved`);
        assert.strictEqual(outcome.event.observationRevision, null, `${label}: no association was claimed`);
        assert.equal(session.model_switch_event.id, rows[0].id, `${label}: the headline keeps the canonical receipt`);
        assert.strictEqual(session.model_switch_event.observationRevision, null);
        if (!writeFill) assert.strictEqual(rows[0].observationRevision, null, `${label}: nothing was persisted either`);
        assert.ok(diagnostics.some((entry) => entry.reason === 'switch-revision-failed' && entry.detail === 'canonical-invalid'),
          `${label}: the malformed association reply is diagnosed`);
      }
    }, { dbModule });
  });

  test('a replay whose optional owner metadata changed is a typed conflict and never mutates the first canonical row', async () => {
    await tempDb.withClonedDb(async () => {
      const owner = {
        ...ownerOf('ctm-19', 'agent-19'),
        profileFingerprint: 'fp-1', factsRevision: 'rev-1', routeId: 'route-1',
      };
      const base = {
        owner, hook: 'PostModelSwitch', providerSource: 'sdk', fromModel: null,
        toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1_700_000_000_300,
        observationRevision: null, evidenceId: 'eeee1111-bbbb-4ccc-8ddd-eeee22223333',
      };
      const first = dbModule.addSessionDiagnostic('ctm-19', 'model-switch', base);
      assert.equal(first.owner.routeId, 'route-1');
      assert.equal(first.owner.profileFingerprint, 'fp-1');
      // Identical owner (including the optional route keys) is a replay of the SAME row.
      const replay = dbModule.addSessionDiagnostic('ctm-19', 'model-switch', { ...base, receivedAtMs: base.receivedAtMs + 1 });
      assert.equal(replay.id, first.id);
      // A CHANGED optional route key is a semantic conflict: no overwrite, no owner mutation.
      for (const patch of [{ routeId: 'route-2' }, { profileFingerprint: 'fp-2' }, { factsRevision: 'rev-2' }, { routeId: null }]) {
        assert.throws(
          () => dbModule.addSessionDiagnostic('ctm-19', 'model-switch', { ...base, owner: { ...owner, ...patch } }),
          (error) => error.code === 'model_switch_event_conflict',
          `changed optional owner metadata ${JSON.stringify(patch)} must be a typed conflict`,
        );
      }
      const stored = storedRows('ctm-19');
      assert.equal(stored.length, 1, 'the first canonical row is the only row');
      assert.equal(stored[0].owner.routeId, 'route-1');
      assert.equal(stored[0].owner.profileFingerprint, 'fp-1');
      assert.equal(stored[0].owner.factsRevision, 'rev-1');
    }, { dbModule });
  });

  test('a >20-entry rejection summary stays bounded in bytes while a valid unrelated entry still lands', async () => {
    await tempDb.withClonedDb(async () => {
      const o = ownerOf('ctm-20', 'agent-20');
      // An arbitrary, huge unknown key: its text must never be echoed into a rejection reason.
      const hugeUnknownKey = 'Z'.repeat(4000);
      const hugeOuterSessionId = `${'outer-'.repeat(200)}oversized`;
      const batch = [];
      for (let i = 0; i < 25; i += 1) {
        batch.push({
          sessionId: i === 0 ? hugeOuterSessionId : o.ctmSessionId,
          event: 'model-switch',
          details: {
            owner: o, hook: 'PostModelSwitch', providerSource: 'sdk', fromModel: null,
            toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1,
            observationRevision: null, evidenceId: `bbbb${i}`,
            [hugeUnknownKey]: true,
          },
        });
      }
      batch.push({ sessionId: o.ctmSessionId, event: 'unrelated-evidence', details: { note: 'kept' } });
      const result = dbModule.flushSessionDiagnostics(batch);
      assert.equal(result.inserted, 1, 'the unrelated valid entry still lands');
      assert.equal(result.rejectedCount, 25, 'the count is exact even though the summary is bounded');
      assert.equal(result.rejected.length, 20, 'at most 20 summary entries are retained');
      const bytes = Buffer.byteLength(JSON.stringify(result.rejected), 'utf8');
      assert.ok(bytes <= 20 * 1024, `the rejection summary is byte-bounded (${bytes} bytes)`);
      for (const entry of result.rejected) {
        assert.ok(Buffer.byteLength(entry.sessionId, 'utf8') <= 256, 'session references are UTF-8 capped');
        assert.ok(['invalid', 'session_mismatch', 'conflict', 'retained_corrupt'].includes(entry.reason),
          `reason is a fixed code, not echoed validation text: ${entry.reason}`);
        assert.ok(['model_switch_event_invalid', 'model_switch_event_conflict'].includes(entry.code));
        assert.ok(!JSON.stringify(entry).includes('ZZZZ'), 'an unknown key is never echoed back');
      }
      assert.equal(storedRows(o.ctmSessionId).length, 0, 'no switch row was written');
      assert.equal(dbModule.getDomainDb('telemetry')
        .prepare('SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = ? AND event = ?').get(o.ctmSessionId, 'unrelated-evidence').n, 1);
    }, { dbModule });
  });
});

/*
 * criteria 3/4 composition (corrective findings 6, 7 and 12).
 *
 * The durable side is the REAL runtime plus the REAL reducer (lib/coding-session-model-state.js) as the
 * owner store, so an observation is only committed when the reducer accepts it and an acknowledgement is
 * only granted when the whole apply ran. The resolver is the REAL collector.
 *
 * The honest boundary: the resolver is called DIRECTLY here, so this file proves the collector ->
 * runtime -> main store -> next-item path. The read-POOL transport (worker replacement between pages,
 * pool-page framing) is proved by tests-integration/read-pool.test.js, not by these cases.
 */
describe('native scan checkpoint round-trip (criteria 3 and 4)', () => {
  const { reduceModelObservation } = require('../lib/coding-session-model-state');
  const { collectNativeModelObservations } = require('../workers/read-pool-model-collector');

  function fixture({ rows = 2, tailRows = 0 } = {}) {
    const home = mkHome();
    const configDir = path.join(home, '.claude');
    const projects = path.join(configDir, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    const providerSessionId = 'provider';
    const transcript = path.join(projects, `${providerSessionId}.jsonl`);
    const lines = [];
    for (let i = 0; i < rows - 2; i += 1) lines.push(JSON.stringify({ type: 'user', sessionId: providerSessionId, timestamp: '2026-03-01T00:00:00.000Z', pad: 'f'.repeat(1000) }));
    lines.push(JSON.stringify({ type: 'attachment', sessionId: providerSessionId, timestamp: '2026-04-01T00:00:00.000Z', uuid: 'id-1',
      attachment: { type: 'model', identity: { modelId: 'claude-opus-5' } } }));
    lines.push(JSON.stringify({ type: 'assistant', sessionId: providerSessionId, timestamp: '2026-04-01T00:00:01.000Z', uuid: 'turn-1',
      message: { model: 'claude-sonnet-5' } }));
    for (let i = 0; i < tailRows; i += 1) lines.push(JSON.stringify({ type: 'user', sessionId: providerSessionId, timestamp: '2026-05-01T00:00:00.000Z', pad: 't'.repeat(1000) }));
    fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
    const session = { id: 'ctm', cmd: 'claude', cwd: home, jsonlPath: transcript,
      _claudeSessionId: providerSessionId, agentSessionId: providerSessionId, _modelProcessGeneration: 1,
      _launchEnvOverrides: { HOME: home, CLAUDE_CONFIG_DIR: configDir } };
    return { home, session, providerSessionId, transcript };
  }

  // The owner side is the REAL reducer. `failAfterFirstCommit` fails only the SECOND observation, so the
  // first one is durably committed before the failure -- the "some facts committed, cursor must replay"
  // case rather than a clean rollback.
  function makeRuntime(session, { failPersist = false, failAfterFirstCommit = false, beforePersist = null } = {}) {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    let state = { ctmSessionId: session.id, agentType: 'claude', providerSessionId: session._claudeSessionId,
      processGeneration: session._modelProcessGeneration, revision: 0, selection: null, resolved: null, lastCompletedTurn: null };
    let commits = 0;
    return createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op, payload) => {
        if (op === 'bindCodingSessionModelState') return { changed: false, revision: state.revision, state };
        if (typeof beforePersist === 'function') await beforePersist();
        if (failPersist) throw Object.assign(new Error('owner unavailable'), { code: 'EOWNER' });
        if (failAfterFirstCommit && commits >= 1) throw Object.assign(new Error('owner unavailable'), { code: 'EOWNER' });
        commits += 1;
        const outcome = reduceModelObservation(state, payload.observation);
        state = outcome.state;
        return { changed: outcome.changed === true, revision: state.revision, state,
          ...(outcome.rejected ? { reason: outcome.rejected } : {}) };
      },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
  }

  function makeSync(session, runtime, ticks, options = {}) {
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      modelStateRuntime: runtime,
      persistModelSelections: async () => ({ entries: [], generation: 0 }),
      ...(options.mustResolve ? { mustResolve: options.mustResolve } : {}),
      resolveAgentModelsOffThread: async (items) => {
        const results = collectNativeModelObservations(items, { homeDir: session._launchEnvOverrides.HOME });
        ticks.push({ items: items.map((item) => ({ ...item })), results: results.map((result) => ({ ...result })) });
        return results;
      },
    });
    return sync;
  }

  test('an accepted scan advances the cursor and the next item carries the acknowledged revision as an INTEGER', async () => {
    const { session } = fixture();
    const runtime = makeRuntime(session);
    const ticks = [];
    const sync = makeSync(session, runtime, ticks, { mustResolve: () => true });

    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks.length, 1, 'the first tick resolved');
    assert.equal(ticks[0].items[0].modelScanCheckpoint, undefined, 'an initial request carries no cursor');
    assert.equal(ticks[0].results[0].modelScanInputRevision, null, 'an initial scan starts from no revision');
    assert.ok(ticks[0].results[0].modelScanCheckpoint, 'the initial scan produced a checkpoint');

    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks.length, 2);
    assert.ok(ticks[1].items[0].modelScanCheckpoint, 'the acknowledged checkpoint was copied onto the next item');
    assert.equal(typeof ticks[1].results[0].modelScanInputRevision, 'number',
      'the request token is a number, never a string');
    assert.equal(ticks[1].results[0].modelScanInputRevision, ticks[1].items[0].modelScanCheckpoint.revision,
      'the result echoes exactly the revision the request was issued with');
  });

  test('a partial page with runnable work forces the next ORDINARY probe despite a fresh signature', async () => {
    // ~3 MiB puts the identity/turn facets beyond one 2 MiB tick, so the first checkpoint still has
    // runnable work left and `scanPending` must survive a stale-signature skip.
    const { session } = fixture({ rows: 4, tailRows: 3000 });
    const runtime = makeRuntime(session);
    const ticks = [];
    const sync = makeSync(session, runtime, ticks); // NOTE: no mustResolve -- the pending flag must do it

    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks.length, 1, 'the first tick resolved');
    assert.equal(ticks[0].results[0].scanCoverage.workRemaining, true, 'the window is not finished');
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks.length, 2, 'an unfinished recovery is re-probed even though the signature did not change');
  });

  test('a changed owner/thread cannot inherit the stored cursor', async () => {
    const { session } = fixture();
    const runtime = makeRuntime(session);
    const ticks = [];
    const sync = makeSync(session, runtime, ticks, { mustResolve: () => true });

    await sync.syncCodingSessionModelsOffThread();
    await sync.syncCodingSessionModelsOffThread();
    assert.ok(ticks[1].items[0].modelScanCheckpoint, 'precondition: the cursor was stored');

    session._modelProcessGeneration = 2;
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks[2].results[0].modelScanInputRevision, null, 'a new process generation starts a fresh scan');
    assert.equal(ticks[2].items[0].modelScanCheckpoint, undefined);
  });

  test('a provider source that moved during the resolver await cannot inherit the cursor', async () => {
    const { session, home, providerSessionId } = fixture();
    const runtime = makeRuntime(session);
    const ticks = [];
    const moved = path.join(home, '.claude', 'projects', `${providerSessionId}.jsonl`);
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      modelStateRuntime: runtime,
      mustResolve: () => true,
      persistModelSelections: async () => ({ entries: [], generation: 0 }),
      resolveAgentModelsOffThread: async (items) => {
        const results = collectNativeModelObservations(items, { homeDir: session._launchEnvOverrides.HOME });
        ticks.push({ items: items.map((item) => ({ ...item })), results: results.map((result) => ({ ...result })) });
        // The session's transcript path moves AFTER the request was issued and BEFORE the result is
        // accepted: the answered cursor belongs to the OLD source and must not be stored.
        session.jsonlPath = path.join(path.dirname(moved), 'moved', `${providerSessionId}.jsonl`);
        return results;
      },
    });
    await sync.syncCodingSessionModelsOffThread();
    session.jsonlPath = moved;
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks[1].items[0].modelScanCheckpoint, undefined,
      'a moved provider source is not given the old checkpoint');
  });

  test('a persistence failure is never acknowledged, and prior pending progress is preserved', async () => {
    const { session } = fixture();
    const runtime = makeRuntime(session, { failPersist: true });
    const ticks = [];
    const sync = makeSync(session, runtime, ticks);

    await sync.syncCodingSessionModelsOffThread();
    await sync.syncCodingSessionModelsOffThread();
    assert.equal(ticks.length, 2, 'the tick still resolves');
    assert.equal(ticks[1].results[0].modelScanInputRevision, null, 'a refused persist never acknowledges progress');
    assert.equal(ticks[1].items[0].modelScanCheckpoint, undefined);
  });

  test('a failure AFTER the first fact commits leaves the cursor replayable', async () => {
    const { session } = fixture();
    const runtime = makeRuntime(session, { failAfterFirstCommit: true });
    const ticks = [];
    const sync = makeSync(session, runtime, ticks, { mustResolve: () => true });
    await sync.syncCodingSessionModelsOffThread();
    await sync.syncCodingSessionModelsOffThread();
    // The committed selection is durable, but the page was not acknowledged, so the next request still
    // starts from no revision: a partial apply replays rather than pretending to have finished.
    assert.equal(ticks[1].results[0].modelScanInputRevision, null);
    assert.equal(session.model_state.selection.value, 'claude-opus-5', 'the first fact stayed committed');
  });

  test('an OFFERED scan whose checkpoint is missing or malformed is never acknowledged', async () => {
    const { session } = fixture();
    const runtime = makeRuntime(session);
    const ticks = [];
    const sync = makeSync(session, runtime, ticks, { mustResolve: () => true });
    await sync.syncCodingSessionModelsOffThread();
    assert.ok(ticks[0].results[0].modelScanCheckpoint);
    await sync.syncCodingSessionModelsOffThread();
    assert.ok(ticks[1].items[0].modelScanCheckpoint, 'precondition: a cursor was handed back');
    // Corrupt exactly one relationship of the checkpoint the runtime is offered.
    const corrupt = JSON.parse(JSON.stringify(ticks[1].items[0].modelScanCheckpoint));
    corrupt.history.rightEnd = corrupt.history.high + 1;
    const result = await runtime.applyResult(session, {
      id: session.id, owner: ticks[1].items[0].owner, observations: [],
      modelScanCheckpoint: corrupt, modelScanInputRevision: ticks[1].items[0].modelScanCheckpoint.revision,
    });
    assert.equal(result.scanProgressAccepted, false, 'an invalid checkpoint is refused, not repaired');
    const offeredOnly = await runtime.applyResult(session, {
      id: session.id, owner: ticks[1].items[0].owner, observations: [], modelScanInputRevision: 1,
    });
    assert.equal(offeredOnly.scanProgressAccepted, false, 'offering a revision without a checkpoint is not progress');
  });

  /*
   * Corrective finding 14: the owner side above is a SYNTHETIC callback around the real reducer, which is
   * not the same claim as "the production store acknowledges this page". This case drives the REAL
   * production store operations (db.js's bindCodingSessionModelState / persistCodingSessionModelObservation,
   * backed by lib/storage/coding-session-model-store.js and the real migration schema) on a CLONED
   * database through the existing tempDb fixture -- so the acknowledgement, the durable row and the
   * revision the next request inherits are proved against the same SQL the running server uses.
   */
  /*
   * real-store matrix. Every case below drives the REAL
   * runtime and the REAL production store operations on a cloned DB through the EXISTING tempDb fixture --
   * bindCodingSessionModelState / persistCodingSessionModelObservation -- with fault injection confined to
   * transport callbacks around actual SQL. No synthetic reducer stands in for the store; no bare initDb.
   */
  function realStoreHarness(dbModule, session, { transformResult = null, mustResolve = null } = {}) {
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const provider = session.cmd === 'codex' ? 'codex' : 'claude';
    const providerSessionId = provider === 'codex' ? session._providerResumeId : session._claudeSessionId;
    dbModule.dbFor('ctm_sessions').prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)')
      .run(session.id, provider, 'store');
    dbModule.dbFor('agent_sessions').prepare('INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
      .run(providerSessionId, session.id, provider);
    const sessions = new Map([[session.id, session]]);
    const ownerReplies = []; const outcomes = []; const ticks = []; const broadcasts = []; const deliveredSnapshots = [];
    let beforeOwner = null; let afterOwner = null;
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => {
        if (beforeOwner) await beforeOwner(op, payload);
        let reply;
        if (op === 'bindCodingSessionModelState') reply = dbModule.bindCodingSessionModelState(payload.owner, payload.options);
        else if (op === 'persistCodingSessionModelObservation') reply = dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        else throw new Error(`unexpected owner op ${op}`);
        ownerReplies.push({ op, payload, reply });
        if (afterOwner) await afterOwner(op, payload, reply);
        return reply;
      },
      // Capture the ACTUAL publications. An inert callback made every
      // `broadcasts.length` assertion in this harness vacuously true; the delivery snapshot keeps the
      // assertions meaningful without hashing the session object.
      broadcast: (sessionArg) => {
        broadcasts.push(sessionArg);
        deliveredSnapshots.push({
          id: String(sessionArg?.id || ''),
          model_id: sessionArg?.model_id || '',
          model_last_turn: sessionArg?.model_last_turn || '',
          model_observed_at: Number(sessionArg?.model_observed_at) || 0,
        });
      },
      reportDiagnostic: () => {},
    });
    const apply = runtime.applyResult.bind(runtime);
    runtime.applyResult = async (sessionArg, result, ...rest) => {
      // Forward the private currentness predicate (`...rest`); dropping it silently disabled the
      // fence for every case in this harness.
      const outcome = await apply(sessionArg, result, ...rest);
      outcomes.push({ result, outcome });
      return outcome;
    };
    const syncOptions = {
      sessions,
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      modelStateRuntime: runtime,
      modelSyncNow: () => 1000,
      persistModelSelections: async () => ({ entries: [], generation: 0 }),
      resolveAgentModelsOffThread: async (items) => {
        const results = collectNativeModelObservations(items, { homeDir: session._launchEnvOverrides.HOME });
        if (transformResult) await transformResult(results, items);
        ticks.push({ items: JSON.parse(JSON.stringify(items)), results: JSON.parse(JSON.stringify(results)) });
        return results;
      },
    };
    if (mustResolve) syncOptions.mustResolve = mustResolve;
    return {
      runtime, sessions, ticks, ownerReplies, outcomes, broadcasts, deliveredSnapshots,
      sync: lib.createCodingAgentModelSync(syncOptions),
      setBeforeOwner: (fn) => { beforeOwner = fn; },
      setAfterOwner: (fn) => { afterOwner = fn; },
      state: () => dbModule.getCodingSessionModelState(session.id),
    };
  }

  test('REAL store: an invalid same-owner observation withholds acknowledgement and cannot be rescued by valid facts', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      let corrupt = true;
      const harness = realStoreHarness(dbModule, session, {
        transformResult: (results) => {
          const page = results[0];
          if (!corrupt || !page || !Array.isArray(page.observations) || !page.observations.length) return;
          // Same owner, same checkpoint, valid SHAPE: only the source is one the real reducer refuses.
          page.observations = [{ ...page.observations[0], source: 'invalid-source' }, ...page.observations.slice(1)];
        },
      });
      await harness.sync.syncCodingSessionModelsOffThread();
      const persists = harness.ownerReplies.filter((entry) => entry.op === 'persistCodingSessionModelObservation');
      const invalid = persists.filter((entry) => entry.reply && entry.reply.reason === 'invalid');
      assert.ok(invalid.length >= 1, `the REAL store classified the observation invalid (${JSON.stringify(persists.map((e) => e.reply && e.reply.reason))})`);
      assert.equal(invalid[0].reply.changed, false, 'an invalid observation changes no durable fact');
      assert.equal(invalid[0].reply.revision, persists[0].reply.revision, 'and it does not advance the durable revision');
      const outcome = harness.outcomes.length ? harness.outcomes[harness.outcomes.length - 1].outcome : null;
      assert.ok(outcome, 'the runtime produced an outcome');
      assert.notEqual(outcome.scanProgressAccepted, true, 'a page containing an invalid observation is never acknowledged');
      const storedState = harness.state();
      assert.ok(storedState && Number.isSafeInteger(storedState.revision), 'the durable row is intact');
      // Main must not hand the rejected cursor on, and the ordinary path keeps running.
      corrupt = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.ok(harness.ticks.length >= 2, 'the next tick probed through the ordinary path');
    }, { dbModule });
  });

  test('REAL store: a valid stale replay and an exact no-op both acknowledge', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      let offerOld = false;
      let capturedSelection = null;
      const harness = realStoreHarness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          // an UNCHANGED acknowledged page emits NO observations, so the tested fact must be
          // re-offered explicitly -- the ACTUAL captured observation, inside an otherwise valid page.
          if (!offerOld || !capturedSelection || !results[0]) return;
          results[0].observations = [capturedSelection, ...(results[0].observations || []).filter((fact) => fact.kind !== capturedSelection.kind)];
        },
      });
      // syncCodingSessionModelsOffThread returns void, so the assertion must be about the
      // OBSERVED ticks (a resolver call and its real result), never about a return value.
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks.length, 1, 'the first tick actually dispatched a resolver call');
      assert.ok(harness.ticks[0].results[0] && harness.ticks[0].results[0].owner, 'and produced a real result with an owner');
      capturedSelection = harness.ticks[0].results[0].observations.find((fact) => fact.kind === 'selection');
      assert.ok(capturedSelection && capturedSelection.sourceRevision, 'a real selection observation with an event id was captured');
      // 1. Seed a genuinely NEWER evidence event (different sourceRevision) at the CURRENT durable revision.
      const before = harness.state();
      /*
       * seeding the SAME model choice keeps the original timestamp on purpose (stableChoice),
       * so re-offering the old evidence could legitimately be a no-op. The seed must be a DIFFERENT valid
       * model value with a new evidence id and a higher timestamp at the current durable revision.
       */
      const newerValue = capturedSelection.value === 'claude-opus-5' ? 'claude-sonnet-5' : 'claude-opus-5';
      const seededFact = { ...capturedSelection, value: newerValue, sourceRevision: 'ev-newer', observedAtMs: capturedSelection.observedAtMs + 60000 };
      const seeded = dbModule.persistCodingSessionModelObservation(before.revision, seededFact);
      assert.equal(seeded.changed, true, 'the seed is a genuinely different, newer evidence event');
      assert.equal(seeded.revision, before.revision + 1, 'and it advanced the durable revision');
      const afterSeed = harness.state();
      const seededSlot = afterSeed[capturedSelection.kind];
      assert.ok(seededSlot, 'the durable slot exists');
      assert.equal(seededSlot.value, newerValue, 'and holds the NEW model value');
      assert.equal(seededSlot.observedAtMs, seededFact.observedAtMs, 'with the new timestamp');
      // 2. Re-offering that EXACT new fact is an exact no-op.
      const identical = dbModule.persistCodingSessionModelObservation(afterSeed.revision, seededFact);
      assert.equal(identical.changed, false, 'an identical event is an exact no-op');
      assert.equal(identical.reason, undefined, 'and it carries no rejection reason');
      // 3. Re-offering the OLDER captured fact through a real scanner page must be classified `stale`.
      offerOld = true;
      harness.ownerReplies.length = 0;
      await harness.sync.syncCodingSessionModelsOffThread();
      const replies = harness.ownerReplies.filter((entry) => entry.op === 'persistCodingSessionModelObservation');
      assert.ok(replies.length >= 1, 'the re-offer reached production persist');
      assert.ok(replies.some((entry) => entry.reply && entry.reply.reason === 'stale'),
        `the older evidence event is a real stale (${JSON.stringify(replies.map((e) => e.reply && e.reply.reason))})`);
      assert.equal(harness.state().revision, afterSeed.revision, 'a stale replay advances no durable revision');
      // 4. The runtime still acknowledges the validated stale page, and main hands the cursor on.
      const outcome = harness.outcomes.length ? harness.outcomes[harness.outcomes.length - 1].outcome : null;
      assert.ok(outcome, 'the runtime produced an outcome');
      assert.equal(outcome.scanProgressAccepted, true, 'a validated stale page still acknowledges safe progress');
      offerOld = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.ok(item.modelScanCheckpoint, 'main carries the accepted cursor onward');
    }, { dbModule });
  });

  test('REAL store: a transient persist failure after the first commit leaves the page replayable', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture({ rows: 4 });
      let persistCalls = 0; let failureArmed = false;
      let force = false;   // ORDINARY ticks: a failed page must leave the completion cache uncompleted
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => force });
      // Armed from the start: the SECOND persist of the FIRST fresh page fails, so the page has a committed
      // PREFIX and is still not acknowledged.
      failureArmed = true;
      harness.setBeforeOwner((op) => {
        if (op !== 'persistCodingSessionModelObservation') return;
        persistCalls += 1;
        if (failureArmed && persistCalls === 2) throw Object.assign(new Error('owner unavailable'), { code: 'EOWNER' });
      });
      await harness.sync.syncCodingSessionModelsOffThread();
      const committed = harness.ownerReplies.filter((entry) => entry.op === 'persistCodingSessionModelObservation' && entry.reply && entry.reply.changed === true);
      assert.ok(committed.length >= 1, 'the first fact committed through real SQL before the failure');
      const durableAfterFailure = harness.state().revision;
      assert.equal(durableAfterFailure, committed[committed.length - 1].reply.revision, 'the durable revision is the committed prefix');
      assert.equal(harness.ticks[0].items[0].modelScanCheckpoint, undefined, 'precondition: the fresh page started from no cursor');
      // The failed page is unacknowledged, so the next request inherits nothing.
      failureArmed = false;
      await harness.sync.syncCodingSessionModelsOffThread();   // ORDINARY replay (no forcing)
      assert.equal(harness.ticks[1].items[0].modelScanCheckpoint, undefined, 'the failed page advanced no cursor');
      assert.ok(harness.ticks.length >= 2, 'the ordinary replay probed without any forcing');
      const replayReplies = harness.ownerReplies.filter((entry) => entry.op === 'persistCodingSessionModelObservation');
      assert.ok(replayReplies.some((entry) => entry.reply && entry.reply.changed === false && !entry.reply.reason),
        'the replay re-offered the committed prefix as an exact no-op');
      // ...and once the replay is accepted, a one-shot pulse is enough to show the FOLLOW-UP item inherits it.
      force = true;
      await harness.sync.syncCodingSessionModelsOffThread();
      force = false;
      const inherited = harness.ticks[harness.ticks.length - 1].items[0].modelScanCheckpoint;
      assert.ok(inherited, 'the accepted replay cursor reaches the next request');
      assert.ok(Number.isSafeInteger(inherited.revision));
    }, { dbModule });
  });

  test('REAL store: an mtime-only change during the awaited persist refuses the page but keeps the accepted cursor', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      session.jsonlMtimeMs = 1;
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      const accepted = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(accepted, 'precondition: a cursor was accepted');
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      // Hold the real BIND: an unchanged acknowledged page may issue a bind and NO persist at all, so a
      // persist barrier would never be entered (the hang).
      harness.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState') return;
        harness.setBeforeOwner(null);
        entered(); await held;
      });
      const tick = harness.sync.syncCodingSessionModelsOffThread();
      try {
        await reached;
        // EXACTLY the volatile in-flight fence: the mtime, not the stable cross-tick source identity.
        session.jsonlMtimeMs = 2;
      } finally {
        release();
        await tick;
      }
      await harness.sync.syncCodingSessionModelsOffThread();
      const nextItem = harness.ticks[harness.ticks.length - 1].items[0];
      assert.ok(nextItem.modelScanCheckpoint, 'a volatile mtime change does not retire the stable binding');
      assert.equal(nextItem.modelScanCheckpoint.revision, accepted.revision, 'the surviving cursor is the accepted one');
    }, { dbModule });
  });

  test('REAL store: a returned owner that does not match the live owner is refused before any owner request', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      const harness = realStoreHarness(dbModule, session, {
        transformResult: (results) => {
          if (results[0] && results[0].owner) results[0].owner = { ...results[0].owner, providerSessionId: 'not-the-live-thread' };
        },
      });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ownerReplies.filter((entry) => entry.op === 'persistCodingSessionModelObservation').length, 0,
        'no durable write was attempted for a mismatched owner');
      assert.equal(harness.outcomes.length, 0, 'the runtime never applied the mismatched page');
    }, { dbModule });
  });

  test('REAL store: a source input that moves during the awaited owner request inherits no cursor (matrix)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const rows = [
        ['transcript path', (session, alt) => { session.jsonlPath = `${alt.transcript}.moved`; }],
        ['hook-selected path', (session, alt) => { session._claudeHookTranscriptPath = `${alt.transcript}.hook`; }],
        ['provider root env', (session, alt) => { session._launchEnvOverrides = { ...session._launchEnvOverrides, CLAUDE_CONFIG_DIR: `${alt.configDir}-alt` }; }],
        ['working directory', (session, alt) => { session.cwd = `${alt.home}-alt`; }],
        ['provider thread', (session, alt) => { session._claudeSessionId = `${alt.providerSessionId}-alt`; session.agentSessionId = `${alt.providerSessionId}-alt`; }],
      ];
      for (let index = 0; index < rows.length; index += 1) {
        const [label, mutate] = rows[index];
        const made = fixture();
        made.session.id = `ctm-matrix-${index}`;
        // A UNIQUE provider thread and transcript per row: reusing one provider id with INSERT OR IGNORE
        // would leave every later row mapped to the FIRST ctm row, making a failure mean "owner" rather
        // than the source field under test.
        const thread = `${made.providerSessionId}-row${index}`;
        const rowTranscript = path.join(path.dirname(made.transcript), `${thread}.jsonl`);
        // The BODY must name the row's own thread: a copied file still carrying the old session ids would
        // make the row's evidence unusable even though the DB mapping is right.
        fs.writeFileSync(rowTranscript, fs.readFileSync(made.transcript, 'utf8')
          .split(made.providerSessionId).join(thread));
        made.session._claudeSessionId = thread;
        made.session.agentSessionId = thread;
        made.session.jsonlPath = rowTranscript;
        const alt = { home: made.home, transcript: rowTranscript, configDir: path.join(made.home, '.claude'), providerSessionId: thread };
        let force = true;   // pulse for the barrier tick; disabled before the ordinary follow-up
        const harness = realStoreHarness(dbModule, made.session, { mustResolve: () => force });
        await harness.sync.syncCodingSessionModelsOffThread();
        assert.ok(harness.ticks[0].results[0].modelScanCheckpoint, `${label}: precondition, a cursor is accepted`);
        const boundRow = harness.state();
        assert.ok(boundRow && boundRow.providerSessionId === thread,
          `${label}: the real bound row maps to THIS row's thread (${boundRow && boundRow.providerSessionId})`);
        assert.ok(harness.outcomes.length >= 1 && harness.outcomes[0].outcome,
          `${label}: the first page produced a real accepted outcome`);
        let entered; const reached = new Promise((resolve) => { entered = resolve; });
        let release; const held = new Promise((resolve) => { release = resolve; });
        harness.setBeforeOwner(async (op) => {
          if (op !== 'bindCodingSessionModelState') return;
          harness.setBeforeOwner(null);
          entered(); await held;
        });
        const tick = harness.sync.syncCodingSessionModelsOffThread();
        try {
          await reached;
          mutate(made.session, alt);
        } finally {
          release();          // never leave the transport barrier held, even on a failed assertion
          await tick;
        }
        force = false;        // the follow-up must be an ORDINARY probe: forcing could not prove no-cache suppression
        await harness.sync.syncCodingSessionModelsOffThread();
        const item = harness.ticks[harness.ticks.length - 1].items[0];
        assert.equal(item.modelScanCheckpoint, undefined, `${label}: the retargeted source inherits no cursor`);
      }
    }, { dbModule });
  });

  test('REAL store: a session OBJECT replacement inherits no cursor, while the same object keeps it', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.ok(harness.ticks[0].results[0].modelScanCheckpoint, 'precondition: a cursor is accepted for this object');
      // A REPLACEMENT object with an identical owner tuple: the WeakMap is keyed by the object, so nothing carries.
      const replacement = { ...session };
      harness.sessions.set(session.id, replacement);
      await harness.sync.syncCodingSessionModelsOffThread();
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.equal(item.modelScanCheckpoint, undefined, 'a replacement session object inherits no checkpoint');
    }, { dbModule });
  });

  test('REAL store: a null echoed token is accepted by the runtime but rejected by main against its captured request', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      let forgeToken = false;
      const harness = realStoreHarness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          if (!forgeToken || !results[0]) return;
          // Only the echoed token changes: the checkpoint itself stays valid and its revision advances.
          results[0].modelScanInputRevision = null;
        },
      });
      await harness.sync.syncCodingSessionModelsOffThread();
      const accepted = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(accepted, 'precondition: a cursor was accepted');
      forgeToken = true;
      await harness.sync.syncCodingSessionModelsOffThread();
      const forgedItem = harness.ticks[1].items[0];
      assert.ok(forgedItem.modelScanCheckpoint, 'precondition: the forged page was issued with the accepted cursor');
      assert.equal(harness.outcomes.length, 2, 'the runtime ran the forged page');
      assert.strictEqual(harness.outcomes[1].outcome.scanProgressAccepted, true,
        'a structurally valid initial-null token IS accepted by the runtime');
      forgeToken = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      const nextItem = harness.ticks[harness.ticks.length - 1].items[0];
      assert.ok(nextItem.modelScanCheckpoint, 'main still carries a cursor');
      assert.equal(nextItem.modelScanCheckpoint.revision, accepted.revision,
        'main rejected the null-token page against its privately captured request revision');
    }, { dbModule });
  });

  test('REAL store: a full owner queue refuses the scan page without claiming progress, and a drained replay is accepted', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      const harness = realStoreHarness(dbModule, session, {});
      await harness.sync.syncCodingSessionModelsOffThread();
      const page = harness.ticks[0].results[0];
      assert.ok(page.modelScanCheckpoint, 'precondition: a real scanner page exists');
      // Hold the first real bind so the runtime queue fills behind it (limit is 32 including the running item).
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      harness.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState') return;
        harness.setBeforeOwner(null);
        entered(); await held;
      });
      const ownerCallsBefore = harness.ownerReplies.length;
      const holder = harness.runtime.applyResult(session, { id: session.id, owner: page.owner, observations: [] });
      await reached;
      const queued = [];
      try {
        for (let i = 0; i < 31; i += 1) queued.push(harness.runtime.applyResult(session, { id: session.id, owner: page.owner, observations: [] }));
        const refused = await harness.runtime.applyResult(session, page);
        assert.equal(refused.deferred, true, 'the refused page is deferred');
        assert.equal(refused.reason, 'busy', 'and it is classified as a full queue');
        assert.notEqual(refused.scanProgressAccepted, true, 'a refused page never claims progress');
        assert.equal(harness.ownerReplies.length, ownerCallsBefore, 'a refused page issues no new owner request');
      } finally {
        release();
        await Promise.all([holder, ...queued]);
      }
      const replay = await harness.runtime.applyResult(session, page);
      assert.ok(replay, 'the drained replay runs');
      assert.equal(replay.scanProgressAccepted, true, 'the drained replay is accepted, not merely unrefused');
    }, { dbModule });
  });

  test('REAL store: pending survives a rejected page under an EXISTING fresh signature (fixed clock)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session, transcript } = fixture({ rows: 4, tailRows: 3000 });
      let force = true;
      let corrupt = false;
      const harness = realStoreHarness(dbModule, session, {
        mustResolve: () => force,
        transformResult: (results) => {
          const page = results[0];
          if (!corrupt || !page || !Array.isArray(page.observations) || !page.observations.length) return;
          page.observations = page.observations.map((fact) => ({ ...fact, source: 'invalid-source' }));
        },
      });
      // 1. A complete VALID read seeds the fresh signature (and clears pending).
      let completed = false;
      for (let i = 0; i < 12 && !completed; i += 1) {
        await harness.sync.syncCodingSessionModelsOffThread();
        const result = harness.ticks[harness.ticks.length - 1].results[0];
        completed = result.partial !== true && !!result.modelScanCheckpoint;
      }
      assert.ok(completed, 'a naturally complete page was accepted and cached');
      // 2. An UNTRACKED append of >2 MiB of inert records, with the cached mtime held FIXED, so the
      // signature does not move; a one-shot force pulse is the only reason a probe happens.
      // Duplicates of the fixture's OWN facts first (same uuid/model/timestamp => a valid no-op that
      // preserves the durable signature), then the >2 MiB inert tail. Without the duplicated facts a
      // "completed" page carries NO observations at all, so nothing could be corrupted or rejected.
      fs.appendFileSync(transcript, `${JSON.stringify({ type: 'attachment', sessionId: session._claudeSessionId, timestamp: '2026-04-01T00:00:00.000Z', uuid: 'id-1', attachment: { type: 'model', identity: { modelId: 'claude-opus-5' } } })}\n`);
      fs.appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', sessionId: session._claudeSessionId, timestamp: '2026-04-01T00:00:01.000Z', uuid: 'turn-1', message: { model: 'claude-sonnet-5' } })}\n`);
      const inert = `${JSON.stringify({ type: 'user', sessionId: session._claudeSessionId, timestamp: '2026-08-01T00:00:00.000Z', pad: 'z'.repeat(4000) })}\n`;
      for (let i = 0; i < 600; i += 1) fs.appendFileSync(transcript, inert);
      await harness.sync.syncCodingSessionModelsOffThread();
      const pendingPage = harness.ticks[harness.ticks.length - 1].results[0];
      assert.equal(pendingPage.scanCoverage.workRemaining, true, 'the untracked append makes the page incomplete');
      const priorR = pendingPage.modelScanCheckpoint.revision;
      // 3. Force OFF: the pending flag must still drive an ordinary probe, whose page we then REJECT.
      force = false;
      corrupt = true;
      await harness.sync.syncCodingSessionModelsOffThread();
      const rejectedTick = harness.ticks[harness.ticks.length - 1];
      assert.ok(rejectedTick, 'the pending flag forced an ordinary probe despite the fresh signature');
      const rejectedOutcome = harness.outcomes.length ? harness.outcomes[harness.outcomes.length - 1].outcome : null;
      assert.ok(rejectedOutcome && rejectedOutcome.scanProgressAccepted !== true, 'the rejected page is not acknowledged');
      // 4. The failed page must NOT have refreshed the completion cache: the next ordinary probe carries the
      // EXACT previously accepted revision.
      corrupt = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      const carried = harness.ticks[harness.ticks.length - 1].items[0].modelScanCheckpoint;
      assert.ok(carried, 'an ordinary probe still runs');
      assert.equal(carried.revision, priorR, 'it carries exactly the prior accepted revision');
      // 5. Accept the completion, then ordinary ticks must SKIP at the fixed clock (control).
      let skipped = false;
      for (let i = 0; i < 12 && !skipped; i += 1) {
        const before = harness.ticks.length;
        await harness.sync.syncCodingSessionModelsOffThread();
        // The FIRST control tick may already skip correctly (completion accepted + pending cleared).
        skipped = harness.ticks.length === before;
      }
      assert.ok(skipped, 'once completion is accepted, an ordinary tick skips with the clock fixed');
    }, { dbModule });
  });

  test('REAL store: a String(R) echoed token is rejected by the runtime, so main keeps its cursor', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      let forgeType = false;
      const harness = realStoreHarness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          if (forgeType && results[0] && Number.isSafeInteger(results[0].modelScanInputRevision)) {
            results[0].modelScanInputRevision = String(results[0].modelScanInputRevision);
          }
        },
      });
      await harness.sync.syncCodingSessionModelsOffThread();
      const accepted = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(accepted, 'precondition: a cursor was accepted');
      forgeType = true;
      await harness.sync.syncCodingSessionModelsOffThread();
      const forgedOutcome = harness.outcomes.length ? harness.outcomes[harness.outcomes.length - 1].outcome : null;
      assert.ok(forgedOutcome, 'the runtime produced an outcome for the type-forged page');
      assert.strictEqual(forgedOutcome.scanProgressAccepted, false, 'a string token is a different request and is refused');
      forgeType = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.equal(item.modelScanCheckpoint.revision, accepted.revision, 'main still carries the accepted revision');
    }, { dbModule });
  });

  test('REAL store: the exported applier refuses completion caching once its batch generation is superseded', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    const { createDurableModelResultApplier, sameOwner } = require('../lib/coding-session-model-runtime');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      const page = harness.ticks[0].results[0];
      assert.ok(page.modelScanCheckpoint, 'precondition: a real scanner page exists');
      const ownerSnapshot = harness.runtime.snapshot(session, 'claude');
      let liveGeneration = 1; let refreshes = 0; let caches = 0; const observerCalls = [];
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      harness.setBeforeOwner(async (op) => {
        if (op !== 'persistCodingSessionModelObservation') return;
        harness.setBeforeOwner(null);
        entered(); await held;
      });
      const applier = createDurableModelResultApplier({
        modelStateRuntime: harness.runtime,
        isCurrent: () => true,
        isOwnerCurrent: (c) => harness.sessions.get(c.session.id) === c.session && sameOwner(harness.runtime.snapshot(c.session, 'claude'), c.ownerSnapshot),
        isSourceCurrent: () => true,
        currentGeneration: () => liveGeneration,
        refreshSignature: () => { refreshes += 1; return 'sig'; },
        reportDiagnostic: () => {},
        cacheCompleted: () => { caches += 1; },
        persistTitleBatch: async () => ({ entries: [], generation: 1 }),
        normalizeTitle: (x) => x,
        broadcastSessionList: () => {},
        observeScanProgress: (context, outcome) => { observerCalls.push(outcome); return false; },
      });
      const context = { session, sessionKey: session.id, agentType: 'claude', ownerSnapshot, result: page, generation: 1 };
      const running = applier([context], 1);
      try {
        await reached;
        liveGeneration = 2;                    // a NEWER batch started while the persistence was awaited
      } finally {
        release();
        await running;
      }
      assert.ok(observerCalls.length >= 1 && observerCalls.every((value) => value === null),
        'a superseded batch hands the observer no outcome');
      assert.equal(refreshes, 0, 'and refreshes no completion signature');
      assert.equal(caches, 0, 'and caches no completion');
    }, { dbModule });
  });

  test('collector 8-result wire: maximum legal escaped posture stays inside MAX_MODEL_RESULT_BYTES', async () => {
    const { MODEL_RESULT_PAGE_SIZE, MAX_MODEL_RESULT_BYTES } = require('../lib/coding-session-model-projection');
    // DB measurement: resolveAgentModelsRead returns a PLAIN ARRAY; only the real pool worker wraps it
    // in the transfer envelope, so the byte bound must be measured through an actual pool client.
    const { createReadPoolClient } = require('../lib/read-pool-client');
    assert.equal(MODEL_RESULT_PAGE_SIZE, 8, 'the production page is eight results');
    // Maximum LEGAL posture entries: escaped, backslash-bearing and multibyte, inside the 256-byte bound.
    // EXACTLY 256 UTF-8 bytes per entry, with real multibyte characters, real backslashes and real escapes.
    const exactEntry = (prefix, index) => {
      const head = `${prefix}${index}/caf\u00e9\u4e16\u754c\\x\\t`;
      return `${head}${'a'.repeat(256 - Buffer.byteLength(head, 'utf8'))}`;
    };
    const roots = Array.from({ length: 16 }, (_, i) => exactEntry('/escaped/', i));
    const domains = Array.from({ length: 32 }, (_, i) => exactEntry('host-', i));
    assert.ok(roots.every((value) => Buffer.byteLength(value, 'utf8') === 256), 'fixture: roots are EXACTLY 256 bytes');
    assert.ok(domains.every((value) => Buffer.byteLength(value, 'utf8') === 256), 'fixture: domains are EXACTLY 256 bytes');
    assert.ok(roots.every((value) => Buffer.byteLength(value, 'utf8') <= 256), 'fixture: roots are legal bounded values');
    assert.ok(domains.every((value) => Buffer.byteLength(value, 'utf8') <= 256), 'fixture: domains are legal bounded values');
    const rows = Array.from({ length: MODEL_RESULT_PAGE_SIZE }, (_, i) => ({ id: `thr-wire-${i}`, model: 'gpt-5-codex', rolloutModel: 'gpt-5-codex' }));
    const home = mkCodexHome(rows);
    const codexHome = path.join(home, '.codex');
    for (const row of rows) {
      const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${row.id}.jsonl`);
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z',
        payload: { turn_id: `t-${row.id}`, model: 'gpt-5-codex', effort: 'high',
          sandbox_policy: { type: 'workspace-write', network_access: true, writable_roots: roots, allowed_domains: domains } } })}\n`);
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'task_complete', turn_id: `t-${row.id}` } })}\n`);
    }
    const items = rows.map((row) => ({
      id: `ctm-wire-${row.id}`, agentType: 'codex', directory: home, codexThreadId: row.id, wantTurnContext: true,
      owner: { ctmSessionId: `ctm-wire-${row.id}`, agentType: 'codex', providerSessionId: row.id, processGeneration: 0 },
      providerSessionId: row.id, processGeneration: 0, providerEnv: { HOME: home, CODEX_HOME: codexHome },
    }));
    const framed = await (async () => {
      const pool = createReadPoolClient({ size: 1 });
      try {
        await pool.start();
        return await pool.request('resolveAgentModels', { items });
      } finally {
        await pool.close();
      }
    })();
    assert.ok(framed && Buffer.isBuffer(framed.__resultBuffer), 'the REAL pool worker answers with the transfer envelope');
    assert.ok(framed.__resultBuffer.length <= MAX_MODEL_RESULT_BYTES,
      `the eight-result envelope stays inside the cap (${framed.__resultBuffer.length} <= ${MAX_MODEL_RESULT_BYTES})`);
    const decoded = JSON.parse(framed.__resultBuffer.toString('utf8'));
    assert.equal(decoded.results.length, MODEL_RESULT_PAGE_SIZE, 'all eight results travel');
    assert.equal(decoded.results.filter((result) => result.turnContext).length, MODEL_RESULT_PAGE_SIZE,
      'all eight contexts travel');
    const withContext = decoded.results.filter((result) => result.turnContext);
    assert.ok(withContext.length >= 1, 'the provider turn context is present');
    const posture = withContext[0].turnContext;
    assert.equal(posture.sandbox.writableRoots.length, 16, 'all 16 roots survive the collector sanitizer');
    assert.equal(posture.allowedDomains.length, 32, 'all 32 domains survive the collector sanitizer');
    assert.equal(posture.sandbox.networkAccess, true);
    // EXACT values (not just lengths): the documented sanitizer bound is 256 UTF-8 bytes per entry, and the
    // fixture's entries are at that bound, so the surviving arrays must equal them verbatim.
    assert.deepEqual(posture.sandbox.writableRoots, roots, 'the writable roots survive verbatim');
    assert.deepEqual(posture.allowedDomains, domains, 'the allowed domains survive verbatim');
    assert.ok(posture.sandbox.writableRoots.every((value) => Buffer.byteLength(value, 'utf8') <= 256));
    assert.ok(posture.allowedDomains.every((value) => Buffer.byteLength(value, 'utf8') <= 256));
    for (const result of decoded.results) {
      if (!result.modelScanCheckpoint) continue;
      const wire = JSON.stringify(result.modelScanCheckpoint);
      assert.equal(wire.includes('/escaped/'), false, 'no writable root reaches a checkpoint');
      assert.equal(wire.includes('example.com'), false, 'no domain reaches a checkpoint');
      assert.ok(Buffer.byteLength(wire, 'utf8') <= 16 * 1024, 'the checkpoint stays inside its own bound');
    }
  });

  test('REAL store: a prior pending cursor survives a full owner queue at main\'s ordinary path', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture({ rows: 4, tailRows: 3000 });
      let force = true;
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => force });
      await harness.sync.syncCodingSessionModelsOffThread();
      const pendingCheckpoint = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(pendingCheckpoint, 'precondition: a partial page was accepted (pending)');
      assert.equal(harness.ticks[0].results[0].scanCoverage.workRemaining, true, 'the accepted page is genuinely pending');
      // Fill the runtime queue behind a held REAL bind, then let MAIN dispatch an ordinary tick while full.
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const release_ = new Promise((resolve) => { release = resolve; });
      harness.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState') return;
        harness.setBeforeOwner(null);
        entered(); await release_;
      });
      const ownerCallsBefore = harness.ownerReplies.length;
      const holder = harness.runtime.applyResult(session, { id: session.id, owner: pendingCheckpoint.owner, observations: [] });
      await reached;
      const queued = [];
      try {
        for (let i = 0; i < 31; i += 1) queued.push(harness.runtime.applyResult(session, { id: session.id, owner: pendingCheckpoint.owner, observations: [] }));
        await harness.sync.syncCodingSessionModelsOffThread();     // main's ordinary tick lands on a full queue
        const refused = harness.outcomes.length ? harness.outcomes[harness.outcomes.length - 1].outcome : null;
        assert.ok(refused && refused.scanProgressAccepted !== true, 'a queue-full page claims no progress');
      } finally {
        release();
        await Promise.all([holder, ...queued]);
      }
      force = false;
      await harness.sync.syncCodingSessionModelsOffThread();
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.ok(item.modelScanCheckpoint, 'the pending cursor is still carried after the queue-full refusal');
      assert.equal(item.modelScanCheckpoint.revision, pendingCheckpoint.revision, 'and it is exactly the prior accepted revision');
      assert.ok(harness.ownerReplies.length >= ownerCallsBefore, 'owner requests were made through real SQL');
    }, { dbModule });
  });

  test('REAL store: a same-owner object replacement during a REAL await projects nothing stale and inherits no cursor', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      let force = true;
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => force });
      await harness.sync.syncCodingSessionModelsOffThread();
      const accepted = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(accepted, 'precondition: a cursor was accepted for this object');
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let release; const held = new Promise((resolve) => { release = resolve; });
      harness.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState') return;
        harness.setBeforeOwner(null);
        entered(); await held;
      });
      const broadcastsBefore = harness.broadcasts.length;
      const tick = harness.sync.syncCodingSessionModelsOffThread();
      try {
        await reached;
        // The SAME owner tuple on a DIFFERENT object, swapped while a real owner request is awaited.
        harness.sessions.set(session.id, { ...session });
      } finally {
        release();
        await tick;
      }
      assert.notStrictEqual(harness.sessions.get(session.id), session, 'the replacement object is live');
      assert.equal(harness.broadcasts.slice(broadcastsBefore).includes(session), false,
        'the replaced object is never projected/broadcast after the awaited mutation');
      force = false;
      const ticksBefore = harness.ticks.length;
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.ok(harness.ticks.length > ticksBefore,
        'the replacement OBJECT forced an ordinary resolver probe (an id-keyed cache would have skipped it)');
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.equal(item.modelScanCheckpoint, undefined, 'the replacement object inherits no cursor');
    }, { dbModule });
  });

  test('REAL store: a SHAPE-VALID checkpoint that drops an unfinished append lane is refused by main', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    const { normalizeModelScanCheckpoint } = require('../lib/coding-session-model-scan-checkpoint');
    await tempDb.withClonedDb(async () => {
      const threadId = 'drop-thread';
      const home = mkCodexHome([{ id: threadId, model: 'gpt-5-codex', rolloutModel: 'gpt-5-codex' }]);
      const codexHome = path.join(home, '.codex');
      const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
      const line = (value) => `${JSON.stringify(value)}\n`;
      fs.appendFileSync(rollout, line({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex' } }));
      const session = { id: 'ctm-drop', cmd: 'codex', cwd: home, jsonlPath: rollout, _codexTitleSynced: true,
        _providerResumeId: threadId, _modelProcessGeneration: 1, jsonlMtimeMs: 1000,
        _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };
      let forge = false;
      let forgedShapeValid = null;
      let priorCheckpoint = null;
      const harness = realStoreHarness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          if (!forge || !results[0] || !results[0].modelScanCheckpoint || !priorCheckpoint) return;
          /*
           * the mutant is the PRIVATE PRIOR (unfinished) checkpoint with only the lane dropped and the
           * revision advanced to the ACTUAL next revision returned by this request. Cloning the returned,
           * already-completed checkpoint and rewinding its endpoint produced a shape that was invalid for
           * unrelated reasons, and it never fixed nextLane. acceptedEnd, proof and source stay verbatim.
           */
          const actualNextRevision = results[0].modelScanCheckpoint.revision;
          const clone = JSON.parse(JSON.stringify(priorCheckpoint));
          clone.revision = actualNextRevision;
          clone.append = null;
          clone.nextLane = 'history';
          forgedShapeValid = normalizeModelScanCheckpoint(clone, clone.owner) !== null;
          results[0].modelScanCheckpoint = clone;
        },
      });
      // 1. ACK the SMALL base file first (the heavy tail must not be part of the initial file, or it would
      // be HISTORY rather than an append interval).
      await harness.sync.syncCodingSessionModelsOffThread();
      const baseCheckpoint = harness.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(baseCheckpoint, 'precondition: the small base file was acknowledged');
      // 2. Now append >2 MiB of bounded VALID noise, so the captured append interval cannot finish in one
      // tick and the next checkpoint really carries an UNFINISHED append lane.
      for (let i = 0; i < 520; i += 1) fs.appendFileSync(rollout, line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: 'x'.repeat(4000) } }));
      await harness.sync.syncCodingSessionModelsOffThread();
      priorCheckpoint = harness.ticks[1].results[0].modelScanCheckpoint;
      assert.ok(priorCheckpoint, 'precondition: the append page was acknowledged');
      assert.ok(priorCheckpoint.append && priorCheckpoint.append.done !== true,
        `precondition: the captured append interval is UNFINISHED (${JSON.stringify(priorCheckpoint.append && priorCheckpoint.append.done)})`);
      forge = true;
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(forgedShapeValid, true, 'the forged drop is schema-valid, so only the transition can refuse it');
      await harness.sync.syncCodingSessionModelsOffThread();
      const item = harness.ticks[harness.ticks.length - 1].items[0];
      assert.ok(item.modelScanCheckpoint, 'main still carries a cursor');
      assert.equal(item.modelScanCheckpoint.revision, priorCheckpoint.revision,
        'main refused the illegal transition and kept its private prior');
      assert.ok(item.modelScanCheckpoint.append, 'and the unfinished lane is still present in the carried cursor');
    }, { dbModule });
  });

  test('REAL producer→runtime→main: a zero-fact partial Codex page (missing provider DB) advances without completing', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      // NO provider state DB at all: the collector's state-db read fails, so the page has no fallback facts.
      const threadId = 'zerofact-thread';
      const home = mkHome();
      const codexHome = path.join(home, '.codex');
      const rolloutDir = path.join(codexHome, 'sessions', '2026', '04', '28');
      fs.mkdirSync(rolloutDir, { recursive: true });
      const rollout = path.join(rolloutDir, `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
      let body = '';
      // A large inert rollout: the first bounded page contains NO model facts at all.
      for (let i = 0; i < 3000; i += 1) body += `${JSON.stringify({ type: 'event_msg', timestamp: '2026-05-01T00:00:00.000Z', payload: { type: 'agent_message', message: 'z'.repeat(4000) } })}\n`;
      fs.writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: threadId } })}\n${body}`);
      const session = { id: 'ctm-zerofact', cmd: 'codex', cwd: home, jsonlPath: rollout, _codexTitleSynced: true,
        _providerResumeId: threadId, _modelProcessGeneration: 1, jsonlMtimeMs: 1000,
        _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks.length, 1, 'the tick dispatched a real resolver call');
      const page = harness.ticks[0].results[0];
      // PRODUCER: a zero-fact page with a validated checkpoint is a SAFE PARTIAL, never a hard error.
      assert.equal(page.partial, true, 'the producer reports the zero-fact page as partial');
      assert.equal(page.error, undefined, 'and never as a hard error');
      assert.ok(page.modelScanCheckpoint, 'carrying a validated next checkpoint');
      assert.ok(Array.isArray(page.diagnostics) && page.diagnostics.length >= 1, 'with bounded diagnostics');
      assert.equal(page.reason, 'partial_read', 'and the partial reason, not database_error/unknown');
      // RUNTIME: safe progress is acknowledged, and the page is DEFERRED (never complete).
      const outcome = harness.outcomes.length ? harness.outcomes[0].outcome : null;
      assert.ok(outcome, 'the runtime processed the page');
      assert.equal(outcome.scanProgressAccepted, true, 'zero-fact partial progress is acknowledged');
      assert.equal(outcome.deferred, true, 'and it is deferred, never complete');
      // MAIN: the acknowledged cursor travels onward, and no completion was projected.
      await harness.sync.syncCodingSessionModelsOffThread();
      const nextItem = harness.ticks[1].items[0];
      assert.ok(nextItem.modelScanCheckpoint, 'main stored the checkpoint and carries it onward');
      assert.equal(nextItem.modelScanCheckpoint.revision, page.modelScanCheckpoint.revision, 'at exactly that revision');
      /*
       * (criterion 5, handoff item 8): `broadcasts.length === 0` was a PROXY for "no completion".
       * A semantic health publication legitimately announces PARTIAL progress without any model
       * completion or invented projection, so the proxy is replaced by the real claims: the public
       * envelope says partial, no completion cache was written, and the awaited equal repeat is silent.
       */
      assert.ok(harness.deliveredSnapshots.every((snap) => snap.model_id === '' && snap.model_last_turn === ''),
        'no delivery carried a completed model projection for a partial page');
      assert.equal(session.model_id || '', '', 'no completion projected a model value onto the session');
      assert.equal(session.model_last_turn || '', '', 'and no completed turn either');
      const partialHealth = harness.runtime.publicFields(session).model_observation_health;
      assert.equal(partialHealth.status, 'partial', 'the public envelope reports the partial read');
      assert.equal(partialHealth.reason, 'scan_partial');
      assert.equal(partialHealth.lastSuccessRevision, null, 'a zero-fact partial page establishes no revision');
      assert.equal(harness.runtime.publicFields(session).model_switch_event, null);
      const signatureBefore = harness.runtime.publicSignature(session);
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.runtime.publicSignature(session), signatureBefore,
        'an equal repeated partial tick publishes no new semantic state (no poll churn)');
    }, { dbModule });
  });

  test('REAL producer: a hard read failure with no checkpoint is refused (no progress, no cache)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session, transcript } = fixture();
      // An unreadable transcript path (the file is removed after the item is built is not needed here): point
      // the session at a path that cannot be read at all, so the scan cannot produce a checkpoint.
      const missing = path.join(path.dirname(transcript), 'does-not-exist.jsonl');
      const brokenSession = { ...session, id: 'ctm-hardread', jsonlPath: missing, _claudeSessionId: `${session._claudeSessionId}-hardread`, agentSessionId: `${session._claudeSessionId}-hardread` };
      const harness = realStoreHarness(dbModule, brokenSession, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks.length, 1, 'the tick dispatched');
      const page = harness.ticks[0].results[0];
      assert.ok(!page.modelScanCheckpoint, 'no valid checkpoint can be produced');
      const outcome = harness.outcomes.length ? harness.outcomes[0].outcome : null;
      assert.ok(!outcome || outcome.scanProgressAccepted !== true, 'a hard failure is never acknowledged');
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks[1].items[0].modelScanCheckpoint, undefined, 'and main stores no cursor');
      // A fatal read now legitimately publishes a bounded FAILURE health state, so
      // "nothing was announced" is no longer the contract -- "no completion/model was projected" is.
      assert.equal(session.model_id || '', '', 'no completion model was projected');
      assert.ok(harness.deliveredSnapshots.every((snap) => snap.model_id === ''),
        'and no delivery ever carried a model value');
      // The health belongs to the BROKEN session object (the one that was actually read), not to the
      // never-observed fixture session.
      assert.equal(harness.runtime.publicFields(brokenSession).model_observation_health.status, 'unavailable');
      assert.equal(harness.runtime.publicFields(brokenSession).model_observation_health.reason, 'provider_read_failed');
    }, { dbModule });
  });

  test('REAL producer→runtime→main: a COMPLETE healthy Codex page stays complete (no partial, no defer)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const threadId = 'complete-thread';
      const home = mkCodexHome([{ id: threadId, model: 'gpt-5-codex', rolloutModel: 'gpt-5-codex' }]);
      const codexHome = path.join(home, '.codex');
      const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
      // a COMPLETE codex page needs the real native thread_settings event (selection), the
      // turn context and its terminal -- the header plus a DB fallback alone is legitimately partial.
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:01.000Z',
        payload: { type: 'thread_settings_applied', thread_id: threadId, thread_settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } } })}\n`);
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'turn_context', timestamp: '2026-01-01T00:00:05.000Z', payload: { turn_id: 't1', model: 'gpt-5-codex', effort: 'high' } })}\n`);
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T00:00:09.000Z', payload: { type: 'task_complete', turn_id: 't1' } })}\n`);
      const session = { id: 'ctm-complete', cmd: 'codex', cwd: home, jsonlPath: rollout, _codexTitleSynced: true,
        _providerResumeId: threadId, _modelProcessGeneration: 1, jsonlMtimeMs: 1000,
        _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks.length, 1, 'the tick dispatched');
      const page = harness.ticks[0].results[0];
      // PRODUCER: a complete healthy read must NOT be reported as partial.
      // All REQUIRED native facets must be present with no gaps before this can be called complete.
      assert.equal(page.modelScanCheckpoint.coverage.selection, 'found', 'native settings selection is found');
      assert.equal(page.modelScanCheckpoint.coverage.completed, 'found', 'the completed turn is found');
      assert.notEqual(page.modelScanCheckpoint.coverage.blockedReason, 'gap_in_suffix');
      assert.equal(page.modelScanCheckpoint.history.gapMask, 0, 'no gap health on a healthy read');
      assert.notEqual(page.partial, true, 'a complete healthy page is not partial');
      assert.notEqual(page.reason, 'partial_read', 'and does not claim the partial reason');
      assert.ok(page.modelScanCheckpoint, 'it still publishes its checkpoint');
      assert.equal(page.modelScanCheckpoint.coverage.workRemaining, false, 'with no runnable work left');
      // RUNTIME: acknowledged, and NOT deferred (a complete page may cache completion).
      const outcome = harness.outcomes.length ? harness.outcomes[0].outcome : null;
      assert.ok(outcome, 'the runtime processed the page');
      assert.equal(outcome.scanProgressAccepted, true, 'the complete page is acknowledged');
      assert.notEqual(outcome.deferred, true, 'and it is not deferred');
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.ok(harness.ticks[1].items[0].modelScanCheckpoint, 'the cursor is carried onward');
    }, { dbModule });
  });

  test('REAL producer→runtime→main: a zero-fact partial page with a READABLE but empty provider DB is safe progress', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      // A readable state DB whose row carries NO fallback model: the page still has no model facts.
      const threadId = 'emptyfallback-thread';
      const home = mkCodexHome([{ id: threadId, model: '' }]);
      const codexHome = path.join(home, '.codex');
      const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
      let body = '';
      for (let i = 0; i < 3000; i += 1) body += `${JSON.stringify({ type: 'event_msg', timestamp: '2026-05-01T00:00:00.000Z', payload: { type: 'agent_message', message: 'z'.repeat(4000) } })}\n`;
      fs.appendFileSync(rollout, body);
      const session = { id: 'ctm-emptyfallback', cmd: 'codex', cwd: home, jsonlPath: rollout, _codexTitleSynced: true,
        _providerResumeId: threadId, _modelProcessGeneration: 1, jsonlMtimeMs: 1000,
        _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };
      const harness = realStoreHarness(dbModule, session, { mustResolve: () => true });
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.equal(harness.ticks.length, 1, 'the tick dispatched');
      const page = harness.ticks[0].results[0];
      // Prove the page really is zero-fact before claiming anything from it.
      assert.ok(Array.isArray(page.observations), 'the page carries an observation list');
      assert.equal(page.observations.length, 0, 'the page really contains no model fact');
      assert.equal(page.partial, true, 'the zero-fact page is reported as partial (safe progress)');
      assert.equal(page.error, undefined, 'never as a hard error');
      assert.ok(page.modelScanCheckpoint, 'with a validated next checkpoint');
      assert.equal(page.modelScanCheckpoint.coverage.workRemaining, true, 'whose coverage still owes work');
      const outcome = harness.outcomes.length ? harness.outcomes[0].outcome : null;
      assert.ok(outcome, 'the runtime processed the page');
      assert.equal(outcome.scanProgressAccepted, true, 'safe zero-fact progress is acknowledged');
      assert.equal(outcome.deferred, true, 'and never treated as complete');
      await harness.sync.syncCodingSessionModelsOffThread();
      assert.ok(harness.ticks[1].items[0].modelScanCheckpoint, 'main stores the checkpoint and carries it onward');
      // the partial read is now a PUBLIC semantic state, not an absence of
      // broadcasts -- the load-bearing claims are "no completion was projected" and "equal state is
      // silent", never "nothing was announced".
      /*
       * `broadcasts.length === 0` was a PROXY for "no completion" and is now
       * meaningless (a semantic PARTIAL health publication legitimately announces itself). The
       * load-bearing claims are: no COMPLETION MODEL projection was published, the public envelope says
       * partial, and an equal repeat publishes nothing new.
       */
      assert.equal(session.model_id || '', '', 'no completion projected a model value onto the session');
      assert.equal(session.model_last_turn || '', '', 'and no completed turn was invented');
      assert.ok(harness.deliveredSnapshots.every((snap) => snap.model_id === '' && snap.model_last_turn === ''),
        'and no delivery ever carried a completed model projection');
      assert.equal(harness.runtime.publicFields(session).model_observation_health.status, 'partial');
      assert.equal(harness.runtime.publicFields(session).model_observation_health.reason, 'scan_partial');
      assert.equal(harness.runtime.publicFields(session).model_observation_health.lastSuccessRevision, null);
    }, { dbModule });
  });

  test('the REAL production store acknowledges a scanned page on a cloned DB, and the next request inherits its revision', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    // `lib` is lib/coding-agent-models, which does NOT export the runtime factory. Import the
    // ACTUAL runtime module (the same way this file's other fixtures do), so the real applier runs.
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      // The real bind() resolves the owner against the real session rows, so seed them the way the app
      // does: a ctm_sessions row plus its agent_sessions link with the same provider.
      dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', 'store')").run(session.id);
      dbModule.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'claude')")
        .run(session._claudeSessionId, session.id);
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => {
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'persistCodingSessionModelObservation') return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
          throw Object.assign(new Error(`unexpected owner op ${op}`), { code: 'EOP' });
        },
        broadcast: () => {}, reportDiagnostic: () => {},
      });
      const ticks = [];
      const sync = makeSync(session, runtime, ticks, { mustResolve: () => true });

      await sync.syncCodingSessionModelsOffThread();
      const row = dbModule.dbFor('coding_session_model_state').prepare(
        'SELECT ctm_session_id, agent_type, provider_session_id, process_generation, revision FROM coding_session_model_state WHERE ctm_session_id = ?'
      ).get(session.id);
      assert.ok(row, 'the production store created the owner row');
      assert.equal(row.provider_session_id, session._claudeSessionId, 'the row is bound to the exact provider thread');
      assert.ok(ticks[0].results[0].modelScanCheckpoint, 'the first page produced a cursor');
      assert.equal(ticks[0].items[0].modelScanCheckpoint, undefined, 'an initial request carries no cursor');

      await sync.syncCodingSessionModelsOffThread();
      assert.ok(ticks[1].items[0].modelScanCheckpoint, 'the cursor the STORE acknowledged reached the next request');
      assert.equal(ticks[1].results[0].modelScanInputRevision, ticks[1].items[0].modelScanCheckpoint.revision,
        'the result echoes exactly the revision the request was issued with');
      assert.ok(ticks[1].results[0].modelScanCheckpoint.revision > ticks[0].results[0].modelScanCheckpoint.revision,
        'the cursor advances monotonically across ticks');
    }, { dbModule });
  });

  /*
   * (binding lifetimes). The STABLE cross-tick checkpoint identity deliberately EXCLUDES the
   * volatile file mtime/size, so an ordinary APPEND -- which always moves the mtime -- still carries the
   * accepted checkpoint into the next ordinary tick, and the appended evidence settles. The mtime itself
   * stays in _modelSyncSignature, which is what schedules that ordinary probe in the first place.
   */
  test('codex: an acknowledged pending context, an appended terminal and a moved mtime settle through ordinary ticks', async () => {
    /*
     * this is the REQUIRED pending-context -> appended-terminal case, and it is real CODEX (not a
     * generic Claude assistant append): the rollout carries a turn_context whose turn has no terminal yet,
     * the next ordinary tick carries the acknowledged checkpoint across an mtime change, and the appended
     * task_complete is paired with the ORIGINAL context.
     *
     * The owner side is the REAL production store on a cloned DB, so the acknowledgement that makes the
     * carry legal is the same SQL the running server performs.
     */
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const threadId = 'append-thread';
    const home = mkCodexHome([{ id: threadId, model: 'gpt-5-codex', rolloutModel: 'gpt-5-codex' }]);
    const codexHome = path.join(home, '.codex');
    const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
    assert.ok(fs.existsSync(rollout), 'the codex fixture placed a rollout the collector can discover');
    // The turn context is written BEFORE the API call: pending, with no terminal in the file yet.
    fs.appendFileSync(rollout, `${JSON.stringify({ type: 'turn_context', timestamp: '2026-07-01T00:00:05.000Z',
      payload: { turn_id: 't9', model: 'gpt-5-codex', effort: 'high' } })}\n`);
    const session = { id: 'ctm-codex-append', cmd: 'codex', cwd: home, jsonlPath: rollout,
      _providerResumeId: threadId, _modelProcessGeneration: 1, _codexTitleSynced: true, jsonlMtimeMs: 1000,
      _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };

    await tempDb.withClonedDb(async () => {
      dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'codex', 'codex')").run(session.id);
      dbModule.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'codex')")
        .run(threadId, session.id);
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => {
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'persistCodingSessionModelObservation') return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
          throw Object.assign(new Error(`unexpected owner op ${op}`), { code: 'EOP' });
        },
        broadcast: () => {}, reportDiagnostic: () => {},
      });
      const ticks = [];
      const sync = makeSync(session, runtime, ticks);

      await sync.syncCodingSessionModelsOffThread();
      assert.equal(ticks.length, 1, 'the first ordinary tick resolved');
      const first = ticks[0].results[0];
      assert.equal(first.scanCoverage.latestContext, 'found', 'codex wrote a turn context');
      assert.equal(first.scanCoverage.completed, 'pending', 'a context with no terminal is not a completed turn');
      assert.ok(first.modelScanCheckpoint, 'the pending page was acknowledged');

      // The turn completes, and the session's cached mtime moves with the append.
      fs.appendFileSync(rollout, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-07-01T00:00:09.000Z',
        payload: { type: 'task_complete', turn_id: 't9' } })}\n`);
      session.jsonlMtimeMs = 987654321;

      await sync.syncCodingSessionModelsOffThread();
      assert.equal(ticks.length, 2, 'the appended mtime schedules an ordinary probe');
      assert.ok(ticks[1].items[0].modelScanCheckpoint,
        'the mtime change did NOT retire the checkpoint: an append is the same source');
      assert.equal(ticks[1].items[0].modelScanCheckpoint.revision, first.modelScanCheckpoint.revision,
        'the carried checkpoint is exactly the acknowledged one');
      assert.equal(ticks[1].results[0].modelScanInputRevision, ticks[1].items[0].modelScanCheckpoint.revision,
        'the scanner resumed from the acknowledged revision');
      const completed = ticks[1].results[0].observations.find((fact) => fact.kind === 'completed-turn');
      assert.ok(completed, 'the appended terminal completed the acknowledged pending context');
      assert.equal(completed.sourceRevision, 't9', 'the ORIGINAL turn metadata is used');
      assert.equal(ticks[1].results[0].scanCoverage.completed, 'found');
    }, { dbModule });
  });

  /*
   * (in-flight fence). A source that retargets DURING the awaited persistence must be neither
   * acknowledged NOR completed: caching the NEW source's signature on behalf of a result that belongs to
   * the OLD one would let the next ordinary tick skip the probe it owes.
   *
   * The fixture is discriminating on purpose: tick 1 runs WITHOUT mustResolve (nothing is cached yet, so
   * it probes), and tick 2 also runs without mustResolve -- so a second tick can only happen because the
   * withheld completion left no fresh signature behind.
   */
  test('a source retarget DURING the awaited persistence is neither acknowledged nor completed (REAL store)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
    const { session, transcript } = fixture();
    let entered; const enteredPromise = new Promise((resolve) => { entered = resolve; });
    let release; const held = new Promise((resolve) => { release = resolve; });
    await tempDb.withClonedDb(async () => {
      dbModule.dbFor('ctm_sessions').prepare("INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', 'held')").run(session.id);
      dbModule.dbFor('agent_sessions').prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, 'claude')")
        .run(session._claudeSessionId, session.id);
      const runtime = createCodingSessionModelRuntime({
        getSession: () => session,
        requestOwner: async (op, payload) => {
          if (op === 'bindCodingSessionModelState') return dbModule.bindCodingSessionModelState(payload.owner, payload.options);
          if (op === 'persistCodingSessionModelObservation') {
            // A REAL store write, held open while the provider source moves underneath it.
            entered();
            await held;
            return dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
          }
          throw Object.assign(new Error(`unexpected owner op ${op}`), { code: 'EOP' });
        },
        broadcast: () => {}, reportDiagnostic: () => {},
      });
      const ticks = [];
      const sync = makeSync(session, runtime, ticks);

      const tick = sync.syncCodingSessionModelsOffThread();
      await enteredPromise;
      session.jsonlPath = path.join(path.dirname(transcript), 'moved', `${session._claudeSessionId}.jsonl`);
      release();
      await tick;
      assert.equal(ticks.length, 1);
      assert.equal(ticks[0].results[0].scanCoverage.workRemaining, false,
        'precondition: the page itself was complete, so only the fence can withhold its effects');

      await sync.syncCodingSessionModelsOffThread();
      assert.equal(ticks.length, 2, 'a withheld completion did not suppress the next ordinary probe');
      assert.equal(ticks[1].items[0].modelScanCheckpoint, undefined,
        'and the retargeted source inherited nothing from the old one');
    }, { dbModule });
  });
});

/*
 *: the server half of the canonical
 * live model owner. Everything below drives the REAL runtime against the REAL production store
 * operations on a cloned DB (the existing tempDb fixture) and against the REAL collector, so the
 * published owner, the owner-scoped health annotation and the accepted switch event are proved
 * against the same SQL and the same scanner the running server uses.
 *
 * The load-bearing rules under test:
 * - the SOLE owner source is runtime.snapshot(session, detectAgentType(session.cmd)) -- never a
 * stored generation, a launch-plan counter, a linked transcript list or a caller-supplied owner;
 * - the public owner object carries only the four core fields (no route keys);
 * - health is exactly {status, reason, owner, lastSuccessRevision}, is scoped to the ACTUAL session
 * object and the EXACT owner, and never borrows another object's or another owner's receipt;
 * - only a checkpoint that main ACTUALLY stored may establish acknowledged scanner evidence;
 * - a superseded context publishes nothing (no bind, no projection, no broadcast, no health).
 */
describe('canonical owner, owner-scoped health and accepted switch evidence', () => {
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  const { collectNativeModelObservations } = require('../workers/read-pool-model-collector');

  const HEALTH_KEYS = ['lastSuccessRevision', 'owner', 'reason', 'status'];
  const OWNER_CORE_KEYS = ['agentType', 'ctmSessionId', 'processGeneration', 'providerSessionId'];

  function fixture({ id = 'ctm', generation = 1, rows = 2 } = {}) {
    const home = mkHome();
    const configDir = path.join(home, '.claude');
    const projects = path.join(configDir, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    const providerSessionId = `${id}-provider`;
    const transcript = path.join(projects, `${providerSessionId}.jsonl`);
    const lines = [];
    for (let i = 0; i < rows - 2; i += 1) lines.push(JSON.stringify({ type: 'user', sessionId: providerSessionId, timestamp: '2026-03-01T00:00:00.000Z', pad: 'f'.repeat(1000) }));
    lines.push(JSON.stringify({ type: 'attachment', sessionId: providerSessionId, timestamp: '2026-04-01T00:00:00.000Z', uuid: 'id-1',
      attachment: { type: 'model', identity: { modelId: 'claude-opus-5' } } }));
    lines.push(JSON.stringify({ type: 'assistant', sessionId: providerSessionId, timestamp: '2026-04-01T00:00:01.000Z', uuid: 'turn-1',
      message: { model: 'claude-sonnet-5' } }));
    fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
    const session = { id, cmd: 'claude', cwd: home, jsonlPath: transcript,
      _claudeSessionId: providerSessionId, agentSessionId: providerSessionId, _modelProcessGeneration: generation,
      _launchEnvOverrides: { HOME: home, CLAUDE_CONFIG_DIR: configDir } };
    return { home, session, providerSessionId, transcript };
  }

  // `hold` lets a case park the transport inside a real owner request (bind or persist) so a
  // supersession can be injected at exactly that boundary.
  function harness(dbModule, session, options = {}) {
    /*
     * correction (3): the seeded rows must name the session's ACTUAL CLI provider (the
     * existing detector on the real command), and the exact provider session id must come from the
     * runtime's own snapshot -- hardcoding claude made every non-Claude composition fail its bind.
     */
    const agentType = lib.detectAgentType(session.cmd || '') || 'claude';
    const sessions = new Map([[session.id, session]]);
    const calls = []; const broadcasts = []; const diagnostics = []; const ticks = [];
    let beforeOwner = null;
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => {
        if (beforeOwner) await beforeOwner(op, payload);
        let reply;
        /*
         * A scoped BEFORE-DISPATCH fault reply (this harness owns `options`): it replaces the real
         * owner call ENTIRELY, so an injected refusal never commits the offered observation and the
         * durable state is genuinely untouched. The post-dispatch `rewriteReply` seam below cannot
         * express that -- its reply describes a store that already ran, so its revision is the ADVANCED
         * one and it can never satisfy the valid invalid-refusal branch.
         */
        const injected = typeof options.beforeReply === 'function' ? options.beforeReply(op, payload) : null;
        if (injected) reply = injected;
        else if (op === 'bindCodingSessionModelState') reply = dbModule.bindCodingSessionModelState(payload.owner, payload.options);
        else if (op === 'persistCodingSessionModelObservation') reply = dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
        else throw new Error(`unexpected owner op ${op}`);
        // Optional fault injection for the REAL owner reply (never for the request); the default path is
        // byte-for-byte the production store.
        if (typeof options.rewriteReply === 'function') {
          const rewritten = options.rewriteReply(op, reply, payload);
          if (rewritten) reply = rewritten;
        }
        calls.push({ op, payload, reply });
        return reply;
      },
      broadcast: (s) => broadcasts.push(s),
      reportDiagnostic: (d) => diagnostics.push(d),
      ...(options.persistSwitchEvent ? { persistSwitchEvent: options.persistSwitchEvent } : {}),
    });
    const syncOptions = {
      sessions,
      dbModule: { getSessionTitleNew: () => null, setSessionTitleNew: () => {} },
      broadcastSessionList: () => {},
      modelStateRuntime: runtime,
      modelSyncNow: () => 1000,
      persistModelSelections: async () => ({ entries: [], generation: 0 }),
      resolveAgentModelsOffThread: async (items) => {
        const results = collectNativeModelObservations(items, { homeDir: session._launchEnvOverrides.HOME });
        if (options.transformResult) await options.transformResult(results, items);
        ticks.push({ items: JSON.parse(JSON.stringify(items)), results: JSON.parse(JSON.stringify(results)) });
        return results;
      },
    };
    if (options.mustResolve) syncOptions.mustResolve = options.mustResolve;
    /*
     * correction (3): the owner rows are seeded from the RUNTIME's own snapshot -- the actual
     * CLI provider (existing detector) and the exact provider session id it resolves -- so a Gemini or
     * OpenCode composition binds against the rows the production store would have.
     */
    const ownerSnapshot = runtime.snapshot(session, agentType);
    const providerSessionId = options.providerSessionId || (ownerSnapshot && ownerSnapshot.providerSessionId) || '';
    /*
     * correction (3): the DURABLE rows carry the store's canonical provider spelling, which is
     * `gemini_cli` for the gemini agent (lib/storage/coding-session-model-store.js:124/189/222) while the
     * runtime owner keeps using the agent type itself. Seeding `gemini` made every Gemini bind answer
     * `{reason:'owner', state:null}`, so the real composition could never reach the store.
     */
    const storageProvider = agentType === 'gemini' ? 'gemini_cli' : agentType;
    dbModule.dbFor('ctm_sessions').prepare('INSERT OR IGNORE INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)')
      .run(session.id, storageProvider, '');
    dbModule.dbFor('agent_sessions').prepare('INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
      .run(providerSessionId, session.id, storageProvider);
    const outcomes = [];
    const apply = runtime.applyResult.bind(runtime);
    runtime.applyResult = async (target, result, isStillCurrent) => {
      const outcome = await apply(target, result, isStillCurrent);
      outcomes.push({ result, outcome });
      return outcome;
    };
    return {
      runtime, sessions, calls, broadcasts, diagnostics, ticks, outcomes,
      sync: lib.createCodingAgentModelSync(syncOptions),
      setBeforeOwner: (fn) => { beforeOwner = fn; },
      binds: () => calls.filter((entry) => entry.op === 'bindCodingSessionModelState'),
      persists: () => calls.filter((entry) => entry.op === 'persistCodingSessionModelObservation'),
      state: () => dbModule.getCodingSessionModelState(session.id),
      fields: (target = session) => runtime.publicFields(target),
    };
  }

  // A REAL Gemini world: the collector reads this transcript through the ordinary `gemini` branch, so a
  // composition test here exercises the actual non-scanner producer, not a hand-shaped result.
  function geminiFixture({ id = 'ctm-gemini' } = {}) {
    const home = mkHome();
    const geminiHome = path.join(home, '.gemini');
    fs.mkdirSync(geminiHome, { recursive: true });
    const providerSessionId = `${id}-provider`;
    const transcript = path.join(geminiHome, 'session.json');
    fs.writeFileSync(transcript, JSON.stringify({
      kind: 'main',
      sessionId: providerSessionId,
      messages: [{ type: 'gemini', id: 'm1', model: 'gemini-2.5-pro', content: 'hello', timestamp: '2026-05-01T00:00:00.000Z' }],
    }));
    const session = { id, cmd: 'gemini', cwd: home, type: 'pty',
      _claudeSessionId: providerSessionId, agentSessionId: providerSessionId,
      _geminiTranscriptPath: transcript, _modelProcessGeneration: 1,
      _launchEnvOverrides: { HOME: home, GEMINI_CLI_HOME: geminiHome } };
    return { home, session, providerSessionId, transcript };
  }

  // The public owner object: EXACTLY the four core fields, never the internal route keys.
  function publicOwner(owner) {
    return owner ? {
      ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
      providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
    } : null;
  }

  test('the runtime exposes the new health methods alongside every existing export', () => {
    const shell = { id: 'ctm-api', cmd: 'bash -l', cwd: '/work' };
    const runtime = createCodingSessionModelRuntime({ getSession: () => shell, requestOwner: async () => ({}), broadcast: () => {}, reportDiagnostic: () => {} });
    for (const name of ['publicFields', 'publicSignature', 'observeCollectorResult']) {
      assert.equal(typeof runtime[name], 'function', `runtime.${name} is a factory method`);
    }
    // The three public-namespace callers must not have been replaced by the new wiring.
    for (const name of ['snapshot', 'applyResult', 'observeHook', 'hydrate', 'registerAdoptedOwner', 'project']) {
      assert.equal(typeof runtime[name], 'function', `runtime.${name} is preserved`);
    }
    const publicHelper = require('../lib/coding-session-model-public');
    for (const name of ['publicModelFields', 'publicModelSignature', 'pickCreatedModelFields']) {
      assert.equal(typeof publicHelper[name], 'function', `coding-session-model-public exports ${name}`);
    }
  });

  function assertEnvelopeShape(fields, { owner, status, reason, lastSuccessRevision }) {
    assert.deepEqual(Object.keys(fields).sort(), ['model_observation_health', 'model_owner', 'model_switch_event'],
      'exactly the three OWN authority fields');
    assert.deepEqual(Object.keys(fields.model_observation_health).sort(), HEALTH_KEYS, 'exactly the four health fields');
    if (owner === null) assert.equal(fields.model_owner, null);
    else {
      assert.deepEqual(Object.keys(fields.model_owner).sort(), OWNER_CORE_KEYS, 'only the four core owner fields, never route keys');
      assert.deepEqual(fields.model_owner, owner);
    }
    assert.equal(fields.model_observation_health.status, status);
    assert.equal(fields.model_observation_health.reason, reason);
    assert.equal(fields.model_observation_health.lastSuccessRevision, lastSuccessRevision);
    assert.equal(fields.model_switch_event, null);
  }

  test('a real accepted page publishes the canonical owner, its durable revision and current health', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture();
      const h = harness(dbModule, session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      assert.ok(h.ticks.length === 1, 'the page was really collected');
      const durable = h.state();
      const owner = h.runtime.snapshot(session, 'claude');
      assert.ok(owner, 'the runtime snapshot is the sole owner source');

      const fields = h.fields();
      assertEnvelopeShape(fields, { owner: publicOwner(owner), status: 'current', reason: null, lastSuccessRevision: durable.revision });
      assert.equal(fields.model_owner.processGeneration, 1);
      assert.ok(Number.isSafeInteger(fields.model_observation_health.lastSuccessRevision));
      // The envelope is a GETTER, not a stored session field: nothing new may leak onto the session.
      const serialized = JSON.stringify(session);
      assert.equal(serialized.includes('model_owner'), false, 'the owner is never a stored session field');
      assert.equal(serialized.includes('model_observation_health'), false);
      assert.equal(serialized.includes('model_switch_event'), false);
      // Internal processing metadata is never published.
      const envelopeText = JSON.stringify(fields);
      for (const key of ['processedValidCount', 'invalidObservation', 'checkpointStored', 'modelScanCheckpoint',
        'modelExecutionRecipe', 'executionGrant', 'launchEnvOverrides']) {
        assert.equal(envelopeText.includes(key), false, `${key} never reaches the public envelope`);
      }
      assert.equal(h.fields().model_observation_health.status, 'current', 'repeated reads are stable');
    }, { dbModule });
  });

  test('a legitimate process generation zero is a real owner, not an unknown one', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-gen0', generation: 0 });
      // The owner generation must be EXPLICIT (`_modelProcessGeneration`), and a
      // zero generation is legitimate -- so it has to be reachable through that exact field.
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const fields = h.fields();
      assert.ok(fields.model_owner, 'generation zero is preserved as a valid owner');
      assert.equal(fields.model_owner.processGeneration, 0);
      assert.equal(fields.model_observation_health.status, 'current');
    }, { dbModule });
  });

  test('a session with no native CLI owner publishes NO envelope and issues no owner request', () => {
    const requests = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => null,
      requestOwner: async (op) => { requests.push(op); throw new Error('an owner request must never be issued'); },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
    /*
     * ROOT decision (Stage-B handoff item 1): a shell / native Memda chat session has no native owner
     * at all, so `publicFields` answers null and `publicSignature` is the empty string — the server
     * spreads `(publicFields(s) || {})` and the payload keeps its previous shape. An explicit three-key
     * envelope is reserved for a session whose CLI agent type IS native but whose owner is unknown.
     */
    for (const subject of [
      { id: 'ctm-shell', cmd: 'bash -l', cwd: '/work', type: 'shell' },
      { id: 'ctm-zsh', cmd: '/bin/zsh', cwd: '/work', type: 'pty' },
      { id: 'ctm-memda', cmd: 'memda coding', cwd: '/work', type: 'memda' },
      null,
      undefined,
    ]) {
      assert.equal(runtime.publicFields(subject), null, `${subject && subject.cmd}: no authority envelope`);
      assert.equal(runtime.publicSignature(subject), '', `${subject && subject.cmd}: an empty signature`);
    }
    // A native CLI command whose owner cannot be established DOES get the explicit envelope.
    const orphan = { id: '', cmd: 'claude', cwd: '/work', type: 'pty' };
    assertEnvelopeShape(runtime.publicFields(orphan),
      { owner: null, status: 'unavailable', reason: 'owner_unavailable', lastSuccessRevision: null });
    assert.deepEqual(requests, [], 'publishing the envelope performs no store/provider work');
  });

  test('health lifecycle: a read failure keeps the success receipt, and a no-op recovery restores current', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture({ id: 'ctm-life' });
      const h = harness(dbModule, session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const first = h.fields();
      const acceptedRevision = first.model_observation_health.lastSuccessRevision;
      const modelIdBefore = session.model_id;
      const durableBefore = h.state().revision;
      assert.equal(first.model_observation_health.status, 'current');

      // A provider read failure: unavailable, with the SAME-OWNER success receipt preserved.
      const owner = h.runtime.snapshot(session, 'claude');
      const failed = await h.runtime.applyResult(session, { id: session.id, owner, error: new Error('provider blew up') });
      assert.equal(failed.reason, 'read');
      const afterFailure = h.fields();
      assertEnvelopeShape(afterFailure, { owner: publicOwner(owner), status: 'unavailable', reason: 'provider_read_failed', lastSuccessRevision: acceptedRevision });
      assert.equal(session.model_id, modelIdBefore, 'a read failure changes no model fact');
      assert.equal(h.state().revision, durableBefore, 'and writes nothing durable');

      // Recovery through a complete validated page: the same facts replay as an exact no-op, which is
      // a successfully processed observation, so health returns to current at the SAME revision.
      await h.sync.syncCodingSessionModelsOffThread();
      const recovered = h.fields();
      assert.equal(recovered.model_observation_health.status, 'current');
      assert.equal(recovered.model_observation_health.reason, null);
      assert.equal(recovered.model_observation_health.lastSuccessRevision, acceptedRevision);
      assert.equal(session.model_id, modelIdBefore, 'recovery does not rewrite the model id');
      assert.equal(h.state().revision, durableBefore, 'recovery does not advance the durable revision');
    }, { dbModule });
  });

  test('an invalid same-owner observation is unavailable/invalid_observation and never acknowledges the page', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture({ id: 'ctm-invalid' });
      let corrupt = true;
      const h = harness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          const page = results[0];
          if (!corrupt || !page || !Array.isArray(page.observations) || !page.observations.length) return;
          page.observations = [{ ...page.observations[0], source: 'invalid-source' }, ...page.observations.slice(1)];
        },
      });
      await h.sync.syncCodingSessionModelsOffThread();
      const invalid = h.persists().filter((entry) => entry.reply && entry.reply.reason === 'invalid');
      assert.ok(invalid.length >= 1, 'the REAL store refused the malformed fact');
      const fields = h.fields();
      assert.equal(fields.model_observation_health.status, 'unavailable');
      assert.equal(fields.model_observation_health.reason, 'invalid_observation');
      assert.equal(h.fields().model_switch_event, null);
    }, { dbModule });
  });

  test('a store failure is unavailable/model_store_unavailable for both bind and persist, preserving the receipt', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    for (const target of ['bindCodingSessionModelState', 'persistCodingSessionModelObservation']) {
      const slug = target === 'bindCodingSessionModelState' ? 'bind' : 'persist';
      await tempDb.withClonedDb(async () => {
        const { session } = fixture({ id: `ctm-store-${slug}` });
        /*
         * The persist variant needs the SECOND tick to reach a real owner persist. An unchanged scan
         * emits NO observations, so the fixture re-offers a REAL fact captured from the first scan under
         * the CURRENT valid checkpoint -- a legitimate validated no-op replay, never a synthesized value.
         */
        let reoffer = null;
        const h = harness(dbModule, session, {
          mustResolve: () => true,
          transformResult: (results) => {
            const page = results[0];
            if (!reoffer || !page) return;
            page.observations = [reoffer, ...(page.observations || [])];
          },
        });
        await h.sync.syncCodingSessionModelsOffThread();
        const accepted = h.fields().model_observation_health.lastSuccessRevision;
        const modelId = session.model_id;
        assert.ok(accepted !== null, `${slug}: precondition, a durable success receipt exists`);
        const captured = JSON.parse(JSON.stringify(h.ticks[0].results[0].observations));
        assert.ok(captured.length >= 1, `${slug}: the first scan produced real evidence to replay`);

        let armed = true;
        let reachedOp = null;
        h.setBeforeOwner((calledOp) => {
          // Only the DESIGNATED op may fail: closing over the loop variable instead of the called op
          // made both variants throw on the bind and left the persist case unproven.
          if (!armed || calledOp !== target) return;
          armed = false;
          reachedOp = calledOp;
          throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
        });
        reoffer = target === 'persistCodingSessionModelObservation' ? captured[0] : null;
        await h.sync.syncCodingSessionModelsOffThread();
        assert.equal(reachedOp, target, `${slug}: the designated op was actually reached`);
        const fields = h.fields();
        assert.equal(fields.model_observation_health.status, 'unavailable', `${slug}: unavailable`);
        assert.equal(fields.model_observation_health.reason, 'model_store_unavailable', `${slug}: the failure category is named at the branch`);
        assert.equal(fields.model_observation_health.lastSuccessRevision, accepted, `${slug}: the same-owner success receipt survives`);
        assert.equal(session.model_id, modelId, `${slug}: no model fact moved`);
        h.setBeforeOwner(null);
      }, { dbModule });
    }
  });

  test('a queue refusal is unavailable/queue_full and acknowledges nothing', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const { session } = fixture({ id: 'ctm-queue' });
      const h = harness(dbModule, session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const accepted = h.fields().model_observation_health.lastSuccessRevision;
      const page = h.ticks[0].results[0];

      let release; const gate = new Promise((resolve) => { release = resolve; });
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      h.setBeforeOwner(async () => { entered(); await gate; });
      const queued = [];
      try {
        for (let i = 0; i < 33; i += 1) queued.push(h.runtime.applyResult(session, { ...page, id: session.id }));
        await reached;
        const refused = await queued[32];
        assert.equal(refused.reason, 'busy', 'the 33rd queued apply is refused');
        assert.equal(refused.deferred, true);
        assert.notEqual(refused.scanProgressAccepted, true, 'a refused apply acknowledges no scan progress');
        const fields = h.fields();
        assert.equal(fields.model_observation_health.status, 'unavailable');
        assert.equal(fields.model_observation_health.reason, 'queue_full');
        assert.equal(fields.model_observation_health.lastSuccessRevision, accepted, 'the receipt survives a queue refusal');
      } finally {
        // Release and DRAIN every queued apply even when an assertion above failed, so no test handle
        // leaks into the next case.
        release();
        await Promise.allSettled(queued);
        h.setBeforeOwner(null);
      }
      // After the drain: a bare direct apply is NOT a successful collector read, so the refusal state
      // stands rather than being washed into a false fresh current claim.
      const after = h.fields().model_observation_health;
      assert.equal(after.status, 'unavailable', 'a direct apply never freshens collector health');
      assert.equal(after.reason, 'queue_full');
      assert.equal(after.lastSuccessRevision, accepted);
    }, { dbModule });
  });

  test('an already-issued bind may finish, but a superseded apply writes nothing later', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-fence' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const modelId = made.session.model_id;
      const healthBefore = h.fields().model_observation_health;
      const bindsBefore = h.binds().length;
      const persistsBefore = h.persists().length;
      const broadcastsBefore = h.broadcasts.length;
      const page = h.ticks[0].results[0];

      let release; const gate = new Promise((resolve) => { release = resolve; });
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      let held = false;
      h.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState' || held) return;
        held = true;
        entered(); await gate;
      });
      // The private currentness predicate a native-switch caller supplies. It is honest about the
      // ordering: the request below is already in flight, so the ALREADY-ISSUED bind may complete --
      // what must not happen is any LATER persist, projection, notify, health or broadcast.
      let live = true;
      const pending = h.runtime.applyResult(made.session, { ...page, id: made.session.id }, () => live);
      try {
        await reached;
        live = false;
      } finally {
        release();
      }
      const outcome = await pending;
      assert.equal(outcome.reason, 'superseded');
      assert.equal(h.binds().length, bindsBefore + 1, 'exactly the already-issued bind was issued, and no other');
      assert.equal(h.persists().length, persistsBefore, 'no observation was persisted after the supersession');
      assert.equal(h.broadcasts.length, broadcastsBefore, 'nothing was projected or broadcast');
      assert.equal(made.session.model_id, modelId, 'no model fact moved');
      assert.deepEqual(h.fields().model_observation_health, healthBefore, 'no stale health was published');
      h.setBeforeOwner(null);
    }, { dbModule });
  });

  test('a genuinely QUEUED superseded predicate issues zero further bind requests', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-queued-fence' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const bindsBefore = h.binds().length;
      const persistsBefore = h.persists().length;
      const owner = h.runtime.snapshot(made.session, 'claude');

      let release; const gate = new Promise((resolve) => { release = resolve; });
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      h.setBeforeOwner(async (op) => { if (op === 'bindCodingSessionModelState') { entered(); await gate; } });
      // A: takes the queue and parks inside its bind. B: queued behind it with a predicate that is
      // already false when its queued work runs, so B must issue ZERO bind requests of its own.
      const first = h.runtime.applyResult(made.session, { id: made.session.id, owner, observations: [] }, () => true);
      await reached;
      const second = h.runtime.applyResult(made.session, { id: made.session.id, owner, observations: [] }, () => false);
      try {
        release();
      } finally {
        await Promise.allSettled([first, second]);
      }
      const secondOutcome = await second;
      assert.equal(secondOutcome.reason, 'superseded', 'the queued predicate was consulted before any request');
      assert.equal(h.binds().length, bindsBefore + 1, 'only the first apply bound; the superseded one issued zero');
      assert.equal(h.persists().length, persistsBefore, 'and wrote nothing');
      h.setBeforeOwner(null);
    }, { dbModule });
  });

  test('REAL applier: a same-owner source that moves during the awaited bind publishes nothing stale', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-applier-fence' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const healthBefore = h.fields().model_observation_health;
      const modelId = made.session.model_id;
      const persistsBefore = h.persists().length;
      const broadcastsBefore = h.broadcasts.length;

      // The PRODUCTION applier holds its own bind; the fixture moves the provider SOURCE (a real new
      // transcript for the same owner/thread) while that bind is in flight.
      let armed = true;
      h.setBeforeOwner((op) => {
        if (op !== 'bindCodingSessionModelState' || !armed) return;
        armed = false;
        const movedDir = path.join(path.dirname(made.transcript), 'moved');
        fs.mkdirSync(movedDir, { recursive: true });
        const moved = path.join(movedDir, `${made.providerSessionId}.jsonl`);
        fs.copyFileSync(made.transcript, moved);
        made.session.jsonlPath = moved;
      });
      await h.sync.syncCodingSessionModelsOffThread();
      h.setBeforeOwner(null);
      assert.equal(armed, false, 'the source really moved during the awaited owner request');
      assert.equal(h.persists().length, persistsBefore, 'no observation was persisted for the moved source');
      assert.equal(h.broadcasts.length, broadcastsBefore, 'and no projection/broadcast happened');
      assert.equal(made.session.model_id, modelId, 'and no model fact was rewritten');
      assert.deepEqual(h.fields().model_observation_health, healthBefore,
        'a superseded collector context publishes no stale health');
      // The next tick re-scans the moved source through the ordinary path.
      await h.sync.syncCodingSessionModelsOffThread();
      assert.ok(h.ticks.length >= 2, 'the ordinary path keeps running');
    }, { dbModule });
  });

  test('hydration restores usable matching facts, and an empty store claims no model', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-hydrate' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.runtime.hydrate(made.session);
      const emptyFields = h.fields();
      assertEnvelopeShape(emptyFields, { owner: publicOwner(h.runtime.snapshot(made.session, 'claude')),
        status: 'unavailable', reason: 'no_model_evidence', lastSuccessRevision: null });

      await h.sync.syncCodingSessionModelsOffThread();
      const restored = await h.runtime.hydrate(made.session);
      assert.ok(restored, 'the hydrate ran');
      const fields = h.fields();
      assert.equal(fields.model_observation_health.status, 'restored');
      assert.equal(fields.model_observation_health.reason, 'restored');
      assert.ok(Number.isSafeInteger(fields.model_observation_health.lastSuccessRevision));
      assert.ok(made.session.model_state, 'the stored facts remain the qualified detail');
    }, { dbModule });
  });

  test('health is scoped to the ACTUAL session object and the EXACT owner (no borrowing)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-scope' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.fields().model_observation_health.status, 'current');

      // 1. An equal-field REPLACEMENT object is a different session object: it must not inherit the
      // original object's private health (the WeakMap is keyed by the actual object AND the owner).
      const replacement = { ...made.session };
      h.sessions.set(made.session.id, replacement);
      const replacementFields = h.fields(replacement);
      assert.equal(replacementFields.model_observation_health.status, 'unavailable');
      assert.equal(replacementFields.model_observation_health.reason, 'owner_unavailable');
      assert.equal(replacementFields.model_observation_health.lastSuccessRevision, null);

      // 2. A DIFFERENT owner (same object, moved provider thread) is equally unknown.
      const original = made.session;
      h.sessions.set(original.id, original);
      const movedThread = { ...original, _claudeSessionId: `${made.providerSessionId}-other`, agentSessionId: `${made.providerSessionId}-other` };
      h.sessions.set(original.id, movedThread);
      const movedFields = h.fields(movedThread);
      assert.equal(movedFields.model_observation_health.status, 'unavailable');
      assert.equal(movedFields.model_observation_health.reason, 'owner_unavailable');
      assert.equal(movedFields.model_observation_health.lastSuccessRevision, null);
      assert.equal(movedFields.model_owner.providerSessionId, `${made.providerSessionId}-other`);
      h.sessions.set(original.id, original);
    }, { dbModule });
  });

  test('a replacement owner object never inherits the superseded object\'s current health', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-replace' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.fields().model_observation_health.status, 'current', 'precondition: the first owner was current');
      const replacement = { ...made.session, _claudeSessionId: `${made.providerSessionId}-replacement`,
        agentSessionId: `${made.providerSessionId}-replacement`, model_id: 'stale-model' };
      // The superseded apply may leave its already-issued durable write behind (that is historical
      // evidence), but the replacement OBJECT must never read as current, and no current-model claim
      // may be republished onto it.
      h.sessions.set(made.session.id, replacement);
      const replacementFields = h.fields(replacement);
      assert.equal(replacementFields.model_observation_health.status, 'unavailable');
      assert.equal(replacementFields.model_observation_health.reason, 'owner_unavailable');
      assert.equal(replacementFields.model_observation_health.lastSuccessRevision, null,
        'no success receipt is borrowed from the superseded object');
      assert.equal(replacementFields.model_owner.providerSessionId, `${made.providerSessionId}-replacement`);
      assert.equal(replacementFields.model_switch_event, null);
    }, { dbModule });
  });

  test('an accepted current-owner switch event publishes its canonical row id, and an equal replay is silent', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-switch' });
      const { stampModelSwitchReceipt } = require('../lib/model-switch-event');
      // One durable row per distinct evidence id, exactly like the real diagnostic writer.
      const rows = new Map();
      let nextId = 7;
      const h = harness(dbModule, made.session, {
        mustResolve: () => true,
        persistSwitchEvent: async (event) => {
          if (!rows.has(event.evidenceId)) rows.set(event.evidenceId, nextId++);
          return { id: rows.get(event.evidenceId), owner: event.owner, hook: event.hook, providerSource: event.providerSource,
            fromModel: event.fromModel, toModel: event.toModel, requestedModel: event.requestedModel,
            receivedAtMs: event.receivedAtMs, observationRevision: event.observationRevision, evidenceId: event.evidenceId };
        },
      });
      await h.sync.syncCodingSessionModelsOffThread();
      const healthBefore = h.fields().model_observation_health;
      const broadcastsBefore = h.broadcasts.length;

      const payload = stampModelSwitchReceipt({
        ctm_id: made.session.id, session_id: made.providerSessionId, hook_event_name: 'PostModelSwitch',
        source: 'cli', from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: null,
      }, { now: () => 2_000_000 });
      const applied = await h.runtime.observeHook(made.session.id, 'claude', 'model', payload);
      assert.ok(applied, 'the switch observation was applied');
      const afterFirst = h.broadcasts.length;
      assert.ok(afterFirst > broadcastsBefore, 'an accepted current-owner switch event publishes');

      const event = h.fields().model_switch_event;
      assert.ok(event, 'the accepted event is present in the public envelope');
      assert.deepEqual(Object.keys(event).sort(),
        ['evidenceId', 'fromModel', 'hook', 'id', 'observationRevision', 'owner', 'providerSource', 'receivedAtMs', 'requestedModel', 'toModel'].sort());
      assert.equal(event.id, 7, 'the canonical durable row id is the event identity');
      assert.deepEqual(Object.keys(event.owner).sort(), OWNER_CORE_KEYS, 'the event owner is reduced to its four public fields');
      assert.equal(event.requestedModel, null, 'a legitimate null requestedModel survives');
      assert.equal(JSON.parse(JSON.stringify(h.fields())).model_switch_event.requestedModel, null, 'and it survives JSON');
      assert.equal(JSON.parse(JSON.stringify(h.fields())).model_switch_event.id, 7);
      assert.equal(JSON.stringify(made.session).includes('model_switch_event'), false, 'the event stays off the wire session object');

      /*
       * EVENT-ONLY: a second, genuinely OLDER delivery. Its derived facts are already superseded in the
       * durable ledger (stale/no-op), so the MODEL does not move — but the newly accepted row is a real
       * semantic change to the public event, so it publishes exactly once.
       */
      const ledgerBefore = JSON.stringify(made.session.model_state || null);
      const older = stampModelSwitchReceipt({
        ctm_id: made.session.id, session_id: made.providerSessionId, hook_event_name: 'PostModelSwitch',
        source: 'cli', from_model: 'claude-opus-5', to_model: 'claude-sonnet-5', requested_model: 'claude-sonnet-5',
      }, { now: () => 1_000_000 });
      await h.runtime.observeHook(made.session.id, 'claude', 'model', older);
      const eventOnly = h.fields().model_switch_event;
      assert.equal(eventOnly.id, 8, 'the accepted event identity moved even though the ledger did not');
      assert.equal(eventOnly.requestedModel, 'claude-sonnet-5');
      assert.equal(JSON.stringify(made.session.model_state || null), ledgerBefore, 'the event-only delivery changed no model fact');
      assert.ok(h.broadcasts.length > afterFirst, 'an event-only semantic change publishes');
      assert.deepEqual(h.fields().model_observation_health, healthBefore, 'an event-only change leaves health untouched');

      // A replay of the SAME delivery is silent: the published state is DEEPLY equal and nothing new is
      // announced (the envelope may legitimately be a fresh bounded object).
      const replayBefore = h.broadcasts.length;
      await h.runtime.observeHook(made.session.id, 'claude', 'model', older);
      assert.deepEqual(h.fields().model_switch_event, eventOnly, 'an equal replay changes no published state');
      assert.equal(h.broadcasts.length, replayBefore, 'and announces nothing');
    }, { dbModule });
  });

  test('a mismatched request token is runtime-ACKed but refused by MAIN: no advance, health non-current', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-token' });
      let wrongToken = false;
      const h = harness(dbModule, made.session, {
        mustResolve: () => true,
        transformResult: (results, items) => {
          /*
           * correction (3): only the SECOND request is mutated, and the mutation is a REAL
           * wrong token. The prior numeric token lives on the ITEM as `modelScanCheckpoint.revision` --
           * `modelScanInputRevision` is a RESULT-side wire field and does not exist on the outgoing item.
           */
          if (!wrongToken) return;
          const page = results[0]; const item = items[0];
          assert.ok(item && item.modelScanCheckpoint, 'the mutated request carried a real prior cursor');
          assert.ok(Number.isSafeInteger(item.modelScanCheckpoint.revision), 'and that cursor carries a numeric token');
          if (page) page.modelScanInputRevision = null;
        },
      });
      await h.sync.syncCodingSessionModelsOffThread();
      const cursor = h.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(cursor, 'precondition: the first page produced a real stored cursor');
      assert.equal(h.fields().model_observation_health.status, 'current', 'precondition: healthy current state');
      const acceptedReceipt = h.fields().model_observation_health.lastSuccessRevision;
      assert.ok(Number.isSafeInteger(acceptedReceipt), 'precondition: a real accepted receipt exists');

      // Make health NON-current through a real read failure, so "stays non-current" is a real claim --
      // while the SAME-OWNER success receipt is retained (never nulled by a failure).
      const owner = h.runtime.snapshot(made.session, 'claude');
      await h.runtime.applyResult(made.session, { id: made.session.id, owner, error: new Error('read blew up') });
      assert.equal(h.fields().model_observation_health.status, 'unavailable');
      assert.equal(h.fields().model_observation_health.lastSuccessRevision, acceptedReceipt,
        'a read failure preserves the accepted receipt');

      wrongToken = true;
      await h.sync.syncCodingSessionModelsOffThread();
      const second = h.outcomes[h.outcomes.length - 1].outcome;
      assert.equal(second.scanProgressAccepted, true, 'the runtime itself acknowledges the page');
      const after = h.fields();
      assert.notEqual(after.model_observation_health.status, 'current', 'MAIN refused it, so it never becomes current');
      assert.equal(after.model_observation_health.reason, 'provider_read_failed', 'the real failure state is preserved');
      assert.equal(after.model_observation_health.lastSuccessRevision, acceptedReceipt,
        'and the accepted receipt survives the refusal');

      // The PRIVATE prior cursor is retained for the next ordinary probe (not undefined, not advanced).
      await h.sync.syncCodingSessionModelsOffThread();
      const nextItem = h.ticks[h.ticks.length - 1].items[0];
      assert.ok(nextItem.modelScanCheckpoint, 'the prior cursor is retained after the refusal');
      assert.equal(nextItem.modelScanCheckpoint.revision, cursor.revision, 'and it was not advanced by the refused page');
      assert.notEqual(h.fields().model_observation_health.status, 'current', 'and the ordinary probe did not freshen it');
    }, { dbModule });
  });

  test('a validated same-size source RESET retires accumulated ACKed evidence', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-reset' });
      made.session.jsonlMtimeMs = 1000;
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.fields().model_observation_health.status, 'current', 'precondition: usable evidence was established');
      assert.ok(Number.isSafeInteger(h.fields().model_observation_health.lastSuccessRevision));

      // Same SIZE, changed MTIME, and no usable fact at all in the new bytes: the producer classifies
      // this as its qualified same-size reset, so prior evidence must be RETIRED, not inherited.
      const original = fs.readFileSync(made.transcript, 'utf8');
      const filler = (pad) => JSON.stringify({ type: 'user', sessionId: made.providerSessionId, timestamp: '2026-06-01T00:00:00.000Z', pad });
      const empty = filler('');
      const lineCount = Math.floor(original.length / (empty.length + 1));
      const remainder = original.length - lineCount * (empty.length + 1);
      const lines = [];
      for (let i = 0; i < lineCount - 1; i += 1) lines.push(empty);
      lines.push(filler('p'.repeat(remainder)));
      const rewritten = `${lines.join('\n')}\n`;
      assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(original), 'fixture: the byte length is unchanged');
      assert.equal(fs.statSync(made.transcript).size, Buffer.byteLength(rewritten), 'fixture: no size-driven reset');
      fs.writeFileSync(made.transcript, rewritten);
      made.session.jsonlMtimeMs = 1001;

      await h.sync.syncCodingSessionModelsOffThread();
      const after = h.fields();
      assert.notEqual(after.model_observation_health.status, 'current', 'a rewritten source cannot inherit the old current claim');
      assert.equal(after.model_observation_health.lastSuccessRevision, null, 'the prior receipt was retired with the evidence');
      assert.ok(h.ticks[h.ticks.length - 1].items[0].modelScanCheckpoint,
        'the RESET cursor itself is still validated, stored and carried onward');

      /*
       * The SAME-BYTE, MTIME-ONLY variant of the same qualified reset: with no usable fact in the
       * bytes at all, the rewritten source still must not inherit the earlier current claim, and the
       * reset cursor must keep being produced and carried.
       */
      made.session.jsonlMtimeMs = 1002;
      await h.sync.syncCodingSessionModelsOffThread();
      const afterMtime = h.fields();
      assert.notEqual(afterMtime.model_observation_health.status, 'current',
        'an mtime-only reset cannot inherit the prior current claim');
      assert.equal(afterMtime.model_observation_health.lastSuccessRevision, null);
      assert.ok(h.ticks[h.ticks.length - 1].items[0].modelScanCheckpoint,
        'and the reset cursor is still carried onward');
      h.setBeforeOwner(null);
    }, { dbModule });
  });

  test('a successful hook repairs a transient store failure but never clears a collector blocker', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-hookrepair' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const owner = h.runtime.snapshot(made.session, 'claude');

      // 1. A provider read failure is a COLLECTOR blocker.
      await h.runtime.applyResult(made.session, { id: made.session.id, owner, error: new Error('read blew up') });
      assert.equal(h.fields().model_observation_health.status, 'unavailable');
      assert.equal(h.fields().model_observation_health.reason, 'provider_read_failed');

      // 2. A HYDRATE between the failure and a complete read must not wash the blocker either
      // A restore is a qualified historical state, not a collector receipt.
      const hydrated = await h.runtime.hydrate(made.session);
      assert.ok(hydrated, 'the hydrate ran');
      assert.equal(h.fields().model_observation_health.status, 'unavailable', 'a hydrate cannot clear a collector blocker');
      assert.equal(h.fields().model_observation_health.reason, 'provider_read_failed');

      // 3. A safely processed hook observation repairs a TRANSIENT state -- it may not wash a collector
      // blocker away.
      const hooked = await h.runtime.observeHook(made.session.id, 'claude', 'model', {
        session_id: made.providerSessionId, hook_event_name: 'SessionStart', model: 'claude-opus-5',
      });
      assert.ok(hooked, 'the hook observation was applied');
      assert.equal(h.fields().model_observation_health.status, 'unavailable',
        'a successful hook cannot clear a provider-read blocker');
      assert.equal(h.fields().model_observation_health.reason, 'provider_read_failed');

      // 4. Only a complete validated current-owner collector read clears it.
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.fields().model_observation_health.status, 'current');
      assert.equal(h.fields().model_observation_health.reason, null);
      assert.ok(Number.isSafeInteger(h.fields().model_observation_health.lastSuccessRevision));
    }, { dbModule });
  });

  test('a non-scanner collector result establishes current only from validated processed facts', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      /*
       * The Gemini/OpenCode collectors return typed observations and NO scanner fields at all. This is
       * the pure handoff contract for that shape: `checkpointStored` is irrelevant (nothing was
       * offered), and health comes from the validated processing evidence under the captured
       * currentness — never from an invented checkpoint, and never from an empty legacy result.
       */
      const made = fixture({ id: 'ctm-nonscanner' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      const owner = h.runtime.snapshot(made.session, 'claude');
      const currentness = () => true;

      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [] },
        { changed: false, deferred: false, state: { ...owner, revision: 0 }, processedValidCount: 0 }, { currentness });
      assert.equal(h.fields().model_observation_health.status, 'unavailable', 'an empty legacy result is not a read');
      assert.equal(h.fields().model_observation_health.reason, 'no_model_evidence');
      assert.equal(h.fields().model_observation_health.lastSuccessRevision, null);

      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [] },
        { changed: true, deferred: false, state: { ...owner, revision: 1 }, processedValidCount: 1 },
        { currentness, sourceBinding: 'non-scanner-binding' });
      assert.equal(h.fields().model_observation_health.status, 'current', 'a validated processed fact establishes current');
      assert.equal(h.fields().model_observation_health.reason, null);
      assert.equal(h.fields().model_observation_health.lastSuccessRevision, 1);

      // A later failing context publishes nothing stale.
      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [] },
        { changed: false, deferred: true, reason: 'owner', failure: 'model_store_unavailable', state: null },
        { currentness: () => false, sourceBinding: 'non-scanner-binding' });
      assert.equal(h.fields().model_observation_health.status, 'current', 'a superseded currentness publishes nothing');
    }, { dbModule });
  });

  test('a known owner with no private record reads owner_unavailable, not no_model_evidence', () => {
    const session = { id: 'ctm-default', cmd: 'claude', cwd: '/work',
      _claudeSessionId: 'thread-default', agentSessionId: 'thread-default', _modelProcessGeneration: 2 };
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session, requestOwner: async () => ({}), broadcast: () => {}, reportDiagnostic: () => {},
    });
    const fields = runtime.publicFields(session);
    assert.equal(fields.model_owner.processGeneration, 2, 'the owner itself is known');
    assert.equal(fields.model_observation_health.status, 'unavailable');
    assert.equal(fields.model_observation_health.reason, 'owner_unavailable',
      'a known owner without a private record is unavailable, not "no evidence"');
    assert.equal(fields.model_observation_health.lastSuccessRevision, null);
  });

  test('a stale-context failure publishes no health and no broadcast', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-c1-fence' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const owner = h.runtime.snapshot(made.session, 'claude');

      // A current-context read failure DOES classify (and publishes a bounded failure).
      let live = true;
      await h.runtime.applyResult(made.session, { id: made.session.id, owner, error: new Error('read blew up') },
        () => live);
      assert.equal(h.fields().model_observation_health.reason, 'provider_read_failed');

      // The SAME owner with a source that moved (predicate false) must not touch health at all.
      const healthBefore = h.fields().model_observation_health;
      const broadcastsBefore = h.broadcasts.length;
      live = false;
      const refused = await h.runtime.applyResult(made.session, { id: made.session.id, owner, error: new Error('read blew up again') },
        () => live);
      assert.equal(refused.reason, 'read', 'the classification itself is unchanged');
      assert.deepEqual(h.fields().model_observation_health, healthBefore, 'a stale-context failure cannot change current health');
      assert.equal(h.broadcasts.length, broadcastsBefore, 'and cannot broadcast');

      // A queue refusal under a false predicate is equally silent.
      const queued = [];
      for (let i = 0; i < 33; i += 1) {
        queued.push(h.runtime.applyResult(made.session, { id: made.session.id, owner, observations: [] }, () => false));
      }
      const busy = await queued[32];
      assert.equal(busy.reason, 'busy');
      await Promise.allSettled(queued);
      assert.deepEqual(h.fields().model_observation_health, healthBefore, 'a queue-full refusal with a false predicate publishes nothing');
      assert.equal(h.broadcasts.length, broadcastsBefore, 'and broadcasts nothing');
    }, { dbModule });
  });

  test('a foreign result.owner never writes replacement health', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-c1-foreign' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      const healthBefore = h.fields().model_observation_health;
      const broadcastsBefore = h.broadcasts.length;
      assert.equal(healthBefore.status, 'current', 'precondition');
      const owner = h.runtime.snapshot(made.session, 'claude');

      for (const foreign of [
        { ...owner, providerSessionId: 'not-this-thread' },
        { ...owner, processGeneration: 99 },
        { ...owner, ctmSessionId: 'ctm-elsewhere' },
      ]) {
        const outcome = await h.runtime.applyResult(made.session,
          { id: made.session.id, owner: foreign, error: new Error('old-source error'), observations: [] });
        assert.equal(outcome.reason, 'owner', 'the foreign owner is rejected');
        assert.deepEqual(h.fields().model_observation_health, healthBefore, 'and the current owner health is untouched');
        assert.equal(h.broadcasts.length, broadcastsBefore, 'and nothing was broadcast');
      }
      assert.equal(h.fields().model_owner.providerSessionId, made.providerSessionId, 'the canonical owner still resolves');
      // A replacement OBJECT is equally unable to borrow the superseded object's health.
      const replacement = { ...made.session, _claudeSessionId: `${made.providerSessionId}-replacement`,
        agentSessionId: `${made.providerSessionId}-replacement` };
      h.sessions.set(made.session.id, replacement);
      assert.equal(h.fields(replacement).model_observation_health.lastSuccessRevision, null,
        'a replacement object inherits no receipt');
    }, { dbModule });
  });

  test('a malformed, foreign or no-fact store reply may not project, count or acknowledge', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const ownerShaped = (made, overrides = {}) => ({
        ctmSessionId: made.session.id, agentType: 'claude', providerSessionId: made.providerSessionId,
        processGeneration: 1, revision: 1, selection: null, resolved: null, lastCompletedTurn: null, ...overrides,
      });
      const cases = [
        // A `changed:true` reply whose state is owner-shaped but NOT a valid ledger (string revision).
        ['malformed reply state', 'stub'],
        // A `changed:true` reply whose state belongs to ANOTHER owner.
        ['foreign reply state', 'foreign'],
        // Owner-shaped, `changed:false`, no refusal reason and NO usable fact at all.
        ['owner-shaped no-fact no-op', 'nofact'],
      ];
      for (const [label, mode] of cases) {
        const made = fixture({ id: `ctm-badreply-${mode}` });
        const h = harness(dbModule, made.session, {
          mustResolve: () => true,
          rewriteReply: (op, reply) => {
            if (op !== 'persistCodingSessionModelObservation') return null;
            if (mode === 'stub') return { ...reply, changed: true, state: ownerShaped(made, { revision: '9' }) };
            if (mode === 'foreign') return { ...reply, changed: true, state: ownerShaped(made, { providerSessionId: 'someone-else' }) };
            return { changed: false, revision: reply.revision, state: ownerShaped(made) };
          },
        });
        await h.sync.syncCodingSessionModelsOffThread();
        const outcome = h.outcomes[h.outcomes.length - 1].outcome;
        assert.equal(outcome.processedValidCount, 0, `${label}: an unusable reply is never usable evidence`);
        assert.notEqual(outcome.scanProgressAccepted, true, `${label}: and never acknowledges the page`);
        assert.equal(made.session.model_id || '', '', `${label}: no malformed fact was projected`);
        const fields = h.fields();
        assert.notEqual(fields.model_observation_health.status, 'current', `${label}: never current`);
        assert.equal(fields.model_observation_health.lastSuccessRevision, null, `${label}: and no fabricated receipt`);
        assert.ok(h.persists().length >= 1, `${label}: the real persist path WAS reached`);
      }

      // A REAL valid positive on the same wiring: the fact commits, counts and makes the owner current.
      const good = fixture({ id: 'ctm-goodreply' });
      const hGood = harness(dbModule, good.session, { mustResolve: () => true });
      await hGood.sync.syncCodingSessionModelsOffThread();
      const goodOutcome = hGood.outcomes[0].outcome;
      assert.ok(goodOutcome.processedValidCount >= 1, 'a genuinely processed fact counts');
      assert.equal(goodOutcome.scanProgressAccepted, true, 'and acknowledges the page');
      assert.equal(hGood.fields().model_observation_health.status, 'current', 'and establishes current');
      assert.ok(good.session.model_id, 'and projects the model fact');
    }, { dbModule });
  });

  test('a real faceless BOF page is an ACKed PARTIAL, never current', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-bof' });

      // 1. REAL collect -> real SQL commits the owner's facts.
      const first = harness(dbModule, made.session, { mustResolve: () => true });
      await first.sync.syncCodingSessionModelsOffThread();
      assert.equal(first.fields().model_observation_health.status, 'current', 'precondition: a real current state');
      const storedRevision = dbModule.getCodingSessionModelState(made.session.id).revision;
      assert.ok(Number.isSafeInteger(storedRevision) && storedRevision >= 1, 'precondition: real durable facts exist');

      // 2. A FRESH runtime over the SAME owner (new private WeakMap) hydrates those VALID matching facts.
      const second = harness(dbModule, made.session, { mustResolve: () => true });
      await second.runtime.hydrate(made.session);
      const restored = second.fields();
      assert.equal(restored.model_observation_health.status, 'restored', 'a restore is a qualified state');
      assert.equal(restored.model_observation_health.reason, 'restored');
      assert.equal(restored.model_observation_health.lastSuccessRevision, null,
        'a fresh hydrate has NO private trusted receipt and must not invent one from state.revision');
      assert.ok(made.session.model_state, 'the historical ledger fact remains available as detail');

      // 3. The source is overwritten with valid NON-MODEL records + a new cached mtime: the next tick is
      // a real initial, FACELESS BOF page.
      fs.writeFileSync(made.transcript, [
        JSON.stringify({ type: 'user', sessionId: made.providerSessionId, timestamp: '2026-07-01T00:00:00.000Z', content: 'hello' }),
        JSON.stringify({ type: 'user', sessionId: made.providerSessionId, timestamp: '2026-07-01T00:00:01.000Z', content: 'again' }),
      ].join('\n') + '\n');
      made.session.jsonlMtimeMs = 4242;
      await second.sync.syncCodingSessionModelsOffThread();
      const page = second.ticks[0].results[0];
      assert.equal(page.modelScanInputRevision, null, 'a real initial BOF request carries no cursor');
      assert.equal(page.observations.length, 0, 'and produces no model fact');
      /*
       * The scanner's HONEST faceless-BOF verdict: there is no selection/completed facet to find
       * (coverage 'absent', workRemaining false) AND the required facets were never PROVEN, so the page
       * is PARTIAL. Production must not weaken that to make health look better, and main must not treat
       * it as complete.
       */
      assert.equal(page.scanCoverage.selection, 'absent', 'no selection facet was found');
      assert.equal(page.scanCoverage.completed, 'absent', 'no completed facet was found');
      assert.equal(page.scanCoverage.workRemaining, false, 'and there is no runnable work left');
      assert.equal(page.scanPartial, true, 'a faceless BOF page is partial by the producer contract');
      assert.equal(page.partial, true);
      const bof = second.outcomes[second.outcomes.length - 1].outcome;
      assert.equal(bof.scanProgressAccepted, true, 'MAIN really acknowledged the BOF page (safe progress)');
      const fields = second.fields();
      assert.notEqual(fields.model_observation_health.status, 'current', 'no usable evidence -> never current');
      assert.equal(fields.model_observation_health.reason, 'scan_partial',
        'the honest partial classification, never a fabricated complete/no-evidence claim');
      assert.equal(fields.model_observation_health.lastSuccessRevision, null, 'and no fabricated receipt');
      assert.ok(made.session.model_state, 'while the old ledger facts stay qualified history');
    }, { dbModule });
  });

  test('a REAL hook-origin persist failure downgrades a prior current claim (gap 1)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    for (const [label, mode, expectedReason] of [
      ['thrown transport error', 'throw', 'model_store_unavailable'],
      ['valid EMPTY no-reason reply', 'empty', 'model_store_unavailable'],
      ['valid invalid-observation refusal', 'invalid', 'invalid_observation'],
    ]) {
      await tempDb.withClonedDb(async () => {
        const made = fixture({ id: `ctm-hookfail-${mode}` });
        /*
         * The fault starts DISARMED: the seed below is real collector -> real SQL. It arms only for the
         * actual `observeHook` persist, and it is counted at the exact dispatch seam -- `h.persists()`
         * only records replies that came back, so it can never prove a THROWN attempt.
         */
        let armed = false;
        let persistAttempts = 0;
        const h = harness(dbModule, made.session, {
          mustResolve: () => true,
          beforeReply: (op, payload) => {
            if (!armed || op !== 'persistCodingSessionModelObservation') return null;
            armed = false;
            persistAttempts += 1;
            if (mode === 'throw') throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
            // A CANONICAL current-owner bound state at the INCOMING revision: the refusal/empty reply the
            // real store itself would produce, with the durable offer (rightly) never applied.
            const durable = dbModule.getCodingSessionModelState(made.session.id);
            if (mode === 'empty') {
              return { changed: false, revision: payload.expectedRevision,
                state: { ...durable, selection: null, resolved: null, lastCompletedTurn: null } };
            }
            return { reason: 'invalid', revision: payload.expectedRevision, state: durable };
          },
        });

        // 1. REAL current state through the collector -> store path.
        await h.sync.syncCodingSessionModelsOffThread();
        const seeded = h.fields();
        assert.equal(seeded.model_observation_health.status, 'current', `${label}: precondition`);
        const accepted = seeded.model_observation_health.lastSuccessRevision;
        assert.ok(Number.isSafeInteger(accepted), `${label}: precondition: a real accepted private receipt`);
        const broadcastsBefore = h.broadcasts.length;
        const durableBefore = JSON.stringify(dbModule.getCodingSessionModelState(made.session.id));

        // 2. The ACTUAL hook path, with the fault armed for exactly its persist.
        armed = true;
        const outcome = await h.runtime.observeHook(made.session.id, 'claude', 'model', {
          session_id: made.providerSessionId, hook_event_name: 'SessionStart', model: 'claude-sonnet-5',
        });
        assert.ok(outcome, `${label}: the hook path ran`);
        assert.equal(persistAttempts, 1, `${label}: the hook's persist really reached the fault seam`);
        assert.equal(JSON.stringify(dbModule.getCodingSessionModelState(made.session.id)), durableBefore,
          `${label}: the injected reply never reached SQL, so the durable state is untouched`);

        const fields = h.fields();
        assert.equal(fields.model_observation_health.status, 'unavailable',
          `${label}: a hook persist failure must not leave a prior current claim standing`);
        assert.equal(fields.model_observation_health.reason, expectedReason, `${label}: bounded reason`);
        assert.equal(fields.model_observation_health.lastSuccessRevision, accepted,
          `${label}: the same-owner accepted receipt is retained`);
        assert.ok(h.broadcasts.length > broadcastsBefore, `${label}: the semantic downgrade is announced`);

        // 3. A later SUCCESSFUL hook runs REAL SQL again and repairs the transient state.
        await h.runtime.observeHook(made.session.id, 'claude', 'model', {
          session_id: made.providerSessionId, hook_event_name: 'SessionStart', model: 'claude-opus-5',
        });
        assert.equal(h.fields().model_observation_health.status, 'current', `${label}: a successful hook repairs it`);
        assert.equal(h.fields().model_observation_health.reason, null);
      }, { dbModule });
    }
  });

  test('a REAL collector partial blocker is not washed by a hook failure or a later hook success (gap 1)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-hookblocker' });
      let armed = true;
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();       // real current seed
      const owner = h.runtime.snapshot(made.session, 'claude');
      // Seed a collector PARTIAL blocker through the runtime's documented collector seam; the HOOK path
      // exercised below is the code under test.
      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [], partial: true },
        { changed: false, deferred: true, state: { ...owner, revision: 1 }, processedValidCount: 0 },
        { checkpointStored: true, currentness: () => true });
      assert.equal(h.fields().model_observation_health.reason, 'scan_partial', 'precondition: a collector blocker');

      h.setBeforeOwner((op) => {
        if (!armed || op !== 'persistCodingSessionModelObservation') return;
        armed = false;
        throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
      });
      await h.runtime.observeHook(made.session.id, 'claude', 'model', {
        session_id: made.providerSessionId, hook_event_name: 'SessionStart', model: 'claude-sonnet-5',
      });
      // ...and a later SUCCESSFUL hook must not wash it either.
      h.setBeforeOwner(null);
      await h.runtime.observeHook(made.session.id, 'claude', 'model', {
        session_id: made.providerSessionId, hook_event_name: 'SessionStart', model: 'claude-opus-5',
      });
      const fields = h.fields();
      assert.notEqual(fields.model_observation_health.status, 'current',
        'a collector partial blocker survives hook success');
      assert.notEqual(fields.model_observation_health.reason, null);
    }, { dbModule });
  });

  test('a REAL trusted PostModelSwitch persist failure downgrades a prior current claim (gap 1)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-switchfail' });
      const { stampModelSwitchReceipt } = require('../lib/model-switch-event');
      // DISARMED for the seed; armed only for the trusted switch's own persist, and counted at the exact
      // dispatch seam so the thrown attempt is provable.
      let armed = false;
      let persistAttempts = 0;
      const h = harness(dbModule, made.session, {
        mustResolve: () => true,
        // The REAL canonical receipt writer (the existing diagnostic seam), not an arbitrary object.
        persistSwitchEvent: async (event) => dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event),
        beforeReply: (op) => {
          if (!armed || op !== 'persistCodingSessionModelObservation') return null;
          armed = false;
          persistAttempts += 1;
          throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
        },
      });
      await h.sync.syncCodingSessionModelsOffThread();
      const seeded = h.fields();
      assert.equal(seeded.model_observation_health.status, 'current', 'precondition: a real current state');
      const accepted = seeded.model_observation_health.lastSuccessRevision;
      assert.ok(Number.isSafeInteger(accepted), 'precondition: a real accepted private receipt');
      const broadcastsBefore = h.broadcasts.length;

      armed = true;
      const payload = stampModelSwitchReceipt({
        ctm_id: made.session.id, session_id: made.providerSessionId, hook_event_name: 'PostModelSwitch',
        source: 'cli', from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: 'claude-opus-5',
      });
      const outcome = await h.runtime.observeHook(made.session.id, 'claude', 'model', payload);
      assert.ok(outcome, 'the trusted switch path ran');
      assert.equal(persistAttempts, 1, 'its decoded model evidence really reached the persist fault seam');
      const fields = h.fields();
      assert.equal(fields.model_observation_health.status, 'unavailable',
        'a switch persist failure must not leave a prior current claim standing');
      assert.equal(fields.model_observation_health.reason, 'model_store_unavailable');
      assert.equal(fields.model_observation_health.lastSuccessRevision, accepted,
        'the same-owner accepted receipt is retained');
      assert.ok(h.broadcasts.length > broadcastsBefore, 'and the downgrade is announced');
    }, { dbModule });
  });

  test('private handoff classification: zero usable evidence is unavailable/no_model_evidence and a producer partial flag wins (4)', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      /*
       * HONEST SCOPE: this is a PRIVATE-HANDOFF classification case, not a real scanner BOF. The first
       * two reports below carry NO scanner checkpoint at all (the NON-SCANNER collector shape), and the
       * third uses a real schema-valid checkpoint fed directly to the observer -- no claim is made that a
       * fake private ACK proves actual main storage.
       *
       * The contract under test: zero usable evidence is `unavailable/no_model_evidence`, and an explicit
       * producer PARTIAL flag ALWAYS wins over that "nothing found" answer.
       */
      const made = fixture({ id: 'ctm-complete-empty' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      const owner = h.runtime.snapshot(made.session, 'claude');
      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [] },
        { changed: false, deferred: false, state: { ...owner, revision: 0 }, processedValidCount: 0 },
        { checkpointStored: true, currentness: () => true, transition: { reset: false, first: true, revision: 1 } });
      const complete = h.fields();
      assert.equal(complete.model_observation_health.status, 'unavailable');
      assert.equal(complete.model_observation_health.reason, 'no_model_evidence',
        'a complete validated read that found nothing is "no evidence", never current');
      assert.equal(complete.model_observation_health.lastSuccessRevision, null);

      // The producer's own partial flag always wins: the same empty page WITH `partial: true` is
      // classified scan_partial, never silently complete.
      h.runtime.observeCollectorResult(made.session, { id: made.session.id, owner, observations: [], partial: true },
        { changed: false, deferred: true, state: { ...owner, revision: 0 }, processedValidCount: 0 },
        { checkpointStored: true, currentness: () => true });
      const partial = h.fields();
      assert.equal(partial.model_observation_health.status, 'partial');
      assert.equal(partial.model_observation_health.reason, 'scan_partial');
      assert.equal(partial.model_observation_health.lastSuccessRevision, null);

      /*
       * The same classification for the SCANNER shape, using a REAL schema-valid checkpoint produced by
       * the real collector on a FRESH runtime (so the session has no private record yet). This is a
       * private-handoff classification; the actual collector composition is covered elsewhere.
       */
      const real = fixture({ id: 'ctm-complete-scanner' });
      const seed = harness(dbModule, real.session, { mustResolve: () => true });
      await seed.sync.syncCodingSessionModelsOffThread();
      const checkpoint = seed.ticks[0].results[0].modelScanCheckpoint;
      assert.ok(checkpoint, 'precondition: the real collector produced a schema-valid checkpoint');
      const fresh = harness(dbModule, real.session, { mustResolve: () => true });
      const realOwner = fresh.runtime.snapshot(real.session, 'claude');
      fresh.runtime.observeCollectorResult(real.session,
        { id: real.session.id, owner: realOwner, observations: [], modelScanCheckpoint: checkpoint },
        { changed: false, deferred: false, state: { ...realOwner, revision: checkpoint.revision }, processedValidCount: 0 },
        { checkpointStored: true, currentness: () => true, transition: { reset: false, first: true, revision: checkpoint.revision } });
      const scannerShaped = fresh.fields();
      assert.equal(scannerShaped.model_observation_health.status, 'unavailable',
        'a complete scanner read with zero usable evidence is never current');
      assert.equal(scannerShaped.model_observation_health.reason, 'no_model_evidence');
      assert.equal(scannerShaped.model_observation_health.lastSuccessRevision, null);
    }, { dbModule });
  });

  test('REAL Gemini collector → runtime → main establishes current with no scanner cursor', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = geminiFixture();
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      // Seed precondition: the durable row uses the canonical spelling the store looks for.
      const seeded = dbModule.dbFor('ctm_sessions').prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(made.session.id);
      assert.equal(seeded && seeded.provider, 'gemini_cli', 'the gemini row is seeded with the store canonical provider');
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.ticks.length, 1, 'the tick dispatched a real resolver call');
      const page = h.ticks[0].results[0];
      assert.ok(Array.isArray(page.observations) && page.observations.length >= 1, 'the REAL collector produced a typed fact');
      assert.equal(page.observations[0].source, 'gemini:transcript-turn');
      assert.equal(page.modelScanCheckpoint, undefined, 'a non-scanner collector offers no cursor');
      assert.equal(page.partial, undefined, 'and reports no partial read');
      const outcome = h.outcomes[0].outcome;
      assert.ok(outcome.processedValidCount >= 1, JSON.stringify({ page, outcome, calls: h.calls, diagnostics: h.diagnostics }));
      assert.ok(!outcome.invalidObservation, 'and did not refuse it');
      const fields = h.fields();
      assert.equal(fields.model_observation_health.status, 'current', 'validated processed facts establish current');
      assert.equal(fields.model_observation_health.reason, null);
      assert.ok(Number.isSafeInteger(fields.model_observation_health.lastSuccessRevision));
      assert.equal(fields.model_owner.agentType, 'gemini');
      assert.equal(fields.model_switch_event, null);
    }, { dbModule });
  });

  test('a production-shaped legacy adopted host has no model owner from a timestamp', async () => {
    const adapter = { modelProcessGeneration: undefined, modelExecutionRecipe: null };
    const session = {
      id: 'ctm-legacy-host', cmd: 'claude', cwd: '/work', type: 'pty',
      createdAt: 1_700_000_000_000, _ptySpawnedAt: 1_700_000_000_001, _launchPlanGeneration: 4,
      _claudeSessionId: 'legacy-thread', agentSessionId: 'legacy-thread', ptyProcess: adapter,
      // No _modelProcessGeneration: exactly the supported legacy adoption shape (liveness only).
    };
    const requests = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op) => { requests.push(op); throw new Error('a timestamp is not an owner'); },
      broadcast: () => {}, reportDiagnostic: () => {},
    });
    assert.equal(runtime.snapshot(session, 'claude'), null, 'a timestamp is never a model owner generation');
    const fields = runtime.publicFields(session);
    assert.equal(fields.model_owner, null, 'the public owner is an explicit unknown');
    assert.equal(fields.model_observation_health.status, 'unavailable');
    assert.deepEqual(Object.keys(fields.model_observation_health).sort(), HEALTH_KEYS);
    assert.equal(fields.model_switch_event, null);
    assert.equal(runtime.registerAdoptedOwner(session, { adapter, isCurrentOwner: () => true }), false,
      'no privileged adoption grant without a qualified receipt');
    const outcome = await runtime.applyResult(session, { id: session.id, observations: [] });
    assert.equal(outcome.reason, 'owner');
    assert.deepEqual(requests, [], 'and no ordinary model-state request is ever issued from a timestamp');

    // Explicit generations ARE owners: 0 is legitimate, a positive value is the qualified case.
    session._modelProcessGeneration = 0;
    assert.equal(runtime.snapshot(session, 'claude').processGeneration, 0, 'generation zero is a real owner');
    assert.equal(runtime.publicFields(session).model_owner.processGeneration, 0);
    session._modelProcessGeneration = 7;
    assert.equal(runtime.snapshot(session, 'claude').processGeneration, 7);
    assert.equal(runtime.publicFields(session).model_observation_health.reason, 'owner_unavailable',
      'a known owner without a record is unavailable, and no request is issued by the getter');
    assert.deepEqual(requests, []);
  });

  test('a shape-valid checkpoint the private prior refuses is runtime-ACKed but refused by MAIN', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    const { normalizeModelScanCheckpoint } = require('../lib/coding-session-model-scan-checkpoint');
    await tempDb.withClonedDb(async () => {
      const threadId = 'badtx-thread';
      // No provider model anywhere: every page here is genuinely ZERO-FACT, so health can never be current
      // and the "MAIN refused it" claim is observable.
      const home = mkCodexHome([{ id: threadId, model: '' }]);
      const codexHome = path.join(home, '.codex');
      const rollout = path.join(codexHome, 'sessions', '2026', '04', '28', `rollout-2026-04-28T13-54-17-${threadId}.jsonl`);
      const line = (value) => `${JSON.stringify(value)}\n`;
      fs.writeFileSync(rollout, line({ type: 'session_meta', payload: { id: threadId } }));
      const session = { id: 'ctm-badtx', cmd: 'codex', cwd: home, jsonlPath: rollout, _codexTitleSynced: true,
        _providerResumeId: threadId, _modelProcessGeneration: 1, jsonlMtimeMs: 1000,
        _launchEnvOverrides: { HOME: home, CODEX_HOME: codexHome } };
      let forge = false; let forgedShapeValid = null; let priorCheckpoint = null;
      const h = harness(dbModule, session, {
        mustResolve: () => true,
        transformResult: (results) => {
          if (!forge || !results[0] || !results[0].modelScanCheckpoint || !priorCheckpoint) return;
          /*
           * The QUALIFIED mutant (the recipe): the PRIVATE PRIOR (unfinished) checkpoint with only
           * its append lane dropped and the revision advanced to the ACTUAL next revision this request
           * returned. `acceptedEnd`, `proof` and `source` stay verbatim, so the payload is SCHEMA-VALID
           * and only the relational transition check can refuse it.
           */
          const actualNextRevision = results[0].modelScanCheckpoint.revision;
          const clone = JSON.parse(JSON.stringify(priorCheckpoint));
          clone.revision = actualNextRevision;
          clone.append = null;
          clone.nextLane = 'history';
          forgedShapeValid = normalizeModelScanCheckpoint(clone, clone.owner) !== null;
          results[0].modelScanCheckpoint = clone;
          results[0].modelScanInputRevision = priorCheckpoint.revision;   // the CORRECT token
        },
      });
      // 1. ACK the small zero-fact base page (health becomes a real, non-current classification).
      await h.sync.syncCodingSessionModelsOffThread();
      assert.ok(h.ticks[0].results[0].modelScanCheckpoint, 'precondition: the base page was acknowledged');
      assert.notEqual(h.fields().model_observation_health.status, 'current', 'precondition: no usable evidence');
      // 2. Append >2 MiB of bounded valid noise so the captured append interval CANNOT finish in one tick.
      for (let i = 0; i < 520; i += 1) {
        fs.appendFileSync(rollout, line({ type: 'event_msg', timestamp: '2026-01-01T00:01:00.000Z', payload: { type: 'agent_message', message: 'x'.repeat(4000) } }));
      }
      await h.sync.syncCodingSessionModelsOffThread();
      priorCheckpoint = h.ticks[1].results[0].modelScanCheckpoint;
      assert.ok(priorCheckpoint && priorCheckpoint.append && priorCheckpoint.append.done !== true,
        'precondition: the captured append interval is UNFINISHED');
      // 3. Offer the mutant: the runtime accepts the SHAPE, MAIN refuses the private transition.
      forge = true;
      const healthBeforeForge = h.fields().model_observation_health;
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(forgedShapeValid, true, 'the forged drop is schema-valid, so only the private prior can refuse it');
      const forged = h.outcomes[h.outcomes.length - 1].outcome;
      assert.equal(forged.scanProgressAccepted, true, 'the runtime itself acknowledges the page');
      assert.notEqual(h.fields().model_observation_health.status, 'current', 'MAIN refused it: never current');
      assert.deepEqual(h.fields().model_observation_health, healthBeforeForge,
        'and the refusal changes no health state at all');
      await h.sync.syncCodingSessionModelsOffThread();
      const item = h.ticks[h.ticks.length - 1].items[0];
      assert.ok(item.modelScanCheckpoint, 'main still carries a cursor');
      assert.equal(item.modelScanCheckpoint.revision, priorCheckpoint.revision, 'exactly its private prior');
      assert.ok(item.modelScanCheckpoint.append, 'with the unfinished lane still present');
    }, { dbModule });
  });

  test('a queued bind that REJECTS after the object was replaced publishes no health', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-queued-reject' });
      const h = harness(dbModule, made.session, { mustResolve: () => true });
      await h.sync.syncCodingSessionModelsOffThread();
      assert.equal(h.fields().model_observation_health.status, 'current', 'precondition: a current owner');
      const broadcastsBefore = h.broadcasts.length;
      const page = h.ticks[0].results[0];

      let release; const gate = new Promise((resolve) => { release = resolve; });
      let entered; const reached = new Promise((resolve) => { entered = resolve; });
      h.setBeforeOwner(async (op) => {
        if (op !== 'bindCodingSessionModelState') return;
        h.setBeforeOwner(null);          // only the first bind is parked
        entered();
        await gate;
        // The awaited request REJECTS after the object was already replaced below.
        throw Object.assign(new Error('owner down'), { code: 'EOWNER' });
      });
      // NOTE: no third predicate is supplied at all -- the legacy/hook/hydrate caller shape, which is
      // exactly the case where only the central live-ownership proof can protect the replacement.
      const pending = h.runtime.applyResult(made.session, { ...page, id: made.session.id });
      await reached;
      const replacement = { ...made.session };
      h.sessions.set(made.session.id, replacement);
      release();
      const outcome = await pending;
      // (5): the replaced object makes the live-owner proof fail, so the outcome is superseded.
      assert.equal(outcome.reason, 'superseded', 'a replaced session object yields a superseded outcome');
      assert.equal(h.broadcasts.length, broadcastsBefore, 'an old-object failure never broadcasts');
      assert.equal(h.fields(replacement).model_observation_health.lastSuccessRevision, null,
        'and never writes health for the replacement');
      assert.equal(h.fields(replacement).model_observation_health.reason, 'owner_unavailable');
    }, { dbModule });
  });

  test('a valid but EMPTY store reply is never processed evidence, projected or acknowledged', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const emptyState = (made) => ({
        ctmSessionId: made.session.id, agentType: 'claude', providerSessionId: made.providerSessionId,
        processGeneration: 1, revision: 1, selection: null, resolved: null, lastCompletedTurn: null,
      });
      const malformedState = (made) => ({
        ctmSessionId: made.session.id, agentType: 'claude', providerSessionId: made.providerSessionId,
        processGeneration: 1, revision: '1', selection: null, resolved: null, lastCompletedTurn: null,
      });
      const cases = [
        ['valid EMPTY changed:true reply', 'empty-changed'],
        ['valid EMPTY stale reply', 'empty-stale'],
        ['valid EMPTY no-reason no-op reply', 'empty-noop'],
        ['malformed invalid refusal reply', 'malformed-invalid'],
      ];
      for (const [label, mode] of cases) {
        const made = fixture({ id: `ctm-empty-${mode}` });
        const h = harness(dbModule, made.session, {
          mustResolve: () => true,
          rewriteReply: (op, reply) => {
            if (op !== 'persistCodingSessionModelObservation') return null;
            if (mode === 'empty-changed') return { changed: true, revision: reply.revision, state: emptyState(made) };
            if (mode === 'empty-stale') return { reason: 'stale', revision: reply.revision, state: emptyState(made) };
            if (mode === 'empty-noop') return { changed: false, revision: reply.revision, state: emptyState(made) };
            return { reason: 'invalid', revision: reply.revision, state: malformedState(made) };
          },
        });
        await h.sync.syncCodingSessionModelsOffThread();
        const outcome = h.outcomes[h.outcomes.length - 1].outcome;
        assert.equal(outcome.processedValidCount, 0, `${label}: not processed evidence`);
        assert.notEqual(outcome.scanProgressAccepted, true, `${label}: never acknowledges the page`);
        assert.notEqual(outcome.invalidObservation, true, `${label}: never a valid invalid-refusal classification`);
        assert.equal(made.session.model_id || '', '', `${label}: nothing projected`);
        const fields = h.fields();
        assert.notEqual(fields.model_observation_health.status, 'current', `${label}: never current`);
        assert.equal(fields.model_observation_health.reason, 'model_store_unavailable', `${label}: bounded store failure`);
        assert.ok(h.persists().length >= 1, `${label}: the real persist path WAS reached`);
      }
    }, { dbModule });
  });

  test('the getter and signature are read-only and bounded (no store/provider call, exact schema)', () => {
    const session = { id: 'ctm-readonly', cmd: 'claude', cwd: '/work',
      _claudeSessionId: 'thread-1', agentSessionId: 'thread-1', _modelProcessGeneration: 4 };
    const calls = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: () => session,
      requestOwner: async (op) => { calls.push(op); throw new Error('the getter must not touch the store'); },
      broadcast: () => { throw new Error('the getter must not broadcast'); },
      reportDiagnostic: () => {},
    });
    const snapshotOfSession = JSON.stringify(session);
    for (let round = 0; round < 3; round += 1) {
      const fields = runtime.publicFields(session);
      assert.deepEqual(Object.keys(fields).sort(), ['model_observation_health', 'model_owner', 'model_switch_event']);
      assert.deepEqual(Object.keys(fields.model_observation_health).sort(), HEALTH_KEYS);
      assert.equal(fields.model_owner.processGeneration, 4);
      assert.equal(fields.model_switch_event, null);
      const signature = runtime.publicSignature(session);
      assert.equal(typeof signature, 'string');
      assert.ok(signature.length < 1024, 'the signature stays bounded');
      assert.equal(signature, runtime.publicSignature(session), 'repeated reads are stable (no clock, no revision churn)');
    }
    assert.deepEqual(calls, [], 'no store/provider request was issued');
    assert.equal(JSON.stringify(session), snapshotOfSession, 'and no model fact was mutated');
  });

  test('a telemetry-only audit failure preserves model health and invents no switch event', async () => {
    const tempDb = require('../tests/helpers/temp-db');
    const dbModule = require('../db');
    await tempDb.withClonedDb(async () => {
      const made = fixture({ id: 'ctm-audit' });
      const { stampModelSwitchReceipt } = require('../lib/model-switch-event');
      const h = harness(dbModule, made.session, {
        mustResolve: () => true,
        persistSwitchEvent: async () => { throw Object.assign(new Error('audit store down'), { code: 'EAUDIT' }); },
      });
      await h.sync.syncCodingSessionModelsOffThread();
      const healthBefore = h.fields().model_observation_health;
      const payload = stampModelSwitchReceipt({
        ctm_id: made.session.id, session_id: made.providerSessionId, hook_event_name: 'PostModelSwitch',
        source: 'cli', from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: 'claude-opus-5',
      });
      const outcome = await h.runtime.observeHook(made.session.id, 'claude', 'model', payload);
      assert.equal(outcome.reason, 'audit', 'the audit failure is explicit');
      const fields = h.fields();
      assert.equal(fields.model_switch_event, null, 'no receipt is invented');
      assert.deepEqual(fields.model_observation_health, healthBefore, 'model observation health is untouched');
      assert.ok(h.diagnostics.some((entry) => entry.reason === 'switch-audit-failed'), 'a bounded diagnostic records why');
    }, { dbModule });
  });
});

// STORAGE ONLY
// for the per-session lead model pin — migration v54, the store, the table→domain tag and the three
// db.js exports. Nothing in production reads or writes the pin yet (captures replays).
// folded these cases in from the standalone unit file tests/session-lead-model-store.test.js:
// a NEW file under tests/ trips tools/test-file-count-lint.js, and that copy had to load db.js by
// RESOLVED PATH (a literal `require('../db')` is an integration-tier signal) which is an undeclared
// dynamic require. Here a literal require is right: the file is integration tier and already loads
// db.js, so the pin cases simply use this file's own real-DB helpers (tempDb/withClonedDb/dbModule)
// and its top-level better-sqlite3 handle for the raw-DDL cases.
describe('session_lead_model pin store (Claude resume model pin)', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const { withClonedDb } = tempDb;
  const dbModule = require('../db');
  // The moved cases were written against node:assert/strict; this file's module-level `assert` is
  // the loose legacy form, so the strict one is re-bound here rather than weakening any comparison.
  const assert = require('node:assert/strict');
  const { TABLE_DOMAINS } = require('../lib/db-domain-tables');
  const { migrateToV54 } = require('../lib/migrations/v54-session-lead-model');
  const { createSessionLeadModelStore } = require('../lib/storage/session-lead-model-store');

  const LEAD_MODEL_SESSION = 'lead-model-session-0001';

  function seedLeadModelSession(id = LEAD_MODEL_SESSION) {
    dbModule.dbFor('ctm_sessions')
      .prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, 'claude', datetime('now'))")
      .run(id);
    return id;
  }

  function rawLeadModelPinCount() {
    return dbModule.dbFor('session_lead_model').prepare('SELECT COUNT(*) AS n FROM session_lead_model').get().n;
  }

  test('a fresh database is at schema 55 or later, the pin round-trips through the db.js exports and its CHECKs hold', async () => {
    await withClonedDb(async () => {
      // v55 (multi-machine) is the ladder step this pin needs; later steps (v56 machine pool)
      // may sit above it, so the fresh DB is AT LEAST 55 — pinning the exact head would break here on
      // every unrelated migration.
      assert.ok(dbModule.getSchemaVersion() >= 55, `a fresh DB runs the v55 ladder step (at ${dbModule.getSchemaVersion()})`);
      assert.ok(dbModule._getMigrationLadderInfo().ladderVersions.includes(55), 'v55 is registered in the ladder');
      for (const name of ['getSessionLeadModel', 'setSessionLeadModel', 'deleteSessionLeadModel', 'insertSessionLeadModelIfAbsent']) {
        assert.equal(typeof dbModule[name], 'function', `db.js must export ${name}`);
      }

      const id = seedLeadModelSession();
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'claude-opus-5-5', {
        source: 'native-command', evidenceId: 'model-event-1', processGeneration: 3,
      }), 1, 'the first write inserts one row');
      const row = dbModule.getSessionLeadModel(id);
      assert.equal(row.ctmSessionId, id);
      assert.equal(row.agent, 'claude');
      assert.equal(row.model, 'claude-opus-5-5');
      assert.equal(row.source, 'native-command');
      assert.equal(row.evidenceId, 'model-event-1');
      assert.equal(row.processGeneration, 3);
      assert.match(row.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'updated_at is an ISO timestamp');
      assert.deepEqual(Object.keys(row).sort(), ['agent', 'ctmSessionId', 'evidenceId', 'model', 'processGeneration', 'source', 'updatedAt']);

      // A CHECK violation is a caller bug: it must surface, never be swallowed into a silent 0.
      for (const [label, args] of [
        ['agent != claude', [id, 'codex', 'claude-opus-5-5', { source: 'native-command', processGeneration: 4 }]],
        ['unknown source', [id, 'claude', 'claude-opus-5-5', { source: 'transcript-observation', processGeneration: 4 }]],
        ['missing source', [id, 'claude', 'claude-opus-5-5', { processGeneration: 4 }]],
        ['model longer than 200', [id, 'claude', 'm'.repeat(201), { source: 'native-command', processGeneration: 4 }]],
      ]) {
        assert.throws(() => dbModule.setSessionLeadModel(...args), /CHECK constraint/, `${label} must be refused by SQLite`);
      }

      // A refusal writes nothing: the stored row is still the generation-3 native-command pin.
      assert.deepEqual(
        { ...dbModule.getSessionLeadModel(id), updatedAt: null },
        { ctmSessionId: id, agent: 'claude', model: 'claude-opus-5-5', source: 'native-command', evidenceId: 'model-event-1', processGeneration: 3, updatedAt: null },
        'a refused write leaves the row untouched',
      );

      // Refusals that are NOT CHECK violations return 0 instead of throwing.
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', '   ', { source: 'native-command', processGeneration: 9 }), 0, 'blank model');
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'claude-opus-5-5', { source: 'native-command' }), 0, 'missing processGeneration');
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'claude-opus-5-5', { source: 'native-command', processGeneration: 1.5 }), 0, 'non-integer processGeneration');
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'claude-opus-5-5', { source: 'native-command', processGeneration: -1 }), 0, 'negative processGeneration');
      assert.equal(dbModule.setSessionLeadModel('  ', 'claude', 'claude-opus-5-5', { source: 'native-command', processGeneration: 9 }), 0, 'blank session id');
      assert.equal(dbModule.getSessionLeadModel(id).processGeneration, 3, 'none of those refusals moved the row');

      // The DDL CHECKs exist independently of the store's own guards: the same values are refused
      // by raw SQL, including the empty model the store short-circuits before it reaches SQLite.
      const rawInsert = dbModule.dbFor('session_lead_model').prepare(
        'INSERT INTO session_lead_model (ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      const other = seedLeadModelSession('lead-model-session-0002');
      assert.throws(() => rawInsert.run(other, 'claude', '', 'native-command', null, 1, 'now'), /CHECK constraint/, 'empty model');
      assert.throws(() => rawInsert.run(other, 'claude', 'm', 'ctm-switch', null, -1, 'now'), /CHECK constraint/, 'negative generation');

      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'm'.repeat(200), { source: 'ctm-switch', processGeneration: 4 }), 1, 'a 200-char model is inside the length bound');
    }, { dbModule });
  });

  test('a database stamped at v53 upgrades to v54 and gains the pin table', () => {
    const fixture = new Database(':memory:');
    try {
      fixture.pragma('foreign_keys = ON');
      fixture.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
      assert.equal(fixture.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'session_lead_model'").get(), undefined,
        'precondition: a v53 database has no pin table');

      let version = 53;
      const logged = [];
      migrateToV54({ getDb: () => fixture, setSchemaVersion: (next) => { version = next; }, log: { log: (message) => logged.push(message) } });

      assert.equal(version, 54, 'the step stamps 54');
      const declared = fixture.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = 'session_lead_model'").get();
      assert.ok(declared, 'the pin table now exists');
      assert.match(declared.sql, /STRICT/);
      assert.match(declared.sql, /process_generation INTEGER NOT NULL CHECK \(process_generation >= 0\)/);
      assert.match(declared.sql, /ON DELETE CASCADE/);
      assert.deepEqual(fixture.prepare('PRAGMA table_info(session_lead_model)').all().map((c) => c.name),
        ['ctm_session_id', 'agent', 'model', 'source', 'evidence_id', 'process_generation', 'updated_at']);
      assert.deepEqual(fixture.prepare('PRAGMA foreign_key_list(session_lead_model)').all().map((fk) => [fk.table, fk.on_delete]),
        [['ctm_sessions', 'CASCADE']]);
      assert.deepEqual(logged, ['[db] Schema migrated to v54 (session lead model pin)']);
    } finally {
      fixture.close();
    }
  });

  test('the migration keeps its TypeError guard', () => {
    assert.throws(() => migrateToV54({}), TypeError);
    assert.throws(() => migrateToV54({ getDb: () => ({ exec() {} }) }), TypeError);
    assert.throws(() => migrateToV54({ setSchemaVersion() {} }), TypeError);
  });

  test('deleting the ctm_sessions row cascades the pin away', async () => {
    await withClonedDb(async () => {
      const id = seedLeadModelSession('lead-model-cascade');
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'claude-opus-5-5', { source: 'ctm-switch', processGeneration: 2 }), 1);
      assert.equal(rawLeadModelPinCount(), 1);

      dbModule.dbFor('ctm_sessions').prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id);

      assert.equal(dbModule.getSessionLeadModel(id), null, 'the pin is gone with its session');
      assert.equal(rawLeadModelPinCount(), 0, 'no orphan row survives');
    }, { dbModule });
  });

  test('the generation fence refuses a stale writer, accepts an equal or newer one, and scopes remove', async () => {
    await withClonedDb(async () => {
      const id = seedLeadModelSession('lead-model-generation');
      const set = (model, processGeneration, source = 'native-command') =>
        dbModule.setSessionLeadModel(id, 'claude', model, { source, processGeneration });

      assert.equal(set('model', 5), 1);
      assert.equal(set('model', 4), 0, 'a lower generation changes nothing');
      assert.equal(dbModule.getSessionLeadModel(id).model, 'model', 'the row survives the refused write');
      assert.equal(dbModule.getSessionLeadModel(id).processGeneration, 5);

      assert.equal(set('model-gen-5b', 5), 1, 'an equal generation replaces the row');
      assert.equal(dbModule.getSessionLeadModel(id).model, 'model-gen-5b');

      assert.equal(set('model', 6), 1, 'a newer generation replaces the row');
      assert.equal(dbModule.getSessionLeadModel(id).processGeneration, 6);

      assert.equal(dbModule.deleteSessionLeadModel(id, { processGeneration: 5 }), 0, 'a row is above the fence');
      assert.equal(dbModule.getSessionLeadModel(id).processGeneration, 6);

      assert.equal(dbModule.deleteSessionLeadModel(id, { processGeneration: 6 }), 1, 'the fence deletes at or below itself');
      assert.equal(dbModule.getSessionLeadModel(id), null);

      assert.equal(set('model', 7), 1);
      assert.equal(dbModule.deleteSessionLeadModel(id), 1, 'an unconditional remove deletes whatever generation is stored');
      assert.equal(dbModule.getSessionLeadModel(id), null);
      assert.equal(dbModule.deleteSessionLeadModel(id), 0, 'removing an absent row is not an error');
    }, { dbModule });
  });

  test('a missing table (pre-migration handle) reads null and refuses writes instead of throwing', () => {
    const missing = createSessionLeadModelStore({ getCoreDb: () => { throw new Error('no handle may be opened'); }, tableExists: () => false });
    assert.equal(missing.get('any-session'), null);
    assert.equal(missing.set('any-session', 'claude', 'claude-opus-5-5', { source: 'native-command', processGeneration: 1 }), 0);
    assert.equal(missing.remove('any-session'), 0);
    assert.equal(missing.remove('any-session', { processGeneration: 1 }), 0);
    assert.equal(missing.get(''), null, 'a blank id short-circuits before the probe');

    const present = createSessionLeadModelStore({
      getCoreDb: () => { throw new Error('a blank id must never reach the handle'); },
      tableExists: () => true,
    });
    assert.equal(present.get('   '), null);
    assert.equal(present.set('', 'claude', 'm', { source: 'native-command', processGeneration: 0 }), 0);
    assert.equal(present.remove('  ', { processGeneration: 0 }), 0);

    assert.throws(() => createSessionLeadModelStore({ getCoreDb: () => ({}) }), TypeError, 'tableExists is required');
    assert.throws(() => createSessionLeadModelStore({ tableExists: () => true }), TypeError, 'getCoreDb is required');
  });

  test('lib/db-domain-tables.js maps session_lead_model to the core domain', () => {
    assert.equal(TABLE_DOMAINS.session_lead_model, 'core');
    // Sibling for contrast: the store this one mirrors is core too, so the pin never lands on the
    // base (firehose) writer behind conversation import.
    assert.equal(TABLE_DOMAINS.session_lead_effort, 'core');
  });

  test('the store flushes the WAL only for a write that actually changed a row', async () => {
    await withClonedDb(async () => {
      let flushes = 0;
      const store = createSessionLeadModelStore({
        getCoreDb: () => dbModule.getDomainDb('core'),
        // The real table is present on this clone; the probe is stubbed so this test counts
        // flushes rather than re-testing the probe.
        tableExists: () => true,
        flushWal: () => { flushes += 1; },
      });
      const id = seedLeadModelSession('lead-model-flush');

      assert.equal(store.set(id, 'claude', 'model-a', { source: 'native-command', processGeneration: 2 }), 1);
      assert.equal(flushes, 1, 'an insert flushes');
      assert.equal(store.set(id, 'claude', 'model-b', { source: 'native-command', processGeneration: 1 }), 0);
      assert.equal(flushes, 1, 'a refused stale write does not flush');
      assert.equal(store.set(id, 'claude', '   ', { source: 'native-command', processGeneration: 5 }), 0);
      assert.equal(flushes, 1, 'a blank model does not flush');
      assert.equal(store.remove(id, { processGeneration: 1 }), 0);
      assert.equal(flushes, 1, 'a fenced-out remove does not flush');
      assert.equal(store.remove(id, { processGeneration: 2 }), 1);
      assert.equal(flushes, 2, 'a remove that deleted a row flushes');
      assert.equal(store.remove(id), 0);
      assert.equal(flushes, 2, 'removing nothing does not flush');
    }, { dbModule });
  });

  test('insertIfAbsent is the WEAKEST writer — it never overwrites, and a later set wins', async () => {
    await withClonedDb(async () => {
      const id = seedLeadModelSession('lead-model-backfill');
      seedLeadModelSession('lead-model-backfill-2');

      // The restore-time backfill writes generation 0 through this one seam.
      assert.equal(dbModule.insertSessionLeadModelIfAbsent(id, 'claude', 'opus', {
        source: 'native-command', evidenceId: 'transcript:uuid-1', processGeneration: 0,
      }), 1, 'a backfill into an empty table inserts one row');
      assert.deepEqual({ ...dbModule.getSessionLeadModel(id), updatedAt: null },
        { ctmSessionId: id, agent: 'claude', model: 'opus', source: 'native-command',
          evidenceId: 'transcript:uuid-1', processGeneration: 0, updatedAt: null });

      // A second backfill — or a concurrent launch doing exactly the same thing — loses and changes
      // nothing, whatever value it wants to write. A row of ANY value is the stronger evidence.
      assert.equal(dbModule.insertSessionLeadModelIfAbsent(id, 'claude', 'fable', {
        source: 'native-command', evidenceId: 'transcript:uuid-2', processGeneration: 0,
      }), 0, 'an existing row wins');
      assert.equal(dbModule.getSessionLeadModel(id).model, 'opus', 'the stored row is untouched');
      assert.equal(dbModule.getSessionLeadModel(id).evidenceId, 'transcript:uuid-1');

      // The same caller-bug guards as `set`: these refuse with 0 instead of throwing.
      assert.equal(dbModule.insertSessionLeadModelIfAbsent('  ', 'claude', 'opus', { source: 'native-command', processGeneration: 0 }), 0, 'blank session id');
      assert.equal(dbModule.insertSessionLeadModelIfAbsent(id, 'claude', '   ', { source: 'native-command', processGeneration: 0 }), 0, 'blank model');
      assert.equal(dbModule.insertSessionLeadModelIfAbsent('lead-model-backfill-2', 'claude', 'opus', { source: 'native-command' }), 0, 'missing processGeneration');
      assert.equal(dbModule.insertSessionLeadModelIfAbsent('lead-model-backfill-2', 'claude', 'opus', { source: 'native-command', processGeneration: -1 }), 0, 'negative processGeneration');
      assert.equal(dbModule.insertSessionLeadModelIfAbsent('lead-model-backfill-2', 'claude', 'opus', { source: 'native-command', processGeneration: 1.5 }), 0, 'non-integer processGeneration');
      assert.equal(rawLeadModelPinCount(), 1, 'no refusal inserted anything');

      // ... while a genuine CHECK violation is a caller bug and must surface, not become a silent 0.
      assert.throws(() => dbModule.insertSessionLeadModelIfAbsent('lead-model-backfill-2', 'claude', 'opus', {
        source: 'transcript-observation', processGeneration: 0,
      }), /CHECK constraint/);

      // The weakest writer never wins a race: a committed CTM switch at the SAME generation replaces
      // the backfilled row, and the backfill can never take it back.
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'ctm-switch-model', {
        source: 'ctm-switch', evidenceId: 'transition-9', processGeneration: 0,
      }), 1, 'an equal generation replaces the backfilled row');
      assert.equal(dbModule.getSessionLeadModel(id).source, 'ctm-switch');
      assert.equal(dbModule.insertSessionLeadModelIfAbsent(id, 'claude', 'opus', {
        source: 'native-command', evidenceId: 'transcript:uuid-3', processGeneration: 0,
      }), 0, 'the weaker writer never takes the row back');
      assert.equal(dbModule.getSessionLeadModel(id).model, 'ctm-switch-model');
      assert.equal(dbModule.setSessionLeadModel(id, 'claude', 'model', { source: 'native-command', processGeneration: 4 }), 1);
      assert.equal(rawLeadModelPinCount(), 1);
    }, { dbModule });
  });
});

/*
 * of: the ONE writer of the session's lead
 * model PIN that comes from the terminal (writer (a)).
 *
 * The fixture reuses the harness shape above (real runtime + cloned DB + the real bridge
 * capture/receipt boundary, minus the transport) and adds exactly one thing: the new
 * `persistLaunchModelPin` seam, whose calls are recorded verbatim. Nothing here re-implements the
 * switch path — every case drives the REAL `observeHook`/`applyResult` entries.
 */
describe('Claude resume model pin: capture from a typed /model', () => {
  const tempDb = require('../tests/helpers/temp-db');
  const { withClonedDb } = tempDb;
  const dbModule = require('../db');
  const switchEvent = require('../lib/model-switch-event');
  const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
  // This block compares exact call shapes; the file-level `assert` is the loose legacy form.
  const strict = require('node:assert/strict');

  const ownerOf = (ctmSessionId, providerSessionId, processGeneration = 0) =>
    ({ ctmSessionId, agentType: 'claude', providerSessionId, processGeneration });
  const sessionOf = (o) => ({ id: o.ctmSessionId, cmd: 'claude', _claudeSessionId: o.providerSessionId, _modelProcessGeneration: o.processGeneration });

  let ownerSeq = 0;
  function seedOwner(label) {
    ownerSeq += 1;
    const ctmId = `pin-${label}-${ownerSeq}`;
    const agentId = `${ctmId}-provider`;
    dbModule.dbFor('agent_sessions').prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run(ctmId, 'claude', ctmId);
    dbModule.dbFor('agent_sessions').prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)').run(agentId, ctmId, 'claude');
    return ownerOf(ctmId, agentId);
  }

  // The production bridge + receiver boundary, minus the transport: capture, then stamp.
  function stamped(fields) {
    return switchEvent.stampModelSwitchReceipt(switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', ...fields,
    }));
  }

  // A trusted, current-owner, current-generation command switch — the ONLY shape that may pin.
  function commandSwitch(o, requestedModel, extra = {}) {
    return stamped({
      ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: o.processGeneration,
      from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', requested_model: requestedModel, source: 'command',
      ...extra,
    });
  }

  function harness(o, options = {}) {
    const session = options.session || sessionOf(o);
    const sessions = new Map([[session.id, session]]);
    const broadcasts = []; const diagnostics = []; const pins = []; const ops = [];
    const runtime = createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id),
      requestOwner: async (op, payload) => {
        ops.push(op);
        return (op === 'bindCodingSessionModelState'
          ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
          : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation));
      },
      persistSwitchEvent: options.persistSwitchEvent
        || ((event) => dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event)),
      // `pin: false` builds the runtime WITHOUT the new seam, i.e. its shipped default.
      ...(options.pin === false ? {} : {
        persistLaunchModelPin: options.persistLaunchModelPin
          || ((request) => { pins.push(request); return Promise.resolve(1); }),
      }),
      // the served-model seam is OPTIONAL too — a runtime built without `readLaunchModelPin`
      // keeps the shipped default (a reader that always says "no pin").
      ...(typeof options.readLaunchModelPin === 'function' ? { readLaunchModelPin: options.readLaunchModelPin } : {}),
      broadcast: (s) => broadcasts.push(s),
      reportDiagnostic: (entry) => diagnostics.push(entry),
    });
    return { session, sessions, broadcasts, diagnostics, pins, ops, runtime };
  }

  // The pin calls as the CONTRACT sees them (the store's own reply is not part of the request).
  const pinShape = (call) => (call.op === 'clear'
    ? { op: 'clear', ctmSessionId: call.ctmSessionId, processGeneration: call.processGeneration }
    : { op: 'set', ctmSessionId: call.ctmSessionId, model: call.model, source: call.source, processGeneration: call.processGeneration, evidenceId: call.evidenceId });

  test('a trusted current-owner command switch records exactly one set call, verbatim', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('set');
      const h = harness(o);
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'opus[1m]'));

      strict.equal(h.pins.length, 1, 'exactly one pin write');
      const call = h.pins[0];
      strict.deepEqual(Object.keys(call).sort(),
        ['ctmSessionId', 'evidenceId', 'model', 'op', 'processGeneration', 'source'],
        'exactly the documented seam contract');
      strict.deepEqual(pinShape(call), {
        op: 'set', ctmSessionId: o.ctmSessionId, model: 'opus[1m]', source: 'native-command',
        processGeneration: o.processGeneration, evidenceId: call.evidenceId,
      }, 'the alias is stored verbatim — [1m] is part of the user\'s choice');
      strict.equal(typeof call.evidenceId, 'string', 'the evidence id is a string, as the seam contract says');
      strict.match(call.evidenceId, /^[1-9][0-9]*$/, 'it is the canonical receipt row id');
      strict.equal(Number(call.evidenceId), outcome.event.id, 'and it names THIS switch receipt');
      // The pin write is an ADDITIONAL effect: the switch evidence itself is unchanged.
      strict.equal(outcome.changed, true);
      strict.equal(outcome.deferred, false);
    }, { dbModule });
  });

  test('a picker pick and an sdk switch pin exactly like a typed /model command', async () => {
    await withClonedDb(async () => {
      for (const [label, source] of [['picker', 'picker'], ['sdk', 'sdk']]) {
        const o = seedOwner(`accepted-${label}`);
        const h = harness(o);
        const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'sonnet', { source }));

        strict.equal(h.pins.length, 1, `${label}: a user-requested switch pins`);
        strict.deepEqual(pinShape(h.pins[0]), {
          op: 'set', ctmSessionId: o.ctmSessionId, model: 'sonnet', source: 'native-command',
          processGeneration: o.processGeneration, evidenceId: h.pins[0].evidenceId,
        }, `${label}: the same one set call, the same model, the same native-command source`);
        strict.equal(Number(h.pins[0].evidenceId), outcome.event.id, `${label}: the receipt row of THIS switch is the evidence`);
        strict.equal(h.diagnostics.filter((entry) => entry.reason === 'launch-pin-source-ignored').length, 0,
          `${label}: an accepted source is never counted as ignored`);
      }
    }, { dbModule });
  });

  test('requested_model === null (the user chose Default) STORES the literal "default"', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('default');
      const h = harness(o);
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, null));

      strict.equal(h.pins.length, 1, 'exactly one pin write');
      strict.deepEqual(pinShape(h.pins[0]), {
        op: 'set', ctmSessionId: o.ctmSessionId, model: 'default', source: 'native-command',
        processGeneration: o.processGeneration, evidenceId: h.pins[0].evidenceId,
      }, 'a Default choice is pinned as the literal the CLI resolves, not deleted');
      strict.equal(Number(h.pins[0].evidenceId), outcome.event.id, 'and it names THIS switch receipt');
      strict.equal(h.pins.some((call) => call.op === 'clear'), false, 'the recorder never emits a clear op any more');
      strict.equal(outcome.changed, true, 'the switch itself still behaves exactly as before');
      // The decider relies on: the one spelling validator admits the literal.
      strict.equal(require('../lib/launch-model-override').isValidOverrideModel('default'), true);
    }, { dbModule });
  });

  test('a providerSource the CLI made itself writes nothing and names the value (counter)', async () => {
    await withClonedDb(async () => {
      for (const [label, source] of [['auto', 'auto'], ['resume', 'resume'], ['plan', 'plan'], ['missing', undefined]]) {
        const o = seedOwner(`source-${label}`);
        const h = harness(o);
        const payload = commandSwitch(o, 'opus', source === undefined ? { source: undefined } : { source });
        await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);

        strict.equal(h.pins.length, 0, `${label}: nothing is written`);
        strict.equal(h.pins.some((call) => call.op === 'clear'), false, `${label}: and nothing is cleared`);
        const seen = h.diagnostics.filter((entry) => entry.reason === 'launch-pin-source-ignored');
        strict.equal(seen.length, 1, `${label}: the counter fires once`);
        strict.equal(seen[0].detail, source === undefined ? 'none' : source,
          `${label}: the diagnostic carries the ACTUAL source value so is answered with data`);
      }
    }, { dbModule });
  });

  test('a routed owner never writes a pin and names the target once, for every accepted source', async () => {
    await withClonedDb(async () => {
      for (const source of ['command', 'picker', 'sdk']) {
        for (const requested of [null, 'opus[1m]']) {
          const o = seedOwner(`routed-${source}-${requested === null ? 'default' : 'alias'}`);
          // A routed session: the runtime's owner snapshot reads the persisted route row.
          const h = harness(o, { session: { ...sessionOf(o), lead_route: { route_id: 'r1' } } });
          await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, requested, { source }));

          strict.equal(h.pins.length, 0, `${source}/${requested}: the route row owns the model — nothing is persisted`);
          const seen = h.diagnostics.filter((entry) => entry.reason === 'launch-pin-routed-ignored');
          strict.equal(seen.length, 1, `${source}/${requested}: the routed counter fires exactly once`);
          strict.ok(seen[0].detail.startsWith('to='), `${source}/${requested}: the detail names the requested target`);
          strict.equal(seen[0].detail, 'to=claude-opus-5', 'it is the bounded to_model of this switch');
          strict.ok(seen[0].detail.length <= 63, 'the whole detail stays inside 63 characters');
          strict.equal(h.diagnostics.filter((entry) => entry.reason === 'launch-pin-source-ignored').length, 0,
            'an accepted source is not reported as an ignored source');
        }
      }
    }, { dbModule });
  });

  /*
   * the recorder matrix. Every cell is one (providerSource, routeId,
   * requestedModel) combination the runtime can receive, and the assertion is the EXACT sequence of
   * persist/diagnostic side effects — nothing persisted and nothing reported may hide in a cell the
   * other cases do not reach. The check ORDER is the contract: an unaccepted source is refused by
   * the source guard even for a routed owner (before), which is why the routed cell of an
   * ignored source is a source-ignored diagnostic, not a routed one.
   */
  test('source × routeId × requested_model produces exactly the documented persist/diagnostic sequence', async () => {
    await withClonedDb(async () => {
      const sources = ['command', 'picker', 'sdk', 'auto', 'resume', undefined];
      const accepted = ['command', 'picker', 'sdk'];
      const requestedModels = [null, 'opus[1m]'];
      const routedIds = [null, 'r1'];
      for (const source of sources) for (const routeId of routedIds) for (const requestedModel of requestedModels) {
        const label = `${source === undefined ? 'absent' : source}/route=${routeId}/${requestedModel === null ? 'null' : requestedModel}`;
        const o = seedOwner('matrix');
        const session = { ...sessionOf(o), ...(routeId ? { lead_route: { route_id: routeId } } : {}) };
        const h = harness(o, { session });
        await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model',
          commandSwitch(o, requestedModel, source === undefined ? { source: undefined } : { source }));

        const pinDiagnostics = h.diagnostics
          .filter((entry) => String(entry.reason).startsWith('launch-pin-'))
          .map((entry) => ({ reason: entry.reason, detail: entry.detail }));
        const sequence = h.pins.map((call) => (call.op === 'clear' ? { op: 'clear' } : { op: 'set', model: call.model }));
        if (!accepted.includes(source)) {
          strict.deepEqual(pinDiagnostics, [{ reason: 'launch-pin-source-ignored', detail: source === undefined ? 'none' : source }],
            `${label}: an unaccepted source is named and nothing is written`);
          strict.deepEqual(sequence, [], `${label}: no pin op at all`);
        } else if (routeId) {
          strict.deepEqual(pinDiagnostics, [{ reason: 'launch-pin-routed-ignored', detail: 'to=claude-opus-5' }],
            `${label}: a routed owner is named, never written`);
          strict.deepEqual(sequence, [], `${label}: no pin op at all`);
        } else {
          strict.deepEqual(pinDiagnostics, [], `${label}: an accepted native switch reports nothing`);
          strict.deepEqual(sequence, [{ op: 'set', model: requestedModel === null ? 'default' : requestedModel }],
            `${label}: exactly one set — 'default' for the Default choice`);
          strict.equal(h.pins[0].source, 'native-command', `${label}: the pin's source is the native command write`);
          strict.equal(h.pins[0].ctmSessionId, o.ctmSessionId, `${label}: the pin names this session`);
          strict.equal(h.pins[0].processGeneration, o.processGeneration, `${label}: and this generation`);
        }
        strict.equal(sequence.some((entry) => entry.op === 'clear'), false, `${label}: no cell ever clears`);
      }
    }, { dbModule });
  });

  test('a stale generation, a foreign owner, a child payload and an untrusted payload each write nothing', async () => {
    await withClonedDb(async () => {
      const cases = [
        ['stale_process_generation', (o) => [commandSwitch(o, 'opus', { process_generation: o.processGeneration + 1 }), 'generation']],
        ['foreign_ctm_id', (o) => [commandSwitch(o, 'opus', { ctm_id: `${o.ctmSessionId}-other` }), 'owner']],
        ['child_agent_payload', (o) => [commandSwitch(o, 'opus', { agent_id: 'child-agent-1' }), 'owner']],
        ['no_trusted_receipt', (o) => [{
          ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: o.processGeneration,
          hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', requested_model: 'opus', source: 'command',
        }, null]],
      ];
      for (const [label, build] of cases) {
        const o = seedOwner(label);
        const h = harness(o);
        const [payload, expectedReason] = build(o);
        const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
        strict.equal(h.pins.length, 0, `${label}: no pin write`);
        if (expectedReason) strict.equal(outcome.reason, expectedReason, `${label}: refused by the existing fence`);
      }
    }, { dbModule });
  });

  test('a switch superseded before the pin write records nothing', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('superseded');
      const first = sessionOf(o);
      const sessions = new Map([[first.id, first]]);
      let release = null; const pins = []; const diagnostics = [];
      const runtime = createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id),
        requestOwner: async (op, payload) => (op === 'bindCodingSessionModelState'
          ? dbModule.bindCodingSessionModelState(payload.owner, payload.options)
          : dbModule.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation)),
        persistSwitchEvent: (event) => new Promise((resolve) => {
          release = () => resolve(dbModule.addSessionDiagnostic(event.owner.ctmSessionId, 'model-switch', event));
        }),
        persistLaunchModelPin: (request) => { pins.push(request); return Promise.resolve(1); },
        reportDiagnostic: (entry) => diagnostics.push(entry),
      });
      const running = runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'opus'));
      for (let i = 0; i < 50 && !release; i += 1) await Promise.resolve();
      strict.equal(typeof release, 'function', 'the switch reached its telemetry write');
      // The provider process is replaced while the switch evidence is being persisted.
      sessions.set(first.id, { ...sessionOf(o), ptyProcess: { pid: 99 } });
      release();
      const outcome = await running;
      strict.equal(outcome.reason, 'superseded', 'the switch is superseded');
      strict.equal(pins.length, 0, 'a superseded switch pins nothing');
      strict.ok(diagnostics.some((entry) => entry.reason === 'switch-superseded'));
    }, { dbModule });
  });

  test('an invalid requested_model spelling writes nothing and records launch-pin-invalid', async () => {
    await withClonedDb(async () => {
      for (const [label, value, reason] of [
        ['too_long', 'x'.repeat(201), 'too_long'],
        ['whitespace', 'opus sonnet', 'invalid_spelling'],
        ['leading_slash', 'opus/sonnet 5', 'invalid_spelling'],
      ]) {
        const o = seedOwner(`invalid-${label}`);
        const h = harness(o);
        await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, value));
        strict.equal(h.pins.length, 0, `${label}: nothing is written`);
        const seen = h.diagnostics.filter((entry) => entry.reason === 'launch-pin-invalid');
        strict.equal(seen.length, 1, `${label}: the refusal is reported once`);
        strict.equal(seen[0].detail, reason, `${label}: the bounded reason names the shape`);
      }
    }, { dbModule });
  });

  /*
   * names an EMPTY string among the invalid values, but the canonical event contract normalizes
   * it away before this seam ever sees it: `model-switch-event.js`'s boundedModelField() maps both
   * `null` and `''`/whitespace to `null`, and the follow-up defines
   * `event.requestedModel === null` as "the user chose Default". The runtime therefore cannot
   * distinguish them, and the honest assertions are: an empty string pins `'default'` (like Default),
   * while a NON-string or an invalid spelling refuses. Recorded as a documented deviation from the
   * design.
   */
  test('(documented deviation): an empty/blank requested_model is normalized to null upstream and therefore pins "default"', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('invalid-empty');
      const h = harness(o);
      const payload = commandSwitch(o, '');
      strict.equal(switchEvent.buildModelSwitchEvent(
        { ctmSessionId: o.ctmSessionId, agentType: 'claude', providerSessionId: o.providerSessionId, processGeneration: o.processGeneration },
        payload, switchEvent.getModelSwitchReceipt(payload),
      ).requestedModel, null, 'precondition: the canonical event collapses "" to null');
      await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', payload);
      strict.equal(h.pins.length, 1);
      strict.deepEqual(pinShape(h.pins[0]), {
        op: 'set', ctmSessionId: o.ctmSessionId, model: 'default', source: 'native-command',
        processGeneration: o.processGeneration, evidenceId: h.pins[0].evidenceId,
      }, '"" is indistinguishable from Default at this seam, and Default is now STORED, not cleared');
      strict.equal(h.diagnostics.filter((entry) => entry.reason === 'launch-pin-invalid').length, 0);
    }, { dbModule });
  });

  test('a drifted resume never writes a pin, whatever the observation path', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('drift');
      const h = harness(o);
      const hook = (route, fields) => h.runtime.observeHook(o.ctmSessionId, 'claude', route, {
        ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: o.processGeneration, ...fields,
      });
      // the drifted CLI announces its own model on SessionStart...
      const started = await hook('start', { hook_event_name: 'SessionStart', model: 'claude-sonnet-5' });
      strict.equal(started.changed, true, 'meta-assertion: the drift really reached the model store');
      // ...and the 2.1.302 form emits SessionStart with NO model at all.
      await hook('start', { hook_event_name: 'SessionStart' });
      // A non-PostModelSwitch hook on the model route.
      await hook('model', { hook_event_name: 'Stop', model: 'claude-haiku-5' });
      // A transcript:identity observation of another model, through the ordinary apply entry.
      const owner = h.runtime.snapshot(h.session, 'claude');
      await h.runtime.applyResult(h.session, { id: o.ctmSessionId, owner, observations: [{
        ctmSessionId: o.ctmSessionId, agentType: 'claude', providerSessionId: o.providerSessionId,
        processGeneration: o.processGeneration, kind: 'selection', value: 'claude-opus-5', providerId: null,
        selectionKind: 'concrete', effort: null, source: 'transcript:identity', observedAtMs: 1, sourceRevision: 'identity-1',
      }] });
      strict.equal(h.pins.length, 0, 'what RAN is not what was CHOSEN: no observation may become the pin');
    }, { dbModule });
  });

  test('a rejecting (or throwing) pin write is reported and never changes the switch result', async () => {
    await withClonedDb(async () => {
      for (const [label, seam] of [
        ['async_rejection', () => Promise.reject(new Error('pin store down'))],
        ['sync_throw', () => { throw new Error('pin writer exploded'); }],
      ]) {
        const o = seedOwner(`reject-${label}`);
        const h = harness(o, { persistLaunchModelPin: seam });
        const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'opus[1m]'));

        strict.equal(outcome.changed, true, `${label}: the switch result is unchanged`);
        strict.equal(outcome.deferred, false, `${label}: and still not deferred`);
        strict.ok(outcome.event, `${label}: the canonical receipt is still reported`);
        strict.equal(h.session.model_switch_event.id, outcome.event.id, `${label}: the headline is still projected`);
        strict.ok(Number.isSafeInteger(h.session.model_switch_event.observationRevision),
          `${label}: the 4a association still ran — the failure aborted nothing`);
        strict.ok(h.diagnostics.some((entry) => entry.reason === 'launch-pin-write-failed'),
          `${label}: the failure is REPORTED, never swallowed`);
      }
    }, { dbModule });
  });

  test('the seam is optional: an unwired runtime records nothing and never fails a switch', async () => {
    await withClonedDb(async () => {
      const o = seedOwner('unwired');
      const h = harness(o, { pin: false });
      const outcome = await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'opus[1m]'));
      strict.equal(outcome.changed, true);
      strict.equal(h.pins.length, 0, 'the default seam is a no-op');
      strict.equal(h.diagnostics.filter((entry) => entry.reason === 'launch-pin-write-failed').length, 0,
        'and it is NOT a failure: an un-wired harness is not an error');
    }, { dbModule });
  });

  /*
   * the pin sequence must be a pure function of the ACCEPTED switch events, with drift observed
   * alongside. 300 seeded steps mix the five real inputs the runtime sees in production; after every
   * step the recorded calls are compared against an independently maintained model. The expected model
   * treats a null requested_model as the accepted value `'default'` (follow-up) and accepts
   * every source in LAUNCH_PIN_ACCEPTED_SOURCES, so a widened or narrowed set diverges immediately.
   */
  test('300 seeded steps keep the pin in exact step with the accepted choice (and never with a drift)', async () => {
    const SEED = 0x5eed1234;
    await withClonedDb(async () => {
      const o = seedOwner('fuzz');
      const h = harness(o);
      let state = SEED >>> 0;
      const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
      const roll = () => (next() >>> 16);
      const ALIASES = ['opus', 'sonnet', 'haiku', 'opus[1m]', 'claude-opus-5-5', 'claude-sonnet-5-5'];
      const ACCEPTED_SOURCES = ['command', 'picker', 'sdk'];
      const IGNORED_SOURCES = ['resume', 'plan', 'auto'];
      const expected = [];
      const driftValues = new Set();
      let lastAccepted = 'unset';

      for (let step = 0; step < 300; step += 1) {
        const where = `seed=${SEED} step=${step}`;
        switch (roll() % 5) {
          case 0: {
            const alias = ALIASES[roll() % ALIASES.length];
            const source = ACCEPTED_SOURCES[roll() % ACCEPTED_SOURCES.length];
            await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, alias, { source }));
            expected.push({ op: 'set', model: alias });
            lastAccepted = alias;
            break;
          }
          case 1:
            await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, null));
            expected.push({ op: 'set', model: 'default' });
            lastAccepted = 'default';
            break;
          case 2: {
            const source = IGNORED_SOURCES[roll() % IGNORED_SOURCES.length];
            await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model', commandSwitch(o, 'opus', { source }));
            break; // a source the CLI made itself is never a user's choice
          }
          case 3:
            await h.runtime.observeHook(o.ctmSessionId, 'claude', 'model',
              commandSwitch(o, 'opus', { process_generation: o.processGeneration + 1 }));
            break; // a retired process can never overwrite the live choice
          default: {
            const drift = `claude-drift-${step}`;
            driftValues.add(drift);
            await h.runtime.observeHook(o.ctmSessionId, 'claude', 'start', {
              ctm_id: o.ctmSessionId, session_id: o.providerSessionId, process_generation: o.processGeneration,
              hook_event_name: 'SessionStart', model: drift,
            });
            break; // a drifted resume is not a choice
          }
        }
        const actual = h.pins.map((call) => (call.op === 'clear' ? { op: 'clear' } : { op: 'set', model: call.model }));
        strict.deepEqual(actual, expected, `the pin sequence diverged (${where})`);
        for (const call of h.pins) {
          if (call.model === undefined) continue;
          strict.ok(!driftValues.has(call.model), `a drift observation leaked into the pin (${where})`);
        }
      }

      strict.equal(expected.length > 0, true, `the run exercised at least one write (seed=${SEED})`);
      strict.ok(expected.every((entry) => entry.op === 'set'), `every write is a set — the recorder never clears (seed=${SEED})`);
      strict.ok(expected.some((entry) => entry.model === 'default'), `and the Default choice really was pinned (seed=${SEED})`);
      strict.equal(h.pins.some((call) => call.op === 'clear'), false, `no step ever cleared the pin (seed=${SEED})`);
      const finalCall = h.pins[h.pins.length - 1];
      strict.equal(finalCall.model, lastAccepted, `the last accepted choice is the pin (seed=${SEED})`);
    }, { dbModule });
  });

  /*
 * The served-model seam. The recorder's own PURE semantics (the family fold, the silent skips, the
   * dedupe and its FIFO bound) are pinned in tests/launch-model-pin-mismatch.test.js; the cases below
   * drive the IMPURE half through THIS harness — the commit branch of the REAL `applyResultLocked`,
   * and the new optional `readLaunchModelPin` runtime option — so a call site moved out of the
   * committed branch, or a skip moved after the report, fails here.
   *
   * The pin row is read through the same seam the server wires (`db.getSessionLeadModel`), and every
   * case asserts a META-condition on the real store reply (`changed`, `invalidObservation`) so a case
   * that silently stopped reaching its branch cannot pass as a "no report" it did not test.
   */
  describe('the lead-model pin mismatch diagnostic (served-model seam)', () => {
    const PIN_AT = '2026-01-01T00:00:00.000Z';
    const TURN_1 = Date.parse('2026-01-02T00:00:00.000Z');
    const TURN_2 = Date.parse('2026-01-03T00:00:00.000Z');
    const pinRow = (model, processGeneration, updatedAt = PIN_AT) =>
      ({ ctmSessionId: 'row', agent: 'claude', model, source: 'native-command', evidenceId: '1', processGeneration, updatedAt });
    const turnOf = (o, value, { at = TURN_1, revision = 'turn-1', outcome = 'completed' } = {}) => ({
      ctmSessionId: o.ctmSessionId, agentType: 'claude', providerSessionId: o.providerSessionId,
      processGeneration: o.processGeneration, kind: 'completed-turn', value, providerId: null,
      selectionKind: 'concrete', effort: null, source: 'transcript:turn', observedAtMs: at,
      sourceRevision: revision, outcome,
    });
    const mismatches = (h) => h.diagnostics.filter((entry) => entry.reason === 'lead-model-pin-mismatch');
    const apply = (h, o, owner, observations) => h.runtime.applyResult(h.session, { id: o.ctmSessionId, owner, observations });
    // Every result field EXCEPT `state` (which carries the fixture's own identities).
    const withoutState = ({ state, ...rest }) => rest;

    test('a COMMITTED mismatching turn reports once per (session, process generation)', async () => {
      await withClonedDb(async () => {
        const o = seedOwner('committed');
        const h = harness(o, { readLaunchModelPin: () => pinRow('opus', o.processGeneration) });
        const owner = h.runtime.snapshot(h.session, 'claude');

        const first = await apply(h, o, owner, [turnOf(o, 'claude-sonnet-5-5')]);
        strict.equal(first.changed, true, 'meta-assertion: the turn really was durably committed');
        strict.deepEqual(mismatches(h).map((entry) => ({ reason: entry.reason, sessionId: entry.sessionId, detail: entry.detail })),
          [{ reason: 'lead-model-pin-mismatch', sessionId: o.ctmSessionId,
            detail: `pin=opus;served=claude-sonnet-5-5;gen=${o.processGeneration}` }],
          'the ONE report names the pin, the served model and the generation');

        // A later mismatching turn in the SAME generation: a different served family, the same key.
        const second = await apply(h, o, owner, [turnOf(o, 'claude-haiku-4-5', { at: TURN_2, revision: 'turn-2' })]);
        strict.equal(second.changed, true, 'meta-assertion: the second mismatching turn was committed too');
        strict.equal(mismatches(h).length, 1, 'still one: the dedupe key is (session, process generation)');

        // The NEXT process generation of the same session is a NEW key: exactly one more report.
        // A new process means a new provider thread, and the store maps owners through its own
        // agent_sessions row (which is what `bind` checks), so the fixture needs that row too.
        const nextProviderId = `${o.providerSessionId}-next`;
        dbModule.dbFor('agent_sessions').prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)')
          .run(nextProviderId, o.ctmSessionId, 'claude');
        const next = { ctmSessionId: o.ctmSessionId, agentType: 'claude',
          providerSessionId: nextProviderId, processGeneration: o.processGeneration + 1 };
        const nextSession = sessionOf(next);
        h.sessions.set(nextSession.id, nextSession);
        const nextOwner = h.runtime.snapshot(nextSession, 'claude');
        const third = await h.runtime.applyResult(nextSession,
          { id: next.ctmSessionId, owner: nextOwner, observations: [turnOf(next, 'claude-sonnet-5-5', { at: TURN_2, revision: 'turn-1' })] });
        strict.equal(third.changed, true, 'meta-assertion: the next generation committed its turn');
        strict.equal(mismatches(h).length, 2, 'a new process generation reports again');
        strict.equal(mismatches(h)[1].detail, `pin=opus;served=claude-sonnet-5-5;gen=${o.processGeneration + 1}`);
      }, { dbModule });
    });

    test('only a COMMITTED turn is compared — stale, invalid and no-op replays report nothing', async () => {
      await withClonedDb(async () => {
        // (a) STALE: a fact the store already superseded. The pin's own family is served first, so the
        // first (committed) turn cannot report and the silence below is attributable to the branch.
        const stale = seedOwner('not-committed-stale');
        const hs = harness(stale, { readLaunchModelPin: () => pinRow('opus', stale.processGeneration) });
        const os = hs.runtime.snapshot(hs.session, 'claude');
        const inside = await apply(hs, stale, os, [turnOf(stale, 'claude-opus-5-5', { at: TURN_2, revision: 'turn-2' })]);
        strict.equal(inside.changed, true, 'meta-assertion: a turn inside the pin family committed first');
        strict.equal(mismatches(hs).length, 0, 'a turn the pin family covers is not a mismatch');
        const superseded = await apply(hs, stale, os, [turnOf(stale, 'claude-sonnet-5-5', { at: TURN_1, revision: 'turn-2' })]);
        strict.equal(superseded.changed, false, 'meta-assertion: the replay really took the STALE branch');
        strict.equal(superseded.deferred, false, 'and it is a valid no-op, not a refusal');
        strict.equal(mismatches(hs).length, 0, 'a superseded fact is not evidence of what this process now serves');

        // (b) INVALID: a completed-turn the store refuses outright (no `outcome`).
        const invalid = seedOwner('not-committed-invalid');
        const hi = harness(invalid, { readLaunchModelPin: () => pinRow('opus', invalid.processGeneration) });
        const oi = hi.runtime.snapshot(hi.session, 'claude');
        const rejected = await apply(hi, invalid, oi, [turnOf(invalid, 'claude-sonnet-5-5', { outcome: null })]);
        strict.equal(rejected.invalidObservation, true, 'meta-assertion: the store REJECTED the observation');
        strict.equal(mismatches(hi).length, 0, 'a rejected fact is not a commit');

        // (c) NO-OP: the durable state ALREADY holds exactly this fact. Seeded through the owner writer
        // directly, so the (session, generation) dedupe key is still UNCONSUMED — which is what makes
        // the control turn below discriminating rather than a second copy of the dedupe case.
        const noop = seedOwner('not-committed-noop');
        const hn = harness(noop, { readLaunchModelPin: () => pinRow('opus', noop.processGeneration) });
        const on = hn.runtime.snapshot(hn.session, 'claude');
        const seeded = turnOf(noop, 'claude-sonnet-5-5', { at: TURN_2, revision: 'turn-2' });
        const bound = await dbModule.bindCodingSessionModelState(on);
        const stored = await dbModule.persistCodingSessionModelObservation(bound.revision, seeded);
        strict.equal(stored.changed, true, 'precondition: the durable state holds the mismatching turn');
        await apply(hn, noop, on, [seeded]);
        strict.equal(mismatches(hn).length, 0, 'an already-stored fact is not a NEW commit');
        // Control: a genuinely NEW turn in the same session/generation reports, so the silence above is
        // the committed-branch rule and not a mis-wired reader or a consumed dedupe key.
        await apply(hn, noop, on, [turnOf(noop, 'claude-haiku-4-5', { at: TURN_2 + 1000, revision: 'turn-3' })]);
        strict.equal(mismatches(hn).length, 1, 'the control turn reports exactly once');
      }, { dbModule });
    });

    test('a newer pin generation, a later pin, a routed owner, a non-served kind and a throwing readPin all stay silent', async () => {
      await withClonedDb(async () => {
        // (1) The pin was written by a NEWER process generation than the turn: another lifetime's pin.
        const newer = seedOwner('skip-newer-generation');
        const hg = harness(newer, { readLaunchModelPin: () => pinRow('opus', newer.processGeneration + 1) });
        const og = hg.runtime.snapshot(hg.session, 'claude');
        const committedNewer = await apply(hg, newer, og, [turnOf(newer, 'claude-sonnet-5-5')]);
        strict.equal(committedNewer.changed, true, 'meta-assertion: the turn WAS committed');
        strict.equal(mismatches(hg).length, 0, 'a pin from a newer generation is not this turn\'s pin');

        // (2) The pin was written AFTER the turn it is compared against.
        const later = seedOwner('skip-later-pin');
        const hl = harness(later, { readLaunchModelPin: () => pinRow('opus', later.processGeneration, '2026-02-01T00:00:00.000Z') });
        const ol = hl.runtime.snapshot(hl.session, 'claude');
        const committedOlder = await apply(hl, later, ol, [turnOf(later, 'claude-sonnet-5-5', { at: TURN_1 })]);
        strict.equal(committedOlder.changed, true, 'meta-assertion: the turn WAS committed');
        strict.equal(mismatches(hl).length, 0, 'a pin written after the turn cannot have served it');

        // (3) A ROUTED owner: the route row is that session's model authority.
        const routed = seedOwner('skip-routed');
        const hr = harness(routed, { session: { ...sessionOf(routed), lead_route: { route_id: 'r1' } },
          readLaunchModelPin: () => pinRow('opus', routed.processGeneration) });
        const or = hr.runtime.snapshot(hr.session, 'claude');
        strict.equal(or.routeId, 'r1', 'precondition: the owner really is routed');
        const committedRouted = await apply(hr, routed, or, [turnOf(routed, 'claude-sonnet-5-5')]);
        strict.equal(committedRouted.changed, true, 'meta-assertion: the routed turn WAS committed');
        strict.equal(mismatches(hr).length, 0, 'a routed lead has no pin to compare');

        // (4) Only a `completed-turn` is SERVED evidence: a committed `selection` is not.
        const selection = seedOwner('skip-selection');
        const hk = harness(selection, { readLaunchModelPin: () => pinRow('opus', selection.processGeneration) });
        const ok = hk.runtime.snapshot(hk.session, 'claude');
        const committedSelection = await apply(hk, selection, ok, [{ ...turnOf(selection, 'claude-sonnet-5-5'),
          kind: 'selection', source: 'transcript:identity', outcome: null, sourceRevision: 'identity-1' }]);
        strict.equal(committedSelection.changed, true, 'meta-assertion: the selection WAS committed');
        strict.equal(mismatches(hk).length, 0, 'a selection is what was REQUESTED, not what was served');

        // (5) A pin store that throws: a silent skip that changes no part of the apply result.
        const throws = seedOwner('skip-readpin-throws');
        const ht = harness(throws, { readLaunchModelPin: () => { throw new Error('pin store down'); } });
        const ot = ht.runtime.snapshot(ht.session, 'claude');
        const thrown = await apply(ht, throws, ot, [turnOf(throws, 'claude-sonnet-5-5')]);
        strict.equal(thrown.changed, true, 'the turn is still applied');
        strict.equal(thrown.deferred, false, 'and still not deferred');
        strict.equal(thrown.processedValidCount, 1, 'and still counted as processed evidence');
        strict.deepEqual(mismatches(ht), [], 'an unreadable pin store reports nothing and fails nothing');
        strict.equal(ht.diagnostics.some((entry) => entry.reason === 'launch-pin-observe-failed'), false,
          'and it is NOT reported as a failure: it is a normal condition');
      }, { dbModule });
    });

    test('1,000 committed mismatching turns in ONE page produce exactly one report', async () => {
      await withClonedDb(async () => {
        const o = seedOwner('storm');
        const h = harness(o, { readLaunchModelPin: () => pinRow('opus', o.processGeneration) });
        const owner = h.runtime.snapshot(h.session, 'claude');
        const observations = [];
        for (let index = 0; index < 1000; index += 1) {
          observations.push(turnOf(o, index % 2 === 0 ? 'claude-sonnet-5-5' : 'claude-haiku-4-5',
            { at: TURN_1 + index, revision: `turn-${index}` }));
        }
        const outcome = await apply(h, o, owner, observations);
        strict.equal(outcome.changed, true, 'meta-assertion: the page durably committed facts');
        strict.ok(outcome.processedValidCount >= 1000, 'meta-assertion: every observation was processed');
        strict.equal(mismatches(h).length, 1, 'one report for the whole storm');
      }, { dbModule });
    });

    test('a runtime built WITHOUT readLaunchModelPin records nothing and changes no result', async () => {
      await withClonedDb(async () => {
        const wired = seedOwner('ac3d-wired');
        const hw = harness(wired, { readLaunchModelPin: () => pinRow('opus', wired.processGeneration) });
        const ow = hw.runtime.snapshot(hw.session, 'claude');
        const withPin = await apply(hw, wired, ow, [turnOf(wired, 'claude-sonnet-5-5')]);
        strict.equal(mismatches(hw).length, 1, 'meta-assertion: the wired runtime really reports');

        // The shipped default: no `readLaunchModelPin` at all (the harness omits the seam).
        const bare = seedOwner('ac3d-bare');
        const hb = harness(bare);
        const ob = hb.runtime.snapshot(hb.session, 'claude');
        const without = await apply(hb, bare, ob, [turnOf(bare, 'claude-sonnet-5-5')]);

        strict.deepEqual(mismatches(hb), [], 'the default seam reports nothing');
        strict.deepEqual(withoutState(without), withoutState(withPin),
          'every existing (non-state) result field is identical to the wired runtime\'s');
        strict.equal(without.state.model_id, withPin.state.model_id, 'and the projection is the same model');
        strict.equal(without.state.lastCompletedTurn.value, 'claude-sonnet-5-5');
        strict.equal(hb.diagnostics.some((entry) => entry.reason === 'launch-pin-observe-failed'), false,
          'the un-wired seam is not an error');
      }, { dbModule });
    });
  });
});

// REPLAY of the stored Claude lead-model pin as `--model <pin>` on a restore spawn's argv.
// stored the row and write it; this describe covers the read/replay side.
// Added here, not as a new file: tests-integration/ already loads db.js and the real store, so the
// pin cases belong with their siblings (the sibling suite in tests/native-agent-model-args.test.js
// holds the same spawn-capture shape this one mirrors).
describe('lead-model pin replay (Claude resume model pin)', () => {
  const strict = require('node:assert/strict');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const { applyLaunchModelPin } = require('../lib/launch-model-override');
  const providerProcess = require('../lib/session-create/provider-process');

  describe('the pure helper matrix', () => {
    test('claude + pin appends one --model, never mutates the input, and returns the input array when it refuses', () => {
      const base = ['--resume', 'abc', '--settings', '{}'];
      const out = applyLaunchModelPin({ agentType: 'claude', args: base, pin: 'claude-opus-5-5' });
      strict.deepEqual(out, { args: ['--resume', 'abc', '--settings', '{}', '--model', 'claude-opus-5-5'], applied: true, reason: '' });
      strict.deepEqual(base, ['--resume', 'abc', '--settings', '{}'], 'the stored argv is untouched');
      strict.equal(out.args.filter((a) => a === '--model').length, 1);
      // The db.js row shape is accepted as-is, so a caller can pass getSessionLeadModel's result.
      strict.deepEqual(applyLaunchModelPin({ agentType: 'claude', args: ['--resume', 'a'], pin: { model: 'opus' } }).args,
        ['--resume', 'a', '--model', 'opus']);
      // A refusal returns the SAME array (never a copy): the caller's argv identity is preserved.
      for (const args of [[], ['--resume', 'abc']]) {
        strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin: null }).args, args, 'refusal returns the input array itself');
      }
    });

    test('every refusal names its reason, and a pin never rewrites an argv that already names a model', () => {
      const args = ['--resume', 'abc'];
      // not_claude: the pin is a Claude-only mechanism (a codex launch keeps its own -m/route path).
      strict.deepEqual(applyLaunchModelPin({ agentType: 'codex', args, pin: 'opus' }), { args, applied: false, reason: 'not_claude' });
      strict.deepEqual(applyLaunchModelPin({ agentType: 'opencode', args, pin: 'opus' }).reason, 'not_claude');
      // none: no pin at all (the overwhelmingly common case).
      for (const pin of [null, undefined, '', '   ']) {
        strict.deepEqual(applyLaunchModelPin({ agentType: 'claude', args, pin }), { args, applied: false, reason: 'none' });
      }
      // invalid_model: reuses the one existing spelling validator.
      for (const pin of ['--dangerously-skip-permissions', 'a b', 42, 'x'.repeat(201)]) {
        strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin }).reason, 'invalid_model');
      }
      // explicit_model_flag: every spelling the Claude CLI accepts wins over the pin.
      for (const pinned of [['--model', 'opus'], ['--model=opus'], ['-m', 'opus'], ['-m=opus']]) {
        const argv = ['--resume', 'abc', ...pinned];
        strict.deepEqual(applyLaunchModelPin({ agentType: 'claude', args: argv, pin: 'claude-opus-5-5' }),
          { args: argv, applied: false, reason: 'explicit_model_flag' });
      }
      // explicit_env_model: a non-blank ANTHROPIC_MODEL in the launch env is the caller's own choice.
      strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin: 'opus', env: { ANTHROPIC_MODEL: 'claude-sonnet-5-5' } }).reason, 'explicit_env_model');
      strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin: 'opus', env: { ANTHROPIC_MODEL: '' } }).applied, true);
      strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin: 'opus', env: { ANTHROPIC_MODEL: '  ' } }).applied, true);
      strict.equal(applyLaunchModelPin({ agentType: 'claude', args, pin: 'opus', env: { ANTHROPIC_MODEL: 42 } }).applied, true,
        'a non-string env value is not a caller choice');
    });
  });

  // Drives the REAL createProviderSession up to the PTY spawn with injected deps; the fake spawn
  // throws, which the function treats as a failed spawn and returns from, so the argv the PTY would
  // get is observable without any server machinery. `leadRoute` (when given) is placed on the
  // prepared state, which is where createProviderSession reads the resolved route from.
  function spawnArgvFor({ msg, args, createAgentType = 'claude', env = {}, dbModule, leadRoute = null }) {
    const spawned = [];
    const diagnostics = [];
    providerProcess.configure(() => ({
      sessionInputAuthority: { observeProvider: () => {} },
      sessionRegistry: new Map(),
      crypto: { randomUUID: () => 'epoch-1' },
      serverConfig: {},
      headlessWorker: { postMessage: () => {} },
      _useSessionHostProcessForPty: () => false,
      _perfTracker: { runSyncProbed: (_name, fn) => fn() },
      _spawnSessionPty: (spawn) => { spawned.push(spawn); throw new Error('spawn observed'); },
      recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
      normalizeAgentType: (v) => v,
      _wsSend: () => {},
      dbModule: dbModule || { getSessionLeadEffort: () => null },
    }));
    const state = {
      id: 'tab-1', cmd: createAgentType, args, cwd: '/work', createAgentType, msg, leadRoute,
      preparedLaunchPlan: { generation: 1, cwdIsDirectory: false }, cols: 80, rows: 24, env: { ...env }, ws: null,
    };
    providerProcess.createProviderSession(state);
    return { spawned, state, diagnostics };
  }

  const pinRow = (model) => ({ getSessionLeadModel: () => (model ? { model } : null), getSessionLeadEffort: () => null });
  const leadReportsAddDir = ['--add-dir', pathMod.resolve(require('../lib/data-dir').getDataDir(), 'worker-reports')]; // Claude LEAD spawns only
  describe('the replay ladder at the spawn', () => {
    test('a cold resume with a pin spawns --model <pin>; without a pin the argv is today\'s; the stored args stay clean', () => {
      const withPin = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], dbModule: pinRow('opus') });
      strict.deepEqual(withPin.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc', '--model', 'opus']);
      strict.deepEqual(withPin.state.args, ['--resume', 'abc'], 'session.args / startup_tasks args never carry the pin');
      strict.deepEqual(withPin.diagnostics.filter((d) => d.event === 'lead-model-launch-pin'),
        [{ id: 'tab-1', event: 'lead-model-launch-pin', detail: { applied: true, reason: '', model: 'opus' } }]);

      const noPin = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], dbModule: pinRow(null) });
      strict.deepEqual(noPin.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc'], 'no pin = the argv of today plus the report directory');
      strict.equal(noPin.diagnostics.some((d) => d.event === 'lead-model-launch-pin'), false, 'no pin, no diagnostic');

      // A later restore of the same session carries it again (the row is the authority), and the
      // transform is idempotent: the pinned argv is never re-pinned into a second --model.
      const again = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], dbModule: pinRow('opus') });
      strict.deepEqual(again.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc', '--model', 'opus']);
      const replayed = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc', '--model', 'opus'], dbModule: pinRow('opus') });
      strict.deepEqual(replayed.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc', '--model', 'opus']);
      strict.equal(replayed.diagnostics.find((d) => d.event === 'lead-model-launch-pin').detail.reason, 'explicit_model_flag',
        'a pinned argv already carrying the flag is left exactly as it is');
    });

    test('the ladder is one-shot override > caller model > pin, and the pin is never consulted on a rung it loses', () => {
      // Rung 1: the CTM lead-model switch's one-shot override wins, and the pin is not even read.
      const readThrower = { getSessionLeadModel: () => { throw new Error('the pin must not be consulted'); }, getSessionLeadEffort: () => null };
      const override = spawnArgvFor({ msg: { _isRestore: true, _launchModelOverride: 'sonnet' }, args: ['--resume', 'abc'], dbModule: readThrower });
      strict.deepEqual(override.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc', '--model', 'sonnet']);
      strict.equal(override.diagnostics.some((d) => d.event === 'lead-model-pin-read-failed'), false, 'the override wins before any pin read');

      // Rung 2: a model flag already in the caller's argv is kept verbatim (the helper refuses).
      const callerFlag = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc', '--model', 'already-here'], dbModule: pinRow('opus') });
      strict.deepEqual(callerFlag.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc', '--model', 'already-here']);

      // Rung 2b: ANTHROPIC_MODEL in the launch env is the caller's own choice too.
      const callerEnv = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], env: { ANTHROPIC_MODEL: 'claude-sonnet-5-5' }, dbModule: pinRow('opus') });
      strict.deepEqual(callerEnv.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc']);

      // Rung 3 is skipped for a routed lead (the route owns the model) and for a delegated worker.
      const routed = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], dbModule: pinRow('opus'),
        leadRoute: { routeId: 'r1', alias: 'r1', model: 'deepseek-v4p1-flash', env: {}, argsTransform: (a) => a } });
      strict.deepEqual(routed.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc'], 'a routed lead is never pinned');
      const worker = spawnArgvFor({ msg: { _isRestore: true, agentRole: 'worker' }, args: ['--resume', 'abc'], dbModule: pinRow('opus') });
      strict.deepEqual(worker.spawned[0].args, ['--resume', 'abc'], 'a delegated worker has its own model path and no report directory (gate)');

      // A fresh create (no _isRestore) is never pinned.
      const fresh = spawnArgvFor({ msg: {}, args: ['--resume', 'abc'], dbModule: pinRow('opus') });
      strict.deepEqual(fresh.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc']);
      // A codex restore is never pinned.
      const codex = spawnArgvFor({ msg: { _isRestore: true }, args: ['resume', 't1'], createAgentType: 'codex', dbModule: pinRow('opus') });
      strict.deepEqual(codex.spawned[0].args, ['resume', 't1']);
    });

    test('a pin read that throws still launches natively and records lead-model-pin-read-failed', () => {
      const out = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'],
        dbModule: { getSessionLeadModel: () => { throw new Error('db down'); }, getSessionLeadEffort: () => null } });
      strict.equal(out.spawned.length, 1, 'the launch is never blocked by an unreadable pin');
      strict.deepEqual(out.spawned[0].args, [...leadReportsAddDir, '--resume', 'abc']);
      const failed = out.diagnostics.find((d) => d.event === 'lead-model-pin-read-failed');
      strict.equal(failed.id, 'tab-1');
      strict.match(failed.detail.message, /db down/);
      strict.equal(out.diagnostics.some((d) => d.event === 'lead-model-launch-pin'), false, 'no pin existed, so no pin diagnostic');
    });
  });

  // the two HTTP attach spawns live in server.js (outside createProviderSession), so what is
  // asserted here is the WIRING -- that the INITIAL attach spawn builds its argv through the same pure
  // helper (the auto-restart is a restore since and is replayed by provider-process instead),
  // while the two durable literals (session.args, the startup_tasks args) stay pin-free. Driving a
  // real attach spawn needs a live server child process and a real `claude` binary, which is the
  // live proof.
  describe('the attach spawn builds its argv through the same helper (wiring)', () => {
    // apiAttachSession — the INITIAL HTTP attach spawn these pins describe — moved VERBATIM
    // out of server.js into lib/api/session-attach.js, where its server.js bindings read as `_deps.<name>`.
    // Append that module (seam prefix stripped) so the wiring and literal-count pins read the same text.
    const serverSrc = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
      + fsMod.readFileSync(pathMod.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8')
        .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');

    test('the initial attach spawn calls applyLaunchModelPin; the spawn argv variable feeds the spawn only', () => {
      strict.equal(serverSrc.split('applyLaunchModelPin(').length - 1, 1, 'exactly the one attach spawn calls the helper');
      strict.match(serverSrc, /args: attachSpawnArgs,/, 'the HTTP attach spawn passes the pinned argv');
      // widened this destructuring
      // to the effort helper too, so either form is accepted while the module path itself stays pinned.
      strict.match(serverSrc, /const \{ applyLaunchModelPin(?:, applyLaunchEffortOverride)? \} = require\('\.\/lib\/launch-model-override'\);/);
      // The attach auto-restart is a RESTORE now (`_isRestore: true`), so it carries
      // no pinned argv of its own -- provider-process replays pin + effort on that spawn's argv -- and
      // its plain literal still reaches session.args / the startup_tasks row unmodified.
      strict.equal(serverSrc.includes('attachRestartArgs'), false, 'the auto-restart payload is left untouched');
    });

    test('the durable literals never carry the pin: session.args, its startup task, and the auto-restart stay [--resume, session_id]', () => {
      // Two at the session-object/startup-task 8-space indent, plus the auto-restart payload at its own
      // (deeper) indent -- all three keep the plain literal, because the pinned/effort argv is built at
      // SPAWN time (initial attach here, restore ladder in provider-process) and never stored.
      const durableLiterals = serverSrc.match(/^\s*args: \['--resume', session_id\],$/gm) || [];
      strict.equal(durableLiterals.length, 3,
        'exactly the two attach session literals and the auto-restart literal keep the plain argv; the pinned argv goes through the helper');
      strict.equal(serverSrc.split('args: attachSpawnArgs').length - 1, 1, 'the pinned argv reaches the PTY spawn once');
    });
  });
});

// (multi-machine): the one ladder step that stamps pre-column `agent_sessions` rows with the
// identity of the database they live in. The step is deliberately conservative -- it only ever fills a
// BLANK origin, and a second run is a no-op -- because origin_instance_id is the fact the resume-blocked
// card and the transcripts route classify on. Pure fixture DBs here (no fs, no boot): the ladder
// registration itself is asserted above and by the pre-49 walk tests.
describe('agent_sessions origin backfill (multi-machine v55)', () => {
  const assert = require('node:assert/strict');
  const Database = require('better-sqlite3');
  const { migrateToV55 } = require('../lib/migrations/v55-agent-origin-backfill');

  function fixtureDb({ withOriginColumn = true } = {}) {
    const d = new Database(':memory:');
    d.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT)');
    d.exec(withOriginColumn
      ? "CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, origin_instance_id TEXT DEFAULT '')"
      : 'CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
    return d;
  }
  function origins(d) {
    return d.prepare('SELECT agent_session_id, origin_instance_id FROM agent_sessions ORDER BY agent_session_id').all();
  }
  function runMigration(d) {
    let version = 54;
    const logged = [];
    migrateToV55({ getDb: () => d, setSchemaVersion: (next) => { version = next; }, log: { log: (message) => logged.push(message) } });
    return { version, logged };
  }

  test('v55 stamps every blank origin, leaves a set origin alone, and logs the touched count', () => {
    const d = fixtureDb();
    try {
      d.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run('inst-a', '2026-01-01T00:00:00.000Z');
      const ins = d.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES (?, ?, ?)');
      ins.run('a-blank-empty', 's1', '');
      ins.run('a-blank-null', 's1', null);
      ins.run('a-set', 's2', 'inst-b');

      const first = runMigration(d);
      assert.equal(first.version, 55, 'the step stamps 55');
      assert.deepEqual(origins(d), [
        { agent_session_id: 'a-blank-empty', origin_instance_id: 'inst-a' },
        { agent_session_id: 'a-blank-null', origin_instance_id: 'inst-a' },
        { agent_session_id: 'a-set', origin_instance_id: 'inst-b' },
      ], 'both blank rows are stamped, the already-set row is untouched');
      assert.deepEqual(first.logged, ['[db] Schema migrated to v55 (agent-session origin backfill): 2 row(s) stamped']);
    } finally {
      d.close();
    }
  });

  test('a second run changes nothing (idempotent) and reports 0 rows', () => {
    const d = fixtureDb();
    try {
      d.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run('inst-a', '2026-01-01T00:00:00.000Z');
      d.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES ('a-1', 's1', '')").run();
      runMigration(d);
      const afterFirst = origins(d);
      const second = runMigration(d);
      assert.deepEqual(origins(d), afterFirst, 'the second run rewrites nothing');
      assert.equal(second.version, 55, 'the marker is re-stamped');
      assert.deepEqual(second.logged, ['[db] Schema migrated to v55 (agent-session origin backfill): 0 row(s) stamped']);
    } finally {
      d.close();
    }
  });

  test('with no identity row nothing changes', () => {
    const d = fixtureDb();
    try {
      d.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES ('a-1', 's1', '')").run();
      const run = runMigration(d);
      assert.deepEqual(origins(d), [{ agent_session_id: 'a-1', origin_instance_id: '' }], 'a blank origin stays blank when there is no identity to stamp');
      assert.equal(run.version, 55);
      assert.deepEqual(run.logged, ['[db] Schema migrated to v55 (agent-session origin backfill): 0 row(s) stamped']);
    } finally {
      d.close();
    }
  });

  test('the earliest identity row wins, and an agent_sessions table without the column is left alone', () => {
    const d = fixtureDb();
    try {
      const insIdentity = d.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)');
      insIdentity.run('inst-later', '2026-06-01T00:00:00.000Z');
      insIdentity.run('inst-earlier', '2025-01-01T00:00:00.000Z');
      d.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES ('a-1', 's1', '')").run();
      runMigration(d);
      assert.deepEqual(origins(d), [{ agent_session_id: 'a-1', origin_instance_id: 'inst-earlier' }], 'ORDER BY created_at LIMIT 1');
    } finally {
      d.close();
    }

    const old = fixtureDb({ withOriginColumn: false });
    try {
      old.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run('inst-a', '2026-01-01T00:00:00.000Z');
      old.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES ('a-1', 's1')").run();
      const run = runMigration(old);
      assert.equal(run.version, 55, 'the marker still advances: the column simply is not there to fill');
      assert.deepEqual(run.logged, ['[db] Schema migrated to v55 (agent-session origin backfill): 0 row(s) stamped']);
    } finally {
      old.close();
    }
  });

  test('an instance_identity on a different handle is read through getIdentityDb', () => {
    const agents = fixtureDb({ withOriginColumn: false });
    const identity = new Database(':memory:');
    try {
      identity.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT)');
      identity.prepare('INSERT INTO instance_identity (instance_id, created_at) VALUES (?, ?)').run('inst-other-handle', '2026-01-01T00:00:00.000Z');
      agents.exec("ALTER TABLE agent_sessions ADD COLUMN origin_instance_id TEXT DEFAULT ''");
      agents.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id) VALUES ('a-1', 's1', '')").run();
      let version = 0;
      migrateToV55({
        getDb: () => agents, getIdentityDb: () => identity,
        setSchemaVersion: (next) => { version = next; }, log: { log() {} },
      });
      assert.equal(version, 55);
      assert.deepEqual(origins(agents), [{ agent_session_id: 'a-1', origin_instance_id: 'inst-other-handle' }]);
    } finally {
      agents.close();
      identity.close();
    }
  });

  test('the v55 migration keeps its TypeError guard', () => {
    assert.throws(() => migrateToV55({}), TypeError);
    assert.throws(() => migrateToV55({ getDb: () => ({}) }), TypeError);
    assert.throws(() => migrateToV55({ setSchemaVersion() {} }), TypeError);
  });
});

// (multi-machine): the origin facts the resume-blocked record and the transcripts route share --
// classification (the pure rule, moved out of server.js), the host that created the session, and whether
// that host is a configured sync peer. Real cloned DB: agent_sessions / ctm_sessions / instance_identity
// are all CORE, and the host comes from the FIRST row by created_at (later rows are forks onto this box).
describe('resume-origin facts (multi-machine)', () => {
  const assert = require('node:assert/strict');
  const { resumeOriginFor, resumeOriginFacts, resumeOriginRecordFields } = require('../lib/resume-origin-facts');
  const { withClonedDb } = require('../tests/helpers/temp-db');
  const dbModule = require('../db');

  function seedSession(id, originInstanceId) {
    dbModule.dbFor('ctm_sessions')
      .prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, origin_instance_id, updated_at) VALUES (?, 'claude', ?, datetime('now'))")
      .run(id, originInstanceId);
    return id;
  }
  function seedAgent(agentSessionId, ctmSessionId, { hostname = '', createdAt = '', originInstanceId = '' } = {}) {
    dbModule.dbFor('agent_sessions').prepare(
      'INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, provider, hostname, created_at, origin_instance_id, updated_at) VALUES (?, ?, \'claude\', ?, ?, ?, datetime(\'now\'))'
    ).run(agentSessionId, ctmSessionId, hostname, createdAt, originInstanceId);
  }

  test('resumeOriginFor is pure: current id or a lineage member is this_instance, anything else is other_instance', () => {
    assert.equal(resumeOriginFor({ origin_instance_id: 'x' }, 'x'), 'this_instance');
    assert.equal(resumeOriginFor({ originInstanceId: 'x' }, { instanceId: 'x' }), 'this_instance');
    assert.equal(resumeOriginFor({ origin_instance_id: 'x' }, { instanceId: 'y', lineage: new Set(['x']) }), 'this_instance');
    assert.equal(resumeOriginFor({ origin_instance_id: 'x' }, { instanceId: 'y', lineage: new Set() }), 'other_instance');
    assert.equal(resumeOriginFor({}, 'y'), 'unknown');
    assert.equal(resumeOriginFor({ origin_instance_id: 'x' }, null), 'unknown');
  });

  test('origin, origin host (first row by created_at) and peer membership come from the database', async () => {
    await withClonedDb(async () => {
      const id = seedSession('mm-origin-session', 'inst-remote');
      seedAgent('a-late', id, { hostname: 'later-fork-host', createdAt: '2026-05-02T00:00:00.000Z' });
      seedAgent('a-birth', id, { hostname: 'example-host', createdAt: '2026-05-01T00:00:00.000Z' });
      const peers = [{ instanceId: 'inst-remote', url: 'http://example-host:3456' }];

      const remote = resumeOriginFacts(null, id, { instanceIdentity: { instanceId: 'inst-here', lineage: new Set() }, syncPeers: peers });
      // hub: the raw minted origin id rides along — the registry key "open on <machine>" uses.
      assert.deepEqual(remote, { origin: 'other_instance', originHostname: 'example-host', originInstanceId: 'inst-remote', originIsPeer: true });

      const here = resumeOriginFacts(null, id, { instanceIdentity: { instanceId: 'inst-remote', lineage: new Set() }, syncPeers: peers });
      assert.deepEqual(here, { origin: 'this_instance', originHostname: 'example-host', originInstanceId: 'inst-remote', originIsPeer: true }, 'origin id itself is never reclassified by peers');

      const noPeers = resumeOriginFacts(null, id, { instanceIdentity: { instanceId: 'inst-here', lineage: new Set() }, syncPeers: [] });
      assert.equal(noPeers.originIsPeer, false, 'an unconfigured peer is not a peer');

      const missing = resumeOriginFacts(null, 'no-such-session', { instanceIdentity: { instanceId: 'inst-here', lineage: new Set() }, syncPeers: peers });
      assert.deepEqual(missing, { origin: 'unknown', originHostname: '', originInstanceId: '', originIsPeer: false }, 'an unknown session never invents a host');
    }, { dbModule });
  });

  test('a session with no agent_sessions row reports an empty host, never a wrong one', async () => {
    await withClonedDb(async () => {
      const id = seedSession('mm-no-agents', 'inst-here');
      const facts = resumeOriginFacts(null, id, { instanceIdentity: { instanceId: 'inst-here', lineage: new Set() }, syncPeers: [] });
      assert.deepEqual(facts, { origin: 'this_instance', originHostname: '', originInstanceId: 'inst-here', originIsPeer: false });
    }, { dbModule });
  });

  test('record fields take info when it already knows a fact and fill the rest from the DB', async () => {
    await withClonedDb(async () => {
      const id = seedSession('mm-record-session', 'inst-remote');
      seedAgent('a-birth', id, { hostname: 'example-host', createdAt: '2026-05-01T00:00:00.000Z' });
      // info wins (a preflight result is never re-queried)...
      // the three sync facts ride on the record too (no replica row / inbox part here -> all false).
      const noSync = { replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false };
      assert.deepEqual(resumeOriginRecordFields(id, { origin: 'this_instance', originHostname: 'given-host', originIsPeer: true }), {
        origin: 'this_instance', originHostname: 'given-host', originInstanceId: 'inst-remote', originIsPeer: true, ...noSync, transcriptState: 'unknown',
      });
      // ...and the DB answers what info left blank, including the derived state word.
      assert.deepEqual(resumeOriginRecordFields(id, { localHistory: 'removed', code: 'missing_claude_transcript' }), {
        origin: 'other_instance', originHostname: 'example-host', originInstanceId: 'inst-remote', originIsPeer: false, ...noSync, transcriptState: 'on_other_machine',
      });
      // No database at all (a pre-boot / harness call) degrades to "unknown", never a throw.
      assert.deepEqual(resumeOriginRecordFields('', {}), { origin: 'unknown', originHostname: '', originInstanceId: '', originIsPeer: false, ...noSync, transcriptState: 'unknown' });
    }, { dbModule });
  });
});
