'use strict';

// Outcome labels -> route examples.
//
// Integration tier: every case drives the REAL module over a REAL migrated brain (tests/helpers/
// temp-brain-db `cloneDb`) and a fixture CTM store (better-sqlite3, temp file, its `turn_routes`
// DDL). No network, no live brain, no live CTM, no model.
//
// The fixture's ledgers are made only of OUTCOMES (`tools_json`, `sink_calls`, `edit_paths`) — never
// of prompt wording — which is exactly what the test asserts: two byte-identical prompts with different
// outcomes carry different labels.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const routeExamples = require('../memory/route-examples');

const DAY_MS = 24 * 60 * 60 * 1000;
// A fixed clock: every window assertion below is a measurement of the module's own arithmetic.
const NOW_MS = 1_770_000_000_000;

let dir;
let seq = 0;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-route-examples-'));
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the fixture handle was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

// One fresh migrated brain per fixture (initDb runs through the helper, never per test()).
function freshBrain(name) {
  try { brain.closeDb(true); } catch { /* expected: the previous fixture handle was already released */ }
  return cloneDb(dir, { name: `${name}.db` });
}

// --- fixtures -------------------------------------------------------------------------------------

// The ledger DDL, verbatim (CTM migration v72) — so this fixture can never be
// more permissive than the real table.
const TURN_ROUTES_DDL = `
  CREATE TABLE turn_routes (
    session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
    session_role TEXT NOT NULL,
    router_version TEXT NOT NULL,
    label TEXT, source TEXT NOT NULL,
    probability REAL,
    v1_family TEXT, v1_author TEXT,
    tools_json TEXT NOT NULL DEFAULT '{}',
    sink_calls INTEGER NOT NULL DEFAULT 0, sink_denied INTEGER NOT NULL DEFAULT 0,
    check_calls INTEGER NOT NULL DEFAULT 0, edit_paths INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, prompt_id)) STRICT;
  CREATE INDEX idx_turn_routes_at ON turn_routes(at_ms);
`;

function ctmFixture(name, { ledger = true } = {}) {
  seq += 1;
  const db = new Database(path.join(dir, `${name}-${seq}.ctm.db`));
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
  `);
  if (ledger) db.exec(TURN_ROUTES_DDL);
  return db;
}

function addPrompt(db, { itemId, sessionId, text, atMs, kind = 'user_prompt' }) {
  db.prepare(
    `INSERT INTO conversation_text_items_v2 (item_id, stable_key, session_id, turn_id, kind, text, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(itemId, `key-${itemId}`, sessionId, `turn-${itemId}`, kind, text, atMs);
}

function addTurn(db, row) {
  const values = {
    session_role: 'owner',
    router_version: 'job-kind/v1',
    label: null,
    source: 'v1',
    probability: null,
    v1_family: 'prose',
    v1_author: 'owner',
    tools_json: '{}',
    sink_calls: 0,
    sink_denied: 0,
    check_calls: 0,
    edit_paths: 0,
    ...row,
  };
  db.prepare(
    `INSERT INTO turn_routes
       (session_id, prompt_id, at_ms, session_role, router_version, label, source, probability,
        v1_family, v1_author, tools_json, sink_calls, sink_denied, check_calls, edit_paths)
     VALUES (@session_id, @prompt_id, @at_ms, @session_role, @router_version, @label, @source,
             @probability, @v1_family, @v1_author, @tools_json, @sink_calls, @sink_denied,
             @check_calls, @edit_paths)`,
  ).run(values);
}

function tools(object) {
  return JSON.stringify(object);
}

// Every `memda-router` row in the brain, newest timestamp first.
function examples(brainDb) {
  return brainDb.prepare(
    "SELECT id, source, source_id, memory_type, direction, content, metadata, timestamp, occurred_at_ms FROM memories WHERE source = 'memda-router'",
  ).all().sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp)));
}

function sha256(value) {
  return require('node:crypto').createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function kvStoreFrom(map) {
  return { getKv: (key) => (map.has(key) ? map.get(key) : null), setKv: (key, value) => map.set(key, value) };
}

// --- the frozen tool table ------------------------------------------------------------------------

describe('TOOL_FAMILIES (protocol facts about tool names)', () => {
  // Every pattern row of the table, with a tool name that must match it and the label it produces.
  const CASES = [
    ['schedule', 'mcp__google_calendar__list_events'],
    ['schedule', 'calendar_list_events'],
    ['schedule', 'memda_calendar_today'],
    ['people', 'entity_search'],
    ['people', 'mcp__memda__entity_search'],
    ['people', 'entity_graph'],
    ['people', 'list_people'],
    ['people', 'memda_user_profile'],
    ['people', 'mcp__memda__memda_user_profile'],
    ['research', 'WebSearch'],
    ['research', 'WebFetch'],
    ['research', 'web_search'],
    ['research', 'web_fetch'],
    ['research', 'search_memories'],
    ['research', 'ask_memda'],
    ['research', 'knowledge_query'],
    ['research', 'memda_lookup_context'],
    ['research', 'memda_memory_recall'],
    ['research', 'memda_search_sessions'],
    ['research', 'memda_get_session'],
    ['research', 'mcp__memda__search_memories'],
    ['research', 'mcp__tools__WebSearch'],
  ];

  test('the table is the three families, frozen', () => {
    assert.deepEqual(Object.keys(routeExamples.TOOL_FAMILIES), ['schedule', 'people', 'research']);
    assert.ok(Object.isFrozen(routeExamples.TOOL_FAMILIES));
    for (const family of Object.keys(routeExamples.TOOL_FAMILIES)) {
      assert.ok(Object.isFrozen(routeExamples.TOOL_FAMILIES[family]), `${family} patterns are frozen`);
    }
    assert.deepEqual([...routeExamples.FAMILY_PRECEDENCE], ['schedule', 'people', 'research']);
  });

  for (const [family, toolName] of CASES) {
    test(`${toolName} -> ${family}`, () => {
      assert.equal(routeExamples.labelTurn({ tools_json: tools({ [toolName]: 1 }) }), family);
    });
  }

  test('every pattern row of the table is exercised above', () => {
    const covered = new Set(CASES.map(([family]) => family));
    const exercised = [];
    for (const family of Object.keys(routeExamples.TOOL_FAMILIES)) {
      for (const pattern of routeExamples.TOOL_FAMILIES[family]) {
        const name = CASES.find(([caseFamily, toolName]) => caseFamily === family
          && pattern.test(toolName));
        exercised.push(Boolean(name));
      }
    }
    assert.deepEqual(exercised, exercised.map(() => true), 'each table row has a matching case');
    assert.deepEqual([...covered].sort(), ['people', 'research', 'schedule']);
  });

  test('a name outside the table prefixes/suffixes is not a family', () => {
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ entity_search_tool: 1 }) }), null);
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ my_notes_tool: 1 }) }), null);
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ websearch: 1 }) }), null); // case-sensitive literals
    // ...but an MCP double-underscore namespace is (the `(^|__)` prefix the table states).
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ x__entity_search: 1 }) }), 'people');
  });
});

// --- Precedence ------------------------------------------------------------------------------

describe('labelTurn (precedence, first match wins)', () => {
  test('a sink call is owner_prose', () => {
    assert.equal(routeExamples.labelTurn({ sink_calls: 1 }), 'owner_prose');
    assert.equal(routeExamples.labelTurn({ sink_calls: 3, tools_json: tools({ slack_send_message: 3 }) }), 'owner_prose');
  });

  test('each memda_writing_* tool is owner_prose, bare or namespaced', () => {
    for (const name of ['memda_writing_pack', 'memda_writing_check', 'memda_writing_record',
      'mcp__memda__memda_writing_pack', 'mcp__memda__memda_writing_check', 'mcp__memda__memda_writing_record']) {
      assert.equal(routeExamples.labelTurn({ tools_json: tools({ [name]: 1 }) }), 'owner_prose', name);
    }
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ memda_writing_checker: 1 }) }), null);
  });

  test('a turn with a sink AND an edit is owner_prose', () => {
    const row = { sink_calls: 1, edit_paths: 2, tools_json: tools({ Edit: 2 }) };
    assert.equal(routeExamples.labelTurn(row), 'owner_prose');
  });

  test('an edit with no sink or writing tool is code', () => {
    assert.equal(routeExamples.labelTurn({ edit_paths: 1, tools_json: tools({ Edit: 1 }) }), 'code');
    assert.equal(routeExamples.labelTurn({ edit_paths: 5 }), 'code'); // even with an empty tool map
  });

  test('schedule beats people beats research', () => {
    assert.equal(routeExamples.labelTurn({
      tools_json: tools({ 'mcp__google_calendar__list_events': 1, entity_search: 1, WebSearch: 1 }),
    }), 'schedule');
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ entity_search: 1, WebSearch: 1 }) }), 'people');
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ WebSearch: 1, web_fetch: 1 }) }), 'research');
  });

  test('no tool calls at all is none; unknown tools are not an example', () => {
    assert.equal(routeExamples.labelTurn({}), 'none');
    assert.equal(routeExamples.labelTurn({ tools_json: '{}', sink_calls: 0, edit_paths: 0 }), 'none');
    assert.equal(routeExamples.labelTurn({ tools_json: tools({ Bash: 2, Read: 1 }) }), null);
  });

  test('a malformed tools_json records no tool calls', () => {
    assert.equal(routeExamples.labelTurn({ tools_json: 'not json' }), 'none');
    assert.equal(routeExamples.labelTurn({ tools_json: '["Bash"]' }), 'none');
    assert.equal(routeExamples.labelTurn({ tools_json: null }), 'none');
  });

  test('tools_json may arrive already parsed', () => {
    assert.equal(routeExamples.labelTurn({ tools_json: { WebSearch: 1 } }), 'research');
  });

  test('labelTurn reads outcomes, never the row\'s own text', () => {
    // A row that carries prompt-looking words in every field a text-cue rule would read: the outcome
    // columns are empty, so the label is none/code — the words change nothing.
    const row = {
      text: 'fix the failing test, then send the calendar invite to the team',
      label: 'owner_prose', prompt: 'use the writing pack',
      tools_json: tools({}), sink_calls: 0, edit_paths: 0,
    };
    assert.equal(routeExamples.labelTurn(row), 'none');
    assert.equal(routeExamples.labelTurn({ ...row, label: null, edit_paths: 1 }), 'code');
    assert.equal(routeExamples.labelTurn({ ...row, label: null, sink_calls: 1 }), 'owner_prose');
  });

  test('lang is a measurement axis (CJK share > 30%)', () => {
    assert.equal(routeExamples.langOf('帮我把这份公告改得更正式一些'), 'cjk');
    assert.equal(routeExamples.langOf('rewrite this announcement'), 'other');
    assert.equal(routeExamples.langOf('rewrite 这份 announcement'), 'other'); // 2/20 CJK
    assert.equal(routeExamples.langOf(''), 'other');
  });
});

// --- the build --------------------------------------------------------------------

describe('buildRouteExamples (fixture ledger + fixture brain)', () => {
  test('an owner turn becomes one row exactly per the shared contract', () => {
    const fixtureBrain = freshBrain('contract');
    const ctm = ctmFixture('contract');
    const prompt = 'Please draft the garden club update and keep the tone plain.';
    const atMs = NOW_MS - 3600 * 1000;
    addPrompt(ctm, { itemId: 11, sessionId: 'sess-contract', text: prompt, atMs: atMs + 500 });
    addTurn(ctm, {
      session_id: 'sess-contract', prompt_id: 'p-11', at_ms: atMs,
      tools_json: tools({ 'mcp__memda__memda_writing_check': 1, Edit: 2 }),
      sink_calls: 1, check_calls: 1, edit_paths: 2, v1_family: 'prose', v1_author: 'owner',
    });

    const counts = routeExamples.buildRouteExamples({
      ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS,
    });

    assert.deepEqual(counts, {
      read: 1, written: 1, updated: 0, unmatched: 0, pii_skipped: 0, by_label: { owner_prose: 1 },
    });
    const rows = examples(fixtureBrain);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.source, 'memda-router');
    assert.equal(row.memory_type, 'route_example');
    assert.equal(row.direction, 'outbound');
    assert.equal(row.content, prompt);
    assert.equal(row.source_id, sha256(['route-example', 'sess-contract', 'p-11'].join('\u0000')));
    assert.equal(row.timestamp, new Date(atMs).toISOString());
    assert.equal(row.occurred_at_ms, atMs);
    assert.deepEqual(JSON.parse(row.metadata), {
      label: 'owner_prose',
      label_rules: 1,
      evidence: {
        sink_calls: 1,
        writing_tools: ['mcp__memda__memda_writing_check'],
        edit_paths: 2,
        families: [],
      },
      session_ref: 'ctm:sess-contract',
      v1: { family: 'prose', author: 'owner' },
      lang: 'other',
    });
  });

  test('the content is the prompt truncated to 2000 chars', () => {
    const fixtureBrain = freshBrain('truncate');
    const ctm = ctmFixture('truncate');
    const long = `x ${'y'.repeat(2600)}`;
    addPrompt(ctm, { itemId: 1, sessionId: 'sess-long', text: long, atMs: NOW_MS });
    addTurn(ctm, { session_id: 'sess-long', prompt_id: 'p-long', at_ms: NOW_MS, edit_paths: 1 });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.written, 1);
    const row = examples(fixtureBrain)[0];
    assert.equal(row.content.length, routeExamples.CONTENT_MAX_CHARS);
    assert.equal(row.content, long.slice(0, 2000));
    assert.equal(JSON.parse(row.metadata).label, 'code');
    assert.deepEqual(JSON.parse(row.metadata).evidence.families, []);
  });

  test('labels and families come from the turn\'s outcomes', () => {
    const fixtureBrain = freshBrain('labels');
    const ctm = ctmFixture('labels');
    const rows = [
      ['p-code', 'sess-l', tools({ Edit: 1 }), { edit_paths: 1 }],
      ['p-schedule', 'sess-l', tools({ 'mcp__google_calendar__list_events': 2 }), {}],
      ['p-people', 'sess-l', tools({ entity_search: 1, WebSearch: 1 }), {}],
      ['p-research', 'sess-l', tools({ WebFetch: 1 }), {}],
      ['p-none', 'sess-l', tools({}), {}],
    ];
    let itemId = 100;
    let at = NOW_MS - 10 * 60 * 1000;
    for (const [promptId, sessionId, toolsJson, extra] of rows) {
      itemId += 1;
      addPrompt(ctm, { itemId, sessionId, text: `prompt body ${promptId} with enough words`, atMs: at });
      addTurn(ctm, { session_id: sessionId, prompt_id: promptId, at_ms: at, tools_json: toolsJson, ...extra });
      at += 60 * 1000;
    }

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.deepEqual(counts.by_label, { code: 1, schedule: 1, people: 1, research: 1, none: 1 });
    assert.equal(counts.written, 5);
    const byLabel = new Map(examples(fixtureBrain).map((row) => [JSON.parse(row.metadata).label, row]));
    assert.deepEqual(JSON.parse(byLabel.get('schedule').metadata).evidence.families, ['schedule']);
    assert.deepEqual(JSON.parse(byLabel.get('people').metadata).evidence.families, ['people', 'research']);
    assert.deepEqual(JSON.parse(byLabel.get('research').metadata).evidence.families, ['research']);
    assert.equal(JSON.parse(byLabel.get('none').metadata).evidence.sink_calls, 0);
  });

  test('a Chinese prompt is lang cjk, a Latin one other', () => {
    const fixtureBrain = freshBrain('lang');
    const ctm = ctmFixture('lang');
    addPrompt(ctm, { itemId: 1, sessionId: 's-cjk', text: '帮我写一篇关于花园俱乐部的文章', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-cjk', prompt_id: 'p-cjk', at_ms: NOW_MS, sink_calls: 1 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-latin', text: 'write the garden club update', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-latin', prompt_id: 'p-latin', at_ms: NOW_MS, sink_calls: 1 });

    routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    const langs = examples(fixtureBrain).map((row) => JSON.parse(row.metadata).lang).sort();
    assert.deepEqual(langs, ['cjk', 'other']);
  });

  test('worker, lane and other session roles are never examples', () => {
    const fixtureBrain = freshBrain('roles');
    const ctm = ctmFixture('roles');
    for (const [index, sessionRole] of ['worker', 'lane', 'other'].entries()) {
      addPrompt(ctm, { itemId: index + 1, sessionId: `s-${sessionRole}`, text: 'do the thing please', atMs: NOW_MS });
      addTurn(ctm, {
        session_id: `s-${sessionRole}`, prompt_id: `p-${sessionRole}`, at_ms: NOW_MS,
        session_role: sessionRole, sink_calls: 1,
      });
    }
    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.deepEqual(counts, {
      read: 0, written: 0, updated: 0, unmatched: 0, pii_skipped: 0, by_label: {},
    });
    assert.equal(examples(fixtureBrain).length, 0);
  });

  test('a none turn under three words is never an example', () => {
    const fixtureBrain = freshBrain('short');
    const ctm = ctmFixture('short');
    addPrompt(ctm, { itemId: 1, sessionId: 's-short', text: 'ok thanks', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-short', prompt_id: 'p-short', at_ms: NOW_MS, tools_json: tools({}) });
    addPrompt(ctm, { itemId: 2, sessionId: 's-ok', text: 'summarise the notes', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-ok', prompt_id: 'p-ok', at_ms: NOW_MS, tools_json: tools({}) });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.read, 2);
    assert.equal(counts.written, 1);
    assert.deepEqual(counts.by_label, { none: 1 });
    const rows = examples(fixtureBrain);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, 'summarise the notes');
  });

  test('a short prompt with a REAL outcome is still an example', () => {
    const fixtureBrain = freshBrain('short-real');
    const ctm = ctmFixture('short-real');
    addPrompt(ctm, { itemId: 1, sessionId: 's-r', text: 'send it', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-r', prompt_id: 'p-r', at_ms: NOW_MS, sink_calls: 1 });
    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.written, 1);
    assert.deepEqual(counts.by_label, { owner_prose: 1 });
  });

  test('PII text is skipped and counted, not stored', () => {
    const fixtureBrain = freshBrain('pii');
    const ctm = ctmFixture('pii');
    addPrompt(ctm, { itemId: 1, sessionId: 's-pii', text: 'email the status to dev.lead@example.com please', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-pii', prompt_id: 'p-pii', at_ms: NOW_MS, sink_calls: 1 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-clean', text: 'email the status to the team please', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-clean', prompt_id: 'p-clean', at_ms: NOW_MS, sink_calls: 1 });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.pii_skipped, 1);
    assert.equal(counts.written, 1);
    assert.deepEqual(counts.by_label, { owner_prose: 1 });
    assert.equal(examples(fixtureBrain)[0].content, 'email the status to the team please');
  });

  test('a turn with no prompt inside +/-120s is unmatched', () => {
    const fixtureBrain = freshBrain('unmatched');
    const ctm = ctmFixture('unmatched');
    // Far too early, and a neighbouring SESSION's prompt at the same instant: neither is this turn's.
    addPrompt(ctm, { itemId: 1, sessionId: 's-u', text: 'an older prompt from this session', atMs: NOW_MS - 10 * 60 * 1000 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-other', text: 'a prompt in another session', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-u', prompt_id: 'p-u', at_ms: NOW_MS, sink_calls: 1 });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.read, 1);
    assert.equal(counts.unmatched, 1);
    assert.equal(counts.written, 0);
    assert.deepEqual(counts.by_label, {});
    assert.equal(examples(fixtureBrain).length, 0);
  });

  test('the prompt join is window-bounded and picks the closest prompt', () => {
    const fixtureBrain = freshBrain('window');
    const ctm = ctmFixture('window');
    const at = NOW_MS;
    addPrompt(ctm, { itemId: 1, sessionId: 's-edge', text: 'exactly at the window edge', atMs: at - 120 * 1000 });
    addTurn(ctm, { session_id: 's-edge', prompt_id: 'p-edge', at_ms: at, sink_calls: 1 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-out', text: 'just past the window edge', atMs: at - 120 * 1000 - 1 });
    addTurn(ctm, { session_id: 's-out', prompt_id: 'p-out', at_ms: at, sink_calls: 1 });
    addPrompt(ctm, { itemId: 3, sessionId: 's-near', text: 'the further prompt of the two', atMs: at - 100 * 1000 });
    addPrompt(ctm, { itemId: 4, sessionId: 's-near', text: 'the closer prompt of the two', atMs: at - 1000 });
    addTurn(ctm, { session_id: 's-near', prompt_id: 'p-near', at_ms: at, sink_calls: 1 });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(counts.unmatched, 1);
    assert.equal(counts.written, 2);
    const contents = examples(fixtureBrain).map((row) => row.content).sort();
    assert.deepEqual(contents, ['exactly at the window edge', 'the closer prompt of the two']);
  });

  test('only turns at or after sinceMs are read', () => {
    const fixtureBrain = freshBrain('since');
    const ctm = ctmFixture('since');
    addPrompt(ctm, { itemId: 1, sessionId: 's-old', text: 'an old turn before the window', atMs: NOW_MS - 10 * DAY_MS });
    addTurn(ctm, { session_id: 's-old', prompt_id: 'p-old', at_ms: NOW_MS - 10 * DAY_MS, sink_calls: 1 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-new', text: 'a turn inside the window', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-new', prompt_id: 'p-new', at_ms: NOW_MS, sink_calls: 1 });

    const counts = routeExamples.buildRouteExamples({
      ctmDb: ctm, brainDb: fixtureBrain, sinceMs: NOW_MS - 2 * DAY_MS, nowMs: NOW_MS,
    });
    assert.equal(counts.read, 1);
    assert.equal(counts.written, 1);
    assert.equal(examples(fixtureBrain)[0].content, 'a turn inside the window');
  });

  test('a second run writes nothing new', () => {
    const fixtureBrain = freshBrain('idempotent');
    const ctm = ctmFixture('idempotent');
    addPrompt(ctm, { itemId: 1, sessionId: 's-idem', text: 'draft the launch note for the team', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-idem', prompt_id: 'p-idem', at_ms: NOW_MS, sink_calls: 1 });

    const first = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    const second = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.equal(first.written, 1);
    assert.deepEqual(second, {
      read: 1, written: 0, updated: 0, unmatched: 0, pii_skipped: 0, by_label: { owner_prose: 1 },
    });
    assert.equal(examples(fixtureBrain).length, 1);
  });

  test('a changed outcome updates the metadata in place', () => {
    const fixtureBrain = freshBrain('relabel');
    const ctm = ctmFixture('relabel');
    addPrompt(ctm, { itemId: 1, sessionId: 's-re', text: 'fix the failing parser test please', atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-re', prompt_id: 'p-re', at_ms: NOW_MS, edit_paths: 1 });
    routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    const before = examples(fixtureBrain)[0];
    assert.equal(JSON.parse(before.metadata).label, 'code');

    // The same turn, re-read after the agent actually published: the outcome changed, the prompt did not.
    ctm.prepare('UPDATE turn_routes SET sink_calls = 1 WHERE session_id = ? AND prompt_id = ?')
      .run('s-re', 'p-re');
    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.deepEqual(counts, {
      read: 1, written: 0, updated: 1, unmatched: 0, pii_skipped: 0, by_label: { owner_prose: 1 },
    });
    const rows = examples(fixtureBrain);
    assert.equal(rows.length, 1, 'an update is never a second row');
    assert.equal(rows[0].id, before.id);
    assert.equal(rows[0].content, before.content);
    assert.equal(rows[0].timestamp, before.timestamp);
    const metadata = JSON.parse(rows[0].metadata);
    assert.equal(metadata.label, 'owner_prose');
    assert.equal(metadata.evidence.sink_calls, 1);
    assert.equal(metadata.evidence.edit_paths, 1);
  });

  test('two identical prompts with different outcomes get different labels', () => {
    const fixtureBrain = freshBrain('no-regex');
    const ctm = ctmFixture('no-regex');
    const text = 'please prepare the announcement for the team';
    addPrompt(ctm, { itemId: 1, sessionId: 's-a', text, atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-a', prompt_id: 'p-a', at_ms: NOW_MS, sink_calls: 1 });
    addPrompt(ctm, { itemId: 2, sessionId: 's-b', text, atMs: NOW_MS });
    addTurn(ctm, { session_id: 's-b', prompt_id: 'p-b', at_ms: NOW_MS, edit_paths: 1, tools_json: tools({ Edit: 1 }) });

    const counts = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.deepEqual(counts.by_label, { owner_prose: 1, code: 1 });
    const rows = examples(fixtureBrain);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].content, rows[1].content, 'the two prompts are byte-identical');
    assert.deepEqual(rows.map((row) => JSON.parse(row.metadata).label).sort(), ['code', 'owner_prose']);
    // ...and the SAME turn relabelled by a different outcome flips without any text change.
    ctm.prepare('UPDATE turn_routes SET sink_calls = 0, edit_paths = 0, tools_json = ? WHERE prompt_id = ?')
      .run(tools({ Bash: 1 }), 'p-a');
    const after = routeExamples.buildRouteExamples({ ctmDb: ctm, brainDb: fixtureBrain, sinceMs: 0, nowMs: NOW_MS });
    assert.deepEqual(after.by_label, { code: 1 });
  });
});

// --- the job (placement 'host', skip cases) -------------------------------------------------------

describe('runRouteExamplesJob', () => {
  function jobFixture(name, { ledger = true } = {}) {
    const fixtureBrain = freshBrain(name);
    const ctm = ctmFixture(name, { ledger });
    let closed = 0;
    const deps = {
      brainDb: fixtureBrain,
      openCtmDb: () => ({ db: ctm, close: () => { closed += 1; } }),
    };
    return { fixtureBrain, ctm, deps, closedCount: () => closed };
  }

  test('writes the examples, advances the checkpoint and logs one line', async () => {
    const fixture = jobFixture('job');
    const kv = new Map();
    const lines = [];
    addPrompt(fixture.ctm, { itemId: 1, sessionId: 's-job', text: 'draft the release note for the team', atMs: NOW_MS });
    addTurn(fixture.ctm, { session_id: 's-job', prompt_id: 'p-job', at_ms: NOW_MS, sink_calls: 1 });

    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS,
      log: { log: (line) => lines.push(String(line)), error: () => {} },
      deps: { ...fixture.deps, kvStore: kvStoreFrom(kv) },
    });

    assert.deepEqual(out, {
      read: 1, written: 1, updated: 0, unmatched: 0, pii_skipped: 0, by_label: { owner_prose: 1 }, skipped: null,
    });
    assert.equal(kv.get('route-examples:since_ms'), String(NOW_MS));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[memda\] Route examples: 1 owner turn\(s\), 1 written, 0 updated, 0 unmatched, 0 pii-skipped$/);
    assert.equal(fixture.closedCount(), 1, 'the CTM handle is released');
  });

  test('the first run looks back 120 days and the checkpoint then bounds the next one', async () => {
    const fixture = jobFixture('checkpoint');
    const kv = new Map();
    const oldAt = NOW_MS - 200 * DAY_MS;
    addPrompt(fixture.ctm, { itemId: 1, sessionId: 's-old', text: 'a turn two hundred days back', atMs: oldAt });
    addTurn(fixture.ctm, { session_id: 's-old', prompt_id: 'p-old', at_ms: oldAt, sink_calls: 1 });
    addPrompt(fixture.ctm, { itemId: 2, sessionId: 's-recent', text: 'a turn inside the window', atMs: NOW_MS });
    addTurn(fixture.ctm, { session_id: 's-recent', prompt_id: 'p-recent', at_ms: NOW_MS, sink_calls: 1 });

    const first = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS, log: { log: () => {}, error: () => {} }, deps: { ...fixture.deps, kvStore: kvStoreFrom(kv) },
    });
    assert.equal(first.read, 1, 'only the turn inside the first run\'s 120-day window is read');

    // A second run reads from the checkpoint: the 200-day-old turn stays invisible to it, and only
    // the turn that arrived after the checkpoint is new (the checkpoint is INCLUSIVE, so the turn
    // that shares its instant is re-read and found already current — never re-written).
    const laterAt = NOW_MS + 60 * 1000;
    addPrompt(fixture.ctm, { itemId: 3, sessionId: 's-later', text: 'a turn after the checkpoint', atMs: laterAt });
    addTurn(fixture.ctm, { session_id: 's-later', prompt_id: 'p-later', at_ms: laterAt, sink_calls: 1 });
    const second = await routeExamples.runRouteExamplesJob({
      nowMs: laterAt, log: { log: () => {}, error: () => {} }, deps: { ...fixture.deps, kvStore: kvStoreFrom(kv) },
    });
    assert.equal(second.read, 2);
    assert.equal(second.written, 1);
    assert.equal(second.updated, 0);
    assert.equal(kv.get('route-examples:since_ms'), String(laterAt));
    assert.equal(examples(fixture.fixtureBrain).length, 2);
  });

  test('deps.sinceMs overrides the checkpoint', async () => {
    const fixture = jobFixture('since-deps');
    const kv = new Map([['route-examples:since_ms', String(NOW_MS - DAY_MS)]]);
    addPrompt(fixture.ctm, { itemId: 1, sessionId: 's-o', text: 'an older turn the caller asked for', atMs: NOW_MS - 3 * DAY_MS });
    addTurn(fixture.ctm, { session_id: 's-o', prompt_id: 'p-o', at_ms: NOW_MS - 3 * DAY_MS, sink_calls: 1 });

    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS,
      log: { log: () => {}, error: () => {} },
      deps: { ...fixture.deps, kvStore: kvStoreFrom(kv), sinceMs: NOW_MS - 5 * DAY_MS },
    });
    assert.equal(out.read, 1);
    assert.equal(out.written, 1);
  });

  test('the default checkpoint reader/writer is the brain kv', async () => {
    const fixture = jobFixture('brain-kv');
    addPrompt(fixture.ctm, { itemId: 1, sessionId: 's-kv', text: 'draft the release note for the team', atMs: NOW_MS });
    addTurn(fixture.ctm, { session_id: 's-kv', prompt_id: 'p-kv', at_ms: NOW_MS, sink_calls: 1 });

    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS, log: { log: () => {}, error: () => {} }, deps: fixture.deps,
    });
    assert.equal(out.written, 1);
    assert.equal(String(fixture.fixtureBrain.prepare('SELECT value FROM kv_store WHERE key = ?')
      .get('route-examples:since_ms')?.value), String(NOW_MS));
  });

  test('no CTM store -> skipped no_ctm', async () => {
    const fixtureBrain = freshBrain('no-ctm');
    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS,
      log: { log: () => {}, error: () => {} },
      deps: { brainDb: fixtureBrain, openCtmDb: () => ({ db: null, close: () => {} }) },
    });
    assert.equal(out.skipped, 'no_ctm');
    assert.equal(out.read, 0);
  });

  test('a CTM store without turn_routes -> skipped no_ledger', async () => {
    const fixture = jobFixture('no-ledger', { ledger: false });
    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS, log: { log: () => {}, error: () => {} }, deps: fixture.deps,
    });
    assert.equal(out.skipped, 'no_ledger');
    assert.equal(fixture.closedCount(), 1);
  });

  test('no brain -> skipped no_brain', async () => {
    const out = await routeExamples.runRouteExamplesJob({
      nowMs: NOW_MS,
      log: { log: () => {}, error: () => {} },
      deps: { openBrain: () => null, openCtmDb: () => { throw new Error('never opened'); } },
    });
    assert.equal(out.skipped, 'no_brain');
  });
});

// Every `catch` in this module degrades the job to a smaller answer (an empty turn
// list, no prompt join, no CTM handle), which is indistinguishable from a genuinely empty store. Each
// one now reports ONCE per process per reason, with the error CLASS only — and an absence that does
// not throw (a store with no `turn_routes` table, a missing checkpoint row) stays silent.
describe('the silent catches report once, and expected absence stays quiet', () => {
  async function withCapturedErrors(fn) {
    const lines = [];
    const real = console.error;
    console.error = (...args) => { lines.push(args.map(String).join(' ')); };
    try {
      await fn(lines);
    } finally {
      console.error = real;
    }
  }

  // The same shape the runRouteExamplesJob suite uses, rebuilt here because that one is scoped to its
  // own describe block.
  function jobFixture(name, { ledger = true } = {}) {
    const fixtureBrain = freshBrain(name);
    const ctm = ctmFixture(name, { ledger });
    let closed = 0;
    return {
      fixtureBrain,
      ctm,
      closedCount: () => closed,
      deps: { brainDb: fixtureBrain, openCtmDb: () => ({ db: ctm, close: () => { closed += 1; } }) },
    };
  }

  test('openCtmDb throwing still skips no_ctm, and reports the class exactly once per process', async () => {
    await withCapturedErrors(async (lines) => {
      const open = () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
      const first = await routeExamples.runRouteExamplesJob({
        nowMs: NOW_MS, log: { log: () => {}, error: () => {} },
        deps: { brainDb: freshBrain('f4-ctm-open-a'), openCtmDb: open },
      });
      const second = await routeExamples.runRouteExamplesJob({
        nowMs: NOW_MS, log: { log: () => {}, error: () => {} },
        deps: { brainDb: freshBrain('f4-ctm-open-b'), openCtmDb: open },
      });
      assert.equal(first.skipped, 'no_ctm', 'a throwing open keeps the job\'s own skip');
      assert.equal(second.skipped, 'no_ctm');
      const reported = lines.filter((line) => line.includes('reason=ctm_open_failed'));
      assert.equal(reported.length, 1, `one line per process per reason (got ${JSON.stringify(lines)})`);
      assert.match(reported[0], /^\[route-examples\] /);
      assert.match(reported[0], /class=ENOENT/, 'the error class is reported');
      assert.ok(!reported[0].includes('no such file'), 'the error MESSAGE never rides the line');
    });
  });

  test('a store with no turn_routes table is an absence, not a failure: no line at all', async () => {
    await withCapturedErrors(async (lines) => {
      const fixture = jobFixture('f4-no-ledger', { ledger: false });
      const out = await routeExamples.runRouteExamplesJob({
        nowMs: NOW_MS, log: { log: () => {}, error: () => {} }, deps: fixture.deps,
      });
      assert.equal(out.skipped, 'no_ledger');
      assert.deepEqual(lines, [], 'the probe answered false without throwing, so nothing is logged');
    });
  });

  test('a query that throws is reported once, and the run still returns its counts', async () => {
    await withCapturedErrors(async (lines) => {
      const fixture = jobFixture('f4-broken-read');
      // A handle whose transcript read is broken: the prompt join throws, every turn is unmatched, and
      // the failure is visible instead of looking like "this store has no prompts".
      const broken = {
        db: new Proxy(fixture.ctm, {
          get(target, prop) {
            if (prop !== 'prepare') return target[prop];
            return (sql) => {
              if (/conversation_text_items_v2/.test(String(sql))) throw Object.assign(new Error('no such column'), { code: 'SQLITE_ERROR' });
              return target.prepare(sql);
            };
          },
        }),
        close: () => {},
      };
      addTurn(fixture.ctm, { session_id: 's-broken', prompt_id: 'p-broken', at_ms: NOW_MS, sink_calls: 1 });
      const out = await routeExamples.runRouteExamplesJob({
        nowMs: NOW_MS, log: { log: () => {}, error: () => {} },
        deps: { brainDb: freshBrain('f4-broken-read-brain'), openCtmDb: () => broken },
      });
      assert.equal(out.read, 1);
      assert.equal(out.unmatched, 1, 'the turn is counted, not crashed');
      const reported = lines.filter((line) => line.includes('reason=prompt_items_read_failed'));
      assert.equal(reported.length, 1, `one line per reason (got ${JSON.stringify(lines)})`);
      assert.match(reported[0], /class=SQLITE_ERROR/);
    });
  });
});

// --- the descriptor (registration is another module's; this is the data) -------------------------------

describe('routeExamplesJobDescriptor', () => {
  test('declares host placement and the brief\'s scheduling shape', () => {
    const descriptor = routeExamples.routeExamplesJobDescriptor();
    assert.equal(descriptor.name, 'route-examples');
    assert.equal(descriptor.placement, 'host');
    assert.equal(descriptor.networkClass, 'local');
    assert.equal(descriptor.intervalMs, DAY_MS);
    assert.equal(descriptor.pool, 'io');
    assert.equal(descriptor.lane, 2);
    assert.equal(descriptor.priority, 8);
    assert.equal(descriptor.restartCatchupPolicy, 'defer');
    assert.equal(descriptor.startDelayMs, 30 * 60 * 1000);
    assert.equal(typeof descriptor.run, 'function');
  });

  test('run() delegates to the job seam with the log and deps', async () => {
    const seen = [];
    const log = { log: () => {}, error: () => {} };
    const descriptor = routeExamples.routeExamplesJobDescriptor({
      log,
      deps: { runRouteExamples: async (args) => { seen.push(args); return { ran: true }; } },
    });
    assert.deepEqual(await descriptor.run(), { ran: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].log, log);
    assert.equal(typeof seen[0].deps.runRouteExamples, 'function');
  });

  test('MEMDA_ROUTE_EXAMPLES=false skips the job without calling it', async () => {
    const previous = process.env.MEMDA_ROUTE_EXAMPLES;
    process.env.MEMDA_ROUTE_EXAMPLES = 'false';
    try {
      let calls = 0;
      const descriptor = routeExamples.routeExamplesJobDescriptor({
        log: { log: () => {}, error: () => {} },
        deps: { runRouteExamples: async () => { calls += 1; return { ran: true }; } },
      });
      assert.deepEqual(await descriptor.run(), { skipped: 'flag_off' });
      assert.equal(calls, 0);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_ROUTE_EXAMPLES;
      else process.env.MEMDA_ROUTE_EXAMPLES = previous;
    }
  });

  test('the flag defaults on in source', async () => {
    const previous = process.env.MEMDA_ROUTE_EXAMPLES;
    delete process.env.MEMDA_ROUTE_EXAMPLES;
    try {
      const descriptor = routeExamples.routeExamplesJobDescriptor({
        log: { log: () => {}, error: () => {} },
        deps: { runRouteExamples: async () => ({ ran: true }) },
      });
      assert.deepEqual(await descriptor.run(), { ran: true });
    } finally {
      if (previous !== undefined) process.env.MEMDA_ROUTE_EXAMPLES = previous;
    }
  });
});

// `memory/writing-pairs.js#registerWritingPairsJob` requires this module LAZILY so
// the job-registration path gains no edge to brain.js — a claim that was false while route-examples.js
// itself did `const brain = require('../brain')` at module load. brain.js refuses to load in a
// process whose role owns the brain by another route (packages/shared/sqlite-owner-guard.js), so this is
// asserted in a FRESH process: the file under test is required by this one, so its cache entry would
// always be present here.
describe('the module load graph (no eager brain.js)', () => {
  test('requiring route-examples.js does not load brain.js', () => {
    const { execFileSync } = require('node:child_process');
    const modulePath = require.resolve('../memory/route-examples');
    const brainPath = require.resolve('../brain');
    const script = `
      require(${JSON.stringify(modulePath)});
      process.stdout.write(require.cache[${JSON.stringify(brainPath)}] ? 'loaded' : 'not-loaded');
    `;
    const out = execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(out, 'not-loaded', 'loading memory/route-examples.js must not load brain.js');
  });

  test('the brain is still reached — lazily — when the module actually needs it', async () => {
    // The lazy require must not turn into a missing one: the kv store the job builds still talks to
    // the brain's own kv helpers.
    const fs = require('node:fs');
    const os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-route-examples-lazy-'));
    try {
      const db = cloneDb(dir, { name: 'lazy-brain.db' });
      const realEnsureDb = brain.ensureDb;
      let opened = 0;
      brain.ensureDb = () => { opened += 1; return db; };
      try {
        const run = await routeExamples.runRouteExamplesJob({
          log: { log: () => {}, error: () => {}, warn: () => {} },
          deps: { openCtmDb: () => null },
        });
        // 'no_ctm' (not 'no_brain') is the proof the job's own default openBrain reached the brain
        // through its lazy require; a deleted require would have thrown inside the try and read as
        // 'no_brain' instead.
        assert.equal(run.skipped, 'no_ctm', 'no CTM store -> the job reports it (the lazy brain path ran first)');
        assert.equal(opened, 1, 'the job opened the brain through its own lazy require');
      } finally {
        brain.ensureDb = realEnsureDb;
        try { brain.closeDb(true); } catch { /* expected: the fixture handle was already released */ }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
