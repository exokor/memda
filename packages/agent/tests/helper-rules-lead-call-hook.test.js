'use strict';

// lib/helper-rules/
// lead-call-hook.js is the one place a lead's Memda tool call is labelled. Pure unit test: the
// brainWrite seam is stubbed through require.cache, so nothing here opens a database, a port or a
// network socket. Every wait/status result fed to the hook is a variant of the shared contract
// fixture (packages/shared/fixtures/worker-status-payloads.json), verbatim — the shape CTM emits.

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { factsFromPayload, labelFromFacts } = require('../lib/helper-rules/label');
// The ledger table's own DDL owner — the escalation counter reads its rows, so the
// stub grader's ledger write below has to land in a real one.
const { ensureModelUsageLedgerSchema } = require('../brain/model-usage-schema');
// The delegate row's own facts + v3 label, so the stubbed closer returns the same shape
// store.js returns for a delegate-only close.
const { delegateFactsFromPayload, labelDelegate, landedOf } = require('../lib/helper-rules/label');
// grade.js reads the role API's output ceiling at LOAD time, and a top-level
// `before()` hook runs eagerly at its call site (Node 25) -- i.e. before the hook module (and so
// grade.js) is required below. The real module is therefore read HERE, and its value is carried on
// the stub below, so the stubbed seam mirrors the shape a load-time consumer reads.
const MODEL_ROLES_REAL = require('../llm/model-roles');
const { MAX_COMPLETION_TOKENS } = MODEL_ROLES_REAL;

const FIXTURE = require('@memda/shared/fixtures/worker-status-payloads.json');
const VARIANTS = FIXTURE.variants;

const HOOK_PATH = path.join(__dirname, '..', 'lib', 'helper-rules', 'lead-call-hook.js');
const BRAIN_WRITE_PATH = require.resolve('../loops/brain-write');

// The hook parks rendered_brief_path and grade.js reads the FILE, so the
// cards need real brief files. One temp dir per run, removed in after().
const BRIEF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-rules-briefs-'));
function briefPathFor(n) {
  const briefPath = path.join(BRIEF_DIR, `brief-${n}.md`);
  fs.writeFileSync(briefPath, `BRIEF-TEXT-${n}\n`);
  return briefPath;
}
after(() => { fs.rmSync(BRIEF_DIR, { recursive: true, force: true }); });

/** A verbatim copy of one fixture variant (the consumer drives the hook with it). */
function variant(name) {
  return structuredClone(VARIANTS[name]);
}

// --- the brainWrite seam + a store-like close (the store contract, stubbed) -----------------

const writes = [];
let writeImpl = null;
let savedBrainWrite;
// The fake brain: the explore rows the hook opened, keyed by worker_id (what the store keys on).
let openRows;
// The delegate rows the same launch opened, keyed the same way.
let delegateRows;
let closeSeq;
// The store-like results the closer returned (the merged facts the hook grades from).
let closeResults;
// The program verdict the next delegate close reports, or null for a row with no
// verdict at all (every other test below). `store.js` computes the real one and puts it on the
// result; the counter/escalation path is what this file exercises, so a literal is enough.
let delegateVerdict;

before(() => {
  savedBrainWrite = require.cache[BRAIN_WRITE_PATH];
  require.cache[BRAIN_WRITE_PATH] = {
    id: BRAIN_WRITE_PATH,
    filename: BRAIN_WRITE_PATH,
    loaded: true,
    exports: {
      brainWrite: (...args) => {
        writes.push(args);
        return writeImpl ? writeImpl(...args) : Promise.resolve({ ok: true });
      },
    },
  };
});

after(() => {
  if (savedBrainWrite) require.cache[BRAIN_WRITE_PATH] = savedBrainWrite;
  else delete require.cache[BRAIN_WRITE_PATH];
});

// The spot-check grade's two seams, stubbed with the same require.cache idiom as
// the brain-write seam above — llm/model-roles is the pinned grader call (never a real model),
// lib/brain-events is the kv read that resolves the pin.
const MODEL_ROLES_PATH = require.resolve('../llm/model-roles');
const BRAIN_EVENTS_PATH = require.resolve('../lib/brain-events');
const GRADE_PIN = 'claude-opus-5-5';
const GRADE_REPLY = '{"sufficient": true, "coverage": "all", "inaccuracies": 0, "why": "complete"}';

let savedModelRoles;
let savedBrainEvents;
let gradeRequests;
let gradeReply;
let gradeError;
let gradeDb;
/** When set, the grader call never settles — no ledger row, no grade write — which
 *  is the burst a real model call in flight produces (the tally, not the ledger, must cap it). */
let gradeHang = false;
/** How many ledger rows this test has written (the stub's PRIMARY KEY, and the count). */
let ledgerRows = 0;

/** SQLite's `datetime('now')` text form — the shape `model_usage_ledger.created_at` is stored in. */
function sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

before(() => {
  gradeDb = new Database(':memory:');
  gradeDb.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT)');
  gradeDb.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('helper_rules.grader_model', GRADE_PIN);
  // The escalation cap is counted from the grader's OWN ledger rows, so the
  // table the counter reads has to exist here. The brain's one owner of that DDL writes it.
  ensureModelUsageLedgerSchema(gradeDb);

  savedModelRoles = require.cache[MODEL_ROLES_PATH];
  require.cache[MODEL_ROLES_PATH] = {
    id: MODEL_ROLES_PATH,
    filename: MODEL_ROLES_PATH,
    loaded: true,
    exports: {
      // grade.js imports this at load time -- the stub has to carry it or the grader's
      // budget reads as undefined.
      MAX_COMPLETION_TOKENS: MODEL_ROLES_REAL.MAX_COMPLETION_TOKENS,
      completeForRole: async (request) => {
        gradeRequests.push(request);
        // A call still in flight has written nothing to the ledger yet — and the
        // ledger row is what `escalationsToday` counts. A never-settling promise is that state.
        if (gradeHang) return new Promise(() => {});
        // The two columns the counter reads, written exactly as completeForRole writes them
        // (feature = the task name, metadata = the caller's object) — and `created_at` from
        // Date.now(), not from SQLite's clock, so a test can place the row on a chosen UTC day.
        ledgerRows += 1;
        gradeDb.prepare('INSERT INTO model_usage_ledger (id, feature, metadata, created_at) VALUES (?, ?, ?, ?)')
          .run(`ledger-${ledgerRows}`, request.task, JSON.stringify(request.metadata || {}), sqliteUtc(Date.now()));
        if (gradeError) throw gradeError;
        return { content: gradeReply, model: request.model };
      },
    },
  };
  savedBrainEvents = require.cache[BRAIN_EVENTS_PATH];
  require.cache[BRAIN_EVENTS_PATH] = {
    id: BRAIN_EVENTS_PATH,
    filename: BRAIN_EVENTS_PATH,
    loaded: true,
    exports: { getDb: () => gradeDb, getBrainCapabilities: () => ({}) },
  };
});

after(() => {
  if (savedModelRoles) require.cache[MODEL_ROLES_PATH] = savedModelRoles;
  else delete require.cache[MODEL_ROLES_PATH];
  if (savedBrainEvents) require.cache[BRAIN_EVENTS_PATH] = savedBrainEvents;
  else delete require.cache[BRAIN_EVENTS_PATH];
  try { gradeDb.close(); } catch { /* expected: the in-memory handle may already be closed by a failed setup */ }
});

const hook = require('../lib/helper-rules/lead-call-hook');

beforeEach(() => {
  hook._resetForTests();
  writes.length = 0;
  writeImpl = null;
  openRows = new Map();
  delegateRows = new Map();
  closeSeq = 0;
  closeResults = [];
  delegateVerdict = null;
  gradeRequests = [];
  gradeReply = GRADE_REPLY;
  gradeError = null;
  gradeHang = false;
  // Each test starts with an empty ledger, so the daily escalation counter is deterministic.
  ledgerRows = 0;
  gradeDb.prepare('DELETE FROM model_usage_ledger').run();
});

function payloadsFor(method) {
  return writes.filter(([called]) => called === method).map(([, ...rest]) => rest);
}

/** The explore rows the hook opened (helperRulesRecordOutcome, kind explore). */
function openWrites() {
  return writes.filter(([m, p]) => m === 'helperRulesRecordOutcome' && p.kind === 'explore').map(([, p]) => p);
}

/** The wait-watch rows the hook wrote. */
function waitWatchWrites() {
  return writes.filter(([m, p]) => m === 'helperRulesRecordOutcome' && p.kind === 'wait-watch').map(([, p]) => p);
}

/** The close calls: { workerId, facts } as the hook sent them. */
function closeCalls() {
  return writes.filter(([m]) => m === 'helperRulesCloseOutcomeByWorker').map(([, workerId, patch]) => ({ workerId, facts: patch.facts }));
}

/**
 * closeOutcomeByWorker, reduced to what the hook depends on: resolve the open row by
 * worker_id, fill the nulls its facts_json still holds, label with labelFromFacts, return the row.
 *
 * The SECOND row — every launch also opens a `delegate|<task class>|<route>:<model>` row,
 * and one close closes both. store.js returns the EXPLORE result when the worker had one and the
 * delegate result otherwise (`exploreResult || any`), so that is what this stub does: `kind` is
 * therefore set on a delegate close and absent on an explore close, exactly as the hook reads it.
 */
function storeLikeClose(workerId, patch) {
  const row = openRows.get(workerId);
  const delegate = delegateRows.get(workerId);
  if (!row && !delegate) return { closed: false };
  const incoming = (patch && patch.facts) || {};
  const merged = { ...(incoming || {}) };
  for (const key of ['opened_at', 'brief_path', 'harness']) {
    if (merged[key] == null && row && row.facts[key] != null) merged[key] = row.facts[key];
  }
  if (row) openRows.delete(workerId);
  delegateRows.delete(workerId);
  closeSeq += 1;
  if (row) {
    return { closed: true, id: row.id, seq: closeSeq, cell: { cell_key: row.cell_key }, labelled: labelFromFacts('explore', merged), facts: merged };
  }
  // The delegate row keeps its own open-time facts (opened_at / brief_path / harness), exactly as
  // the store merges them, and the resume depth rides beside `facts`.
  const stored = JSON.parse(delegate.payload.facts_json || '{}');
  const facts = delegateFactsFromPayload({ ...stored, ...merged }, {
    generation: Number.isFinite(Number(patch && patch.generation)) ? Number(patch.generation) : undefined,
    route: delegate.payload.route,
    model: delegate.payload.model,
    worker_profile: delegate.payload.worker_profile,
  });
  const label = labelDelegate(facts);
  return {
    closed: true,
    id: delegate.payload.id,
    seq: closeSeq,
    cell: { cell_key: delegate.payload.cell_key },
    kind: 'delegate',
    labelled: { decision: label, label, landed: landedOf(facts) },
    facts,
    // store.js attaches the row's program verdict to the close result, which is
    // what the hook reads to decide an escalation. Off by default here so no earlier test moves.
    ...(delegateVerdict ? { verdict: delegateVerdict } : {}),
  };
}

function installStore() {
  writeImpl = (method, ...args) => {
    if (method === 'helperRulesRecordOutcome') {
      const payload = args[0];
      if (payload && payload.kind === 'explore') {
        openRows.set(payload.worker_id, {
          id: payload.id,
          cell_key: payload.cell_key,
          facts: JSON.parse(payload.facts_json || '{}'),
        });
      }
      if (payload && payload.kind === 'delegate') {
        delegateRows.set(payload.worker_id, { payload });
      }
      return { ok: true };
    }
    if (method === 'helperRulesCloseOutcomeByWorker') {
      const result = storeLikeClose(args[0], args[1]);
      closeResults.push(result);
      return result;
    }
    return { ok: true };
  };
}

/** The route of a worker has to be known before its cell can be named. */
function recordDelegation(ctmSessionId = 'w-1', overrides = {}) {
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_delegate_implementation',
    args: { agent: 'claude' },
    result: {
      ctm_session_id: ctmSessionId,
      delegation_invocation_id: `inv-${ctmSessionId}`,
      worker_profile: 'implementation',
      route: 'route-a',
      agent: 'claude',
      ...overrides,
    },
    at: 1770000000000,
  });
}

/** A review delegation — the only one that opens an explore row. */
function delegateReview(ctmSessionId = 'w-1', overrides = {}) {
  recordDelegation(ctmSessionId, { worker_profile: 'review', ...overrides });
}

// --- The terminal read closes the row through the payload -----------------

test('fixture wait_no_id (review delegate w-1) closes as handoff with 13 rows and $0.054', () => {
  installStore();
  delegateReview('w-1', { rendered_brief_path: briefPathFor(1), harness: 'claude-code' });
  writes.length = 0;

  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: {},
    result: variant('wait_no_id'),
    at: 1770000139896,
  });

  const closes = closeCalls();
  assert.equal(closes.length, 1, 'the recommended no-id wait closes the hand-off');
  assert.equal(closes[0].workerId, 'w-1', 'the woken worker comes from res.worker.ctm_session_id');
  const facts = closes[0].facts;
  assert.equal(facts.report_citation_rows, 13);
  assert.equal(facts.worker_spend_usd, 0.054);
  assert.equal(facts.wait_variant, 'wait_no_id');
  assert.equal(facts.woke_on, 'terminal');
  assert.equal(facts.terminal_status, 'report_ready');
  assert.equal(facts.report_source, 'report');
  const labelled = labelFromFacts('explore', facts);
  assert.equal(labelled.decision, 'handoff');
  assert.equal(labelled.report_rows, 13);
  assert.equal(labelled.helper_usd, 0.054);
});

test('fixture codex_exited via memda_worker_status closes as handoff with 21 rows', () => {
  installStore();
  delegateReview('w-2', { rendered_brief_path: briefPathFor(2), harness: 'codex-cli' });
  writes.length = 0;

  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: 'w-2' },
    result: variant('codex_exited'),
    at: 1770000600000,
  });

  const closes = closeCalls();
  assert.equal(closes.length, 1);
  assert.equal(closes[0].workerId, 'w-2');
  assert.equal(closes[0].facts.terminal_status, 'exited');
  assert.equal(closes[0].facts.report_source, 'last_message', 'a Codex review worker ends exited with a last message');
  assert.equal(closes[0].facts.wait_variant, 'status_by_id');
  assert.equal(closes[0].facts.report_citation_rows, 21);
  const labelled = labelFromFacts('explore', closes[0].facts);
  assert.equal(labelled.decision, 'handoff');
  assert.equal(labelled.report_rows, 21);
});

test('fixture failed closes as fallback; a terminal read with 0 citations is a fallback too', () => {
  installStore();
  delegateReview('w-3');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: { ctm_session_id: 'w-3' },
    result: variant('failed'),
    at: 1770000600000,
  });
  const closes = closeCalls();
  assert.equal(closes.length, 1);
  assert.equal(closes[0].facts.terminal_status, 'failed');
  assert.equal(labelFromFacts('explore', closes[0].facts).decision, 'fallback');
  assert.equal(closes[0].facts.wait_variant, 'wait_by_id');
});

test('an error payload is not evidence — it closes nothing', () => {
  installStore();
  delegateReview('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: 'w-1' },
    result: { error: 'x', status: 'failed' },
    at: 1770000600000,
  });
  assert.deepEqual(closeCalls(), [], 'a payload carrying error closes nothing');
  assert.equal(waitWatchWrites().length, 0, 'and writes no wait-watch row either');
});

test('a terminal payload without report_citation_rows is unmeasured, never fallback', () => {
  installStore();
  delegateReview('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: 'w-1' },
    result: { ctm_session_id: 'w-1', status: 'report_ready', report_source: 'report', report_present: true },
    at: 1770000600000,
  });
  const closes = closeCalls();
  assert.equal(closes.length, 1, 'the row is still closed');
  assert.equal(closes[0].facts.report_citation_rows, null, 'the count is unknown, not zero');
  assert.equal(labelFromFacts('explore', closes[0].facts).decision, 'unmeasured');
  assert.notEqual(labelFromFacts('explore', closes[0].facts).decision, 'fallback');
});

test('a cache miss (a restart) still sends one close, and a repeat sends none', () => {
  installStore();
  delegateReview('w-1');
  // Simulated restart: the hook forgets everything; only the fake brain keeps the row.
  hook._resetForTests();
  writes.length = 0;

  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: 'w-1' },
    result: variant('status_by_id'),
    at: 1770000600000,
  });
  assert.equal(closeCalls().length, 1, 'the row is resolved by worker_id, not by the process-local cache');
  assert.equal(closeCalls()[0].workerId, 'w-1');
  assert.equal(closeCalls()[0].facts.opened_at, null, 'the hook has no cache entry to read opened_at from');
  assert.equal(closeResults[0].closed, true, 'the row was found by worker_id');
  assert.equal(closeResults[0].facts.opened_at, 1770000000000, 'opened_at is filled from the stored facts_json');

  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: 'w-1' },
    result: variant('status_by_id'),
    at: 1770000660000,
  });
  assert.equal(closeCalls().length, 1, 'repeated terminal reads of one worker send at most one close per process');
});

test('a timeout wait and a route wait close nothing', () => {
  installStore();
  delegateReview('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: {},
    result: variant('wait_no_id_timeout'),
    at: 1770000600000,
  });
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: { route: 'r-1' },
    result: variant('wait_by_route'),
    at: 1770000700000,
  });
  assert.deepEqual(closeCalls(), [], 'a worker that is not terminal (and a route wait with no payload) closes nothing');
});

// --- The accessor rule -------------------------------------------------------

// The hook reads the wait/status result only through workerPayloadOf, and the
// delegate result only in the delegate branch. This asserts the source, so a new `res.<field>`
// read has to be added to the allow-list on purpose.
// Adds two: `task` (the normalised card mcp-server copies onto the delegate
// result) and `model` (the resolved id the delegate cell key is minted from). Both are
// on the documented delegate response (session-create/delegate-worker.js's return), never a
// passthrough of the raw payload.
const RES_ALLOW_LIST = new Set([
  'woke_on', 'watcher_decisions', 'worker', 'workers',
  'ctm_session_id', 'delegation_invocation_id', 'worker_profile', 'route', 'agent',
  'rendered_brief_path', 'harness', 'task', 'model',
]);

test('the hook reads no res.* field outside the allow-list', () => {
  const source = fs.readFileSync(HOOK_PATH, 'utf8');
  const found = new Set();
  for (const match of source.matchAll(/\bres\.([A-Za-z_]+)/g)) found.add(match[1]);
  const offenders = [...found].filter((name) => !RES_ALLOW_LIST.has(name));
  assert.deepEqual(offenders, [], `res.* reads outside the allow-list: ${offenders.join(', ')}`);
  assert.equal(source.includes('res.report_text'), false, 'report_text is never read');
});

// --- The ACT rule names the worker ----------------------------------------------

test('a wake for B is empty when the lead acts on A, useful when it acts on B', () => {
  recordDelegation('w-a', { route: 'route-a' });
  recordDelegation('w-b', { route: 'route-b' });
  writes.length = 0;
  const wake = (at) => hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: {},
    result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-b', at, decision: 'WAKE_LEAD', silent: false }] },
    at,
  });

  wake(1770000000000);
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: { ctm_session_id: 'w-a' }, result: {}, at: 1770000010000 });
  let rows = waitWatchWrites();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, 'empty', 'stopping A does not answer a wake about B');
  assert.equal(rows[0].cell_key, 'wait-watch|default|route-b');
  assert.equal(JSON.parse(rows[0].facts_json).next_call.names_worker, false);

  wake(1770000100000);
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: { ctm_session_id: 'w-b' }, result: {}, at: 1770000110000 });
  rows = waitWatchWrites();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].label, 'useful', 'stopping B answers B\'s wake');
  assert.equal(JSON.parse(rows[1].facts_json).next_call.names_worker, true);
});

test('the wake the bounded buffer drops is written as a dropped empty row', () => {
  recordDelegation('w-b', { route: 'route-b' });
  writes.length = 0;
  // MAP_MAX is 256: the 257th wake pushes the oldest one out of the buffer.
  const decisions = Array.from({ length: 257 }, (_, index) => ({ worker_id: 'w-b', at: index, decision: 'WAKE_LEAD', silent: false }));
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_wait',
    args: {},
    result: { woke_on: 'watcher', watcher_decisions: decisions },
    at: 1770000000000,
  });
  const dropped = waitWatchWrites().filter((row) => row.label === 'empty');
  assert.equal(dropped.length, 1, 'exactly the shifted-out wake is recorded, not silently lost');
  const facts = JSON.parse(dropped[0].facts_json);
  assert.equal(facts.dropped, true);
  assert.equal(facts.next_call, null);
});

// --- wait-watch rows carry facts + version -----------------------------------

test('a review delegation opens an explore outcome with worker_id, facts and label_version', () => {
  installStore();
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_delegate_implementation',
    args: { agent: 'codex' },
    result: {
      ctm_session_id: 'w-9', delegation_invocation_id: 'inv-9', worker_profile: 'review',
      route: 'route-a', agent: 'codex', harness: 'codex-cli', rendered_brief_path: '/tmp/brief-w-9.md',
    },
    at: 1770000000000,
  });
  const opens = openWrites();
  assert.equal(opens.length, 1);
  assert.equal(opens[0].id, 'inv-9');
  assert.equal(opens[0].cell_key, 'explore|default|codex');
  assert.equal(opens[0].decision, 'open');
  assert.equal(opens[0].worker_id, 'w-9');
  assert.equal(opens[0].label_version, 3);
  // The open row also records the lead key that owns the cell.
  assert.deepEqual(JSON.parse(opens[0].facts_json), {
    opened_at: 1770000000000, harness: 'codex-cli', brief_path: '/tmp/brief-w-9.md', lead_session_id: 'lead-1',
  });
  assert.deepEqual(hook.workerRouteOf('w-9'), {
    route: 'route-a', agent: 'codex', invocation_id: 'inv-9', profile: 'review',
  });
  assert.deepEqual(hook.leadWorkersOf('lead-1').map((w) => w.ctm_session_id), ['w-9']);
});

// Merged from main in this shape:
// a provisional report_ready is a live worker's interim report -- it closes nothing; the final
// read closes the row once.
test('a provisional report_ready status leaves the hand-off open; the final read closes it once', () => {
  installStore();
  delegateReview('w-9');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_status', args: { ctm_session_id: 'w-9' },
    result: { ctm_session_id: 'w-9', status: 'report_ready', report_provisional: true, report_source: 'report', report_citation_rows: 1 },
    at: 1770000060000,
  });
  assert.deepEqual(closeCalls(), [], 'a provisional read closes nothing');
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_status', args: { ctm_session_id: 'w-9' },
    result: { ctm_session_id: 'w-9', status: 'report_ready', report_provisional: false, report_source: 'report', report_citation_rows: 2 },
    at: 1770000120000,
  });
  const closes = closeCalls();
  assert.equal(closes.length, 1, 'the final read closes it exactly once');
  assert.equal(closes[0].workerId, 'w-9');
  assert.equal(closes[0].facts.report_citation_rows, 2);
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_status', args: { ctm_session_id: 'w-9' },
    result: { ctm_session_id: 'w-9', status: 'report_ready', report_provisional: false, report_source: 'report', report_citation_rows: 2 },
    at: 1770000180000,
  });
  assert.equal(closeCalls().length, 1, 'a repeat terminal read sends no second close');
});

test('a memda_worker_wait result with worker.report_provisional true leaves the hand-off open', () => {
  installStore();
  delegateReview('w-9');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'terminal', worker: { ctm_session_id: 'w-9', status: 'report_ready', report_provisional: true } },
    at: 1770000060000,
  });
  assert.deepEqual(closeCalls(), [], 'a provisional nested status closes nothing');
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'terminal', worker: { ctm_session_id: 'w-9', status: 'report_ready', report_provisional: false, report_source: 'report', report_citation_rows: 1 } },
    at: 1770000120000,
  });
  const closes = closeCalls();
  assert.equal(closes.length, 1, 'the final read closes it exactly once');
  assert.equal(closes[0].workerId, 'w-9');
  assert.equal(labelFromFacts('explore', closes[0].facts).decision, 'handoff');
});

test('a watcher WAKE_LEAD then memda_stop_worker is one useful outcome on the route cell', () => {
  recordDelegation('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: { ctm_session_id: 'w-1' },
    result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-1', at: 1770000000000, decision: 'WAKE_LEAD', silent: false, reason: 'new commit' }] },
    at: 1770000000000,
  });
  assert.deepEqual(writes, [], 'the wake is pending until the lead answers it');
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: { ctm_session_id: 'w-1' }, result: { accepted: true }, at: 1770000030000 });
  const outcomes = waitWatchWrites();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].label, 'useful');
  assert.equal(outcomes[0].cell_key, 'wait-watch|default|route-a');
  assert.equal(outcomes[0].id, `${new Date(1770000000000).toISOString()}:w-1:0`);
  assert.equal(outcomes[0].decision, 'WAKE_LEAD');
  assert.equal(outcomes[0].worker_id, 'w-1');
  assert.equal(outcomes[0].label_version, 3);
  const facts = JSON.parse(outcomes[0].facts_json);
  assert.equal(facts.decision, 'WAKE_LEAD');
  assert.equal(facts.silent, false);
  assert.equal(facts.woke_on, 'watcher');
  assert.deepEqual(facts.next_call, { tool: 'memda_stop_worker', names_worker: true });
});

test('the same wake followed by another wait instead is an empty outcome', () => {
  recordDelegation('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-1', at: 1, decision: 'WAKE_LEAD', silent: false }] },
    at: 1770000000000,
  });
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {}, result: { woke_on: 'timeout' }, at: 1770000001000 });
  const outcomes = waitWatchWrites();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].label, 'empty');
  assert.equal(outcomes[0].cell_key, 'wait-watch|default|route-a');
});

test('three silent ticks then a stop store only the silent WAKE_LEAD, labelled silent_useful (KEEP_WAITING ticks are never rows)', () => {
  recordDelegation('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: {
      woke_on: 'timeout',
      watcher_decisions: [
        { worker_id: 'w-1', at: 1, decision: 'WAKE_LEAD', silent: true },
        { worker_id: 'w-1', at: 2, decision: 'KEEP_WAITING', silent: true },
        { worker_id: 'w-1', at: 3, decision: 'KEEP_WAITING', silent: true },
      ],
    },
    at: 1770000000000,
  });
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: { ctm_session_id: 'w-1' }, result: { accepted: true }, at: 1770000060000 });
  const labels = waitWatchWrites().map((row) => row.label).sort();
  assert.deepEqual(labels, ['silent_useful']);
});

test('a terminal failed worker after a stored KEEP_WAITING records a late outcome with facts', () => {
  recordDelegation('w-1');
  writes.length = 0;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'timeout', watcher_decisions: [{ worker_id: 'w-1', at: 1, decision: 'KEEP_WAITING', silent: false }] },
    at: 1770000000000,
  });
  assert.deepEqual(waitWatchWrites(), [], 'a KEEP_WAITING tick stores no row of its own');
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: { ctm_session_id: 'w-1' },
    result: { woke_on: 'terminal', ctm_session_id: 'w-1', status: 'failed' }, at: 1770000120000,
  });
  const late = waitWatchWrites().filter((row) => row.label === 'late');
  assert.equal(late.length, 1);
  assert.equal(late[0].cell_key, 'wait-watch|default|route-a');
  const facts = JSON.parse(late[0].facts_json);
  assert.equal(facts.late, true);
  assert.equal(facts.terminal_status, 'failed');
  assert.equal(facts.worker_id, 'w-1');
});

test('a pending outcome older than ten minutes is empty on the next hook call', () => {
  recordDelegation('w-1');
  writes.length = 0;
  const elevenMinutesAgo = Date.now() - 11 * 60 * 1000;
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-1', at: 1, decision: 'WAKE_LEAD', silent: false }] },
    at: elevenMinutesAgo,
  });
  assert.deepEqual(writes, []);
  // Any lead's next call sweeps it -- this one is another lead entirely.
  hook.recordLeadToolCall({ agentSessionId: 'lead-2', tool: 'memda_stop_worker', args: {}, result: { accepted: true }, at: Date.now() });
  const outcomes = waitWatchWrites();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].label, 'empty');
  assert.equal(JSON.parse(outcomes[0].facts_json).next_call, null);
});

test('a rejecting brainWrite never throws and is reported once', async () => {
  recordDelegation('w-1');
  writes.length = 0;
  writeImpl = () => Promise.reject(new Error('no writable brain and no brain owner available'));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    assert.doesNotThrow(() => hook.recordLeadToolCall({
      agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
      result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-1', at: 1, decision: 'WAKE_LEAD', silent: false }] },
      at: Date.now(),
    }));
    assert.doesNotThrow(() => hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: {}, result: {}, at: Date.now() }));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1, 'the reject is reported once per minute at most, not once per write');
  assert.match(warnings[0], /helperRulesRecordOutcome failed/);
});

test('_resetForTests empties every buffer', () => {
  recordDelegation('w-1');
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_wait', args: {},
    result: { woke_on: 'watcher', watcher_decisions: [{ worker_id: 'w-1', at: 1, decision: 'WAKE_LEAD', silent: false }] },
    at: 1770000000000,
  });
  hook._resetForTests();
  assert.equal(hook.workerRouteOf('w-1'), null, 'the delegation record is gone');
  assert.deepEqual(hook.leadWorkersOf('lead-1'), []);
  const count = writes.length;
  // Nothing is left pending and no route is remembered, so the next lead call writes nothing.
  hook.recordLeadToolCall({ agentSessionId: 'lead-1', tool: 'memda_stop_worker', args: { ctm_session_id: 'w-1' }, result: {}, at: 1770000600000 });
  assert.equal(writes.length, count, 'no pending outcome survived the reset');
});

// --- the wait-watch fail-open counters --------------------------------

test('noteWatchFallback counts one reason, names it once, and ignores an unlisted reason', () => {
  const before = hook.watchFallbackCounts().since;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    hook.noteWatchFallback('unknown_worker', 'w-1');
    hook.noteWatchFallback('unknown_worker', 'w-2'); // counted; the report is throttled
    hook.noteWatchFallback('no_lead_workers', null);
    hook.noteWatchFallback('not_a_reason', 'w-3');
  } finally {
    console.warn = originalWarn;
  }
  const counts = hook.watchFallbackCounts();
  assert.equal(counts.unknown_worker, 2);
  assert.equal(counts.no_lead_workers, 1);
  assert.equal(counts.hook_error, 0);
  assert.equal(counts.since, before, 'counting does not move the window');
  assert.deepEqual(Object.keys(counts).sort(), ['hook_error', 'no_lead_workers', 'since', 'unknown_worker']);
  assert.equal(warnings.length, 1, 'the throttled reporter fires once per minute at most');
  assert.match(warnings[0], /watch_mode_fallback reason=unknown_worker worker=w-1$/);
});

test('_resetForTests zeroes the fallback counters and restarts the window', () => {
  hook.noteWatchFallback('hook_error', 'w-1');
  assert.equal(hook.watchFallbackCounts().hook_error, 1);
  hook._resetForTests();
  const counts = hook.watchFallbackCounts();
  assert.deepEqual(counts, { unknown_worker: 0, no_lead_workers: 0, hook_error: 0, since: counts.since });
  assert.ok(!Number.isNaN(Date.parse(counts.since)), 'since is an ISO time again');
});

test('the hook never touches the filesystem or a path', () => {
  const source = fs.readFileSync(HOOK_PATH, 'utf8');
  assert.doesNotMatch(source, /require\(['"]node:fs['"]\)/);
  assert.doesNotMatch(source, /require\(['"]fs['"]\)/);
  assert.doesNotMatch(source, /require\(['"]node:path['"]\)/);
  assert.doesNotMatch(source, /require\(['"]path['"]\)/);
});

// --- The 1-in-5 spot check on a closed hand-off ---------------------------

/** The close write answers with the row's seq; the fake store above is what makes that so. */
function seqCloseWrites() {
  installStore();
}

/** The helperRulesSetGrade writes as {id, grade} pairs (the write carries two arguments). */
function gradeWrites() {
  return writes.filter(([method]) => method === 'helperRulesSetGrade').map(([, id, grade]) => ({ id, grade }));
}

/** One review hand-off: opened by the delegation, closed by the terminal status read. */
function handoff(n, variantName = 'status_by_id') {
  delegateReview(`w-${n}`, { rendered_brief_path: briefPathFor(n), harness: 'claude-code' });
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: `w-${n}` },
    result: variant(variantName),
    at: 1770000000000 + n * 60000,
  });
}

/** Clock-free settle: flush microtasks/immediates until the predicate holds (or give up). */
async function settle(predicate, ticks = 200) {
  for (let index = 0; index < ticks; index += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

test('closing 25 hand-offs grades seq 5/10/15/20/25 exactly once each and stores each verdict', async () => {
  seqCloseWrites();
  for (let n = 1; n <= 25; n += 1) handoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 5);

  assert.equal(gradeRequests.length, 5, 'one grader call per sampled hand-off');
  assert.deepEqual(gradeWrites().map((entry) => entry.id), ['inv-w-5', 'inv-w-10', 'inv-w-15', 'inv-w-20', 'inv-w-25']);

  const request = gradeRequests[0];
  assert.equal(request.task, 'explore-handoff-grade');
  assert.equal(request.model, GRADE_PIN, 'the pin is the kv row, never a cheaper judge');
  assert.equal(request.maxTokens, MAX_COMPLETION_TOKENS);
  assert.equal(request.timeoutMs, 120000);
  assert.equal(request.temperature, 0);
  assert.equal(request.system, fs.readFileSync(path.join(__dirname, '..', 'lib', 'helper-rules', 'explore-rubric.md'), 'utf8'));
  assert.match(request.messages[0].content, /## Brief\nBRIEF-TEXT-5\n/, 'the rendered brief FILE\'s text (read by grade.js from rendered_brief_path) leads the card');
  assert.match(request.messages[0].content, /## Tools used \([^)]*\)\nRead 23\nGrep 18\nBash 8\nWrite 1/, 'the tool counts stand in for the paths');

  // The fixture's report paths are /tmp placeholders that do not exist, so the card
  // showed an empty report -- and the grade says so (0 chars, nothing elided).
  assert.deepEqual(gradeWrites()[0], {
    id: 'inv-w-5',
    grade: { sufficient: true, coverage: 'all', inaccuracies: 0, why: 'complete', report_chars: 0, report_chars_shown: 0, report_elided: false },
  });
  assert.equal(writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length, 25);
});

test('a payload with tool_counts:null (the codex_exited fixture) grades with the tool log named unavailable, never as an empty list', async () => {
  seqCloseWrites();
  for (let n = 11; n <= 14; n += 1) handoff(n); // w-11..w-14: the fixture below names w-2 itself
  // seq 5 is the fixture codex_exited fed verbatim: CTM answers tool_counts:null for a terminal
  // worker read once its in-memory observer is gone, and that is a log never delivered.
  delegateReview('w-2', { rendered_brief_path: briefPathFor(2), harness: 'codex-cli' });
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_status', args: { ctm_session_id: 'w-2' },
    result: variant('codex_exited'), at: 1770000600000,
  });
  await settle(() => payloadsFor('helperRulesSetGrade').length === 1);
  assert.equal(gradeRequests.length, 1);
  const card = gradeRequests[0].messages[0].content;
  assert.match(card, /## Tools used \([^)]*\)\n\(tool log unavailable for this hand-off:/, 'null tool_counts is named unavailable on the card');
  assert.doesNotMatch(card, /\(no tool calls recorded\)/);
  assert.equal(gradeWrites()[0].id, 'inv-w-2');
});

test('a failed grade is stored as {unavailable:true,error} and never blocks the close', async () => {
  seqCloseWrites();
  gradeError = Object.assign(new Error('grader pin unavailable'), { code: 'model_not_found' });
  for (let n = 1; n <= 5; n += 1) handoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 1);
  // An unavailable sample keeps the card's report facts too (the card was built before the call failed).
  assert.deepEqual(gradeWrites(), [{ id: 'inv-w-5', grade: { unavailable: true, error: 'model_not_found', report_chars: 0, report_chars_shown: 0, report_elided: false } }]);
  assert.equal(writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length, 5, 'every close still landed');
});

test('a fallback at a sampled seq writes no grade, the next hand-off does', async () => {
  seqCloseWrites();
  for (const n of [1, 2, 4, 5]) handoff(n); // seq 1..4 are hand-offs (w-3 is left for the fallback)
  // seq 5 is the fixture 'failed' fed verbatim -- it names worker w-3 itself, which is the id the
  // hook closes on (the body's ctm_session_id wins over the call's args).
  delegateReview('w-3');
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1', tool: 'memda_worker_status', args: { ctm_session_id: 'w-3' },
    result: variant('failed'), at: 1770000300000,
  });
  await settle(() => writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length === 5);
  assert.equal(gradeRequests.length, 0, 'a fallback close is not a gradeable hand-off');
  assert.deepEqual(payloadsFor('helperRulesSetGrade'), []);

  for (let n = 6; n <= 10; n += 1) handoff(n);
  await settle(() => gradeRequests.length === 1);
  assert.deepEqual(gradeWrites().map((entry) => entry.id), ['inv-w-10']);
});

test('an unset pin stores {unavailable:true,error:grader_model_unset} without calling a model', async () => {
  seqCloseWrites();
  gradeDb.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('', 'helper_rules.grader_model');
  try {
    for (let n = 1; n <= 5; n += 1) handoff(n);
    await settle(() => payloadsFor('helperRulesSetGrade').length === 1);
    assert.deepEqual(gradeWrites(), [{ id: 'inv-w-5', grade: { unavailable: true, error: 'grader_model_unset' } }]);
    assert.equal(gradeRequests.length, 0, 'no model is called without a pin');
  } finally {
    gradeDb.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(GRADE_PIN, 'helper_rules.grader_model');
  }
});

// --- The same 1-in-5 sample on a DELEGATE row -------------

/** One IMPLEMENTATION launch (no explore row) closed by its terminal status read. */
function implementationHandoff(n, overrides = {}) {
  recordDelegation(`w-${n}`, { rendered_brief_path: briefPathFor(n), harness: 'claude-code', ...overrides });
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: `w-${n}` },
    result: variant('status_by_id'),
    at: 1770000000000 + n * 60000,
  });
}

test('every 5th closed DELEGATE row is graded, with the delegate card, rubric and pin', async () => {
  seqCloseWrites();
  gradeReply = '{"sufficient": false, "why": "the report does not cover the brief", "confidence": "medium"}';
  for (let n = 1; n <= 5; n += 1) implementationHandoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 1);

  assert.equal(gradeRequests.length, 1, 'seq 5 is the only sampled delegate row');
  const request = gradeRequests[0];
  assert.equal(request.task, 'delegate-outcome-grade');
  assert.equal(request.model, GRADE_PIN);
  assert.equal(request.system, fs.readFileSync(path.join(__dirname, '..', 'lib', 'helper-rules', 'delegate-rubric.md'), 'utf8'));
  assert.match(request.messages[0].content, /## Brief\nBRIEF-TEXT-5\n/, 'the delegate card carries the brief');
  assert.match(request.messages[0].content, /label: /, 'and the observable label the grade is calibrated against');
  assert.match(request.messages[0].content, /touched_paths_n: /);
  assert.match(request.messages[0].content, /## Tools used\nRead 23\nGrep 18\nBash 8\nWrite 1/);
  // Charged exactly like the explore sample — the closing worker's id as sessionId.
  assert.equal(request.sessionId, 'w-5');
  assert.equal(request.maxTokens, MAX_COMPLETION_TOKENS);

  // The grade lands on the DELEGATE row (`<invocation>:delegate`), carrying the calibration fields.
  const written = gradeWrites();
  assert.equal(written.length, 1);
  assert.equal(written[0].id, 'inv-w-5:delegate');
  assert.equal(written[0].grade.kind, 'delegate');
  assert.equal(written[0].grade.sufficient, false);
  assert.equal(written[0].grade.confidence, 'medium');
  assert.equal(written[0].grade.grader_model, GRADE_PIN);
  assert.equal(written[0].grade.skipped, null);
  // The agreement rule, read off the stored sample (the fixture's facts label it `unmeasured`).
  assert.equal(
    written[0].grade.agrees,
    written[0].grade.sufficient === (written[0].grade.label_at_grade === 'accepted'),
  );
  assert.equal(writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length, 5, 'every close still landed');
});

test('a DELEGATE close at an unsampled seq writes no grade', async () => {
  seqCloseWrites();
  for (let n = 1; n <= 4; n += 1) implementationHandoff(n);
  await settle(() => writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length === 4);
  assert.equal(gradeRequests.length, 0, 'seq 1..4 are not sampled');
  assert.deepEqual(payloadsFor('helperRulesSetGrade'), []);
});

test('a same-family worker is SKIPPED when the alt pin is empty, and graded by it when set', async () => {
  seqCloseWrites();
  // `claude-opus-5-5` (the pin) and `claude-opus-4-9` are the same identity family, so the worker's
  // own family must never judge it; the seeded alt pin is ''.
  for (let n = 1; n <= 5; n += 1) implementationHandoff(n, { model: 'claude-opus-4-9' });
  await settle(() => payloadsFor('helperRulesSetGrade').length === 1);
  assert.equal(gradeRequests.length, 0, 'no model is called for a skipped sample');
  assert.equal(gradeWrites()[0].id, 'inv-w-5:delegate');
  assert.equal(gradeWrites()[0].grade.error, 'grade_skipped_same_family');
  assert.equal(gradeWrites()[0].grade.skipped, 'grade_skipped_same_family');
  assert.equal(gradeWrites()[0].grade.unavailable, true);
  assert.equal(gradeWrites()[0].grade.agrees, null, 'a skip agrees with nothing');

  // With an alt pin of another family, the alt judge is the one called.
  writes.length = 0;
  gradeRequests = [];
  closeSeq = 0;
  openRows = new Map();
  delegateRows = new Map();
  gradeDb.prepare('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)').run('helper_rules.grader_model_alt', 'deepseek-judge-1');
  try {
    for (let n = 6; n <= 10; n += 1) implementationHandoff(n, { model: 'claude-opus-4-9' });
    await settle(() => payloadsFor('helperRulesSetGrade').length === 1);
    assert.equal(gradeRequests.length, 1);
    assert.equal(gradeRequests[0].model, 'deepseek-judge-1', 'the alt pin judges its own family\'s worker');
    assert.equal(gradeWrites()[0].grade.grader_model, 'deepseek-judge-1');
    assert.equal(gradeWrites()[0].grade.skipped, null);
  } finally {
    gradeDb.prepare('DELETE FROM kv_store WHERE key = ?').run('helper_rules.grader_model_alt');
  }
});

// --- the grader call is attributed to the worker, the row to the lead ----

test('a sampled hand-off grades with the closing worker id as sessionId and records the lead key', async () => {
  seqCloseWrites();
  for (let n = 1; n <= 5; n += 1) handoff(n);
  await settle(() => gradeRequests.length === 1);

  assert.equal(gradeRequests.length, 1, 'only seq 5 is sampled');
  // The worker the close was keyed on, so the grader's usage row joins the same cell.
  assert.equal(gradeRequests[0].sessionId, 'w-5');
  assert.equal(gradeRequests[0].maxTokens, MAX_COMPLETION_TOKENS);
  assert.equal(gradeWrites()[0].id, 'inv-w-5');

  // The explore row carries the lead key it was opened under, for a later lead-cost join.
  const opens = openWrites();
  assert.equal(opens.length, 5);
  for (const [index, open] of opens.entries()) {
    assert.equal(JSON.parse(open.facts_json).lead_session_id, 'lead-1', `the w-${index + 1} explore row records its lead`);
  }

  // A different lead's hand-off records ITS own key, never a process-global one.
  hook.recordLeadToolCall({
    agentSessionId: 'lead-2',
    tool: 'memda_delegate_implementation',
    args: { agent: 'claude' },
    result: {
      ctm_session_id: 'w-9',
      delegation_invocation_id: 'inv-w-9',
      worker_profile: 'review',
      harness: 'claude-code',
      rendered_brief_path: briefPathFor(9),
    },
    at: 1770000000000,
  });
  const ownLead = openWrites().find((open) => open.worker_id === 'w-9');
  assert.equal(JSON.parse(ownLead.facts_json).lead_session_id, 'lead-2');
});


// --- The abstain escalation under a daily cap --

/** The verdict the stub store reports on the next delegate close until it is changed again. */
const ABSTAIN = { verdict: 'abstain', confidence: 0.25, checks: {}, version: 1 };
const PASS = { verdict: 'pass', confidence: 0.88, checks: {}, version: 1 };

/** The grade requests the delegate card produced (the explore card shares the seam). */
function delegateGradeRequests() {
  return gradeRequests.filter((request) => request.task === 'delegate-outcome-grade');
}

/** How many stored samples carry each `escalated` value. */
function escalatedCounts() {
  const counts = { 0: 0, 1: 0 };
  for (const write of gradeWrites()) {
    if (write.grade.escalated === 0 || write.grade.escalated === 1) counts[write.grade.escalated] += 1;
  }
  return counts;
}

test('`escalationsToday` counts only THIS UTC day\'s escalated ledger rows (real table, real query)', () => {
  const d = new Database(':memory:');
  try {
    ensureModelUsageLedgerSchema(d);
    const now = Date.now();
    const yesterday = now - 24 * 60 * 60 * 1000;
    const insert = (id, feature, metadata, createdAt) => d.prepare(
      'INSERT INTO model_usage_ledger (id, feature, metadata, created_at) VALUES (?, ?, ?, ?)',
    ).run(id, feature, metadata, createdAt);

    // Today: 2 escalations, 3 plain samples, one row with no metadata at all.
    insert('a', 'delegate-outcome-grade', '{"escalated":1}', sqliteUtc(now));
    insert('b', 'delegate-outcome-grade', '{"escalated":1,"taskType":"delegate-outcome-grade"}', sqliteUtc(now));
    insert('c', 'delegate-outcome-grade', '{"escalated":0}', sqliteUtc(now));
    insert('d', 'delegate-outcome-grade', null, sqliteUtc(now));
    insert('e', 'explore-handoff-grade', '{"escalated":1}', sqliteUtc(now));
    // Yesterday: one escalation, which today's window must not see.
    insert('f', 'delegate-outcome-grade', '{"escalated":1}', sqliteUtc(yesterday));

    assert.equal(hook.escalationsToday(d, now), 2, 'only today\'s delegate-outcome-grade escalations count');
    // The window is "from the UTC midnight of the instant the caller names", which is what makes the
    // cap a PER-DAY budget: an instant one day earlier reaches back over yesterday's escalation too.
    assert.equal(hook.escalationsToday(d, yesterday), 3, "yesterday's midnight is one escalation earlier");
    assert.equal(hook.escalationsToday(d, now + 24 * 60 * 60 * 1000), 0, 'a fresh UTC day starts at 0');

    // Fail-CLOSED: a counter that cannot be trusted must not open the cap (Infinity, not 0).
    assert.equal(hook.escalationsToday(null), Infinity);
    assert.equal(hook.escalationsToday(undefined), Infinity);
    assert.equal(hook.escalationsToday({}), Infinity);
    assert.equal(hook.escalationsToday(new Database(':memory:')), Infinity, 'no ledger table is not "zero escalations"');
    assert.equal(hook.escalationsToday({ prepare: () => { throw new Error('boom'); } }), Infinity);
    assert.equal(hook.GRADE_ESCALATE_MAX_PER_DAY, 20);
  } finally {
    d.close();
  }
});

test('25 abstain closes in one UTC day escalate exactly 20 times; every sampled close keeps escalated 0', async () => {
  seqCloseWrites();
  delegateVerdict = ABSTAIN;
  for (let n = 1; n <= 25; n += 1) implementationHandoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 25);

  // Every abstain close is graded: the 1-in-5 sample (seq 5/10/15/20/25) plus the escalations.
  assert.equal(delegateGradeRequests().length, 25);
  assert.deepEqual(escalatedCounts(), { 0: 5, 1: 20 }, 'the cap is 20 escalations, and the sample is never capped');
  assert.deepEqual(
    gradeWrites().filter((write) => write.grade.escalated === 1).map((write) => write.id),
    Array.from({ length: 25 }, (_, i) => i + 1).filter((seq) => seq % 5 !== 0).map((seq) => `inv-w-${seq}:delegate`),
    'the escalated rows are exactly the non-sampled seqs, in order',
  );
  // The ledger the counter reads is the grader's own rows, tagged by the call that made them.
  assert.equal(gradeDb.prepare("SELECT COUNT(*) AS n FROM model_usage_ledger WHERE feature = ? AND json_extract(metadata,'$.escalated') = 1").get('delegate-outcome-grade').n, 20);
  assert.equal(hook.escalationsToday(gradeDb), 20);
});

test('the cap blocks a same-day close and the next UTC day spends again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dayOne = Date.now();
  seqCloseWrites();
  delegateVerdict = ABSTAIN;
  // 40 abstain closes in one UTC day: 8 sampled, and only the first 20 of the 32 non-sampled ones
  // may escalate — the rest are dropped BEFORE the grader is called.
  for (let n = 1; n <= 40; n += 1) implementationHandoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 28);

  assert.deepEqual(escalatedCounts(), { 0: 8, 1: 20 }, '32 non-sampled closes, 20 escalations');
  assert.equal(hook.escalationsToday(gradeDb, dayOne), 20);
  assert.equal(writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length, 40, 'every close still landed');
  const capped = closeSeq;
  assert.equal(capped, 40);

  // A same-day close past the cap writes nothing at all.
  const beforeCount = payloadsFor('helperRulesSetGrade').length;
  implementationHandoff(41);
  await settle(() => writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length === 41);
  assert.equal(payloadsFor('helperRulesSetGrade').length, beforeCount, 'seq 41 is neither sampled nor under the cap');

  // The next UTC day starts the counter over: one more escalation.
  t.mock.timers.setTime(dayOne + 24 * 60 * 60 * 1000);
  implementationHandoff(42);
  await settle(() => payloadsFor('helperRulesSetGrade').length === beforeCount + 1);
  assert.equal(hook.escalationsToday(gradeDb), 1, 'the new day has spent exactly one');
  const last = gradeWrites().at(-1);
  assert.equal(last.id, 'inv-w-42:delegate');
  assert.equal(last.grade.escalated, 1);
});

test('a `pass` verdict escalates nothing — only `abstain` does', async () => {
  seqCloseWrites();
  delegateVerdict = PASS;
  for (let n = 1; n <= 10; n += 1) implementationHandoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 2);
  assert.deepEqual(escalatedCounts(), { 0: 2, 1: 0 }, 'seq 5 and 10 are the whole sample');
  assert.deepEqual(delegateGradeRequests().map((request) => request.metadata.escalated), [0, 0]);
});

test('MEMDA_HELPER_PROGRAM_VERDICT=0 escalates nothing, and leaves the 1-in-5 sample alone', async () => {
  process.env.MEMDA_HELPER_PROGRAM_VERDICT = '0';
  try {
    seqCloseWrites();
    // Even a row that carries an abstain verdict is not escalated while the flag is off (the store
    // would not have written one; the gate is here as well because it is also the read side).
    delegateVerdict = ABSTAIN;
    for (let n = 1; n <= 10; n += 1) implementationHandoff(n);
    await settle(() => payloadsFor('helperRulesSetGrade').length === 2);
    assert.equal(gradeRequests.length, 2, 'seq 5 and 10 only — the sample is unchanged by the flag');
    assert.deepEqual(escalatedCounts(), { 0: 2, 1: 0 });
    assert.equal(gradeDb.prepare("SELECT COUNT(*) AS n FROM model_usage_ledger WHERE json_extract(metadata,'$.escalated') = 1").get().n, 0);
  } finally {
    delete process.env.MEMDA_HELPER_PROGRAM_VERDICT;
  }
  // Unset (the source default) behaves as ON: the same closes now escalate. A fresh worker range,
  // because the hook remembers the ones it already closed (a second close of a closed row is a
  // no-op on both sides).
  writes.length = 0;
  gradeRequests = [];
  closeSeq = 0;
  openRows = new Map();
  delegateRows = new Map();
  gradeDb.prepare('DELETE FROM model_usage_ledger').run();
  for (let n = 101; n <= 110; n += 1) implementationHandoff(n);
  await settle(() => payloadsFor('helperRulesSetGrade').length === 10);
  assert.deepEqual(escalatedCounts(), { 0: 2, 1: 8 }, 'unset means ON: the 8 non-sampled abstains escalate');
});

// --- The cap holds under a BURST, when the ledger has counted nothing yet -----

/**
 * A close that consumes one `seq` without asking the grader: a review launch closed by the
 * `failed` fixture, whose explore row labels `fallback` (only a `handoff` is ever graded). Used to
 * keep a burst's DELEGATE closes off the 1-in-5 sample boundary, where the sample — never capped —
 * would ask for a 21st grader call.
 */
function fillerClose(tag) {
  const workerId = `fx-${tag}`;
  delegateReview(workerId);
  hook.recordLeadToolCall({
    agentSessionId: 'lead-1',
    tool: 'memda_worker_status',
    args: { ctm_session_id: workerId },
    // The `failed` fixture names its own worker id (w-3), so the body is re-keyed to this launch.
    result: { ...variant('failed'), ctm_session_id: workerId },
    at: 1770000000000,
  });
}

test('a burst of 25 abstains against an EMPTY ledger asks the grader exactly 20 times', async () => {
  seqCloseWrites();
  delegateVerdict = ABSTAIN;
  // The burst a real in-flight model call produces: no grade ever resolves, so no ledger row is
  // ever written (`escalationsToday` stays 0) — only the hook's own tally can hold the cap.
  gradeHang = true;
  let fillers = 0;
  for (let n = 1; n <= 25; n += 1) {
    // Never let a delegate close land on a multiple of 5: the 1-in-5 sample is never capped, so a
    // sampled seq would add a 21st ask and prove nothing about the tally.
    while ((closeSeq + 1) % 5 === 0) { fillerClose(`${n}-${closeSeq}`); fillers += 1; }
    implementationHandoff(n);
  }
  await settle(() => delegateGradeRequests().length >= 20);

  assert.equal(delegateGradeRequests().length, 20, 'the in-process tally caps the burst at 20 asks');
  assert.equal(delegateGradeRequests().filter((request) => request.metadata.escalated === 1).length, 20, 'every ask is an escalation, never a sample');
  assert.equal(gradeDb.prepare('SELECT COUNT(*) AS n FROM model_usage_ledger').get().n, 0, 'no grade completed, so the ledger is still empty');
  assert.equal(hook.escalationsToday(gradeDb), 0, 'the ledger alone would have allowed all 25');
  assert.deepEqual(payloadsFor('helperRulesSetGrade'), [], 'a hanging grader writes no sample');
  assert.ok(fillers > 0, 'the burst needed filler closes to stay off the sample boundary');
  assert.equal(writes.filter(([method]) => method === 'helperRulesCloseOutcomeByWorker').length, 25 + fillers, 'every close landed');
});
