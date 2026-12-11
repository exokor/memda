'use strict';

// `memda_search_sessions` returns session artifacts beside its message hits.
//
// EVERY fixture below is SYNTHETIC — example.com / Examplecorp hosts and made-up ids
// (EXAMPLEDOCID0001, example-session-0001). No real person, document, place or business scenario
// appears.
//
// The artifact ledger's DDL is a COPY of `SESSION_ARTIFACTS_DDL`
// (packages/ctm/lib/migrations/v107-session-artifacts.js). It is copied rather than required
// because a workspace require of that path resolves through `node_modules/@memda/ctm`, which points
// at the repository checkout, not this worktree — an uncommitted sibling file is not on that path
// yet. The copy keeps the three sync triggers, so seeding the content table builds the FTS index the
// reader matches against. Nothing here opens a real database: each case builds its own file under
// os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { searchCtmSessions, snippetAround } = require('../memory/ctm-session-context');
const sessionPool = require('../memory/session-pool');
const sessionTitleSearch = require('../memory/session-title-search');
const ctmContextClient = require('../memory/ctm-context-client');
const hubBridgeClient = require('../memory/hub-bridge-client');
const mcpServer = require('../mcp-server');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('@memda/ctm/lib/conversation-store-v2');

const SESSION = 'example-session-0001';
const CALLER = 'example-caller-session-0001';

const ARTIFACT_LEDGER_DDL = `
  CREATE TABLE IF NOT EXISTS session_artifacts (
    session_id TEXT NOT NULL, artifact_key TEXT NOT NULL, kind TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL CHECK (action IN ('created','edited','referenced')),
    labels_json TEXT NOT NULL DEFAULT '[]', context TEXT NOT NULL DEFAULT '',
    first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
    touch_count INTEGER NOT NULL DEFAULT 1, last_turn_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (session_id, artifact_key));
  CREATE INDEX IF NOT EXISTS idx_session_artifacts_recent
    ON session_artifacts(session_id, last_seen_ms);
  CREATE VIRTUAL TABLE IF NOT EXISTS session_artifacts_fts USING fts5(
    artifact_key, url, labels, context, content='session_artifacts', tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS session_artifacts_ai AFTER INSERT ON session_artifacts BEGIN
    INSERT INTO session_artifacts_fts(rowid, artifact_key, url, labels, context)
    VALUES (new.rowid, new.artifact_key, new.url,
      trim(replace(replace(replace(new.labels_json, '","', ' '), '["', ''), '"]', '')), new.context);
  END;
  CREATE TRIGGER IF NOT EXISTS session_artifacts_ad AFTER DELETE ON session_artifacts BEGIN
    INSERT INTO session_artifacts_fts(session_artifacts_fts, rowid, artifact_key, url, labels, context)
    VALUES ('delete', old.rowid, old.artifact_key, old.url,
      trim(replace(replace(replace(old.labels_json, '","', ' '), '["', ''), '"]', '')), old.context);
  END;
  CREATE TRIGGER IF NOT EXISTS session_artifacts_au AFTER UPDATE ON session_artifacts BEGIN
    INSERT INTO session_artifacts_fts(session_artifacts_fts, rowid, artifact_key, url, labels, context)
    VALUES ('delete', old.rowid, old.artifact_key, old.url,
      trim(replace(replace(replace(old.labels_json, '","', ' '), '["', ''), '"]', '')), old.context);
    INSERT INTO session_artifacts_fts(rowid, artifact_key, url, labels, context)
    VALUES (new.rowid, new.artifact_key, new.url,
      trim(replace(replace(replace(new.labels_json, '","', ' '), '["', ''), '"]', '')), new.context);
  END;
`;

// --- fixture ------------------------------------------------------------------------------------

function makeDb({ withLedger = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-search-artifacts-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '', title TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '', first_message TEXT DEFAULT '', modified_at TEXT DEFAULT '',
      created_at TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT ''
    );
  `);
  ensureConversationStoreV2(db);
  if (withLedger) db.exec(ARTIFACT_LEDGER_DDL);
  return { db, dir };
}

function seedConversation(db, { sessionId = SESSION, title = '', messages }) {
  db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, title) VALUES (?, ?)').run(sessionId, title);
  commitConversationBatchV2(db, {
    items: messages.map((message, index) => {
      const m = typeof message === 'string' ? { text: message } : message;
      return {
        stableKey: m.stableKey || `seed-${sessionId}-${index}`,
        sessionId,
        turnId: m.turnId || `turn-${index}`,
        kind: m.kind || 'assistant_final',
        text: m.text,
        provenance: m.provenance,
        provider: 'claude',
        model: 'opus',
        createdAtMs: m.createdAtMs || (1_700_000_000_000 + index),
        positionKey: m.positionKey || String(index).padStart(8, '0'),
      };
    }),
    cursor: {
      sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: `seed-${sessionId}`,
      byteOffset: messages.length, sourceSize: messages.length, parserVersion: 1,
    },
  });
}

function seedArtifact(db, {
  sessionId = SESSION, key, kind = 'gdoc', url = '', action = 'created', labels = [], context = '',
  lastSeenMs = 1_700_000_000_000,
} = {}) {
  db.prepare(`
    INSERT INTO session_artifacts
      (session_id, artifact_key, kind, url, action, labels_json, context, first_seen_ms, last_seen_ms, touch_count, last_turn_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'turn-1')
  `).run(sessionId, key, kind, url, action, JSON.stringify(labels), context, lastSeenMs, lastSeenMs);
}

function withDb(fixture, body) {
  try {
    return body(fixture);
  } finally {
    fixture.db.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
}

// --- the artifact leg finds a document by one shared word ---------------------------------

test('a query sharing one word with an artifact returns it in `artifacts`', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { title: 'Inventory audit document', messages: ['ordinary prose about nothing in particular'] });
    seedArtifact(db, {
      key: 'gdoc:EXAMPLEDOCID0001',
      url: 'https://docs.example.com/document/d/EXAMPLEDOCID0001',
      labels: ['Inventory audit spreadsheet tab'],
      context: 'please open the new tab | opened the new tab on Tuesday',
    });

    const result = searchCtmSessions({ query: 'inventory audit new tab', limit: 10, db });
    assert.equal(result.ok, true);
    assert.equal(Array.isArray(result.artifacts), true);
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.artifacts[0].session_id, SESSION);
    assert.equal(result.artifacts[0].key, 'gdoc:EXAMPLEDOCID0001');
    assert.equal(result.artifacts[0].action, 'created');
    assert.equal(result.artifacts[0].title, 'Inventory audit document');
    assert.deepEqual(result.artifacts[0].labels, ['Inventory audit spreadsheet tab']);
    assert.match(result.artifacts[0].context_snippet, /tab/);
  });
});

// --- the caller's own session's artifacts, whatever the query ------------------------------

test('`caller_session_id` returns `own_session_artifacts` even when the query matches none', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { sessionId: CALLER, title: 'Caller session title', messages: ['unrelated prose'] });
    seedArtifact(db, { sessionId: CALLER, key: 'issue:EX-42', kind: 'issue', action: 'edited', lastSeenMs: 1_700_000_000_500 });
    seedArtifact(db, { sessionId: CALLER, key: 'file:/tmp/example-notes.md', kind: 'file', action: 'referenced', lastSeenMs: 1_700_000_000_100 });

    const result = searchCtmSessions({ query: 'zzz query that matches nothing at all', caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.deepEqual(result.artifacts, []);
    assert.equal(result.own_session_artifacts.length, 2);
    // created/edited first, then last_seen_ms desc — the ledger store's own ordering.
    assert.deepEqual(result.own_session_artifacts.map((row) => row.key), ['issue:EX-42', 'file:/tmp/example-notes.md']);
    assert.equal(result.own_session_artifacts[0].title, 'Caller session title');

    // No caller id: the key is absent, so the shape stays additive for every other caller.
    const bare = searchCtmSessions({ query: 'zzz query that matches nothing at all', db });
    assert.equal(Object.prototype.hasOwnProperty.call(bare, 'own_session_artifacts'), false);
  });
});

// --- the snippet is centred on the matched term --------------------------------------------

test('a match at char 2,000 of a long item appears in its snippet', () => {
  const long = `${'lorem ipsum '.repeat(200)}NEEDLEWORD ${'dolor sit '.repeat(200)}`;
  assert.ok(long.indexOf('NEEDLEWORD') >= 2000, 'the fixture puts the match past char 2,000');
  const snip = snippetAround(long, 800, ['needleword']);
  assert.ok(snip.includes('NEEDLEWORD'), 'the matched part is inside the window');
  assert.ok(snip.length <= 806, 'the window stays bounded');
  assert.equal(snip.startsWith('...'), true, 'a mid-item window opens with a cut mark');

  // Without terms — or with terms that do not occur — the snippet stays the item's head, as before.
  const headNoTerms = snippetAround(long, 800);
  assert.equal(snippetAround(long, 800, ['term-that-does-not-occur']), headNoTerms);
  assert.ok(headNoTerms.startsWith('lorem ipsum'));
  assert.equal(headNoTerms.endsWith('...'), true);
  assert.equal(headNoTerms.includes('NEEDLEWORD'), false);

  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { title: 'Long note', messages: [long] });
    const result = searchCtmSessions({ query: 'needleword', db });
    assert.equal(result.results.length, 1);
    assert.ok(result.results[0].snippet.includes('NEEDLEWORD'), 'the FTS terms reach the snippet');
  });
});

// --- the MCP text order, and the pool merge keeping artifacts ------------------------------

function callTool(args, context = {}) {
  return mcpServer.handleMcpMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'memda_search_sessions', arguments: args },
  }, context);
}

function jsonTextOf(response) {
  assert.equal(response.response.result.isError, undefined, 'a search is not an error result');
  const items = response.response.result.content || [];
  const json = items.filter((item) => item.type === 'text').map((item) => item.text).find((text) => text.startsWith('{'));
  assert.ok(json, 'the tool result carries a JSON text block');
  return json;
}

async function withSearchStub(local, body) {
  const original = ctmContextClient.searchSessions;
  ctmContextClient.searchSessions = async () => local;
  try {
    return await body();
  } finally {
    ctmContextClient.searchSessions = original;
  }
}

test('the MCP text opens with `artifacts` before `results`', async () => {
  const local = {
    ok: true,
    source: 'ctm-api',
    results: [{ session_id: SESSION, role: 'assistant', snippet: 'a hit' }],
    machines: [],
    artifacts: [{
      session_id: SESSION, title: 'Inventory audit document', key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc',
      url: 'https://docs.example.com/document/d/EXAMPLEDOCID0001', action: 'created', labels: [], last_seen_ms: 1, context_snippet: '',
    }],
    own_session_artifacts: [{
      session_id: CALLER, title: 'Caller session title', key: 'issue:EX-42', kind: 'issue',
      url: 'https://tracker.example.com/EX-42', action: 'edited', labels: [], last_seen_ms: 2, context_snippet: '',
    }],
  };
  const text = await withSearchStub(local, async () => jsonTextOf(await callTool({ query: 'inventory', limit: 5, include_memory: false })));
  assert.ok(text.includes('"artifacts"'), 'the artifact section is present');
  assert.ok(text.indexOf('"artifacts"') < text.indexOf('"results"'), 'artifacts precede results');
  assert.ok(text.indexOf('"own_session_artifacts"') < text.indexOf('"results"'), 'the caller section precedes results too');
  const parsed = JSON.parse(text);
  assert.equal(parsed.artifacts.length, 1);
  assert.equal(parsed.artifacts[0].key, 'gdoc:EXAMPLEDOCID0001');
  assert.deepEqual(parsed.own_session_artifacts.map((row) => row.key), ['issue:EX-42']);
});

/** Stub the CTM client, the box probe and the hub bridge (the session-pool.test.js shape). */
async function withPoolStub({ local, status, bridge }, body) {
  const originals = {
    search: ctmContextClient.searchSessions,
    status: hubBridgeClient.fetchStatus,
    bridge: hubBridgeClient.callHubBridge,
  };
  ctmContextClient.searchSessions = async () => local;
  hubBridgeClient.fetchStatus = async () => status;
  hubBridgeClient.callHubBridge = async () => bridge;
  try {
    return await body();
  } finally {
    ctmContextClient.searchSessions = originals.search;
    hubBridgeClient.fetchStatus = originals.status;
    hubBridgeClient.callHubBridge = originals.bridge;
  }
}

test('the pool merge keeps artifacts, de-duped by key with the best rank', async () => {
  const local = {
    ok: true,
    source: 'ctm-api',
    results: [],
    artifacts: [
      { key: 'gdoc:EXAMPLEDOCID0001', action: 'created', rank: 2 },
      { key: 'gdoc:EXAMPLEDOCID0002', action: 'referenced', rank: 5 },
    ],
  };
  const hubResult = {
    ok: true,
    results: [],
    machines: [{ machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 0 }],
    artifacts: [{ key: 'gdoc:EXAMPLEDOCID0001', action: 'created', rank: 1 }],
  };
  const status = {
    role: 'box',
    self: { instanceId: 'box-self', displayName: 'Box Self' },
    session: { hubInstanceId: 'hub-1', hubDisplayName: 'Hub B' },
  };
  const result = await withPoolStub({ local, status, bridge: { ok: true, result: hubResult } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'inventory', limit: 5, args: { session: CALLER } }));

  assert.deepEqual(result.artifacts.map((row) => row.key), ['gdoc:EXAMPLEDOCID0001', 'gdoc:EXAMPLEDOCID0002']);
  assert.equal(result.artifacts[0].rank, 1, 'the better (smaller) rank wins the duplicate');
});

// --- end-to-end: the tool handler puts the caller id on the CTM request ---------------------------

// The whole chain in one test: `memda_search_sessions` -> `searchSessionsAcrossPool` -> `safeSearchLocal`
// -> the CTM client -> the HTTP query string. Only `global.fetch` (the transport) is stubbed, so what is
// asserted is the request the client actually built. The tool context carries the parent session, which
// is how the stdio proxy hands the caller its own identity (`callerLandingSessionId`).
test('E2E: the handler forwards the caller session id onto the CTM search request', async () => {
  const urls = [];
  const originalFetch = global.fetch;
  const originalStatus = hubBridgeClient.fetchStatus;
  const savedEnv = {
    base: process.env.CTM_API_BASE_URL,
    disabled: process.env.MEMDA_CTM_API_DISABLED,
    offApi: process.env.MEMDA_CTM_API,
    offSearch: process.env.CTM_SESSION_MEMORY_API,
  };
  process.env.CTM_API_BASE_URL = 'http://search-artifacts-e2e.test';
  delete process.env.MEMDA_CTM_API_DISABLED;
  delete process.env.MEMDA_CTM_API;
  delete process.env.CTM_SESSION_MEMORY_API;
  ctmContextClient.resetApiState();
  global.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      statusText: '200',
      async text() { return JSON.stringify({ ok: true, source: 'ctm-api', results: [] }); },
    };
  };
  hubBridgeClient.fetchStatus = async () => ({ role: 'none', session: null });
  try {
    const response = await callTool(
      { query: 'inventory audit new tab', limit: 5, include_memory: false },
      { parentAgentSessionId: CALLER },
    );
    assert.equal(response.response.result.isError, undefined);
    assert.deepEqual(JSON.parse(jsonTextOf(response)).artifacts, [], 'the stubbed CTM answered no artifacts');
    assert.equal(urls.length, 1, 'exactly one CTM search request');
    assert.equal(new URL(urls[0]).searchParams.get('caller_session_id'), CALLER,
      'the caller id is on the CTM request the handler made');
    assert.equal(new URL(urls[0]).searchParams.get('q'), 'inventory audit new tab');
  } finally {
    global.fetch = originalFetch;
    hubBridgeClient.fetchStatus = originalStatus;
    for (const [key, value] of Object.entries({
      CTM_API_BASE_URL: savedEnv.base,
      MEMDA_CTM_API_DISABLED: savedEnv.disabled,
      MEMDA_CTM_API: savedEnv.offApi,
      CTM_SESSION_MEMORY_API: savedEnv.offSearch,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ctmContextClient.resetApiState();
  }
});

// --- a missing ledger is "no rows", never an error -----------------------------------------

test('a missing `session_artifacts` table reads as `artifacts: []` with no error', () => {
  const fixture = makeDb({ withLedger: false });
  withDb(fixture, ({ db }) => {
    seedConversation(db, { title: 'Anything', messages: ['unrelated prose'] });
    const result = searchCtmSessions({ query: 'inventory audit new tab', caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.deepEqual(result.artifacts, []);
    assert.deepEqual(result.own_session_artifacts, []);
  });
});

// --- the flag turns the leg off ------------------------------------------------------------

test('`MEMDA_SEARCH_SESSION_ARTIFACTS=0` leaves the artifact leg off', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { title: 'Inventory audit document', messages: ['unrelated prose'] });
    seedArtifact(db, { key: 'gdoc:EXAMPLEDOCID0001', labels: ['Inventory audit tab'], context: 'the new tab' });
    const prior = process.env.MEMDA_SEARCH_SESSION_ARTIFACTS;
    process.env.MEMDA_SEARCH_SESSION_ARTIFACTS = '0';
    try {
      const result = searchCtmSessions({ query: 'inventory audit new tab', db });
      assert.deepEqual(result.artifacts, [], 'the leg did not run');
    } finally {
      if (prior === undefined) delete process.env.MEMDA_SEARCH_SESSION_ARTIFACTS;
      else process.env.MEMDA_SEARCH_SESSION_ARTIFACTS = prior;
    }
  });
});

// --- the flag gates the caller's OWN leg too ------------------------------------------

// The flag once gated only the query-matching leg, so a caller asking for the ledger off still got its
// own session's artifacts back. The positive control in the same fixture is what makes the negative one
// meaningful (a leg that is simply empty would pass either way).
test('`MEMDA_SEARCH_SESSION_ARTIFACTS=0` disables the caller\'s own leg as well', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { sessionId: CALLER, title: 'Caller session title', messages: ['unrelated prose'] });
    seedArtifact(db, {
      sessionId: CALLER, key: 'issue:EX-42', kind: 'issue', action: 'edited', lastSeenMs: 1_700_000_000_500,
    });
    const on = searchCtmSessions({ query: 'inventory audit new tab', caller_session_id: CALLER, db });
    assert.deepEqual(on.own_session_artifacts.map((row) => row.key), ['issue:EX-42'],
      'with the flag on, the caller\'s own ledger is returned (the positive control)');

    const prior = process.env.MEMDA_SEARCH_SESSION_ARTIFACTS;
    process.env.MEMDA_SEARCH_SESSION_ARTIFACTS = '0';
    try {
      const off = searchCtmSessions({ query: 'inventory audit new tab', caller_session_id: CALLER, db });
      assert.equal(off.ok, true, 'the search itself still answers');
      assert.deepEqual(off.artifacts, [], 'the query leg carries no rows');
      assert.deepEqual(off.own_session_artifacts, [], 'and the caller\'s own leg carries none either');
    } finally {
      if (prior === undefined) delete process.env.MEMDA_SEARCH_SESSION_ARTIFACTS;
      else process.env.MEMDA_SEARCH_SESSION_ARTIFACTS = prior;
    }
  });
});

// --- `by: 'title'` carries the artifact legs the content mode carries ------------------

function titleStub(body, run) {
  const original = sessionTitleSearch.requestFleetSearch;
  sessionTitleSearch.requestFleetSearch = async () => body;
  return Promise.resolve(run()).finally(() => { sessionTitleSearch.requestFleetSearch = original; });
}

test('`by: "title"` answers its title hits AND the artifact legs', async () => {
  const local = {
    ok: true,
    source: 'ctm-api',
    results: [],
    artifacts: [{
      session_id: SESSION, title: 'Inventory audit document', key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc',
      url: 'https://docs.example.com/document/d/EXAMPLEDOCID0001', action: 'created', labels: [], last_seen_ms: 1, context_snippet: '',
    }],
    own_session_artifacts: [{
      session_id: CALLER, title: 'Caller session title', key: 'issue:EX-42', kind: 'issue',
      url: 'https://tracker.example.com/EX-42', action: 'edited', labels: [], last_seen_ms: 2, context_snippet: '',
    }],
  };
  const fleet = {
    ok: true,
    results: [{ id: SESSION, title: 'Inventory audit document', status: 'active' }],
    machines: [{ machine_id: 'box-self', status: 'ok' }],
  };
  const text = await titleStub(fleet, () => withPoolStub(
    { local, status: { role: 'none', session: null }, bridge: { ok: false } },
    async () => jsonTextOf(await callTool(
      { query: 'inventory audit new tab', by: 'title', limit: 5, include_memory: false },
      { parentAgentSessionId: CALLER },
    )),
  ));
  const parsed = JSON.parse(text);
  assert.equal(parsed.by, 'title');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.results.length, 1, 'the title ranking is unchanged');
  assert.equal(parsed.results[0].id, SESSION);
  assert.equal(parsed.artifacts.length, 1, 'the artifact leg ran in title mode too');
  assert.equal(parsed.artifacts[0].key, 'gdoc:EXAMPLEDOCID0001');
  assert.deepEqual(parsed.own_session_artifacts.map((row) => row.key), ['issue:EX-42'],
    'and the caller resolution is the content mode\'s own');
});

test('a failed artifact leg still answers the title hits, and `prefer_db:false` skips it', async () => {
  const fleet = { ok: true, results: [{ id: SESSION, title: 'Inventory audit document' }], machines: [] };
  // The local search throws -- `safeSearchLocal` turns that into its named failure, so the title
  // answer must come back unchanged with an EMPTY artifact section rather than no answer at all.
  const throwing = await titleStub(fleet, () => withPoolStub(
    { local: null, status: { role: 'none', session: null }, bridge: { ok: false } },
    async () => {
      const original = ctmContextClient.searchSessions;
      ctmContextClient.searchSessions = async () => { throw new Error('ctm unreachable'); };
      try {
        return jsonTextOf(await callTool(
          { query: 'inventory audit new tab', by: 'title', limit: 5, include_memory: false },
          { parentAgentSessionId: CALLER },
        ));
      } finally {
        ctmContextClient.searchSessions = original;
      }
    },
  ));
  const failed = JSON.parse(throwing);
  assert.equal(failed.ok, true, 'the title leg answered');
  assert.equal(failed.results.length, 1);
  assert.deepEqual(failed.artifacts, [], 'a failed artifact leg degrades to no artifacts');
  assert.equal(Object.prototype.hasOwnProperty.call(failed, 'own_session_artifacts'), false);

  // `prefer_db: false` keeps its content-mode meaning in title mode: no database read, no artifacts.
  const skipped = JSON.parse(await titleStub(fleet, () => withPoolStub(
    { local: { ok: true, source: 'ctm-api', results: [], artifacts: [{ key: 'gdoc:EXAMPLEDOCID0001' }] },
      status: { role: 'none', session: null }, bridge: { ok: false } },
    async () => jsonTextOf(await callTool(
      { query: 'inventory audit new tab', by: 'title', limit: 5, prefer_db: false, include_memory: false },
      { parentAgentSessionId: CALLER },
    )),
  )));
  assert.equal(skipped.ok, true);
  assert.equal(skipped.results.length, 1, 'the title hits are still answered');
  assert.deepEqual(skipped.artifacts, [], 'the database read was skipped');
});

// --- the caller's OWN session answers first, without its self-echo ---------------------------
//
// Synthetic: the caller session has one OLDER assistant_final reply that carries the document id but
// lacks one query word ("date"), plus a NEWEST user_prompt that contains every query word (the
// just-submitted question, the self-echo). Twelve other sessions each hold a long reply with every
// query word. Restricting to the caller's session drops the self-echo, so the AND ladder misses and the
// OR ladder finds the reply.

const OWN_SESSION_QUERY = 'examplecorp audit new tab today date';
const OWN_SESSION_DOC_ID = 'EXAMPLEDOCID0801';
const OWN_SESSION_REPLY = 'Examplecorp audit: opened the new tab today and recorded it in EXAMPLEDOCID0801';
const OWN_SESSION_PROMPT = 'examplecorp audit new tab today date — please rerun with the same format';

function seedOwnSessionLeg(db) {
  seedConversation(db, {
    sessionId: CALLER,
    title: 'Caller session title',
    messages: [
      { kind: 'assistant_final', text: OWN_SESSION_REPLY, createdAtMs: 1_700_000_000_000 },
      { kind: 'user_prompt', provenance: 'human', text: OWN_SESSION_PROMPT, createdAtMs: 1_700_000_000_500 },
    ],
  });
  for (let n = 0; n < 12; n += 1) {
    seedConversation(db, {
      sessionId: `other-session-${String(n).padStart(4, '0')}`,
      title: `Other session ${n}`,
      messages: [`Synthetic Examplecorp audit of the new tab on today date — record ${n}`],
    });
  }
}

const isSelfEcho = (row) => row.session_id === CALLER && row.role === 'user';

test('`own_session_results[0]` is the caller\'s older reply (doc link in its snippet)', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedOwnSessionLeg(db);
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.ok(Array.isArray(result.own_session_results), 'the own-session leg is present');
    assert.equal(result.own_session_results.length, 1, 'only the caller\'s reply, not the self-echo');
    assert.equal(result.own_session_results[0].session_id, CALLER);
    assert.equal(result.own_session_results[0].role, 'assistant');
    assert.match(result.own_session_results[0].snippet, new RegExp(OWN_SESSION_DOC_ID),
      'the document id is in the snippet the caller sees');
  });
});

test('the caller\'s newest prompt is in neither `own_session_results` nor `results`', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedOwnSessionLeg(db);
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
    assert.equal(result.own_session_results.some(isSelfEcho), false, 'no self-echo in the own leg');
    assert.equal(result.results.some(isSelfEcho), false, 'no self-echo in the pool leg either');
    // The positive control: the other sessions' rows are still there.
    assert.ok(result.results.length > 0, 'the pool leg still answered the other sessions');
  });
});

test('`MEMDA_SEARCH_OWN_SESSION=0` drops the key and restores the self-echo in `results`', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedOwnSessionLeg(db);
    const prior = process.env.MEMDA_SEARCH_OWN_SESSION;
    process.env.MEMDA_SEARCH_OWN_SESSION = '0';
    try {
      const off = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
      assert.equal(Object.prototype.hasOwnProperty.call(off, 'own_session_results'), false,
        'the own-session leg is gone');
      assert.equal(off.results.some(isSelfEcho), true, 'the self-echo row is back in the pool leg');
    } finally {
      if (prior === undefined) delete process.env.MEMDA_SEARCH_OWN_SESSION;
      else process.env.MEMDA_SEARCH_OWN_SESSION = prior;
    }
  });
});

test('no caller id means no `own_session_results` key', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedOwnSessionLeg(db);
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, db });
    assert.equal(result.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'own_session_results'), false);
    // And no caller id means no self-echo exclusion: the prompt is an ordinary pool row again.
    assert.equal(result.results.some(isSelfEcho), true);
  });
});

test('`by: "title"` carries `own_session_results` too', async () => {
  const local = {
    ok: true,
    source: 'ctm-api',
    results: [],
    artifacts: [{
      session_id: SESSION, title: 'Inventory audit document', key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc',
      url: 'https://docs.example.com/document/d/EXAMPLEDOCID0001', action: 'created', labels: [], last_seen_ms: 1, context_snippet: '',
    }],
    own_session_artifacts: [{
      session_id: CALLER, title: 'Caller session title', key: 'issue:EX-42', kind: 'issue',
      url: 'https://tracker.example.com/EX-42', action: 'edited', labels: [], last_seen_ms: 2, context_snippet: '',
    }],
    own_session_results: [{
      session_id: CALLER, role: 'assistant', snippet: `the document is ${OWN_SESSION_DOC_ID}`,
    }],
  };
  const fleet = {
    ok: true,
    results: [{ id: SESSION, title: 'Inventory audit document', status: 'active' }],
    machines: [{ machine_id: 'box-self', status: 'ok' }],
  };
  const text = await titleStub(fleet, () => withPoolStub(
    { local, status: { role: 'none', session: null }, bridge: { ok: false } },
    async () => jsonTextOf(await callTool(
      { query: 'inventory audit new tab', by: 'title', limit: 5, include_memory: false },
      { parentAgentSessionId: CALLER },
    )),
  ));
  const parsed = JSON.parse(text);
  assert.equal(parsed.by, 'title');
  assert.deepEqual(parsed.own_session_results.map((row) => row.session_id), [CALLER],
    'title mode carries the caller\'s own-session hits');
  assert.ok(text.indexOf('"own_session_artifacts"') < text.indexOf('"own_session_results"'),
    'the own-session hits follow the own-session artifacts');
});

test('content mode: `own_session_results` sits after the artifact legs and before `results`', async () => {
  const local = {
    ok: true,
    source: 'ctm-api',
    results: [{ session_id: SESSION, role: 'assistant', snippet: 'a pool hit' }],
    machines: [],
    artifacts: [{ session_id: SESSION, key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', action: 'created' }],
    own_session_artifacts: [{ session_id: CALLER, key: 'issue:EX-42', kind: 'issue', action: 'edited' }],
    own_session_results: [{ session_id: CALLER, role: 'assistant', snippet: `the document is ${OWN_SESSION_DOC_ID}` }],
  };
  const text = await withSearchStub(local, async () => jsonTextOf(await callTool(
    { query: 'inventory', limit: 5, include_memory: false },
  )));
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed.own_session_results.map((row) => row.session_id), [CALLER]);
  assert.ok(text.indexOf('"own_session_artifacts"') < text.indexOf('"own_session_results"'),
    'own-session hits follow the own-session artifacts');
  assert.ok(text.indexOf('"own_session_results"') < text.indexOf('"results"'),
    'and precede the pool hits');
});

// --- unlisted edge shapes (the resolver miss, the prompt-only session, cross-id resolution) ---

test('a caller id that resolves to no conversation adds no key and excludes nothing', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, { title: 'Other', messages: ['Examplecorp audit new tab today date — record 7'] });
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: 'no-such-caller-0009', db });
    assert.equal(result.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'own_session_results'), false);
    assert.equal(result.results.length, 1, 'the pool leg is unrestricted when the caller resolves to nothing');
  });
});

test('a caller whose only row is its prompt gets an empty own leg and no self-echo', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, {
      sessionId: CALLER,
      title: 'Caller',
      messages: [{ kind: 'user_prompt', provenance: 'human', text: OWN_SESSION_PROMPT, createdAtMs: 1_700_000_000_000 }],
    });
    seedConversation(db, { title: 'Other', messages: ['Examplecorp audit new tab today date — record 3'] });
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.deepEqual(result.own_session_results, [], 'the prompt is the only row, and it is excluded');
    assert.equal(result.results.some(isSelfEcho), false, 'the pool leg drops the self-echo');
    assert.equal(result.results.length, 1, 'the other session still answers');
  });
});

test('the own leg resolves the caller through its agent conversation id', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    const agentId = 'example-agent-conversation-0001';
    seedConversation(db, { sessionId: CALLER, title: 'Caller', messages: ['unrelated prose'] });
    seedConversation(db, {
      sessionId: agentId,
      title: '',
      messages: [
        { kind: 'assistant_final', text: OWN_SESSION_REPLY, createdAtMs: 1_700_000_000_000 },
        { kind: 'user_prompt', provenance: 'human', text: OWN_SESSION_PROMPT, createdAtMs: 1_700_000_000_500 },
      ],
    });
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run(agentId, CALLER);

    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.equal(result.own_session_results.length, 1, 'the reply under the agent id is found');
    assert.equal(result.own_session_results[0].session_id, CALLER, 'and resolved back to the CTM id');
    assert.match(result.own_session_results[0].snippet, new RegExp(OWN_SESSION_DOC_ID));
    assert.equal(result.own_session_results.some(isSelfEcho), false);
  });
});

test('a caller with no prompt at all keeps every reply (no exclusion to make)', () => {
  const fixture = makeDb();
  withDb(fixture, ({ db }) => {
    seedConversation(db, {
      sessionId: CALLER,
      title: 'Caller',
      messages: [{ kind: 'assistant_final', text: OWN_SESSION_REPLY, createdAtMs: 1_700_000_000_000 }],
    });
    seedConversation(db, { title: 'Other', messages: ['Examplecorp audit new tab today date — record 5'] });
    const result = searchCtmSessions({ query: OWN_SESSION_QUERY, limit: 20, caller_session_id: CALLER, db });
    assert.equal(result.ok, true);
    assert.equal(result.own_session_results.length, 1, 'the caller\'s only reply is returned');
    assert.equal(result.own_session_results[0].session_id, CALLER);
  });
});
