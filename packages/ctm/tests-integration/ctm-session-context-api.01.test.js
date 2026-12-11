const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { handleCtmSessionContextApi } = require('../lib/ctm-session-context-api');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
function seedDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-context-api-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '',
      model TEXT DEFAULT '',
      git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0,
      slug TEXT DEFAULT '',
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT DEFAULT '',
      meta TEXT DEFAULT '{}',
      source_id TEXT DEFAULT '',
      source_path TEXT DEFAULT '',
      source_provider TEXT DEFAULT '',
      source_seq INTEGER DEFAULT 0,
      byte_start INTEGER DEFAULT 0,
      byte_end INTEGER DEFAULT 0,
      event_hash TEXT DEFAULT '',
      message_uuid TEXT DEFAULT '',
      parent_uuid TEXT DEFAULT '',
      parser_version INTEGER DEFAULT 0
    );
  `);
  db.prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('ctm-r', 'codex', '/repo', '/repo', 'Parser bug repair', '2026-04-30 11:00:00', '2026-04-30 11:10:00');
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, first_message, modified_at, model, git_branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('agent-r', 'ctm-r', 'codex', '/repo', 'Fix parser regression', '2026-04-30 11:09:00', 'gpt', 'bug/parser');
  const insert = db.prepare(`
    INSERT INTO session_message_rows
      (ctm_session_id, message_index, role, text, timestamp, meta, source_id, source_provider, message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('ctm-r', 0, 'user', 'Fix parser regression from the previous session.', '2026-04-30T11:00:00.000Z', '{"tcol":1}', 'agent-r', 'codex', 'msg-user-1');
  insert.run('ctm-r', 1, 'assistant', 'The parser bug came from stale cached session rows.', '2026-04-30T11:01:00.000Z', '{"tcol":1}', 'agent-r', 'codex', 'msg-assistant-1');
  ensureConversationStoreV2(db);
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'api-user', sessionId: 'ctm-r', turnId: 'api-turn', kind: 'user_prompt', provenance: 'human',
        text: 'Fix parser regression from the previous session.', provider: 'codex', model: null,
        createdAtMs: Date.parse('2026-04-30T11:00:00.000Z'), positionKey: '00000000',
      },
      {
        stableKey: 'api-assistant', sessionId: 'ctm-r', turnId: 'api-turn', kind: 'assistant_final',
        text: 'The parser bug came from stale cached session rows.', provider: 'codex', model: 'gpt',
        createdAtMs: Date.parse('2026-04-30T11:01:00.000Z'), positionKey: '00000001',
      },
    ],
    cursor: {
      sourceId: 'codex:ctm-r', provider: 'codex', sourceFingerprint: 'api-seed',
      byteOffset: 2, sourceSize: 2, parserVersion: 2,
    },
  });
  return { db, dir };
}
// the pool fan-out is OFF for a caller that injects an empty member registry — the seeded
// fixture then answers from this machine alone, deterministically (no real machine registry, no HTTP).
const LOCAL_ONLY_LOCATOR_DEPS = {
  getMirrorSessionMachine: () => null,
  machineRows: () => [],
  localIdentity: () => ({ instanceId: 'ctm-test-self', displayName: 'test-host' }),
};
function callApi(db, method, route, body, options = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.destroy = () => {};
    let handled = false;
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers || {};
      },
      end(data) {
        const response = {
          status: this.status,
          headers: this.headers,
          body: data ? JSON.parse(data) : null,
        };
        process.nextTick(() => {
          resolve({
            handled,
            ...response,
          });
        });
      },
    };
    const url = new URL(route, 'http://localhost');
    handled = handleCtmSessionContextApi(req, res, url, { db, ...options });
    process.nextTick(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  });
}
// - conversation change-feed routes -------

const { migrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
const conversationFeed = require('../lib/conversation-change-feed');
// =============================================================================================
// The CTM
// session selector -- lib/github-session-context.js (the DI service + pure capture helper) and
// lib/api/github-account-sessions.js (the two routes). Everything below drives the REAL modules
// through injected maps and synthetic JSON: the provider store is never loaded, no real HOME is
// read, no child process is spawned and no database is initialised.
// =============================================================================================
const {
  createGithubSessionService,
  captureGithubSessionContext,
  githubRoleBlocked,
  readSessionSelector,
  sessionSelectorKey,
  SESSION_SELECTOR_KEY_PREFIX,
} = require('../lib/github-session-context');
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_C = '33333333-3333-4333-8333-333333333333';
const MACHINE_1 = 'minted-machine-one';
const MACHINE_2 = 'minted-machine-two';
const PROFILE_ID = `ghp_${'a'.repeat(32)}`;
function settingsStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getSetting(key, fallback = null) { return values.has(key) ? values.get(key) : fallback; },
    getSettingsByPrefix(prefix) {
      return [...values.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
    async setSetting(key, value) { values.set(key, value === null ? null : JSON.parse(JSON.stringify(value))); },
  };
}
function providerAccount(accountId, login, extra = {}) {
  return {
    accountId, profileId: PROFILE_ID, provider: 'github', host: 'github.com',
    githubUserId: '42', login, enabled: true, ...extra,
  };
}
/** A realistic provider snapshot: the SELECTION projection must drop nativeGh/nativeProfiles. */
function worldFixture({ revision = 5, machineId = MACHINE_1, accounts = [], bindings = {} } = {}) {
  return {
    version: 1,
    revision,
    ownerMachineId: machineId,
    nativeGh: { path: '/private/native/gh', version: '2.103.3' },
    nativeProfiles: { [PROFILE_ID]: { configDir: '/private/native/profiles/one', source: 'managed' } },
    accounts,
    bindings: { machine: null, projects: {}, ...bindings },
  };
}
// The service under test, wired entirely through DI. readWorld counts its calls and the settings
// store counts reads, so a role-blocked path can prove it touched nothing.
function sessionService({
  settings = {}, world = null, sessions = new Map(), ownerRows = new Map(), workerRows = new Set(),
  machine = () => MACHINE_1, instanceRole = 'primary', resolveParent = null, getOrigin = null,
  getSessionCwd = null, env = { HOME: '/nonexistent-home-for-test' },
} = {}) {
  const store = settingsStore(settings);
  const calls = { world: 0, settings: 0 };
  const dbModule = {
    getSetting(key, fallback) { calls.settings += 1; return store.getSetting(key, fallback); },
    getSettingsByPrefix(prefix) { return store.getSettingsByPrefix(prefix); },
    setSetting(key, value) { return store.setSetting(key, value); },
    // The REAL reader answers `exists:false` for an id this ledger does not know; only the ids a
    // test explicitly seeds are canonical rows.
    getCtmSessionOwnerRow: (id) => ownerRows.get(id) || { exists: false, currentOwner: '' },
    getWorkerSession: (id) => (workerRows.has(id) ? { ctm_session_id: id } : null),
  };
  const service = createGithubSessionService({
    dbModule,
    getSession: (id) => sessions.get(id) || null,
    resolveParentCtmSessionId: resolveParent || (() => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' })),
    getMachineId: machine,
    env,
    instanceRole,
    // Never spawn a child: the origin is injected per call or resolves to "no remote".
    getOrigin: getOrigin || (async () => null),
    getSessionCwd: getSessionCwd || undefined,
    readWorld: world ? async ({ machineId }) => { calls.world += 1; return { ...world, ownerMachineId: machineId }; } : undefined,
  });
  return { service, store, calls, dbModule };
}
test('CTM session-memory API exposes health/search/context/context-pack', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const health = await callApi(db, 'GET', '/api/ctm/session-memory/health');
  assert.equal(health.handled, true);
  assert.equal(health.status, 200);
  assert.equal(health.body.source, 'ctm-api');
  assert.equal(health.body.backend_source, 'ctm-db');
  assert.equal(health.body.authority, 'ctm');
  assert.equal(health.body.ok, true);

  // the search route now answers through the pool fan-out. With no member registry (`machineRows`
  // empty) it is today's local answer, labelled with the machine that produced it.
  const search = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=parser%20regression&limit=5',
    undefined, { locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(search.status, 200);
  assert.equal(search.body.source, 'ctm-api');
  assert.ok(search.body.results.some((result) => result.session_id === 'ctm-r'));
  assert.deepEqual(search.body.machines,
    [{ machine_id: 'ctm-test-self', machine_name: 'test-host', status: 'ok', count: search.body.results.length }]);

  const context = await callApi(db, 'GET', '/api/ctm/session-memory/context?session_id=ctm-r&limit=0');
  assert.equal(context.status, 200);
  assert.equal(context.body.source, 'ctm-api');
  assert.ok(context.body.messages.some((message) => /stale cached session rows/i.test(message.content)));
  assert.equal(context.body.transfer.full_context_supported, false);
  assert.ok(context.body.encoded_bytes <= 512 * 1024);

  const range = await callApi(db, 'GET',
    '/api/sessions/ctm-r/messages/range?direction=older&turn_limit=1&byte_limit=8192&projection=envelope');
  assert.equal(range.handled, true);
  assert.equal(range.status, 200);
  assert.equal(range.body.session_id, 'ctm-r', JSON.stringify(range.body));
  assert.equal(range.body.range.direction, 'older');
  assert.equal(range.body.transfer.projection, 'envelope');
  assert.ok(range.body.encoded_bytes <= 8192);

  const pack = await callApi(db, 'POST', '/api/ctm/session-memory/context-pack', {
    task: 'parser regression',
    limit: 3,
  });
  assert.equal(pack.status, 200);
  assert.equal(pack.body.source, 'ctm-api');
  assert.match(pack.body.text, /Parser bug repair/);

  const plan = await callApi(db, 'POST', '/api/ctm/session-memory/message-index/backfill', {
    dry_run: true,
    limit: 10,
  });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.source, 'ctm-api');
  assert.equal(plan.body.dry_run, true);
  assert.equal(plan.body.planned_sessions, 0);
  assert.equal(plan.body.reason, 'retired_use_ctm_session_conversations_retirement');

  let writerArgs = null;
  const writer = {
    backfillSessionMessagesAsync: async (args) => {
      writerArgs = args;
      return 2;
    },
  };
  const rebuild = await callApi(db, 'POST', '/api/ctm/session-memory/message-index/backfill', {
    dry_run: false,
    limit: 9,
    chunk_size: 33,
  }, { dbModule: writer });
  assert.equal(rebuild.status, 200);
  assert.equal(rebuild.body.source, 'ctm-api');
  assert.equal(rebuild.body.authority, 'ctm');
  assert.equal(rebuild.body.dry_run, false);
  assert.equal(rebuild.body.inserted_messages, 2);
  assert.deepEqual(writerArgs, { limit: 9, chunkSize: 33 });
});
test('CTM session-memory API routes heavy reads through runHeavy when wired', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // When a runHeavy runner is provided (server wires the read-pool offload), the
  // health/search/context/context-pack handlers must delegate to it (op + clone-safe args)
  // and respond with whatever it resolves — proving the off-thread path is wired and
  // the async reply works. The args must NOT carry a `db` handle (the worker injects
  // its own read-only connection); only `computeSync` closes over the main-thread db.
  const calls = [];
  const runHeavy = async (op, args, computeSync) => {
    calls.push({ op, args, hasComputeSync: typeof computeSync === 'function' });
    assert.equal(args.db, undefined, 'args passed to the worker must not include a db handle');
    // the context op is answered through the hub owner resolver, whose local read IS this
    // off-thread path; a local HIT is a body with sessions. `scope` is the locator's key and must
    // never reach the worker.
    assert.equal(args.scope, undefined, 'the route-level scope key must not reach the worker');
    if (op === 'ctmSessionMemoryContext') {
      return {
        ok: true,
        op,
        served_from: 'runHeavy',
        sessions: [{ ctm_session_id: args.session_id || (args.session_ids || [])[0] }],
        messages: [],
      };
    }
    if (op === 'ctmSessionMemorySearch') {
      // the search op runs locally through this same off-thread path; the route then labels and
      // orders the rows through the locator (`results` is the only field it reads from here).
      return { ok: true, op, source: 'ctm-db', served_from: 'runHeavy', results: [{ session_id: 'ctm-r', content_hash: 'h1', snippet: args.query }] };
    }
    return { ok: true, op, served_from: 'runHeavy', echo_query: args.query || args.task || '' };
  };

  const health = await callApi(db, 'GET', '/api/ctm/session-memory/health', undefined, { runHeavy });
  assert.equal(health.status, 200);
  assert.equal(health.body.served_from, 'runHeavy');
  assert.equal(health.body.op, 'ctmSessionMemoryHealth');

  const search = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=parser&limit=5', undefined,
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(search.status, 200);
  // the search response is the locator's pool envelope `{ ok, results, machines }` (plus
  // asApiResult's source/authority), so the runHeavy op name no longer appears at the top level — the
  // `calls` ledger below is what proves the read ran through the off-thread runner.
  assert.equal(search.body.source, 'ctm-api'); // asApiResult still applied
  assert.equal(search.body.authority, 'ctm');
  assert.deepEqual(calls.at(-1).op, 'ctmSessionMemorySearch');
  // The row really came through the off-thread runner, labelled by the locator.
  assert.deepEqual(search.body.results.map((row) => [row.session_id, row.machine_id, row.rank]), [['ctm-r', 'ctm-test-self', 0]]);
  assert.deepEqual(search.body.machines, [{ machine_id: 'ctm-test-self', machine_name: 'test-host', status: 'ok', count: 1 }]);

  const context = await callApi(db, 'GET', '/api/ctm/session-memory/context?session_id=ctm-r', undefined, { runHeavy });
  assert.equal(context.status, 200);
  assert.equal(context.body.op, 'ctmSessionMemoryContext');
  assert.equal(context.body.location.source, 'local', 'a local hit is labelled');

  const range = await callApi(db, 'GET',
    '/api/sessions/ctm-r/messages/range?direction=older&turn_limit=7&byte_limit=9000&deadline_ms=321',
    undefined, { runHeavy });
  assert.equal(range.status, 200);
  assert.equal(range.body.op, 'ctmSessionMemoryContext');
  assert.deepEqual(calls.at(-1).args, {
    session_id: 'ctm-r',
    session_ids: ['ctm-r'],
    limit: undefined,
    turn_limit: '7',
    byte_limit: '9000',
    deadline_ms: '321',
    direction: 'older',
    cursor: undefined,
    include_raw: false,
    payload_byte_limit: undefined,
    dedupe: true,
    format: 'messages',
    projection: 'envelope',
  });

  const pack = await callApi(db, 'POST', '/api/ctm/session-memory/context-pack', { task: 'parser' }, { runHeavy });
  assert.equal(pack.status, 200);
  assert.equal(pack.body.op, 'ctmSessionMemoryContextPack');

  assert.deepEqual(calls.map((c) => c.op), [
    'ctmSessionMemoryHealth', 'ctmSessionMemorySearch', 'ctmSessionMemoryContext',
    'ctmSessionMemoryContext', 'ctmSessionMemoryContextPack',
  ]);
  assert.ok(calls.every((c) => c.hasComputeSync), 'each call gets a main-thread fallback');

  // The computeSync fallback handed to runHeavy must produce the real result (pool-down path):
  // re-run the search but have runHeavy delegate straight to computeSync (simulating a wedged pool).
  const fallbackRun = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=parser&limit=5', undefined, {
    runHeavy: async (_op, _args, computeSync) => computeSync(),
    locatorDeps: LOCAL_ONLY_LOCATOR_DEPS,
  });
  assert.equal(fallbackRun.status, 200);
  assert.ok(fallbackRun.body.results.some((r) => r.session_id === 'ctm-r'), 'fallback computeSync returns real results');
});
test('CTM range API returns typed cursor errors instead of a generic 500', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const invalid = await callApi(db, 'GET',
    '/api/sessions/ctm-r/messages/range?direction=older&cursor=not-a-signed-cursor');
  assert.equal(invalid.handled, true);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.reason, 'invalid_cursor');
  assert.deepEqual(invalid.body.messages, []);

  const malformedSession = await callApi(db, 'GET',
    '/api/sessions/%E0%A4%A/messages/range?direction=older');
  assert.equal(malformedSession.handled, true);
  assert.equal(malformedSession.status, 400);
  assert.equal(malformedSession.body.reason, 'invalid_session_id');
});
test('CTM session-memory API 500s when the off-thread runner rejects', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const search = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=x', undefined, {
    runHeavy: async () => { throw new Error('pool exploded'); },
  });
  assert.equal(search.status, 500);
  assert.equal(search.body.reason, 'ctm_session_context_failed');
  assert.match(search.body.error, /pool exploded/);
});
test('CTM session-memory API marks a deferred off-thread read without fabricating empty authority', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const search = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=x', undefined, {
    runHeavy: async () => null,
  });
  assert.equal(search.status, 200);
  assert.equal(search.body.ok, false);
  assert.equal(search.body.deferred, true);
  assert.equal(search.body.retry, true);
  assert.equal(search.body.reason, 'ctm_session_context_deferred');
  assert.equal(search.body.authority, 'ctm');
});
test('CTM session-memory API does not claim unrelated routes', async () => {
  const { db, dir } = seedDb();
  try {
    const req = new EventEmitter();
    req.method = 'GET';
    const res = {};
    const handled = handleCtmSessionContextApi(req, res, new URL('/api/sessions/search?q=x', 'http://localhost'), { db });
    assert.equal(handled, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('session-memory health and backfill completion never scan row tables on the request thread', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ctm-session-context-api.js'), 'utf8');
  const healthStart = source.indexOf("url.pathname === '/api/ctm/session-memory/health'");
  const healthEnd = source.indexOf("url.pathname === '/api/ctm/session-memory/search'", healthStart);
  assert.match(source.slice(healthStart, healthEnd), /serveHeavy\('ctmSessionMemoryHealth'/);
  assert.doesNotMatch(source, /function tableCounts\(/);
  assert.doesNotMatch(source, /COUNT\(\*\) AS count FROM session_message_rows/);
});
test('GET /api/ctm/conversation/changes validates parameters and returns the doc shape', async (t) => {
  const { db, dir } = seedDb();
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const page = await callApi(db, 'GET', '/api/ctm/conversation/changes?after_event_id=0&limit=50&byte_limit=65536');
  assert.equal(page.status, 200);
  assert.equal(page.body.ok, true);
  assert.equal(page.body.source, 'ctm-api');
  assert.equal(page.body.authority, 'ctm');
  assert.equal(typeof page.body.epoch, 'string');
  assert.equal(typeof page.body.max_event_id, 'number');
  assert.equal(typeof page.body.max_delete_id, 'number');
  assert.ok(Array.isArray(page.body.deletes));
  assert.ok(Array.isArray(page.body.events));
  assert.equal(typeof page.body.next_event_id, 'number');
  assert.equal(typeof page.body.has_more, 'boolean');
  // seedDb committed two projectable rows — the feed surfaces both.
  assert.equal(page.body.events.length, 2);
  assert.equal(page.body.has_more, false);
  assert.equal(page.body.next_event_id, page.body.max_event_id);

  const negative = await callApi(db, 'GET', '/api/ctm/conversation/changes?after_event_id=-1');
  assert.equal(negative.status, 400);
  assert.equal(negative.body.ok, false);
  assert.equal(negative.body.reason, 'invalid_feed_parameter');

  const zeroLimit = await callApi(db, 'GET', '/api/ctm/conversation/changes?limit=0');
  assert.equal(zeroLimit.status, 400);

  const overByteLimit = await callApi(db, 'GET', '/api/ctm/conversation/changes?byte_limit=1048576');
  assert.equal(overByteLimit.status, 400);

  const snapshot = await callApi(db, 'GET', '/api/ctm/conversation/items?after_key=&limit=50');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.ok, true);
  assert.equal(snapshot.body.items.length, 2);
  assert.equal(snapshot.body.items[0].stableKey, 'api-assistant', 'snapshot pages by stable_key order');
  assert.equal(snapshot.body.has_more, false);
});
test('POST /api/ctm/conversation/changes/ack runs on the supplied DB-owner runner, never the read handle', async (t) => {
  const { db, dir } = seedDb();
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const dispatched = [];
  const runMutation = (action, args) => {
    dispatched.push({ action, args });
    // The fake runner delegates to the REAL ack on the test fixture handle —
    // this is what the production DB-owner worker executes on its own handle.
    return Promise.resolve(conversationFeed.ackConversationChanges(db, args[0]));
  };

  const ack = await callApi(db, 'POST', '/api/ctm/conversation/changes/ack',
    { event_id: 2, delete_id: 0 }, { runMutation });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.ok, true);
  assert.equal(ack.body.source, 'ctm-api');
  assert.equal(ack.body.authority, 'ctm');
  assert.deepEqual(dispatched, [
    { action: 'ackConversationChanges', args: [{ eventId: 2, deleteId: 0 }] },
  ]);
  // The ack really ran against the fixture.
  assert.equal(db.prepare('SELECT COUNT(*) c FROM conversation_projection_outbox_v2 WHERE published_at_ms IS NULL').get().c, 0);

  // Invalid IDs never dispatch a mutation.
  const before = dispatched.length;
  for (const bad of [{ event_id: -1, delete_id: 0 }, { event_id: 1.5, delete_id: 0 }, { delete_id: 0 }, { event_id: 'x', delete_id: 0 }]) {
    const rejected = await callApi(db, 'POST', '/api/ctm/conversation/changes/ack', bad, { runMutation });
    assert.equal(rejected.status, 400, JSON.stringify(bad));
    assert.equal(rejected.body.reason, 'invalid_ack_payload');
  }
  assert.equal(dispatched.length, before, 'no mutation dispatched for an invalid payload');

  // No runner wired: explicit owner-unavailable 503, never a main-thread write.
  const unavailable = await callApi(db, 'POST', '/api/ctm/conversation/changes/ack',
    { event_id: 2, delete_id: 0 });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.reason, 'ctm_conversation_feed_owner_unavailable');
  assert.equal(unavailable.body.ok, false);
  assert.equal(dispatched.length, before);
});
// a read-pool deferral on the two feed reads is an HTTP 503 {deferred:true}, while the legacy session-memory deferral stays HTTP 200.
test('feed reads defer with 503 deferred:true; session-memory deferral stays 200', async (t) => {
  const { db, dir } = seedDb();
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const deferredRunner = { runHeavy: async () => null };

  const changes = await callApi(db, 'GET', '/api/ctm/conversation/changes?after_event_id=0',
    undefined, deferredRunner);
  assert.equal(changes.status, 503);
  assert.equal(changes.body.ok, false);
  assert.equal(changes.body.deferred, true);
  assert.equal(changes.body.retry, true);

  const items = await callApi(db, 'GET', '/api/ctm/conversation/items?after_key=',
    undefined, deferredRunner);
  assert.equal(items.status, 503);
  assert.equal(items.body.ok, false);
  assert.equal(items.body.deferred, true);
  assert.equal(items.body.retry, true);

  // Legacy behavior is intentionally preserved: the same deferred runner on the
  // session-memory search still answers 200 with the deferred marker in the body.
  const search = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=parser&limit=5',
    undefined, deferredRunner);
  assert.equal(search.status, 200);
  assert.equal(search.body.ok, false);
  assert.equal(search.body.deferred, true);
});
// =============================================================================================
//
// `ctm_sessions` / `agent_sessions` are domain `core` (lib/db-domain-tables.js:11), so after the
// domain flip they live in the `core.db` SIBLING and are gone from the base file. The read-pool
// session-memory ops opened the BASE file only, which still resolves the session (the conversation
// tables are firehose/base) but yields no `ctm`/`agent` row, so the summary fields come back empty.
// This test lays out the post-flip FILES the way the read
// pool sees them — identity tables in core.db, conversation tables in the base, and the base's
// `settings` row `domain_routing_flip:core = "flipped"` the worker probes (_domainFlipped) — and
// dispatches the REAL read-pool op with the base path. No db.js initDb: the same raw
// better-sqlite3 fixture the rest of this file uses.
// =============================================================================================

test('the read-pool session-memory ops read summary fields through the flipped core.db sibling', async (t) => {
  const { createReadPoolClient } = require('../lib/read-pool-client');
  const { resolveDomainDbPath } = require('../lib/domain-db-paths');
  const { db, dir } = seedDb();
  const baseDbPath = path.join(dir, 'task-manager.db');
  const corePath = resolveDomainDbPath('core', baseDbPath, { splitEnabled: true, flipped: true });
  let pool = null;
  t.after(async () => {
    if (pool) await pool.close();
    try { db.close(); } catch { /* expected: already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Move the identity tables to the core sibling, exactly as a completed flip leaves them.
  db.exec(`ATTACH DATABASE '${corePath.replace(/'/g, "''")}' AS core`);
  db.exec(`
    CREATE TABLE core.ctm_sessions AS SELECT * FROM main.ctm_sessions;
    CREATE TABLE core.agent_sessions AS SELECT * FROM main.agent_sessions;
    DROP TABLE main.ctm_sessions;
    DROP TABLE main.agent_sessions;
    CREATE TABLE IF NOT EXISTS main.settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare('INSERT OR REPLACE INTO main.settings (key, value) VALUES (?, ?)')
    .run('domain_routing_flip:core', JSON.stringify('flipped'));
  db.exec('DETACH DATABASE core');
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get().n,
    0,
    'post-flip layout: ctm_sessions is not in the base file',
  );
  db.close();

  pool = createReadPoolClient({ size: 1 });
  await pool.start();
  const context = await pool.request('ctmSessionMemoryContext', {
    dbPath: baseDbPath,
    args: { session_id: 'ctm-r' },
  });
  assert.equal(context.ok, true, `op should answer ok: ${JSON.stringify(context).slice(0, 400)}`);
  const summary = context.sessions[0];
  assert.equal(summary.ctm_session_id, 'ctm-r');
  assert.equal(summary.title, 'Parser bug repair', 'title comes from the core.db ctm_sessions row');
  assert.equal(summary.provider, 'codex', 'provider comes from the core.db ctm_sessions row');
  assert.equal(summary.cwd, '/repo', 'cwd comes from the core.db ctm_sessions row');
  assert.ok(
    context.messages.some((message) => /stale cached session rows/i.test(message.content || '')),
    'conversation text still reads from the base file',
  );
});
// =============================================================================================
//
// The context GET is now answered by lib/session-context-locator.js. It pins the LOCAL HIT: the
// response must carry every field today's local read produced, byte-for-byte, plus `location` — no
// field may be dropped or rewritten by the resolver, and a local hit must never leave the machine.
// =============================================================================================

test('a local context hit is today\'s answer on every pre-existing field, plus location', async (t) => {
  const { db, dir } = seedDb();
  const ctmSessionContext = require('@memda/agent/memory/ctm-session-context');
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The reference answer: today's local read, through the same module the route's local leg calls,
  // wrapped exactly the way the route's `asApiResult` wraps it.
  const local = ctmSessionContext.getCtmSessionContext({ session_id: 'ctm-r', limit: '0', db });
  const today = {
    ...local,
    source: 'ctm-api',
    backend_source: local.source || 'ctm-db',
    authority: 'ctm',
  };

  const response = await callApi(db, 'GET', '/api/ctm/session-memory/context?session_id=ctm-r&limit=0',
    undefined, {
      locatorDeps: {
        getMirrorSessionMachine: () => null,
        machineRows: () => [],
        localIdentity: () => ({ instanceId: 'ctm-test-self', displayName: 'test-host' }),
      },
    });

  assert.equal(response.status, 200);
  // Every pre-existing field, unchanged...
  for (const key of Object.keys(today)) {
    assert.deepEqual(response.body[key], today[key], `field ${key} must be byte-for-byte today's`);
  }
  // ...plus location, and nothing else.
  assert.deepEqual(Object.keys(response.body).sort(), [...Object.keys(today), 'location'].sort());
  assert.deepEqual(response.body.location, {
    machine_id: 'ctm-test-self',
    machine_name: 'test-host',
    source: 'local',
    stale: false,
  });
  assert.equal(response.body.found, undefined, 'a hit is not a miss envelope');
  assert.equal('searched' in response.body, false);

  // The range route is deliberately untouched: local-only, and NOT labelled.
  const range = await callApi(db, 'GET',
    '/api/sessions/ctm-r/messages/range?direction=older&turn_limit=1&byte_limit=8192&projection=envelope');
  assert.equal(range.status, 200);
  assert.equal(range.body.session_id, 'ctm-r');
  assert.equal('location' in range.body, false, 'the range route stays local-only and unlabelled');
});
// route wiring: the route really hands the locator the parsed `ref`/`scope`, the flag
// comes from the injected env, and a local MISS is what leaves the machine (exactly one forwarded
// GET, with scope=local). The behaviour itself is unit-tested in tests/session-context-locator.test.js.
test('route wiring: ref parsing, scope forwarding and the flag', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const UUID = '11111111-2222-4333-8444-555555555555';
  const forwarded = [];
  const box = { instanceId: 'box-a', displayName: 'Box A', url: 'http://box-a.example:3456', enabled: true, health: 'reachable' };
  const locatorDeps = {
    getMirrorSessionMachine: (id) => (id === UUID
      ? { machineInstanceId: 'box-a', machineName: 'Box A', health: 'reachable' }
      : null),
    findMachine: (id) => (id === 'box-a' ? box : null),
    machineRows: () => [box],
    localIdentity: () => ({ instanceId: 'ctm-test-self', displayName: 'test-host' }),
    forward: (request) => {
      forwarded.push(request);
      return Promise.resolve({
        ok: true,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ ok: true, sessions: [{ ctm_session_id: UUID }], messages: [] }),
      });
    },
  };

  // (1) `ref` (a #session= link) is parsed into session ids and the directory hit forwards ONE GET.
  const link = `http://localhost:3456/index.html#session=${UUID}`;
  const hit = await callApi(db, 'GET',
    `/api/ctm/session-memory/context?ref=${encodeURIComponent(link)}`, undefined, { locatorDeps });
  assert.equal(hit.status, 200);
  assert.equal(forwarded.length, 1, 'exactly one forwarded GET');
  assert.equal(forwarded[0].machine.instanceId, 'box-a');
  assert.equal(new URLSearchParams(forwarded[0].search).get('scope'), 'local');
  assert.equal(new URLSearchParams(forwarded[0].search).get('session_id'), UUID, 'the ref id is the id forwarded');
  assert.deepEqual(hit.body.location, {
    machine_id: 'box-a', machine_name: 'Box A', source: 'owner', stale: false,
  });

  // (2) through the route: flag OFF ⇒ no forward at all, found:false + searched:[self].
  forwarded.length = 0;
  const off = await callApi(db, 'GET',
    `/api/ctm/session-memory/context?ref=${encodeURIComponent(link)}`, undefined,
    { locatorDeps, env: { CTM_SESSION_CONTEXT_POOL: '0' } });
  assert.equal(forwarded.length, 0, 'a disabled pool never forwards');
  assert.equal(off.body.found, false);
  assert.equal(off.body.ok, true);
  assert.deepEqual(off.body.searched, [{ machine_id: 'ctm-test-self', machine_name: 'test-host', status: 'miss' }]);

  // (3) `scope=local` on the same id: same local-only answer, still no forward.
  const scoped = await callApi(db, 'GET',
    `/api/ctm/session-memory/context?session_id=${UUID}&scope=local`, undefined, { locatorDeps });
  assert.equal(forwarded.length, 0, 'scope=local never forwards');
  assert.equal(scoped.body.found, false);
});
// =============================================================================================
//
// `GET /api/ctm/session-memory/search` fans out to every dialable member with `scope=local`, merges
// the per-machine rank orders by RRF, and tags every row with the machine it came from — so a term
// that exists ONLY on another box is found from this one, named as that box.
// =============================================================================================

test('a term that exists only on member B is found through the hub, tagged with B', async (t) => {
  const { db, dir } = seedDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const boxB = { instanceId: 'box-b', displayName: 'Box B', url: 'http://box-b.example:3456', enabled: true, health: 'reachable' };
  const boxOff = { instanceId: 'box-off', displayName: 'Box Off', url: 'http://box-off.example:3456', enabled: false, health: 'reachable' };
  const forwarded = [];
  const locatorDeps = {
    getMirrorSessionMachine: () => null,
    machineRows: () => [boxB, boxOff],
    localIdentity: () => ({ instanceId: 'ctm-test-self', displayName: 'test-host' }),
    forward: (request) => {
      forwarded.push(request);
      return Promise.resolve({
        ok: true,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          ok: true,
          results: [{
            session_id: 'ctm-on-b', content_hash: 'hb', message_index: 0, snippet: 'the member-only needle',
          }],
        }),
      });
    },
  };

  const response = await callApi(db, 'GET', '/api/ctm/session-memory/search?q=parser&limit=5',
    undefined, { locatorDeps });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  // Exactly ONE request per dialable member (box-off is never dialled), and it is a no-recursion read.
  assert.equal(forwarded.length, 1, 'one request per DIALABLE member');
  const params = new URLSearchParams(forwarded[0].search);
  assert.equal(forwarded[0].pathname, '/api/ctm/session-memory/search');
  assert.equal(params.get('scope'), 'local', 'a forwarded search never fans out again');
  assert.equal(params.get('q'), 'parser');
  assert.equal(params.get('limit'), '5');

  // The member-only row is in the answer, named as ITS machine, never as ours.
  const remote = response.body.results.find((row) => row.session_id === 'ctm-on-b');
  assert.ok(remote, `member B's row must be in the merged answer: ${JSON.stringify(response.body.results)}`);
  assert.equal(remote.machine_id, 'box-b');
  assert.equal(remote.machine_name, 'Box B');
  assert.equal(typeof remote.rank, 'number', 'the merged order is carried on `rank`');
  // Our own rows keep every field today's local search produced, plus the same labelling.
  const local = response.body.results.find((row) => row.session_id === 'ctm-r');
  assert.ok(local, `the local hit must survive the merge: ${JSON.stringify(response.body.results)}`);
  assert.equal(local.machine_id, 'ctm-test-self');
  assert.equal(local.snippet.length > 0, true);
  // The machine census names self first and every member with its outcome.
  assert.deepEqual(response.body.machines, [
    { machine_id: 'ctm-test-self', machine_name: 'test-host', status: 'ok', count: response.body.machines[0].count },
    { machine_id: 'box-b', machine_name: 'Box B', status: 'ok', count: 1 },
    { machine_id: 'box-off', machine_name: 'Box Off', status: 'skipped', count: 0, reason: 'disabled', detail: 'disabled' },
  ]);
});
test('service: plan inputs strip provider paths and the pure resolver applies the precedence', async () => {
  const world = worldFixture({
    accounts: [providerAccount(ACCOUNT_A, 'octocat'), providerAccount(ACCOUNT_B, 'hubber')],
    bindings: { machine: ACCOUNT_B, projects: { 'github.com/owner/repo': ACCOUNT_A } },
  });
  const { service } = sessionService({ world, sessions: new Map([['s-1', { cwd: '/repo' }]]) });

  const inputs = await service.readLaunchInputs({ sessionId: 's-1' });
  assert.equal(inputs.enabled, true);
  assert.equal(inputs.machineId, MACHINE_1);
  assert.equal(inputs.explicitAccountId, null);
  assert.equal(inputs.desiredSetting, null);
  assert.equal(inputs.world.revision, 5);
  assert.equal(inputs.helperPath.endsWith('/bin/ctm-gh-credential'), true);
  assert.equal(inputs.binDir.endsWith('/bin'), true);
  // Public selection metadata ONLY: no profile reference, no native binary, no absolute profile dir.
  const serialized = JSON.stringify(inputs);
  assert.doesNotMatch(serialized, /private|nativeGh|nativeProfiles|profileId/);
  assert.doesNotMatch(serialized, new RegExp(PROFILE_ID));
  assert.deepEqual(Object.keys(inputs.world.accounts[0]).sort(),
    ['accountId', 'enabled', 'githubUserId', 'host', 'login', 'provider']);

  // project > machine: the origin names the bound repo, so the project binding wins.
  const project = await service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: 'git@github.com:Owner/Repo.git' });
  assert.deepEqual(project, {
    accountId: ACCOUNT_A, machineId: MACHINE_1, login: 'octocat', revision: 5,
    source: 'project', helperPath: inputs.helperPath, binDir: inputs.binDir,
  });
  assert.deepEqual(structuredClone(project), project, 'the selection is structuredClone-safe');
  // ...and with no GitHub remote (or a non-GitHub one), the machine default answers: no invented key.
  const machine = await service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
  assert.deepEqual([machine.source, machine.accountId], ['machine', ACCOUNT_B]);
  const gitlab = await service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: 'https://gitlab.example/x/y.git' });
  assert.equal(gitlab.source, 'machine');
  // explicit (session) beats project; a caller field overrides a persisted selection.
  const explicitInputs = await service.readLaunchInputs({ sessionId: 's-1', explicitAccountId: ACCOUNT_B });
  const explicit = await service.resolveLaunchSelection({ inputs: explicitInputs, cwd: '/repo', origin: 'git@github.com:Owner/Repo.git' });
  assert.deepEqual([explicit.source, explicit.accountId], ['session', ACCOUNT_B]);
  // A persisted selector is the plan's explicit account, and the desired setting is captured for CAS.
  const persisted = sessionService({
    world,
    sessions: new Map([['s-1', { cwd: '/repo' }]]),
    settings: { [sessionSelectorKey('s-1')]: { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A } },
  });
  const persistedInputs = await persisted.service.readLaunchInputs({ sessionId: 's-1' });
  assert.equal(persistedInputs.explicitAccountId, ACCOUNT_A);
  assert.deepEqual(persistedInputs.desiredSetting, { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A });
  // sole: one enabled account and no binding at all; zero accounts and no binding: null.
  const sole = sessionService({ world: worldFixture({ accounts: [providerAccount(ACCOUNT_A, 'octocat')] }) });
  const soleInputs = await sole.service.readLaunchInputs({ sessionId: 's-2' });
  const soleSelection = await sole.service.resolveLaunchSelection({ inputs: soleInputs, cwd: '/r', origin: null });
  assert.deepEqual([soleSelection.source, soleSelection.accountId], ['sole', ACCOUNT_A]);
  const none = sessionService({ world: worldFixture({ accounts: [] }) });
  const noneInputs = await none.service.readLaunchInputs({ sessionId: 's-3' });
  assert.equal(await none.service.resolveLaunchSelection({ inputs: noneInputs, cwd: '/r', origin: null }), null);
  // An unknown explicit account FAILS (no silent fallback); a foreign-machine account mismatches.
  const unknownInputs = await service.readLaunchInputs({ sessionId: 's-1', explicitAccountId: ACCOUNT_C });
  await assert.rejects(service.resolveLaunchSelection({ inputs: unknownInputs, cwd: '/repo', origin: null }),
    (error) => error.code === 'account_unknown' && error.message === 'The selected GitHub account is unknown.');
  const foreign = sessionService({
    world: worldFixture({ accounts: [providerAccount(ACCOUNT_A, 'octocat', { machineId: MACHINE_2 })] }),
  });
  // A foreign-machine account is never the SOLE answer...
  const foreignSole = await foreign.service.readLaunchInputs({ sessionId: 's-4' });
  assert.equal(await foreign.service.resolveLaunchSelection({ inputs: foreignSole, cwd: '/r', origin: null }), null);
  // ...and naming it explicitly is a mismatch, never a fallback.
  const foreignInputs = await foreign.service.readLaunchInputs({ sessionId: 's-4', explicitAccountId: ACCOUNT_A });
  await assert.rejects(foreign.service.resolveLaunchSelection({ inputs: foreignInputs, cwd: '/r', origin: null }),
    (error) => error.code === 'account_machine_mismatch');
});
test('service: a settings read failure is unavailability, never "no selection"', async () => {
  const broken = createGithubSessionService({
    dbModule: { getSetting() { throw new Error('db gone'); }, setSetting() {}, getSettingsByPrefix: () => [] },
    getMachineId: () => MACHINE_1, env: { HOME: '/nonexistent-home-for-test' }, instanceRole: 'primary',
    readWorld: async ({ machineId }) => worldFixture({ machineId }),
  });
  await assert.rejects(broken.readLaunchInputs({ sessionId: 's-1' }), (error) => error.code === 'context_unavailable');
});
test('service: a corrupt selector fails closed instead of reading as "no selection"', async () => {
  const key = sessionSelectorKey('s-1');
  const cases = [
    [{ version: 1, machineId: MACHINE_1, accountId: 'not-a-uuid' }, 'github_config_conflict'],
    [{ version: 2, machineId: MACHINE_1, accountId: ACCOUNT_A }, 'github_config_conflict'],
    [{ version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A, extra: 1 }, 'github_config_conflict'],
    [{ version: 1, machineId: MACHINE_2, accountId: ACCOUNT_A }, 'account_machine_mismatch'],
    ['nope', 'github_config_conflict'],
  ];
  for (const [value, code] of cases) {
    const { service } = sessionService({
      world: worldFixture({ accounts: [providerAccount(ACCOUNT_A, 'octocat')] }),
      settings: { [key]: value },
    });
    await assert.rejects(service.readLaunchInputs({ sessionId: 's-1' }), (error) => error.code === code,
      `${JSON.stringify(value)} must be ${code}`);
  }
  assert.equal(readSessionSelector(null, { machineId: MACHINE_1 }), null);
  assert.deepEqual(
    readSessionSelector({ version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A }, { machineId: MACHINE_1 }),
    { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A },
  );
});
test('service: dev/test/unknown host roles and worker sessions touch no metadata at all', async () => {
  const world = worldFixture({ accounts: [providerAccount(ACCOUNT_A, 'octocat')] });
  for (const instanceRole of ['test', 'dev', 'unknown', null]) {
    const { service, calls } = sessionService({ world, instanceRole });
    assert.equal(await service.readLaunchInputs({ sessionId: 's-1', explicitAccountId: ACCOUNT_A }), null,
      `role ${String(instanceRole)} is disabled`);
    assert.equal(calls.world, 0, 'no world read for a sandboxed role');
    assert.equal(calls.settings, 0, 'no settings read for a sandboxed role');
  }
  // A caller that never set a role at all (undefined) is disabled by the same predicate.
  assert.equal(githubRoleBlocked({ instanceRole: undefined }), true);
  assert.equal(githubRoleBlocked({ instanceRole: undefined, agentRole: 'worker' }), true);
  assert.equal(githubRoleBlocked({ instanceRole: 'primary' }), false);
  assert.equal(githubRoleBlocked({ instanceRole: 'installed' }), false);
  // The canonical worker agent role is blocked even on a primary host, and an explicit account id
  // never turns a worker into the machine owner.
  const worker = sessionService({ world, instanceRole: 'primary' });
  assert.equal(
    await worker.service.readLaunchInputs({ sessionId: 's-1', explicitAccountId: ACCOUNT_A, agentRole: 'worker' }),
    null,
  );
  assert.equal(worker.calls.world, 0);
  assert.equal(worker.calls.settings, 0);
  // primary/installed are the enabled roles.
  for (const role of ['primary', 'installed']) {
    const enabled = sessionService({ world, instanceRole: role });
    assert.notEqual(await enabled.service.readLaunchInputs({ sessionId: 's-1' }), null, `role ${role} is enabled`);
  }
});
test('service: the default world reader handles a missing metadata file without creating anything', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-github-world-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { service } = sessionService({ world: null, env: { HOME: dir } });
  // With no metadata file and no explicit account the contract is
  // "no GitHub here" (null), never a refusal that could block a
  // restore.
  const inputs = await service.readLaunchInputs({ sessionId: 's-1' });
  assert.equal(inputs, null);
  // The empty path needs no mkdir, no chmod and no provider module: it is a CTM-only install.
  assert.deepEqual(fs.readdirSync(dir), []);

  // A symlinked metadata file is a configuration conflict, NOT "unbound".
  const stateDir = path.join(dir, '.memda', 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.symlinkSync(path.join(dir, 'elsewhere.json'), path.join(stateDir, 'github-accounts.json'));
  await assert.rejects(service.readLaunchInputs({ sessionId: 's-1' }), (error) => error.code === 'github_config_conflict');

  // A directory where the metadata file belongs is a configuration conflict too.
  fs.unlinkSync(path.join(stateDir, 'github-accounts.json'));
  fs.mkdirSync(path.join(stateDir, 'github-accounts.json'));
  await assert.rejects(service.readLaunchInputs({ sessionId: 's-1' }), (error) => error.code === 'github_config_conflict');
});
test('service: resolveBinding canonicalises the provider thread and refuses workers, stubs and mirrors', async () => {
  const world = worldFixture({ accounts: [providerAccount(ACCOUNT_A, 'octocat')] });
  const sessions = new Map([['ctm-1', { cwd: '/repo' }], ['ctm-live-worker', { cwd: '/repo', agentRole: 'worker' }]]);
  const ownerRows = new Map([
    ['ctm-gone', { exists: false, currentOwner: '' }],
    ['ctm-stub', { exists: false, currentOwner: '', titleOnlyStub: true }],
    ['ctm-remote', { exists: true, currentOwner: MACHINE_2 }],
  ]);
  const table = {
    'thread-1': 'ctm-1',
    'ctm-gone': 'ctm-gone',
    'ctm-stub': 'ctm-stub',
    'ctm-remote': 'ctm-remote',
    'ctm-worker': 'ctm-worker',
    'ctm-live-worker': 'ctm-live-worker',
  };
  const resolveParent = (_deps, input) => {
    const id = table[input] || '';
    return id
      ? { parent_ctm_session_id: id, parent_resolution: 'owner' }
      : { parent_ctm_session_id: '', parent_resolution: 'unresolved' };
  };
  const { service } = sessionService({
    world, sessions, ownerRows, workerRows: new Set(['ctm-worker']), resolveParent, getOrigin: async () => null,
  });

  const binding = await service.resolveBinding({ agentSessionId: 'thread-1' });
  assert.deepEqual(binding, { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, source: 'sole', revision: 5 });
  assert.deepEqual(Object.keys(binding).sort(), ['accountId', 'ctmSessionId', 'machineId', 'revision', 'source']);

  await assert.rejects(service.resolveBinding({ agentSessionId: 'nobody' }), (error) => error.code === 'account_required');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-gone' }), (error) => error.code === 'context_unavailable');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-stub' }), (error) => error.code === 'context_unavailable');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-remote' }), (error) => error.code === 'account_machine_mismatch');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-worker' }), (error) => error.code === 'account_required');
  await assert.rejects(service.resolveBinding({ agentSessionId: 'ctm-live-worker' }), (error) => error.code === 'account_required');
  await assert.rejects(service.resolveBinding({ agentSessionId: '' }), (error) => error.code === 'invalid_argument');
});
test('service: an active launch capture is authoritative, including an unbound one', async () => {
  const world = worldFixture({
    revision: 9,
    accounts: [providerAccount(ACCOUNT_A, 'octocat'), providerAccount(ACCOUNT_B, 'hubber')],
    bindings: { machine: ACCOUNT_A },
  });
  const sessions = new Map([['ctm-1', {
    cwd: '/repo',
    _githubAccountContext: { accountId: ACCOUNT_B, machineId: MACHINE_1, source: 'session', revision: 3 },
  }]]);
  const resolveParent = () => ({ parent_ctm_session_id: 'ctm-1', parent_resolution: 'owner' });
  const { service } = sessionService({ world, sessions, resolveParent, getOrigin: async () => null });

  // The running launch's own capture answers -- with the CAPTURED revision, not the new global one.
  assert.equal((await service.resolveBinding({ agentSessionId: 'thread-1' })).revision, 3);
  // ...but current metadata is still consulted: a now-disabled account is refused.
  world.accounts[1].enabled = false;
  await assert.rejects(service.resolveBinding({ agentSessionId: 'thread-1' }), (error) => error.code === 'account_disabled');

  // An account that vanished from the current world is unknown, never silently swapped.
  sessions.set('ctm-1', {
    cwd: '/repo',
    _githubAccountContext: { accountId: ACCOUNT_C, machineId: MACHINE_1, source: 'session', revision: 3 },
  });
  await assert.rejects(service.resolveBinding({ agentSessionId: 'thread-1' }), (error) => error.code === 'account_unknown');

  // An ACTIVE UNBOUND launch stays unbound even though a machine default exists now.
  sessions.set('ctm-1', {
    cwd: '/repo',
    _githubAccountContext: { accountId: null, machineId: MACHINE_1, source: null, revision: null },
  });
  assert.deepEqual(await service.resolveBinding({ agentSessionId: 'thread-1' }),
    { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: null, source: null, revision: null });

  // No active context (a resume): the desired selector answers, with the current world revision.
  sessions.set('ctm-1', { cwd: '/repo' });
  const resumed = sessionService({
    world,
    sessions,
    resolveParent,
    getOrigin: async () => null,
    settings: { [sessionSelectorKey('ctm-1')]: { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A } },
  });
  assert.deepEqual(await resumed.service.resolveBinding({ agentSessionId: 'thread-1' }),
    { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, source: 'session', revision: 9 });
  // A session with no selector and no project uses the machine default (never an invented project).
  const unbound = sessionService({ world, sessions, resolveParent, getOrigin: async () => null });
  assert.deepEqual(await unbound.service.resolveBinding({ agentSessionId: 'thread-1' }),
    { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, source: 'machine', revision: 9 });
});
