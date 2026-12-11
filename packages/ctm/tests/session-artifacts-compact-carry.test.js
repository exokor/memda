'use strict';

// The compact SessionStart artifact carry.
//
// Tier: unit. The composer is driven through its REAL entry point
// (lib/api/ingress.js#handleClaudeHook) over a fake req/res, the wrapper through
// bin/claude-hook.js#formatHookOutput, and the ledger is a temp in-memory database seeded through
// the store's own write path. No server, no port, no real DB, no network, no wall-clock decision.
//
// Synthetic fixtures only: Examplecorp / example.com / EXAMPLEDOCID0001 and invented session ids.
// No real people, places, artefacts or captured content.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const Database = require('better-sqlite3');

const ingressApi = require('../lib/api/ingress');
const notice = require('../lib/session-artifacts-notice');
const { formatHookOutput } = require('../bin/claude-hook');
const { recordArtifactRefs } = require('../lib/storage/session-artifacts-store');
const stopCompact = require('../lib/stop-compact');

const { renderSessionArtifactsNotice, composeSessionArtifactsNotice, HEADER, NOTICE_MAX_CHARS } = notice;

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const SESSION = 'sess-invented-carry-1';      // the CTM session id on the hook payload
const DOC_URL = 'https://docs.example.com/d/EXAMPLEDOCID0001';
const DOC_KEY = 'gdoc:EXAMPLEDOCID0001';
const BASE_MS = Date.UTC(2026, 0, 5, 9, 0, 0); // an invented wall clock, UTC

function ledgerModule(db) {
  return {
    dbFor: (table) => {
      if (table === 'session_artifacts') return db;
      throw new Error(`unclassified table in this fixture: ${table}`);
    },
    getDb: () => db,
    // The start route's OTHER notice sources read nothing here.
    getWorkerSession: () => null,
    updateWorkerSession: () => true,
    listTerminalWorkerSessionsSince: () => [],
    programStoreMutate: () => { throw Object.assign(new Error('no program store in this test'), { code: 'store_unavailable' }); },
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

/** One row through the store's own UPSERT, so the fixture has the real table shape. */
function seedRow(db, { sessionId = SESSION, key, url = '', action = 'edited', labels = [], atMs = BASE_MS, prompt = '', final = '' } = {}) {
  recordArtifactRefs(db, {
    sessionId,
    turnId: `turn-${key}`,
    atMs,
    refs: [{ key, kind: key.split(':')[0], url, action, labels }],
    promptText: prompt,
    finalText: final,
  });
}

// ── the fake hook transport (same seam as the other ingress notice tests) ───────────────────────

function hookResponse() {
  const res = new EventEmitter();
  res.status = 0;
  res.body = '';
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) {
    this.body = String(body || '');
    this.emit('finish');
    this.emit('done');
    return this;
  };
  return res;
}

function sendHook(route, payload) {
  const res = hookResponse();
  const done = new Promise((resolve) => res.once('done', () => resolve(res)));
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return done;
}

function noticeTexts(res) {
  const parsed = JSON.parse(res.body || '{}');
  return Array.isArray(parsed.notices) ? parsed.notices.map((n) => String(n.text || '')) : [];
}

function compactPayload(sessionId, overrides = {}) {
  return {
    ctm_id: sessionId,
    session_id: 'provider-invented-1',
    hook_event_name: 'SessionStart',
    source: 'compact',
    ...overrides,
  };
}

// One temp in-memory ledger for the whole file (opened in `before`, closed in `after`).
let db = null;

test.before(() => {
  db = new Database(':memory:');
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule: ledgerModule(db),
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {},
      hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
  });
});

test.after(() => {
  ingressApi.configure({});
  if (db) db.close();
  db = null;
});

// ── a compact SessionStart carries the ledger, over BOTH seams ───────────────────────────

test('the compact SessionStart notice reaches the wire through formatHookOutput', () => {
  // The wrapper half, on its own: main returns '' here because 'SessionStart' is not an allowed event.
  const rendered = `- edited · Examplecorp plan · ${DOC_URL} · last 2026-01-05 · "Update the plan"`;
  const wire = formatHookOutput(JSON.stringify({ notices: [{ receipt_id: null, text: rendered }] }), 'SessionStart');
  const parsed = JSON.parse(wire);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(parsed.hookSpecificOutput.additionalContext.includes(DOC_URL));
});

test('handleClaudeHook composes the notice from a temp ledger for a compact SessionStart', async () => {
  seedRow(db, { key: DOC_KEY, url: DOC_URL, action: 'edited', labels: ['Examplecorp plan'], prompt: 'Update the Examplecorp plan', final: 'Updated the plan' });
  const res = await sendHook('start', compactPayload(SESSION));
  assert.equal(res.status, 200);
  const texts = noticeTexts(res);
  assert.equal(texts.length, 1, 'exactly one notice rides the compact SessionStart');
  assert.ok(texts[0].startsWith(HEADER));
  assert.ok(texts[0].includes(DOC_URL), 'the created/edited document URL is carried');
  assert.ok(texts[0].includes('Examplecorp plan'), 'and its title');
  // And the wrapper renders that SAME body onto Claude's wire.
  const wire = formatHookOutput(res.body, 'SessionStart');
  assert.ok(JSON.parse(wire).hookSpecificOutput.additionalContext.includes(DOC_URL));
});

// ── every other SessionStart source carries nothing ──────────────────────────────────────

test('only source=compact carries; startup / resume / clear produce no artifact notice', async () => {
  const sid = 'sess-invented-other-sources';
  seedRow(db, { sessionId: sid, key: DOC_KEY, url: DOC_URL, action: 'created', labels: ['Examplecorp plan'] });
  // Positive control: the SAME session DOES carry on a compact SessionStart.
  const carried = await sendHook('start', compactPayload(sid));
  assert.ok(noticeTexts(carried).some((t) => t.includes(DOC_URL)), 'the compact SessionStart carries (positive control)');
  for (const source of ['startup', 'resume', 'clear']) {
    const res = await sendHook('start', compactPayload('sess-invented-other-sources', { source }));
    const texts = noticeTexts(res);
    assert.equal(texts.some((t) => t.startsWith(HEADER)), false, `source=${source} carries no artifact notice`);
    assert.equal(formatHookOutput(res.body, 'SessionStart'), '', `source=${source} prints nothing`);
  }
});

// ── 50 rows are bounded, ordered and summarised ──────────────────────────────────────────

test('50 rows stay within 3,000 chars, created/edited before referenced, newest first', () => {
  const rows = [];
  for (let i = 0; i < 50; i += 1) {
    // One row per DAY, so "newest first" is observable in the rendered dates (not just in the ms).
    rows.push({
      session_id: SESSION,
      artifact_key: `file:/repo/examplecorp/module-${String(i).padStart(2, '0')}.js`,
      kind: 'file',
      url: '',
      action: i < 20 ? (i % 2 === 0 ? 'created' : 'edited') : 'referenced',
      labels_json: JSON.stringify([`Examplecorp module ${i}`]),
      context: `Edit module ${i} | Done with module ${i}`,
      first_seen_ms: BASE_MS + i * 86_400_000,
      last_seen_ms: BASE_MS + i * 86_400_000,
      touch_count: 1,
      last_turn_id: `turn-${i}`,
    });
  }
  const text = renderSessionArtifactsNotice(rows, { maxChars: NOTICE_MAX_CHARS });
  assert.ok(text.length <= NOTICE_MAX_CHARS, `notice was ${text.length} chars`);
  const lines = text.split('\n');
  assert.equal(lines[0], HEADER);
  const rowLines = lines.filter((line) => /^- (?:created|edited|referenced) · /.test(line));
  const actions = rowLines.map((line) => line.slice(2).split(' · ')[0]);
  assert.ok(actions.includes('referenced'), 'the referenced block is reached before the budget runs out');
  // created/edited (rank 0) strictly before referenced (rank 1)
  const rankOf = actions.map((action) => (action === 'referenced' ? 1 : 0));
  assert.deepEqual(rankOf, [...rankOf].sort((a, b) => a - b));
  // newest first inside each block: every same-rank pair is strictly descending
  const dates = rowLines.map((line) => /last (\d{4}-\d{2}-\d{2})/.exec(line)[1]);
  for (let i = 1; i < dates.length; i += 1) {
    if (rankOf[i] === rankOf[i - 1]) assert.ok(dates[i] < dates[i - 1], `row ${i} (${dates[i]}) must be older than row ${i - 1} (${dates[i - 1]})`);
  }
  for (let i = 1; i < dates.length; i += 1) {
    if (rankOf[i] === rankOf[i - 1]) assert.ok(dates[i] <= dates[i - 1], `row ${i} (${dates[i]}) must not be newer than row ${i - 1} (${dates[i - 1]})`);
  }
  // the trailing summary counts exactly the rows that did not fit
  const cut = 50 - rowLines.length;
  assert.ok(cut > 0, 'this fixture must overflow the cap');
  assert.ok(text.endsWith(`(+${cut} more: memda_search_sessions lists them)`), `expected a "(+${cut} more" tail`);
});

// ── the owner focus line names the artifacts, within its cap ─────────────────────────────

test('the owner focus line names the documents, tickets and URLs and stays within 400 chars', () => {
  const line = stopCompact.buildStopCompactFocus({ class: 'owner' });
  assert.ok(line.includes('documents, tickets and URLs'), line);
  assert.ok(line.includes('(with their ids)'), line);
  assert.ok(line.length <= stopCompact.STOP_COMPACT.FOCUS_MAX_CHARS, `focus line was ${line.length} chars`);
  assert.equal(stopCompact.STOP_COMPACT.FOCUS_MAX_CHARS, 400);
});

// ── the carry flag turns it all off ──────────────────────────────────────────────────────

test('CTM_SESSION_ARTIFACT_CARRY=0 keeps the compact SessionStart silent', async () => {
  seedRow(db, { sessionId: 'sess-invented-flag-off', key: DOC_KEY, url: DOC_URL, action: 'created', labels: ['Examplecorp plan'] });
  const previous = process.env.CTM_SESSION_ARTIFACT_CARRY;
  // Positive control FIRST: with the flag unset the same payload DOES carry the notice.
  delete process.env.CTM_SESSION_ARTIFACT_CARRY;
  const on = await sendHook('start', compactPayload('sess-invented-flag-off'));
  assert.ok(noticeTexts(on).some((t) => t.includes(DOC_URL)), 'carry is ON by default in source');
  process.env.CTM_SESSION_ARTIFACT_CARRY = '0';
  try {
    const res = await sendHook('start', compactPayload('sess-invented-flag-off'));
    assert.equal(noticeTexts(res).length, 0, 'flag 0 emits no notice');
    assert.equal(formatHookOutput(res.body, 'SessionStart'), '');
    // The pure composer agrees, and the renderer itself is unaffected (the gate is the composer's).
    assert.equal(composeSessionArtifactsNotice(compactPayload('sess-invented-flag-off'), undefined, ledgerModule(db)), undefined);
  } finally {
    if (previous === undefined) delete process.env.CTM_SESSION_ARTIFACT_CARRY;
    else process.env.CTM_SESSION_ARTIFACT_CARRY = previous;
  }
});

// ── extra shapes (not covered above) ──────────────────────────────────────────────────────────

test('a session with no ledger rows carries nothing', async () => {
  const res = await sendHook('start', compactPayload('sess-invented-empty'));
  assert.equal(noticeTexts(res).length, 0);
});

test('a machine whose ledger table was never created reads as no rows (and creates nothing)', () => {
  const bare = new Database(':memory:');
  try {
    const payload = compactPayload('sess-invented-no-table');
    assert.equal(composeSessionArtifactsNotice(payload, undefined, ledgerModule(bare)), undefined);
    const tables = bare.prepare("SELECT name FROM sqlite_master WHERE name='session_artifacts'").all();
    assert.deepEqual(tables, [], 'the read path never runs the ensure-only DDL');
  } finally {
    bare.close();
  }
});

test('a ledger read that throws degrades to no notice, never a failed hook (the failure path)', async () => {
  // The composer's own try/catch: a handle whose `prepare()` throws must not turn a compact hook into a 500.
  const boom = { prepare() { throw new Error('invented sqlite failure'); } };
  const rewire = (dbModule) => ingressApi.configure({
    isLocalhost: () => true,
    dbModule,
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {},
      hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
  });
  rewire(boom);
  try {
    const res = await sendHook('start', compactPayload(SESSION));
    assert.equal(res.status, 200, 'the hook still answers');
    assert.equal(noticeTexts(res).some((t) => t.startsWith(HEADER)), false, 'no artifact notice on a failed read');
  } finally {
    rewire(ledgerModule(db));
  }
});

test('a malformed labels_json and an empty url still render one clean row line', () => {
  const text = renderSessionArtifactsNotice([{
    artifact_key: 'issue:EXAMPLE-42',
    url: '',
    action: 'created',
    labels_json: '{not json',
    context: 'Open the tracker item | Filed as EXAMPLE-42',
    last_seen_ms: BASE_MS,
  }]);
  const line = text.split('\n')[1];
  assert.equal(line, '- created · issue:EXAMPLE-42 · issue:EXAMPLE-42 · last 2026-01-05 · "Open the tracker item | Filed as EXAMPLE-42"');
});

test('the renderer is pure: it does not mutate or reorder the caller\'s array', () => {
  const rows = [
    { artifact_key: 'b', url: '', action: 'referenced', labels_json: '[]', context: '', last_seen_ms: BASE_MS + 1 },
    { artifact_key: 'a', url: '', action: 'edited', labels_json: '[]', context: '', last_seen_ms: BASE_MS },
  ];
  renderSessionArtifactsNotice(rows);
  assert.deepEqual(rows.map((row) => row.artifact_key), ['b', 'a']);
});

test('a bounded maxChars still ends with the summary line rather than a partial notice', () => {
  const rows = [];
  for (let i = 0; i < 12; i += 1) {
    rows.push({
      artifact_key: `file:/repo/examplecorp/long-name-${i}.js`, url: '', action: 'edited',
      labels_json: JSON.stringify([`Examplecorp invented label ${i}`]),
      context: `Edit ${i} | Done ${i}`, last_seen_ms: BASE_MS + i,
    });
  }
  const text = renderSessionArtifactsNotice(rows, { maxChars: 400 });
  assert.ok(text.length <= 400, `notice was ${text.length} chars`);
  assert.match(text, /\(\+\d+ more: memda_search_sessions lists them\)$/);
  assert.equal(renderSessionArtifactsNotice([], { maxChars: 400 }), '');
});

test('the wrapper renders nothing for a body with no notices on SessionStart', () => {
  assert.equal(formatHookOutput('{"matched":true}', 'SessionStart'), '');
  assert.equal(formatHookOutput('{"notices":[]}', 'SessionStart'), '');
  assert.equal(formatHookOutput('not json', 'SessionStart'), '');
});
