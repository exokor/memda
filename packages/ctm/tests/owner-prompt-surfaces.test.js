'use strict';

// The owner view.
//
// One test per site: feed a surface ONE owner prompt and ONE session-origin row (a CTM delivery
// stored the legacy way — `kind='user_prompt'`, `provenance='human'`, text starting
// `[program <label>] N update …` — and prove only the owner's is chosen, labelled, counted or
// displayed. Fixture ids are invented (`abc123`, `cafebabe`).
//
// Sites whose function is not exported (an IIFE, or inline in public/index.html) are pinned at the
// source, the same way tests/main-loop-restart-regressions.test.js pins server wiring: the assertion
// names the exact call the site makes. Everything Node can require is driven for real instead.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const turnIndex = require('../lib/conversation-turn-index');
const sessionPromptIndex = require('../lib/session-prompt-index');
const sessionTimelineSummary = require('../lib/session-timeline-summary');
const sessionStreamApi = require('../lib/api/session-stream');
const recentCatalog = require('../lib/recent-catalog-query');
const rowCursorRegistry = require('../lib/row-cursor-registry');
const canonicalConversations = require('../lib/canonical-conversations-query');
const sessionSearchQuery = require('../lib/session-search-query');
const MessageOrigin = require('../public/js/core/message-origin');
const dbState = require('../db/state');
const tempDb = require('./helpers/temp-db');

const Database = loadSqliteDriver({ source: 'owner-prompt-surfaces-test' });
const ROOT = path.join(__dirname, '..');
const SESSION = 'abc123';

// 3's legacy shape: CTM typed this delivery into the terminal before the store stamped provenance.
const DELIVERY_TEXT = '[program merge] 1 update ──\n== the machine typed this ==';
const OWNER_TEXT = 'make the owner view show only my prompts';
// The harness block Claude Code persists as a bare `role="user"` row — the shape that
// became many session titles as the underscore-stripped `<recommendedplugins>`.
const ENVELOPE_FIRST_MESSAGE = '<recommended_plugins>\n- claude-api\n</recommended_plugins>';

let seq = 0;
function item(overrides = {}) {
  seq += 1;
  return {
    stableKey: `k${seq}`,
    sessionId: SESSION,
    turnId: `turn-${seq}`,
    kind: 'assistant_final',
    text: `body ${seq}`,
    provenance: '',
    provider: 'claude',
    model: null,
    createdAtMs: 1_700_000_000_000 + seq,
    positionKey: String(seq).padStart(6, '0'),
    ...overrides,
  };
}

function cursor() {
  seq += 1;
  return {
    sourceId: 'claude:transcript',
    provider: 'claude',
    sourceFingerprint: `fp-${seq}`,
    byteOffset: seq,
    sourceSize: 10_000,
    parserVersion: 1,
  };
}

/** A real v2 store in a temp dir: one owner turn, then one typed-in CTM delivery turn. */
function storeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-prompts-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  ensureConversationStoreV2(db);
  const owner = item({ turnId: 'turn-owner', kind: 'user_prompt', provenance: 'human', text: OWNER_TEXT });
  const answer = item({ turnId: 'turn-owner', kind: 'assistant_final', text: 'answer one' });
  const delivery = item({ turnId: 'turn-delivery', kind: 'user_prompt', provenance: 'human', text: DELIVERY_TEXT });
  const deliveryAnswer = item({ turnId: 'turn-delivery', kind: 'assistant_final', text: 'answer two' });
  commitConversationBatchV2(db, { items: [owner, answer, delivery, deliveryAnswer], cursor: cursor(), nowMs: 1_700_000_100_000 });
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, owner, delivery };
}

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/**
 * A real v2 store written with RAW SQL, for the count surfaces. The machine-stamped
 * `kind='user_prompt'` row is deliberate and unreachable through the writer (admission drops it —
 * packages/shared/conversation-admission.js:189-191 — so every stored user_prompt is `human`): the
 * predicate is a guard for the store shape, and this fixture is how its meaning is pinned. The rows
 * go in directly, which also fires the FTS triggers needs.
*/
function rawStoreFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-prompts-raw-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  ensureConversationStoreV2(db);
  const insert = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,created_at_ms)
    VALUES (?,?,?,?,?,X'01',?,?,?)`);
  const place = db.prepare('INSERT INTO conversation_item_placement_v2 (session_id,stable_key,position_key,visible) VALUES (?,?,?,1)');
  const rows = [
    ['k1', 'turn-owner', 'user_prompt', OWNER_TEXT, 'human', 1],
    ['k2', 'turn-delivery', 'user_prompt', DELIVERY_TEXT, 'human', 2],
    ['k3', 'turn-machine', 'user_prompt', 'Another Claude session sent a message: quantumbadger', 'peer', 3],
  ];
  for (const [key, turn, kind, text, provenance, position] of rows) {
    insert.run(key, SESSION, turn, kind, text, provenance, 'claude', 1_700_000_000_000 + position);
    place.run(SESSION, key, String(position).padStart(6, '0'));
  }
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db };
}

// The outline row of a session-origin turn says "Session update · <sender>".
test('selectOutline labels a session-origin prompt and keeps the owner prompt raw', (t) => {
  const { db } = storeFixture(t);
  const outline = turnIndex.selectOutline(db, SESSION);
  assert.equal(outline.length, 2);
  assert.equal(outline[0].promptPreview, OWNER_TEXT);
  assert.equal(outline[1].promptPreview, 'Session update · program merge');
});

// The same rule for outline rows minted from live turns.
test('_extendConversationOutline labels a live session-origin turn, same rule as the server', () => {
  globalThis.messageOrigin = MessageOrigin.messageOrigin; // the browser global index.html loads
  try {
    const convView = { _ctmOutlineRows: [] };
    const StreamView = require('../public/js/stream-view');
    StreamView._extendConversationOutline(convView, [
      { turnId: 'turn-owner', ordinal: 0, kind: 'human', prompt: { text: OWNER_TEXT, provenance: 'human' }, startedAtMs: 1 },
      { turnId: 'turn-delivery', ordinal: 1, kind: 'human', prompt: { text: DELIVERY_TEXT, provenance: 'human' }, startedAtMs: 2 },
    ]);
    assert.deepEqual(convView._ctmOutlineRows.map((row) => row.promptPreview),
      [OWNER_TEXT, 'Session update · program merge']);
  } finally {
    delete globalThis.messageOrigin;
  }
});

// The review prompt navigator (and its list, which iterates the same array).
test('the review prompt navigator skips the update turns it excludes', () => {
  const html = readSource('public/index.html');
  assert.match(html, /container\.querySelectorAll\('\.prompt-turn:not\(\.setup-turn\):not\(\.session-update-turn\)'\)/);
  // The list renders `_reviewPromptEls`, so follows from with no second filter.
  assert.match(html, /for \(let i = _reviewPromptEls\.length - 1; i >= 0; i--\)/);
  // …and the class the selector excludes is the one an update turn really carries.
  assert.match(readSource('public/js/core/session-update-runs.js'),
    /'<section class="prompt-turn conversation-turn session-update-turn"'/);
});

// The composer ↑ history seeds the owner's prompts only.
test('seedInputHistoryFromMessages keeps the owner prompt and drops the typed-in delivery', () => {
  const sandbox = loadMemdaSession();
  const ws = {
    messages: [{ role: 'user', content: DELIVERY_TEXT }, { role: 'user', content: OWNER_TEXT }],
    inputHistory: [],
  };
  sandbox.window.MemdaSession._seedInputHistoryFromMessagesForTest(ws);
  // Array.from + String: the list was built inside the vm realm, so both its Array and its String
  // prototypes are the sandbox's — deepStrictEqual compares prototypes and would reject them.
  assert.deepEqual(Array.from(ws.inputHistory, (entry) => String(entry)), [OWNER_TEXT]);
});

// `isMemdaPromptMessage` (the "is this a prompt?" predicate behind prompt navigation).
// memda-session.js is an IIFE with no seam for it, so the wiring is pinned at the source and the
// predicate it now calls is exercised directly.
test('isMemdaPromptMessage asks the origin predicate', () => {
  const src = readSource('public/js/memda-session.js');
  assert.match(src,
    /function isMemdaPromptMessage\(msg\) \{\s*\n\s*return !!\(msg && msg\.role === 'user' && \(typeof isOwnerPrompt !== 'function' \|\| isOwnerPrompt\(\{ role: 'user', text: memdaMessageText\(msg\) \}\)\)\);/);
  assert.equal(MessageOrigin.isOwnerPrompt({ role: 'user', text: OWNER_TEXT }), true);
  assert.equal(MessageOrigin.isOwnerPrompt({ role: 'user', text: DELIVERY_TEXT }), false);
});

// The prompt index (Queue Builder) takes provenance='human' rows and then the text rule.
test('loadUserPromptRows drops the legacy delivery that carries provenance=human', (t) => {
  const db = new Database(':memory:');
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (session_id TEXT, stable_key TEXT, kind TEXT, provenance TEXT, text TEXT, created_at_ms INTEGER);
    CREATE TABLE conversation_item_placement_v2 (session_id TEXT, stable_key TEXT, position_key TEXT, visible INTEGER);
  `);
  const insert = db.prepare('INSERT INTO conversation_text_items_v2 VALUES (?,?,?,?,?,?)');
  const place = db.prepare('INSERT INTO conversation_item_placement_v2 VALUES (?,?,?,1)');
  insert.run(SESSION, 'k1', 'user_prompt', 'human', OWNER_TEXT, 1);
  place.run(SESSION, 'k1', '0001');
  insert.run(SESSION, 'k2', 'user_prompt', 'human', DELIVERY_TEXT, 2);
  place.run(SESSION, 'k2', '0002');
  insert.run(SESSION, 'k3', 'user_prompt', 'peer', 'Another Claude session sent a message: hi', 3);
  place.run(SESSION, 'k3', '0003');
  const { prompts } = sessionPromptIndex.loadUserPromptRows(db, [SESSION]);
  assert.deepEqual(prompts.map((row) => row.text), [OWNER_TEXT]);
});

// The session row's display text ("last prompt" / title). sessionDisplayText now
// delegates to titleViewText; the origin refusal for an OLD payload lives in the ONE legacy reader,
// legacyTitleView in public/js/core/session-selectors.js (index.html no longer re-derives it).
test('sessionDisplayText refuses a first message the origin predicate rates session', () => {
  const src = readSource('public/js/core/session-selectors.js');
  for (const field of ['firstMessage', 'displayTitle', 'aiTitle']) {
    assert.match(src,
      new RegExp(`typeof isOwnerPrompt === 'function' && !isOwnerPrompt\\(\\{ role: 'user', text: s\\.${field} \\|\\| '' \\}\\)`));
  }
  assert.equal(MessageOrigin.isOwnerPrompt({ role: 'user', text: OWNER_TEXT }), true);
  assert.equal(MessageOrigin.isOwnerPrompt({ role: 'user', text: DELIVERY_TEXT }), false);
});

// The tooltip's "current task" / prompt fields.
test('the tooltip routes currentTask.text / displayPrompt / lastPrompt through the test', () => {
  const src = readSource('public/js/stream-view.js');
  assert.match(src, /const _ownerOriginPromptText = \(text\) => \(typeof isOwnerPrompt === 'function' && !isOwnerPrompt\(\{ role: 'user', text: text \|\| '' \}\) \? '' : text\);/);
  assert.match(src, /text: _ownerOriginPromptText\(summary\.currentTask\.text\)/);
  assert.match(src, /_ownerOriginPromptText\(summary\?\.displayPrompt\) \|\| _ownerOriginPromptText\(summary\?\.lastPrompt\)/);
  assert.match(src, /_ownerOriginPromptText\(summary\.displayPrompt\) \|\| _ownerOriginPromptText\(summary\.lastPrompt\)/);
});

// LatestPrompt / displayPrompt / currentTask of the timeline summary.
test('summarizeMessagesForTimeline chooses the owner prompt, not the delivery', () => {
  const summary = sessionTimelineSummary.summarizeMessagesForTimeline([
    { role: 'user', text: OWNER_TEXT, timestamp: '2026-11-15T10:00:00.000Z' },
    { role: 'assistant', text: 'answer one', timestamp: '2026-11-15T10:00:01.000Z' },
    { role: 'user', text: DELIVERY_TEXT, timestamp: '2026-11-15T10:00:02.000Z' },
  ], { sessionId: SESSION });
  assert.equal(summary.latestPrompt.text, OWNER_TEXT);
  assert.equal(summary.displayPrompt, OWNER_TEXT);
  assert.equal(summary.currentTask.text, OWNER_TEXT);
});

// The cold /summary fallback path.
test('handleSessionSummary cold fallback picks the owner prompt', async () => {
  const resolved = [];
  const stream = {
    _cleanUserText: (value) => String(value || '').trim(),
  };
  sessionStreamApi.configure({
    serverConfig: { CTM_TEST_DIAGNOSTICS: '0', DEV_CTM_PORT: '4567' },
    getSessionStream: () => stream,
    resolveSessionTimelineIdentity: (sessionId) => ({ sessionId, conversationSourceIds: [sessionId] }),
    hotSummaryForSession: () => null,
    fetchSessionConversationMetaOffThread: async () => ({ ctm_session_id: SESSION, messages_len: 2, first_message: '', last_user_content: '' }),
    fetchSessionSummaryPageOffThread: async () => ({
      messages: [{ role: 'user', text: OWNER_TEXT }, { role: 'user', text: DELIVERY_TEXT }],
    }),
    sendJsonResponse: (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); },
    publicTimelineIdentity: (identity) => identity,
    warn: (...args) => resolved.push(args),
  });
  const res = { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body || ''); } };
  await sessionStreamApi.handleSessionSummary({ method: 'GET' }, res, new URL(`http://localhost/api/sessions/${SESSION}/summary`), { 1: SESSION });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).lastPrompt, OWNER_TEXT);
});

// The row-cursor snapshot's "user prompt" statistics.
test('row cursor snapshots count only owner prompt rows', (t) => {
  const { db } = rawStoreFixture(t);
  rowCursorRegistry.clear();
  const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: [SESSION] }).get(SESSION);
  assert.equal(snapshot.userPromptCount, 2, 'the owner prompt and the legacy delivery, not the machine-stamped row');
});

// The canonical conversation list's user_msg_count.
test('canonical conversation counts drop the machine-stamped row', (t) => {
  const { db } = rawStoreFixture(t);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT, ctm_session_id TEXT, project_path TEXT, cwd TEXT, title TEXT, created_at TEXT, provider TEXT);
    CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, project_path TEXT, provider TEXT, model_provider TEXT, modified_at TEXT, updated_at TEXT, created_at TEXT, user_msg_count INTEGER, first_message TEXT, hostname TEXT, title TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT, git_branch TEXT, file_size INTEGER, model TEXT, model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, jsonl_path TEXT, provider_resume_id TEXT, thread_source TEXT, parent_agent_session_id TEXT, project_entry TEXT, slug TEXT, agent_nickname TEXT, agent_role TEXT, created_at_ms INTEGER);
    INSERT INTO ctm_sessions (id, ctm_session_id, project_path, cwd, title, created_at, provider) VALUES ('abc123','abc123','/p','/p','T','2026-11-15T09:00:00Z','claude');
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, project_path, provider, modified_at) VALUES ('abc123','abc123','/p','claude','2026-11-15T10:00:00Z');
  `);
  const rows = canonicalConversations.queryCanonicalSessionConversations(db, { allDevices: true, countsFromRows: true });
  const row = rows.find((entry) => entry.ctm_session_id === SESSION);
  assert.ok(row, 'the session is listed');
  assert.equal(row.user_msg_count, 2, 'owner prompt + legacy delivery; the machine-stamped row is not a user message');
});

// The message-search hit's role label.
test('message FTS rows label a machine-stamped row as not-user', (t) => {
  const { db } = rawStoreFixture(t);
  const hits = sessionSearchQuery.queryMessageFtsRows(db, 'quantumbadger', 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].role, 'assistant', 'only a human/unstamped prompt row is a "user" hit');
  const ownerHits = sessionSearchQuery.queryMessageFtsRows(db, 'make the owner view', 10);
  assert.equal(ownerHits.length, 1);
  assert.equal(ownerHits[0].role, 'user');
});

// The catalog title's firstMessage fallback.
//
// The local `pickDisplayTitle`/`_humanTitle` are DELETED. The production catalog path is
// `recentCatalog.mapRecentSessionRow`, which applies the owner predicate to `first_message`
// (`_ownerFirstMessage`) and then the ONE resolver (`resolveTitleView`), exposing the result as
// `displayTitle`. These tests drive that production function — the resolver alone carries no gate,
// so it is the catalog (not the resolver) that turns a delivery/envelope `first_message` into a miss.
function catalogDisplayTitle(row) {
  return recentCatalog.mapRecentSessionRow(
    { id: SESSION, agent_session_id: SESSION, provider: 'claude', agent_sessions: [], ...row },
    {},
  ).displayTitle;
}

test('the catalog title skips a first message that is a delivery', () => {
  assert.equal(catalogDisplayTitle({
    rename_name: '', title: '', first_message: DELIVERY_TEXT, last_user_content: OWNER_TEXT, first_assistant_text: '',
  }), OWNER_TEXT);
  assert.equal(catalogDisplayTitle({
    rename_name: '', title: '', first_message: OWNER_TEXT, last_user_content: 'other', first_assistant_text: '',
  }), OWNER_TEXT);
  const src = readSource('lib/recent-catalog-query.js');
  assert.match(src, /firstMessage: _ownerFirstMessage\(agent\?\.first_message\) \|\| _ownerFirstMessage\(facts\?\.firstMessage\) \|\| ''/);
  // The row's own first message is hoisted to a local so the ONE
  // resolver and the payload read the SAME value — a migrated row cannot resolve a title the payload
  // does not expose.
  assert.match(src, /const firstMessage = _ownerFirstMessage\(row\.first_message\) \|\| primary\?\.firstMessage \|\| ''/);
  assert.match(src, /first_message: firstMessage/);
});

// A harness envelope stored as the first message is not the
// owner's, so the catalog falls through to the next human text. `_ownerFirstMessage` asks the
// predicate, which now rates `<recommended_plugins>` (either spelling) `system`, not `owner`.
test('the catalog title skips a harness-envelope first message and names the next human message', () => {
  const ENVELOPE = '<recommended_plugins>\n- claude-api\n</recommended_plugins>';
  assert.equal(catalogDisplayTitle({
    rename_name: '', title: '', first_message: ENVELOPE, last_user_content: OWNER_TEXT, first_assistant_text: '',
  }), OWNER_TEXT);
  // The run-together spelling the harness also emits.
  assert.equal(catalogDisplayTitle({
    rename_name: '', title: '', first_message: '<recommendedplugins>[]</recommendedplugins>', last_user_content: OWNER_TEXT, first_assistant_text: '',
  }), OWNER_TEXT);
  // A real owner first message is still the title (unchanged).
  assert.equal(catalogDisplayTitle({
    rename_name: '', title: '', first_message: OWNER_TEXT, last_user_content: 'other', first_assistant_text: '',
  }), OWNER_TEXT);
});

// The first_message side was fixed but the
// read side still returned a STORED envelope title first, so rows whose
// `agent_sessions.title`/`ctm_sessions.title` is the underscore-stripped `<recommendedplugins>`
// displayed it. There is no backfill: the stored title is classified on read and the row falls
// through to the next candidate.
const STORED_ENVELOPE_TITLE = '<recommendedplugins>';

test('a stored envelope title is not displayed; the row falls through to the real prompt', () => {
  const base = { rename_name: '', first_message: ENVELOPE_FIRST_MESSAGE, last_user_content: OWNER_TEXT, first_assistant_text: '' };
  assert.equal(catalogDisplayTitle({ ...base, title: STORED_ENVELOPE_TITLE }),
    OWNER_TEXT, 'the stored envelope title is skipped for the last user content');
  // The underscored spelling of the same envelope is skipped too.
  assert.equal(catalogDisplayTitle({ ...base, title: ENVELOPE_FIRST_MESSAGE }),
    OWNER_TEXT);
  // A stored title is displayed only when its RANK is > 0, so a real stored title names its source.
  assert.equal(catalogDisplayTitle({ ...base, title: 'Rename the widget panel', title_source: 'user' }),
    'Rename the widget panel');
  // A legacy `user_renamed = 1` row ranks 50 whatever its title_source holds, so it wins outright.
  assert.equal(catalogDisplayTitle({ ...base, title: 'Rename the widget panel', user_renamed: 1 }),
    'Rename the widget panel');
});

test('the recent-catalog projection blanks an envelope title for title/aiTitle/displayTitle', () => {
  const session = recentCatalog.mapRecentSessionRow({
    id: SESSION,
    agent_session_id: SESSION,
    provider: 'claude',
    title: STORED_ENVELOPE_TITLE,
    first_message: ENVELOPE_FIRST_MESSAGE,
    last_user_content: OWNER_TEXT,
    user_msg_count: 2,
    agent_sessions: [],
  }, {});
  assert.equal(session.title, '', 'the stored envelope never reaches the response title');
  assert.equal(session.aiTitle, '', 'nor aiTitle (the client prefers it over displayTitle)');
  assert.equal(session.displayTitle, OWNER_TEXT, 'the row displays the real prompt');
});

// The same rule on the canonical conversation list. Its SQL COALESCE still prefers the
// stored title; the guard is applied in JS after the read, so the two lists cannot disagree.
test('canonical conversations drop a stored envelope title for the next candidate', (t) => {
  const { db } = rawStoreFixture(t);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT, ctm_session_id TEXT, project_path TEXT, cwd TEXT, title TEXT, created_at TEXT, provider TEXT);
    CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, project_path TEXT, provider TEXT, model_provider TEXT, modified_at TEXT, updated_at TEXT, created_at TEXT, user_msg_count INTEGER, first_message TEXT, hostname TEXT, title TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT, git_branch TEXT, file_size INTEGER, model TEXT, model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, jsonl_path TEXT, provider_resume_id TEXT, thread_source TEXT, parent_agent_session_id TEXT, project_entry TEXT, slug TEXT, agent_nickname TEXT, agent_role TEXT, created_at_ms INTEGER);
    INSERT INTO ctm_sessions (id, ctm_session_id, project_path, cwd, title, created_at, provider)
      VALUES ('abc123','abc123','/p','/p','${STORED_ENVELOPE_TITLE}','2026-11-15T09:00:00Z','claude');
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, project_path, provider, model_provider, modified_at, title, first_message, last_user_content)
      VALUES ('abc123','abc123','/p','claude','anthropic','2026-11-15T10:00:00Z','${STORED_ENVELOPE_TITLE}','${ENVELOPE_FIRST_MESSAGE}','${OWNER_TEXT}');
  `);
  const rows = canonicalConversations.queryCanonicalSessionConversations(db, { allDevices: true, countsFromRows: true });
  const row = rows.find((entry) => entry.ctm_session_id === SESSION);
  assert.ok(row, 'the session is listed');
  assert.equal(row.title, OWNER_TEXT, 'the stored envelope title falls through to the real prompt');
});

// The sync importer
// (session-utils/parts/01-push-memda.js#parseSessionFile) took the FIRST role="user" row with no
// provenance test, so a harness envelope became `agent_sessions.first_message` and — after the
// title's markdown strip removed the underscore — the session title `<recommendedplugins>`. It now
// asks the same predicate the display parser (lib/session-display-metadata.js) asks.
test('parseSessionFile stores the owner prompt, not the harness envelope, as the first message and title', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp7b-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture-abc123.jsonl');
  const line = (entry) => JSON.stringify(entry);
  fs.writeFileSync(file, [
    line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: ENVELOPE_FIRST_MESSAGE }] }, uuid: 'u1', timestamp: '2026-11-20T00:00:00.000Z', cwd: dir, version: '2.1.329', gitBranch: 'main' }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: OWNER_TEXT }] }, uuid: 'u2', timestamp: '2026-11-20T00:00:01.000Z', cwd: dir, version: '2.1.329', gitBranch: 'main' }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'claude-sonnet-4-5' }, uuid: 'a1', timestamp: '2026-11-20T00:00:02.000Z', cwd: dir }),
  ].join('\n') + '\n');
  const parsed = require('../session-utils').parseSessionFile(file, dir, '');
  assert.equal(parsed.firstMessage, OWNER_TEXT, 'the envelope row never becomes the imported first message');
  assert.equal(parsed.title, OWNER_TEXT, 'and the derived title is the real prompt, not <recommendedplugins>');
  assert.equal(parsed.userMsgCount, 2, 'every user row is still counted');
});

// The v2→agent_sessions first_message backfill
// (db/parts/28-get-session-4.js, the `firstUserMessage` query). It took the FIRST
// `kind='user_prompt'` row with no provenance test at all, so a session-origin row could become a
// session's DURABLE first_message — the one field the session table keeps when the conversation is
// gone. It now carries the same `AND provenance IN ('human','')` predicate as every other owner-only
// SQL site.
//
// The REAL db.js export table is driven (db/state.__module, the tests/existing-session-ids.test.js
// pattern) so the production statement, not a copy of it, is what runs — and this file stays
// unit-tier: it never spells require('../db'), the tier classifier's integration signal.
test('the first_message backfill skips a machine-stamped first row and keeps the owner prompt', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const agentSessionId = 'owner-repair-agent';
    // The stale alias the repair exists to fix (a third, unrelated text), so the repair really runs
    // and the assertion below can name WHICH conversation row it wrote into `first_message`.
    db.upsertSession(SESSION, {
      provider: 'codex',
      agentSessionId,
      title: '',
      firstMessage: 'stale alias from an older rollout',
      userMsgCount: 0,
    });
    // A machine-stamped `user_prompt` row FIRST (the store shape guards — admission drops
    // it today, so this is the shape, not the writer), then the owner's own prompt.
    const items = db.dbFor('conversation_text_items_v2');
    const insert = items.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,created_at_ms)
      VALUES (?,?,?,?,?,X'01',?,?,?)`);
    const place = items.prepare('INSERT INTO conversation_item_placement_v2 (session_id,stable_key,position_key,visible) VALUES (?,?,?,1)');
    insert.run('k1', SESSION, 'turn-machine', 'user_prompt', DELIVERY_TEXT, 'peer', 'codex', 1);
    place.run(SESSION, 'k1', '000001');
    insert.run('k2', SESSION, 'turn-owner', 'user_prompt', OWNER_TEXT, 'human', 'codex', 2);
    place.run(SESSION, 'k2', '000002');

    const result = db.repairCodexSessionMetadataFromConversations({ dryRun: false });
    assert.equal(result.repaired, 1, 'the stale first_message is repaired from the owner prompt');
    const agent = db.dbFor('agent_sessions')
      .prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId);
    assert.equal(agent.first_message, OWNER_TEXT,
      'the machine-stamped first row is skipped; the next owner row is the durable first message');
  });
});

/** memda-session.js is an IIFE (no module.exports): the sandbox pattern of
 *  tests/memda-input-history-attachments.test.js, plus message-origin.js loaded first so the
 *  `typeof isOwnerPrompt === 'function'` guard sees the real predicate. */
function loadMemdaSession() {
  const code = fs.readFileSync(path.join(ROOT, 'public/js/memda-session.js'), 'utf8');
  const originCode = fs.readFileSync(path.join(ROOT, 'public/js/core/message-origin.js'), 'utf8');
  const registryCode = fs.readFileSync(path.join(ROOT, 'public/js/memda-history-request-registry.js'), 'utf8');
  const operationCode = fs.readFileSync(path.join(ROOT, 'public/js/memda-history-operation-controller.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const sandbox = {
    window: {},
    document: new Proxy({}, { get: () => noopProxy }),
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (value) => value, DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(originCode, sandbox);
  sandbox.isOwnerPrompt = sandbox.window.isOwnerPrompt;
  sandbox.messageOrigin = sandbox.window.messageOrigin;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(operationCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox;
}

// The SAME `first_message` backfill, one layer
// deeper: its candidate SELECT used to filter `provider = 'codex'`, so a CTM-created CLAUDE session
// — which the create path writes with an EMPTY first_message (db/parts/26-upsert-session.js) even
// though its first human prompt is in Conversation Store v2 — was never a candidate. On a dev
// instance the old predicate matched only codex rows while the widened one also matched claude rows
// with first_message='', so those sessions were invisible to the auto-title read
// (lib/session-title/candidates.js, which gates on `first_message != ''`) forever. Driven through the
// REAL db.js export table, unit tier.
test('a claude row with an empty first_message is backfilled from the conversation store', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const core = db.dbFor('ctm_sessions');
    const firehose = db.dbFor('conversation_text_items_v2');
    const FIRST_MESSAGE = 'explain what a semaphore is in one short paragraph';

    core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, title_status_reason, user_renamed)
      VALUES ('r3-claude', 'claude', 'Claude Code: /repo', '', '', '', 0)
    `).run();
    // Both derived caches are empty/stale — exactly the dev-instance shape.
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count, modified_at)
      VALUES ('r3-claude-agent', 'r3-claude', 'claude', '', 0, '2026-11-30T10:00:00.000Z')
    `).run();

    const key = 'r3-claude:turn-1:user';
    firehose.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, provenance, created_at_ms)
      VALUES (?, 'r3-claude', 'turn-1', 'user_prompt', ?, ?, 'claude', 'human', 1)
    `).run(key, FIRST_MESSAGE, Buffer.from('h-r3-claude'));
    firehose.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES ('r3-claude', ?, '0001', 1)
    `).run(key);

    const result = db.repairCodexSessionMetadataFromConversations({ dryRun: false });
    assert.ok(result.rows.some((r) => r.ctm_session_id === 'r3-claude'), 'the claude row is a candidate');

    const agent = core.prepare('SELECT first_message, user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get('r3-claude-agent');
    assert.strictEqual(agent.first_message, FIRST_MESSAGE, 'first_message is filled from the conversation store');
    assert.strictEqual(agent.user_msg_count, 1, 'the stale 0 becomes at least one turn');

    // The stored title is neither a prompt fallback nor a command, so it is KEPT — only the
    // provenance is stamped (rank 0, so the auto-title read still offers the row as `kind: first`).
    const ctm = core.prepare('SELECT title, title_source, title_status_reason FROM ctm_sessions WHERE id = ?').get('r3-claude');
    assert.strictEqual(ctm.title, 'Claude Code: /repo', 'a plain default title is never blanked');
    assert.strictEqual(ctm.title_source, 'repair');
    assert.strictEqual(ctm.title_status_reason, 'first_message_backfilled');
  });
});

// The negative arm: a claude row whose store holds NO visible human prompt stays untouched
// (the store read is the real gate — `conversationFirstMessage === ''` skips the row).
test('a store with no visible human prompt leaves the claude row alone', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const core = db.dbFor('ctm_sessions');
    const firehose = db.dbFor('conversation_text_items_v2');

    core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, user_renamed)
      VALUES ('r3-empty', 'claude', 'Claude Code: /repo', '', '', 0)
    `).run();
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count)
      VALUES ('r3-empty-agent', 'r3-empty', 'claude', '', 0)
    `).run();
    // The only store row is INVISIBLE (visible = 0), so it is not the owner's first message.
    const key = 'r3-empty:turn-1:user';
    firehose.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, provenance, created_at_ms)
      VALUES (?, 'r3-empty', 'turn-1', 'user_prompt', 'hidden prompt', ?, 'claude', 'human', 1)
    `).run(key, Buffer.from('h-r3-empty'));
    firehose.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES ('r3-empty', ?, '0001', 0)
    `).run(key);

    db.repairCodexSessionMetadataFromConversations({ dryRun: false });
    const agent = core.prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get('r3-empty-agent');
    assert.strictEqual(agent.first_message, '', 'an invisible store row never becomes first_message');
  });
});

/** The core handle the candidate read's own statement resolves to. In production the read-pool
 *  worker passes its flip-aware routed proxy (`workers/read-pool-worker/parts/02-parse-json.js`
 *  `_readonlyRoutedDb`), which routes EACH prepare by the tables its SQL names: the candidate
 *  statement below names only `agent_sessions`/`ctm_sessions`, so it goes to core, and
 *  `_recentPrompts` (the store half) is its own prepare that routes to the firehose/base file. This
 *  test asserts the candidate statement's own columns, so the core handle IS the production target;
 *  the store half is covered by tests-integration/title-fallback.test.js's in-memory harness. */
function candidateConn(db) { return db.dbFor('ctm_sessions'); }

// The SAME derived columns, one layer up: WHO refreshes them while the
// process is RUNNING. Until this round the single owner above was reached only from the boot repair
// (workers/db-owner-worker 'runBootRepairs') and from `GET /api/sessions?rescan=1`
// (server/parts/17-schedule-recent.js `_scheduleRecentSessionsFullRescan`), so a session CTM created
// after boot kept `first_message=''` / `user_msg_count=0` for the life of the process — and
// lib/session-title/candidates.js gates its 'first' candidates on BOTH columns, so the session was
// invisible to the title pass no matter how much the owner typed in it. The live lanes see the
// prompts (the 10-min jsonl-reconciliation parse produces firstMessage/userMsgCount) but its
// EXISTING-file branch drops them: lib/session-jobs.js `refreshExistingMetadata` sends only
// file_size/modified_at, and a CTM-created session is claimed by its tab before the scan ever parses
// it as a new file.
//
// `session-metadata-repair` (lib/session-jobs.js: 60 s, dispatched before the auto-title tick) now
// calls the same owner through the EXISTING generic db-owner mutation lane — `runDbMutation` with
// action `repairCodexSessionMetadataFromConversations` (lib/db-owner-op-registry.js runDbMutation,
// workers/db-owner-worker/parts/02-run-op.js) — so there is no new op-registry entry. This test runs
// exactly what that op runs — the production function, through the real db.js export table — and then
// asks the REAL candidate read whether the row is offered.
test('one tick of the metadata repair makes a post-boot session a title candidate, and its count keeps up', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const { readTitleCandidates } = require('../lib/session-title/candidates');
    const conn = candidateConn(db);

    const ID = 'r4-post-boot';
    const AGENT = 'r4-post-boot-agent';
    const FIRST = 'explain what a spinlock is in one short paragraph';
    const SECOND = 'now compare it with a mutex';

    const core = db.dbFor('ctm_sessions');
    core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, user_renamed)
      VALUES (?, 'claude', 'Claude Code: /repo', '', '', 0)
    `).run(ID);
    // The post-boot shape: the create path wrote NO firstMessage and a 0 count.
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count, modified_at)
      VALUES (?, ?, 'claude', '', 0, ?)
    `).run(AGENT, ID, new Date().toISOString());

    const store = db.dbFor('conversation_text_items_v2');
    const insert = store.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, provenance, created_at_ms)
      VALUES (?, ?, ?, 'user_prompt', ?, X'01', 'claude', 'human', ?)
    `);
    const place = store.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, ?, ?, 1)
    `);
    const prompt = (turn, text) => {
      const key = `${ID}:turn-${turn}:user`;
      insert.run(key, ID, `turn-${turn}`, text, turn);
      place.run(ID, key, `00000${turn}`);
    };
    prompt(1, FIRST);

    // BEFORE the tick: the store holds the prompt and the two columns are still the stale ones the
    // create path wrote, so the pass cannot see the session. This is the failure being fixed.
    assert.ok(!readTitleCandidates(conn, { limit: 20 }).rows.some((r) => r.id === ID),
      'with stale derived columns the post-boot session is not offered');

    // ONE TICK — the body of the op lib/session-jobs.js dispatches every 60 s.
    const first = db.repairCodexSessionMetadataFromConversations({ limit: 200 });
    assert.ok(first.repaired >= 1, 'the tick repaired at least this row');

    const offered = readTitleCandidates(conn, { limit: 20 }).rows.find((r) => r.id === ID);
    assert.ok(offered, 'after one tick the post-boot session is a title candidate');
    assert.strictEqual(offered.kind, 'first');
    assert.strictEqual(offered.firstPrompt, FIRST, 'the store prompt is the candidate first prompt');
    assert.strictEqual(offered.userMsgCount, 1);

    // A SECOND prompt, then the next tick: the count follows, while
    // the first message stays the OLDEST visible human prompt.
    prompt(2, SECOND);
    db.repairCodexSessionMetadataFromConversations({ limit: 200 });
    const agent = core.prepare('SELECT first_message, user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get(AGENT);
    assert.strictEqual(agent.first_message, FIRST, 'the oldest prompt stays the first message');
    assert.strictEqual(agent.user_msg_count, 2, 'the count follows new prompts');
  });
});

// The guard on the recency arm: an OLD row (outside the window) with an already-filled
// `first_message` is NOT re-examined, so the periodic tick cannot slowly rewrite the whole backlog —
// the bound the requirement asks for ("the newest rows only"). Its count is left as it stands; the boot
// repair still owns the older set.
test('the count arm only covers rows touched inside the recency window', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    const core = db.dbFor('ctm_sessions');
    const store = db.dbFor('conversation_text_items_v2');
    const OLD = 'r4-idle';
    core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, user_renamed)
      VALUES (?, 'claude', 'A real AI title', 'ai_title', 0)
    `).run(OLD);
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count, modified_at)
      VALUES ('r4-idle-agent', ?, 'claude', 'an old prompt', 1, '2026-11-29T00:00:00.000Z')
    `).run(OLD);
    const key = `${OLD}:turn-1:user`;
    store.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, provenance, created_at_ms)
      VALUES (?, ?, 'turn-1', 'user_prompt', 'an old prompt', X'01', 'claude', 'human', 1)
    `).run(key, OLD);
    store.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, ?, '000001', 1)
    `).run(OLD, key);

    const result = db.repairCodexSessionMetadataFromConversations({ limit: 200 });
    assert.ok(!result.rows.some((r) => r.ctm_session_id === OLD), 'an idle row outside the window is not a candidate');
    const agent = core.prepare('SELECT first_message, user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get('r4-idle-agent');
    assert.strictEqual(agent.first_message, 'an old prompt', 'an idle row is left exactly as it was');
    assert.strictEqual(agent.user_msg_count, 1);
  });
});

// `repairCodexSessionMetadataFromConversations` gains
// a `scope` option. `'all'` (default) is the three arms HEAD had — boot repair, `GET /api/sessions?rescan=1`
// and every existing caller keep byte-identical behaviour. `'recent'` is ONLY the recency arm, with a
// SQL LIMIT of DERIVED_REPAIR_RECENT_SCAN_CEILING on the candidate read, which is what the 60 s
// session-metadata-repair tick now passes: the default read re-scanned both arms (a)
// `first_message=''` + (b) provider codex every minute, holding the base DB-owner
// writer long enough to starve the phone's device-token writes behind it. This test seeds a
// 2,001-row OLD backlog (outside the recency window) so the two scopes visibly diverge in what they READ
// (`scanned`) while `'recent'` still (i) backfills a NEW claude row and (ii) raises an ACTIVE row's count,
// and `'all'` still repairs an old codex row.
test('scope=recent reads only the recency arm, yet still repairs a new row and an active row', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const core = db.dbFor('ctm_sessions');
    const store = db.dbFor('conversation_text_items_v2');

    const OLD = '2026-01-01T00:00:00.000Z'; // far outside the 30-min window
    const NOW = new Date().toISOString();

    const insertCtm = core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, user_renamed) VALUES (?, ?, '', '', 0)
    `);
    const insertAgent = core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count, modified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertItem = store.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms)
      VALUES (?, ?, ?, 'user_prompt', ?, X'01', 'human', 'claude', ?)
    `);
    const insertPlace = store.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, ?, ?, 1)
    `);
    const givePrompt = (sessionId, text, pos) => {
      const key = `${sessionId}:turn-${pos}:user`;
      insertItem.run(key, sessionId, `turn-${pos}`, text, pos);
      insertPlace.run(sessionId, key, String(pos).padStart(6, '0'));
    };

    // The OLD backlog: 2,000 rows arms (a)/(b) match and the recency arm does not — i = even is
    // `first_message = ''` (arm a, ANY provider), i = odd is provider='codex' with a filled
    // first_message (arm b). NONE has a store prompt, so `scope='all'` cannot collect them.
    const seedBacklog = core.transaction(() => {
      for (let i = 0; i < 2000; i += 1) {
        const id = `wp1-backlog-${i}`;
        const empty = i % 2 === 0;
        insertCtm.run(id, empty ? 'claude' : 'codex');
        insertAgent.run(`wp1-backlog-agent-${i}`, id, empty ? 'claude' : 'codex', empty ? '' : `old prompt ${i}`, empty ? 0 : 1, OLD);
      }
    });
    seedBacklog();
    // ONE old codex row WITH a store prompt: `scope='all'`'s stale-alias arm must still repair it.
    insertCtm.run('wp1-old-store', 'codex');
    insertAgent.run('wp1-old-store-agent', 'wp1-old-store', 'codex', 'stale alias from an older rollout', 0, OLD);
    givePrompt('wp1-old-store', 'the old codex store prompt', 1);
    // A NEW (recent) claude row the create path wrote with an empty first_message and a 0 count.
    insertCtm.run('wp1-new', 'claude');
    insertAgent.run('wp1-new-agent', 'wp1-new', 'claude', '', 0, NOW);
    givePrompt('wp1-new', 'a brand new prompt', 1);
    // An ACTIVE (recent) row whose count must follow a second prompt.
    insertCtm.run('wp1-active', 'claude');
    insertAgent.run('wp1-active-agent', 'wp1-active', 'claude', 'first active prompt', 1, NOW);
    givePrompt('wp1-active', 'first active prompt', 1);
    givePrompt('wp1-active', 'second active prompt', 2);

    // The deterministic pin: the recency arm reads exactly the two in-window candidates, never the
    // 2,001-row backlog, and never more than the ceiling.
    const RECENT_COUNT = 2;
    const recent = db.repairCodexSessionMetadataFromConversations({ limit: 200, scope: 'recent' });
    assert.ok(recent.scanned <= RECENT_COUNT,
      `scope=recent reads only the in-window candidates (scanned=${recent.scanned})`);
    assert.ok(recent.scanned > 0, 'the in-window rows are read');
    assert.ok(recent.scanned <= 400, 'the read stays under DERIVED_REPAIR_RECENT_SCAN_CEILING');
    // (i) a NEW recent claude row is backfilled from the store...
    const newAgent = core.prepare('SELECT first_message, user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get('wp1-new-agent');
    assert.strictEqual(newAgent.first_message, 'a brand new prompt', 'the new row first_message is backfilled');
    assert.strictEqual(newAgent.user_msg_count, 1, 'and its count follows the store');
    // (ii) ...and an ACTIVE recent row's count follows its new prompt.
    const activeAgent = core.prepare('SELECT user_msg_count FROM agent_sessions WHERE agent_session_id = ?').get('wp1-active-agent');
    assert.strictEqual(activeAgent.user_msg_count, 2, 'the active row count rises to the store count');
    // The backlog was NOT read, so this tick left it exactly as it was.
    const oldAgent = core.prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get('wp1-old-store-agent');
    assert.strictEqual(oldAgent.first_message, 'stale alias from an older rollout', 'an old row is not touched by scope=recent');

    // scope='all' (default): the backlog IS read and the old codex row is still repaired — unchanged.
    const all = db.repairCodexSessionMetadataFromConversations({ limit: 200 });
    assert.ok(all.scanned >= 2000, `scope=all reads the backlog (scanned=${all.scanned})`);
    assert.ok(all.scanned > recent.scanned, 'scope=all reads strictly more than scope=recent');
    assert.ok(all.rows.some((r) => r.ctm_session_id === 'wp1-old-store'), 'scope=all still repairs the old codex row');
    const reconciled = core.prepare('SELECT first_message FROM agent_sessions WHERE agent_session_id = ?').get('wp1-old-store-agent');
    assert.strictEqual(reconciled.first_message, 'the old codex store prompt', 'the old stale alias is replaced');

    // (c) with NO `budgetMs` the loop is never cut short, on either scope — the default
    // path is byte-identical to HEAD, so `budgetExhausted` is always false there.
    assert.strictEqual(recent.budgetExhausted, false, 'no budgetMs -> the recent scope is never exhausted');
    assert.strictEqual(all.budgetExhausted, false, 'scope=all without budgetMs never sets budgetExhausted');
  });
});

// `scope` bounds the READ, `budgetMs` bounds the TICK. The recency scope reads far fewer rows and
// store lookups than the default read, so its per-tick cost stays bounded where the default read can
// outlast the tick. This test pins the time bound deterministically (a
// near-zero budget stops the loop) and pins that EVERY call's report carries `budgetExhausted` + `timing`.
test('budgetMs stops the candidate loop early, and the next unbudgeted tick finishes the work', async () => {
  await tempDb.withClonedDb(async () => {
    const db = dbState.__module && dbState.__module.exports;
    assert.ok(db, 'db.js export table is loaded (db/state.__module is set by db.js)');
    const core = db.dbFor('ctm_sessions');
    const store = db.dbFor('conversation_text_items_v2');
    const NOW = new Date().toISOString();

    const insertCtm = core.prepare(`
      INSERT INTO ctm_sessions (id, provider, title, title_source, user_renamed) VALUES (?, 'claude', '', '', 0)
    `);
    const insertAgent = core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, first_message, user_msg_count, modified_at)
      VALUES (?, ?, 'claude', '', 0, ?)
    `);
    const insertItem = store.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms)
      VALUES (?, ?, ?, 'user_prompt', ?, X'01', 'human', 'claude', ?)
    `);
    const insertPlace = store.prepare(`
      INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, ?, '000001', 1)
    `);

    // N RECENT rows that are REAL work for the loop: an empty first_message and a store prompt, so every
    // one of them passes the store gate and reaches the per-candidate lookups the budget is there to cap.
    const N = 40;
    core.transaction(() => {
      for (let i = 0; i < N; i += 1) {
        const id = `wp1-budget-${i}`;
        insertCtm.run(id);
        insertAgent.run(`${id}-agent`, id, NOW);
        const key = `${id}:turn-1:user`;
        insertItem.run(key, id, 'turn-1', `budget prompt ${i}`, i + 1);
        insertPlace.run(id, key);
      }
    })();

    // (a) A budget far below even this fixture's own setup cost: the loop stops before it collects a row.
    const bounded = db.repairCodexSessionMetadataFromConversations({ limit: 200, scope: 'recent', budgetMs: 0.0001 });
    assert.strictEqual(bounded.budgetExhausted, true, 'the time budget stopped the loop');
    assert.ok(bounded.scanned >= N, `the candidate READ still happened (scanned=${bounded.scanned})`);
    assert.ok(bounded.checked < bounded.scanned,
      `the loop stopped before the candidate count (checked=${bounded.checked}, scanned=${bounded.scanned})`);
    assert.strictEqual(bounded.repaired, 0, 'a tick that collected nothing writes nothing');

    // (b) `timing` is on EVERY call, numeric, non-negative and rounded to 0.1 ms.
    for (const field of ['selectMs', 'lookupMs', 'writeMs']) {
      assert.strictEqual(typeof bounded.timing[field], 'number', `${field} is a number on a stopped tick`);
      assert.ok(bounded.timing[field] >= 0, `${field} is not negative`);
      assert.strictEqual(Math.round(bounded.timing[field] * 10) / 10, bounded.timing[field],
        `${field} is rounded to 0.1 ms (got ${bounded.timing[field]})`);
    }
    assert.strictEqual(bounded.timing.writeMs, 0, 'nothing was written, so writeMs is exactly 0');

    // The NEXT tick, with NO budget, repairs everything the stopped tick read.
    const full = db.repairCodexSessionMetadataFromConversations({ limit: 200, scope: 'recent' });
    assert.strictEqual(full.budgetExhausted, false, 'without budgetMs the loop is never cut short');
    assert.strictEqual(full.repaired, bounded.scanned,
      'the unbudgeted tick finishes exactly what the stopped tick read');
    for (const field of ['selectMs', 'lookupMs', 'writeMs']) {
      assert.strictEqual(typeof full.timing[field], 'number', `${field} is a number on a completed tick`);
    }
    const sample = core.prepare('SELECT first_message, user_msg_count FROM agent_sessions WHERE agent_session_id = ?')
      .get('wp1-budget-0-agent');
    assert.strictEqual(sample.first_message, 'budget prompt 0', 'the deferred row is repaired by the next tick');
    assert.strictEqual(sample.user_msg_count, 1, 'and its count comes with it');
  });
});
