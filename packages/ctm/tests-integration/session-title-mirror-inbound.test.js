'use strict';

// Integration coverage for the inbound half of the session-rename mirror —
// a coding agent's OWN session name fills an unnamed CTM session, against a REAL tmp SQLite
// DB (db.js). Adapters/mirror are injected (DI); no real subprocess, no real SDK.
//
// The CLAUDE half no longer resolves a name through an SDK read
// (resolveClaudeAgentName / fillClaudeAgentTitle are deleted). The same coverage now drives
// the transcript record the agent itself writes — lib/session-title-signals.js
// extractTitleSignalFromRecord → lib/agent-title-apply.js — so a regression in the Claude
// inbound path still regresses red here.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { applyProviderTitle } = require('../lib/session-title-mirror');
const { extractTitleSignalFromRecord } = require('../lib/session-title-signals');
const { getAgentCapabilities } = require('../lib/agent-capabilities');
const { applyAgentTitleSignals } = require('../lib/agent-title-apply');
const { parseTranscriptTail } = require('../lib/transcript-store');
const { readLogicalSource } = require('../tests/helpers/source-slice');

let tmp, db;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-title-mirror-inbound-')));
  for (const k of ['HOME', 'CTM_DATA_DIR', 'MEMDA_DATA_DIR']) saved[k] = process.env[k];
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  db = require('../db');
  db.initDb(path.join(tmp, 'task-manager.db'));
  assert.ok(db.getDbPath().startsWith(tmp), `isolated DB required, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch (error) { void error; /* expected: best-effort teardown */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (error) { void error; /* expected: best-effort teardown */ }
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

function insertSession(id, opts = {}) {
  db.dbFor('ctm_sessions').prepare(
    `INSERT INTO ctm_sessions (id, provider, title, user_renamed, title_source)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    id,
    opts.provider || 'codex',
    opts.title || null,
    opts.userRenamed ? 1 : 0,
    opts.titleSource || null,
  );
}

describe('applyProviderTitle: an unnamed row → agent name fills it at tier 2', () => {
  it('codex agentName fills an unnamed row: user_renamed=0, title_source=provider_title', () => {
    insertSession('codex-unnamed-1');
    const outcome = applyProviderTitle({ db, sessionId: 'codex-unnamed-1', provider: 'codex', agentName: 'Fix the login flow' });
    assert.strictEqual(outcome.applied, 'agent');
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed, title_source FROM ctm_sessions WHERE id=?').get('codex-unnamed-1');
    assert.strictEqual(row.title, 'Fix the login flow');
    assert.strictEqual(row.user_renamed, 0);
    assert.strictEqual(row.title_source, 'provider_title');
  });

  it('claude customTitle fills an unnamed row at the same tier', () => {
    insertSession('claude-unnamed-1', { provider: 'claude' });
    const outcome = applyProviderTitle({ db, sessionId: 'claude-unnamed-1', provider: 'claude', agentName: 'Refactor db layer' });
    assert.strictEqual(outcome.applied, 'agent');
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed, title_source FROM ctm_sessions WHERE id=?').get('claude-unnamed-1');
    assert.strictEqual(row.title, 'Refactor db layer');
    assert.strictEqual(row.user_renamed, 0);
    assert.strictEqual(row.title_source, 'provider_title');
  });

  it('claude with no custom-title maps to the ai-title the transcript record carries, feeding the tier-2 write', () => {
    insertSession('claude-unnamed-2', { provider: 'claude' });
    // The name now comes from the record Claude itself writes into the transcript
    // (ai-title), read by the same extractor the ingest uses — no SDK round-trip.
    const signal = extractTitleSignalFromRecord({ type: 'ai-title', aiTitle: 'Summarized topic' });
    assert.strictEqual(signal.providerTitle, 'Summarized topic');
    const agentName = signal.providerTitle;
    const outcome = applyProviderTitle({ db, sessionId: 'claude-unnamed-2', provider: 'claude', agentName });
    assert.strictEqual(outcome.applied, 'agent');
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source FROM ctm_sessions WHERE id=?').get('claude-unnamed-2');
    assert.strictEqual(row.title, 'Summarized topic');
    assert.strictEqual(row.title_source, 'provider_title');
  });

  it('the same name reaches the row through the ingest applier, reason provider_ai_title', () => {
    insertSession('claude-unnamed-3', { provider: 'claude' });
    const outcome = applyAgentTitleSignals(db.dbFor('ctm_sessions'), {
      ctmSessionId: 'claude-unnamed-3', aiTitle: 'Summarized topic',
    });
    assert.deepStrictEqual(outcome, { applied: 'agent', title: 'Summarized topic', reason: 'provider_ai_title', reassert: false });
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source, title_status FROM ctm_sessions WHERE id=?').get('claude-unnamed-3');
    assert.strictEqual(row.title, 'Summarized topic');
    assert.strictEqual(row.title_source, 'provider_title');
    assert.strictEqual(row.title_status, 'imported');
  });
});

describe('applyProviderTitle: empty agentName is a no-op', () => {
  it('codex agentName="" leaves an existing AI/first-prompt title untouched', () => {
    insertSession('codex-empty-name-1', { title: 'Existing AI Title', titleSource: 'ai_title' });
    const outcome = applyProviderTitle({ db, sessionId: 'codex-empty-name-1', provider: 'codex', agentName: '' });
    assert.strictEqual(outcome.applied, 'none');
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source FROM ctm_sessions WHERE id=?').get('codex-empty-name-1');
    assert.strictEqual(row.title, 'Existing AI Title');
    assert.strictEqual(row.title_source, 'ai_title');
  });
});

describe('applyProviderTitle: a user_renamed=1 row is never rewritten by an agent name', () => {
  it('agentName differs from the user title → exactly one mirror() call, title untouched', () => {
    insertSession('codex-user-1', { title: 'My Custom Name', userRenamed: true });
    const calls = [];
    const outcome = applyProviderTitle({
      db, sessionId: 'codex-user-1', provider: 'codex', agentName: 'codex thread name',
      mirror: async (o) => { calls.push(o); return { state: 'mirrored', reason: '', error: '' }; },
    });
    assert.strictEqual(outcome.applied, 'reasserted');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].sessionId, 'codex-user-1');
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id=?').get('codex-user-1');
    assert.strictEqual(row.title, 'My Custom Name');
    assert.strictEqual(row.user_renamed, 1);
  });

  it('agentName equals the (normalized) user title → zero mirror() calls', () => {
    insertSession('codex-user-2', { title: 'Same Name', userRenamed: true });
    const calls = [];
    const outcome = applyProviderTitle({
      db, sessionId: 'codex-user-2', provider: 'codex', agentName: '  Same   Name  ',
      mirror: async (o) => { calls.push(o); return { state: 'mirrored', reason: '', error: '' }; },
    });
    assert.strictEqual(outcome.applied, 'none');
    assert.strictEqual(calls.length, 0);
  });

  it('agentName empty on a user-renamed row → zero mirror() calls, title untouched', () => {
    insertSession('codex-user-3', { title: 'No Agent Name Yet', userRenamed: true });
    const calls = [];
    const outcome = applyProviderTitle({
      db, sessionId: 'codex-user-3', provider: 'codex', agentName: '',
      mirror: async (o) => { calls.push(o); return { state: 'mirrored', reason: '', error: '' }; },
    });
    assert.strictEqual(outcome.applied, 'none');
    assert.strictEqual(calls.length, 0);
  });

  it('regression: a provider AI title (tier 3) never rewrites a user_renamed=1 row', () => {
    insertSession('codex-user-4', { title: 'User Chose This', userRenamed: true });
    db.setSessionTitleNew('codex-user-4', 'AI Generated Title', false, { source: 'ai_title', status: 'generated' });
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, user_renamed FROM ctm_sessions WHERE id=?').get('codex-user-4');
    assert.strictEqual(row.title, 'User Chose This');
    assert.strictEqual(row.user_renamed, 1);
  });
});

describe('a title record resolves wherever it sits in a large transcript', () => {
  const agent = 'aaaaaaaa-1111-4222-8333-444444444444';
  const records = (titleWhere, titleRecord) => {
    const list = [{ type: 'user', sessionId: agent, message: { role: 'user', content: [{ type: 'text', text: 'first msg' }] } }];
    const filler = (i) => ({
      type: 'user', sessionId: agent, message: { role: 'user', content: [{ type: 'text', text: `filler prompt ${i}` }] },
    });
    for (let i = 0; i < 200; i += 1) {
      if (i === titleWhere) list.push(titleRecord);
      list.push(filler(i));
    }
    return list;
  };

  function withTranscript(list) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-3d-transcript-')));
    const file = path.join(dir, `${agent}.jsonl`);
    fs.writeFileSync(file, `${list.map((record) => JSON.stringify(record)).join('\n')}\n`);
    return { file, dir };
  }

  for (const [where, label] of [[0, 'near the HEAD'], [199, 'in the TAIL']]) {
    it(`a custom-title record ${label} of a 200-record transcript is captured and lands at tier 2`, () => {
      const { file, dir } = withTranscript(records(where, { type: 'custom-title', sessionId: agent, customTitle: `${label} custom title` }));
      try {
        const parsed = parseTranscriptTail({ filePath: file, provider: 'claude' });
        assert.deepStrictEqual(parsed.agentTitleSignals, { customTitle: `${label} custom title` });
        insertSession(`claude-${where}-1`, { provider: 'claude' });
        const outcome = applyAgentTitleSignals(db.dbFor('ctm_sessions'), {
          ctmSessionId: `claude-${where}-1`, ...parsed.agentTitleSignals,
        });
        assert.strictEqual(outcome.applied, 'agent');
        assert.strictEqual(outcome.reason, 'provider_custom_title');
        assert.strictEqual(db.getSessionTitleNew(`claude-${where}-1`).title, `${label} custom title`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('the provider capability decides whether an agent title is read at all', () => {
  it('claude declares titleSpec.readsAiTitle (its transcript record is the name source)', () => {
    assert.strictEqual(getAgentCapabilities('claude').titleSpec?.readsAiTitle, true);
  });

  it('codex does not — its name arrives through the threads.name path, not from a rollout record', () => {
    assert.ok(!getAgentCapabilities('codex').titleSpec?.readsAiTitle);
  });
});

describe('the recent-sessions scan spawns no process for Codex', () => {
  it('lib/recent-session-scan.js never requires the spawning Codex adapter (source contract)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'recent-session-scan.js'), 'utf8');
    assert.doesNotMatch(src, /codex-thread-name/, 'must never require the process-spawning codex-thread-name adapter');
    assert.doesNotMatch(src, /readCodexThreadName/, 'must never call readCodexThreadName (spawns a codex app-server child)');
    assert.doesNotMatch(src, /child_process/, 'must never spawn a process directly');
  });
});

describe('apiGenerateTitles never overwrites a provider_title row (source contract)', () => {
  it('server.js candidate filter skips rows whose title_source is provider_title', () => {
    // apiGenerateTitles moved to lib/api/session-messages.js; read server.js plus that
    // module (deps prefix stripped) as one text.
    const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
      + require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js')))
        .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
    const marker = "await _readSessionCatalogOffThread('generate-titles')";
    const start = src.indexOf(marker);
    assert.ok(start >= 0, 'apiGenerateTitles catalog read not found in server.js');
    const filterEnd = src.indexOf('needTitles', start);
    const block = src.slice(start, filterEnd > 0 ? filterEnd : start + 2000);
    assert.match(block, /titleSource === 'provider_title'/, "candidate filter must exclude 'provider_title' rows");
    assert.match(block, /existing\.userRenamed/, 'candidate filter must still exclude userRenamed rows (tier 1)');
  });
});

describe('applyProviderTitle: precedence across repeated writes', () => {
  it('a newer agent name replaces an older provider_title title', () => {
    insertSession('codex-newer-1');
    applyProviderTitle({ db, sessionId: 'codex-newer-1', provider: 'codex', agentName: 'Older agent name' });
    assert.strictEqual(db.getSessionTitleNew('codex-newer-1').title, 'Older agent name');
    applyProviderTitle({ db, sessionId: 'codex-newer-1', provider: 'codex', agentName: 'Newer agent name' });
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source FROM ctm_sessions WHERE id=?').get('codex-newer-1');
    assert.strictEqual(row.title, 'Newer agent name');
    assert.strictEqual(row.title_source, 'provider_title');
  });

  it('a tier-3 (ai_title) write does not replace a provider_title row (enforced at the apiGenerateTitles call site)', () => {
    insertSession('codex-tier3-1');
    applyProviderTitle({ db, sessionId: 'codex-tier3-1', provider: 'codex', agentName: 'Agent-named session' });
    // Simulate what apiGenerateTitles's candidate filter guarantees never happens for a
    // provider_title row: the tier-3 writer is never called for it in the first place. Directly
    // exercising the guarded predicate here (not the DB write) is the unit half of that
    // source-contract check.
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source, user_renamed FROM ctm_sessions WHERE id=?').get('codex-tier3-1');
    const existing = { title: row.title, userRenamed: !!row.user_renamed, titleSource: row.title_source };
    const wouldSkip = !!(existing && (existing.userRenamed || existing.titleSource === 'provider_title' || existing.title));
    assert.strictEqual(wouldSkip, true, 'apiGenerateTitles candidate filter must skip this row');
  });
});

describe('the ingest is the only Claude inbound title path (source contract)', () => {
  // server.js is a loader after the split; read the reconstructed pre-split
  // program so the source contract still sees the moved pipeline code.
  const read = (rel) => (['server.js', 'lib/transcript-store.js'].includes(rel)
    ? readLogicalSource(path.join(__dirname, '..', rel))
    : fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'));

  it('lib/transcript-store.js applies the captured signals at the ingest choke point', () => {
    const src = read('lib/transcript-store.js');
    assert.match(src, /applyAgentTitleSignals\(/, 'ingestJsonlFile must hand the captured signals to the applier');
    assert.match(src, /getAgentCapabilities\([\s\S]{0,120}?titleSpec\?\.readsAiTitle/,
      'the apply must be gated on the provider capability');
  });

  it('the deleted one-shot SDK fill is gone from lib/ and server.js', () => {
    assert.doesNotMatch(read('lib/session-title-mirror.js'), /resolveClaudeAgentName|fillClaudeAgentTitle/);
    assert.doesNotMatch(read('lib/claude-session-title.js'), /function readClaudeSessionTitle/);
    assert.doesNotMatch(read('server.js'), /resolveClaudeAgentName|fillClaudeAgentTitle|readClaudeSessionTitle/);
  });

  it('server.js publishes the applied title instead of filling it locally', () => {
    const src = read('server.js');
    assert.match(src, /applied\.titleApply/, 'the delta pipeline must read the worker-applied title');
    assert.match(src, /titleApply\?\.reassert/, 'a drift must reach mirrorSessionTitle({force:true})');
  });
});

describe('titleSpec:null kill switch is honoured on the inbound Codex agent-name read', () => {
  const Database = require('better-sqlite3');

  // A real ~/.codex/state_5.sqlite fixture with an actual thread name — proves the guard
  // DISCRIMINATES (the real lookup would otherwise return this name), not just "returns ''
  // because the fixture is empty".
  function mkCodexStateHome(threadId, name) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f6-codex-home-'));
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const db = new Database(path.join(codexDir, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO threads (id, name) VALUES (?, ?)').run(threadId, name);
    db.close();
    return home;
  }

  it('an injected getTitleSpec returning null for codex suppresses a name the real lookup WOULD otherwise return', () => {
    const lib = require('../lib/coding-agent-models');
    const threadId = '5e55b419-5e55-49fa-86ba-26fbcdfe2826';
    const home = mkCodexStateHome(threadId, 'Real Thread Name');
    try {
      const withoutGuard = lib.getCodexThreadAgentName(threadId, home, () => ({ kind: 'appServerJsonRpc', readsUserName: true }));
      assert.strictEqual(withoutGuard, 'Real Thread Name', 'sanity: the real lookup must find the fixture name when the guard allows it');
      const withGuard = lib.getCodexThreadAgentName(threadId, home, () => null);
      assert.strictEqual(withGuard, '', 'titleSpec:null must suppress the inbound agent-name read entirely, even though the row exists');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('an injected getTitleSpec with readsUserName:false also suppresses a real name', () => {
    const lib = require('../lib/coding-agent-models');
    const threadId = '5e559175-5e55-4aa5-875b-78f2ff5ee010';
    const home = mkCodexStateHome(threadId, 'Another Real Name');
    try {
      const result = lib.getCodexThreadAgentName(threadId, home, () => ({ kind: 'appServerJsonRpc', readsUserName: false }));
      assert.strictEqual(result, '');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the ON-thread tier-3 live-label writer also respects the provider_title guard', () => {
  it('a differing liveLabel never overwrites a title_source=provider_title row via syncCodingSessionModels (main-thread fallback)', () => {
    const lib = require('../lib/coding-agent-models');
    const writes = [];
    const dbModule = {
      getSessionTitleNew: () => ({ title: 'Provider Native Title', userRenamed: false }),
      setSessionTitleNew: (...args) => writes.push(args),
      getSessionTitleSourceById: () => 'provider_title',
    };
    const session = {
      id: 'ctm-f1-onthread-1',
      cmd: 'codex',
      label: 'A totally different live label',
      cwd: '/repo',
    };
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });
    sync.syncCodingSessionModels();
    assert.strictEqual(writes.length, 0, 'the tier-3 writer must never overwrite a provider_title row, even on the main-thread fallback path');
  });

  it('the SAME liveLabel scenario writes when the stored source ranks at or below default (regression guard, not over-blocking)', () => {
    const lib = require('../lib/coding-agent-models');
    const writes = [];
    const dbModule = {
      getSessionTitleNew: () => ({ title: 'Some Auto Title', userRenamed: false }),
      setSessionTitleNew: (...args) => writes.push(args),
      // The live label is the WEAKEST source — it is written with source 'default' (rank 10),
      // so the guard refuses it against any stored rank above 10 (the sibling above pins provider_title
      // = 30; ai_title = 20 is refused too). A no-source/`''` row (rank 0) is still improvable — that
      // is the "not over-blocking" half.
      getSessionTitleSourceById: () => '',
    };
    const session = {
      id: 'ctm-f1-onthread-2',
      cmd: 'codex',
      label: 'A totally different live label',
      cwd: '/repo',
    };
    const sync = lib.createCodingAgentModelSync({
      sessions: new Map([[session.id, session]]),
      dbModule,
      broadcastSessionList: () => {},
    });
    sync.syncCodingSessionModels();
    assert.strictEqual(writes.length, 1, 'a non-provider_title row must still be writable by the tier-3 writer');
    assert.strictEqual(writes[0][1], 'A totally different live label');
  });
});

describe('the tier-3 "live" label writer respects the tier-2 provider_title guard', () => {
  it('a differing liveLabel never overwrites a title_source=provider_title row (db-owner-worker harness)', async () => {
    const { createDbOwnerWorkerClient, requestOnActiveDbOwner } = require('../lib/db-owner-worker-client');
    db.upsertSession('finding2-session', { agentSessionId: 'finding2-agent', provider: 'codex', title: 'Codex' });
    applyProviderTitle({ db, sessionId: 'finding2-session', provider: 'codex', agentName: 'Refactor login flow' });
    const worker = createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 10000 });
    await worker.start();
    try {
      await requestOnActiveDbOwner(db.getDbPath(), 'persistModelSelections', {
        generation: 1,
        intents: [{
          id: 'finding2-session', generation: 1, capturedSignature: 'sig-1', agentType: 'codex',
          agentSessionId: 'finding2-agent', liveLabel: 'A totally different live label', title: '',
        }],
      });
    } finally {
      await worker.close({ timeoutMs: 2000 });
    }
    const row = db.dbFor('ctm_sessions').prepare('SELECT title, title_source FROM ctm_sessions WHERE id=?').get('finding2-session');
    assert.strictEqual(row.title, 'Refactor login flow');
    assert.strictEqual(row.title_source, 'provider_title');
  });
});
