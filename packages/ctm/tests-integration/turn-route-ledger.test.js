'use strict';

// The turn-route ledger, end to end over a REAL sqlite file (no mocks of the store, no db.initDb —
// the store is handed a handle to a temp database, the shape lib/storage/*-store.js is built for).
//
//   One prompt through the broker writes one turn_routes row with v1_family set, and the
//          session_role comes from CTM's own session metadata (owner vs worker).
//   PostToolUse increments tools_json by NAME, and no tool INPUT text is stored anywhere.
//   A ledger write failure is logged ONCE and never fails the hook (injected throwing store).
//   listTurnRoutes returns rows since a time, newest first, bounded by limit.
//
// @test-inputs: ../lib/turn-route-ledger.js ../lib/storage/turn-routes-store.js ../lib/migrations/v72-turn-routes.js ../lib/agent-memory-broker.js ../lib/api/ingress.js ../lib/api/agent-memory.js ../lib/db-domain-tables.js

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ledger = require('../lib/turn-route-ledger');
const { createTurnRoutesStore } = require('../lib/storage/turn-routes-store');

let tmp;
let db;
let store;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-turn-routes-'));
  const Database = require('better-sqlite3');
  db = new Database(path.join(tmp, 'task-manager.db'));
});

after(() => {
  try { db.close(); } catch { /* expected: an already-closed handle has nothing to release */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: temp dir cleanup is best-effort */ }
});

beforeEach(() => {
  // Each test starts from an empty ledger: the table is ensure-created by the first write, which is
  // exactly the production path (lib/migrations/v72-turn-routes.js, no ladder step).
  db.exec('DROP TABLE IF EXISTS turn_routes');
  store = createTurnRoutesStore({ getDb: () => db, now: () => 1_700_000_000_000 });
  ledger.resetLedgerFailureReportForTest();
});

// The table is ensure-only, so "no rows" and "no table yet" are the same observation for a reader:
// nothing has been written. (That is also what makes the negative tests meaningful.)
function rows() {
  const exists = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='turn_routes'").get().n;
  return exists ? db.prepare('SELECT * FROM turn_routes ORDER BY at_ms ASC').all() : [];
}

describe('the broker records the turn route', () => {
  /** The real ledger, over the temp database — the transport seam only replaces the owner RPC. */
  function realLedger() {
    return ledger.createTurnRouteLedger({
      transport: (action, payload) => {
        if (action === ledger.OWNER_OPS.decision) return store.recordRouteDecision(payload);
        if (action === ledger.OWNER_OPS.toolCall) return store.recordToolCall(payload);
        return store.recordEditPath(payload);
      },
    });
  }

  function proseRecall() {
    return () => Promise.resolve({ status: 'ok', prompt_context: 'remember the deploy freeze', included_ids: ['note-1'] });
  }

  async function brokerFor({ client = 'codex', role = 'owner' } = {}) {
    const { createAgentMemoryBroker } = require('../lib/agent-memory-broker');
    const broker = createAgentMemoryBroker({
      recall: proseRecall(),
      resolveSession: () => Promise.resolve({
        session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client, repository_id: null,
      }),
      turnRoutes: realLedger(),
      sessionRole: () => role,
    });
    return broker;
  }

  test('one prompt through the broker writes exactly one row, with v1_family from the classifier', async () => {
    const { classifyJobKind } = require('@memda/shared/job-kind');
    const broker = await brokerFor();
    const prompt = 'Run the deploy checklist for the release and tell me what is left.';
    // The turn's notice budget rides the caller's own observation seam, and the
    // caller-facing result envelope keeps its exact key set.
    const budgets = [];
    const result = await broker.prepare({
      ctm_session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex',
      prompt, prompt_id: 'turn-7', onNoticeBudget: (budget) => budgets.push(budget),
    });
    assert.equal(result.status, 'ok');
    assert.deepEqual(Object.keys(result).sort(), ['context', 'included_ids', 'receipt_id', 'status'],
      'the result envelope is unchanged — the budget is not an outward lane');
    assert.deepEqual(budgets, [1800], 'the code path reports the code budget');

    const all = rows();
    assert.equal(all.length, 1, 'exactly one row for one turn');
    const row = all[0];
    assert.equal(row.session_id, 'sess-owner-1');
    assert.equal(row.prompt_id, 'turn-7');
    assert.equal(row.session_role, 'owner');
    assert.equal(row.source, 'v1');
    assert.equal(row.router_version, 'job-kind/v1');
    assert.equal(row.label, null, 'no learned label yet');
    assert.equal(row.probability, null, 'v1 has no vote share — never a fabricated 0');
    const classified = classifyJobKind(prompt, { priorOwnerKind: null });
    assert.equal(row.v1_family, classified.family);
    assert.equal(row.v1_author, classified.author);
    assert.notEqual(row.v1_family, null);
  });

  test('an owner-prose turn widens the notice budget to 4000 and records its family', async () => {
    const { classifyJobKind } = require('@memda/shared/job-kind');
    const prose = 'Please draft the launch note for the team in the same voice as last time, then polish the wording.';
    const classified = classifyJobKind(prose, { priorOwnerKind: null });
    const broker = await brokerFor();
    const budgets = [];
    const result = await broker.prepare({
      ctm_session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex',
      prompt: prose, prompt_id: 'turn-8', onNoticeBudget: (budget) => budgets.push(budget),
    });
    assert.equal(result.status, 'ok');
    const ownerProse = classified.family === 'prose' && classified.author === 'owner';
    assert.deepEqual(budgets, [ownerProse ? 4000 : 1800],
      `budget must follow the classifier verdict (${classified.family}/${classified.author})`);
    assert.equal(rows()[0].v1_family, classified.family);
  });

  test('a replayed turn rewrites its own row instead of stacking a second', async () => {
    const broker = await brokerFor();
    const input = {
      ctm_session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex',
      prompt: 'Check the deploy checklist status.', prompt_id: 'turn-9',
    };
    await broker.prepare(input);
    await broker.prepare(input);
    assert.equal(rows().length, 1, 'the turn key is (session, prompt)');
  });

  test('session_role comes from CTM session metadata (owner tab vs delegated worker vs program lane)', () => {
    const interactive = { id: 'sess-owner-1', agentRole: '' };
    const worker = { id: 'sess-worker-1', agentRole: 'worker', parentCtmSessionId: 'sess-owner-1' };
    assert.equal(ledger.sessionRoleOf(interactive, 'sess-owner-1'), 'owner');
    assert.equal(ledger.sessionRoleOf(worker, 'sess-worker-1'), 'worker');
    assert.equal(ledger.sessionRoleOf(null, 'sess-gone'), 'other');
    // The program-lane branch is the EXISTING lead-policy marker, not a second classification.
    const leadPolicy = require('../lib/lead-session-policy');
    const laneId = 'sess-lane-fixture-1';
    leadPolicy.markProgramLaneSpawn(laneId, { ticketId: 'ticket-fixture-1' });
    try {
      assert.equal(ledger.sessionRoleOf({ id: laneId, agentRole: '' }, laneId), 'lane');
    } finally {
      // No unmarking API exists; `markProgramLaneSpawn('')` is the module's own no-op guard, so the
      // fixture id simply stops being consulted after this test.
      assert.ok(leadPolicy.isProgramLaneSpawn(laneId));
    }
  });

  test('the API\'s role reader answers from CTM session state, never from a payload', () => {
    const api = require('../lib/api/agent-memory');
    try {
      api.configure({ getSession: (id) => (id === 'sess-worker-1' ? { id, agentRole: 'worker' } : { id, agentRole: '' }) });
      assert.equal(api.sessionRoleFromSession('sess-worker-1'), 'worker', 'a delegated worker session');
      assert.equal(api.sessionRoleFromSession('sess-owner-1'), 'owner', 'an interactive tab');
      assert.equal(api.sessionRoleFromSession(''), 'other', 'no id, no role');
      // An unreadable session map is `other`, not a thrown turn.
      api.configure({ getSession: () => { throw new Error('session map unavailable'); } });
      assert.equal(api.sessionRoleFromSession('sess-owner-1'), 'other');
      api.configure({});
      assert.equal(api.sessionRoleFromSession('sess-owner-1'), 'other', 'an unconfigured reader names no role');
      assert.equal(api.sessionRoleFromSession('sess-owner-1', { role: 'owner' }), 'other',
        'a payload-shaped argument changes nothing: the reader takes only an id');
    } finally {
      api._resetForTest();
    }
  });

  test('the role reaches the row, and a worker turn is stored as worker', async () => {
    const broker = await brokerFor({ role: 'worker' });
    await broker.prepare({
      ctm_session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex',
      prompt: 'Check the deploy checklist status.', prompt_id: 'turn-10',
    });
    assert.equal(rows()[0].session_role, 'worker');
  });

  test('the context route publishes notice_budget on its response (the half the bridge reads)', async () => {
    const { Readable, EventEmitter } = require('node:stream');
    const api = require('../lib/api/agent-memory');
    const { resolveRuntimeGoalToken } = require('../lib/runtime-goal-api');
    const saved = {};
    for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']) {
      saved[key] = process.env[key];
      process.env[key] = 'tok-fixture';
    }
    const session = { id: 'sess-owner-1', sessionToken: 'prov-1', _modelProcessGeneration: 3, cmd: 'codex exec' };
    const payloadFor = (prompt) => ({
      client: 'codex', ctm_session_id: session.id, provider_session_id: 'prov-1',
      process_generation: 3, prompt, prompt_id: 'turn-api-1',
    });
    async function post(prompt) {
      api.configure({
        getSession: (id) => (id === session.id ? session : null),
        recordSessionDiagnostic: () => {},
        recall: () => Promise.resolve({ status: 'ok', prompt_context: 'briefing text', included_ids: ['note-1'] }),
        turnRoutes: { recordRouteDecision: () => Promise.resolve({ ok: true }) },
        sessionRole: () => 'owner',
      });
      const req = Readable.from([Buffer.from(JSON.stringify(payloadFor(prompt)))]);
      req.headers = { authorization: `Bearer ${resolveRuntimeGoalToken(process.env)}` };
      const res = new EventEmitter();
      res.headersSent = false; res.writableEnded = false; res.destroyed = false;
      let body = '';
      let settled = null;
      const answered = new Promise((resolve) => { settled = resolve; });
      res.writeHead = () => res;
      res.end = (chunk) => { body += String(chunk || ''); res.writableEnded = true; settled(); return res; };
      res.destroy = () => res;
      api.handleContext(req, res);
      // The route's answer is composed off a promise (the broker call), so wait for the write itself.
      await answered;
      return JSON.parse(body);
    }
    try {
      const code = await post('Check the deploy checklist status.');
      assert.equal(code.ok, true);
      assert.equal(code.notice_budget, 1800, 'the code recipe publishes the code budget');
      const prose = await post('Please draft the launch note for the team and polish the wording.');
      assert.equal(prose.ok, true);
      assert.ok(prose.notice_budget === 4000 || prose.notice_budget === 1800,
        'the published budget is the recipe the classifier chose');
    } finally {
      api._resetForTest();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  // The published budget must be the one the ACCEPTED notice was bounded by.
  // A kNN `owner_prose` route widens the notice to 4000 even when v1 read the same turn as code; the
  // pre-fix broker announced the v1-derived 1800 and the native bridge then dropped the briefing. This
  // drives the REAL broker through the REAL route handler and then the REAL bridge-side check.
  test('the response publishes the ROUTE budget, so the bridge keeps a 3000-char kNN owner_prose notice', async () => {
    const { Readable, EventEmitter } = require('node:stream');
    const api = require('../lib/api/agent-memory');
    const hookClient = require('../lib/agent-memory-hook-client');
    const { renderMemoryNotice } = require('../lib/agent-memory-broker');
    const { resolveRuntimeGoalToken } = require('../lib/runtime-goal-api');
    const saved = {};
    for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']) {
      saved[key] = process.env[key];
      process.env[key] = 'tok-fixture';
    }
    const session = { id: 'sess-owner-1', sessionToken: 'prov-1', _modelProcessGeneration: 3, cmd: 'codex exec' };
    // v1 reads a code turn; the backend's learned route says owner_prose and returns a briefing longer
    // than the code budget but inside the owner-prose one.
    const context = 'owner briefing '.repeat(200).slice(0, 3000);
    const payload = {
      client: 'codex', ctm_session_id: session.id, provider_session_id: 'prov-1', process_generation: 3,
      prompt: 'Check the deploy checklist status.', prompt_id: 'turn-api-route',
    };
    api.configure({
      getSession: (id) => (id === session.id ? session : null),
      recordSessionDiagnostic: () => {},
      recall: () => Promise.resolve({
        status: 'ok', prompt_context: context, included_ids: ['note-1'],
        route: { label: 'owner_prose', source: 'knn', probability: 0.91, router_version: 'route/v1' },
      }),
      turnRoutes: { recordRouteDecision: () => Promise.resolve({ ok: true }) },
      sessionRole: () => 'owner',
    });
    try {
      const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
      req.headers = { authorization: `Bearer ${resolveRuntimeGoalToken(process.env)}` };
      const res = new EventEmitter();
      res.headersSent = false; res.writableEnded = false; res.destroyed = false;
      let body = '';
      let settled = null;
      const answered = new Promise((resolve) => { settled = resolve; });
      res.writeHead = () => res;
      res.end = (chunk) => { body += String(chunk || ''); res.writableEnded = true; settled(); return res; };
      res.destroy = () => res;
      api.handleContext(req, res);
      await answered;
      const response = JSON.parse(body);
      assert.equal(response.ok, true);
      assert.equal(response.status, 'ok', 'the route-bounded payload is accepted, not degraded');
      const notice = renderMemoryNotice(response.context);
      assert.ok(notice.length > 1800, `fixture notice exceeds the code budget (${notice.length})`);
      assert.ok(response.notice_budget >= notice.length,
        `the published budget (${response.notice_budget}) must cover the accepted notice (${notice.length})`);
      assert.equal(hookClient.memoryNoticeFor(response), notice, 'the bridge keeps the briefing it was told the budget for');
    } finally {
      api._resetForTest();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

describe('PostToolUse increments tool names, never inputs', () => {
  test('ingress PostToolUse bumps tools_json by name and edit_paths on an edit tool', () => {
    const ingress = require('../lib/api/ingress');
    const INPUT_SENTINEL = 'tool-input-text-must-not-be-stored';
    try {
      ingress.configure({ turnRouteLedger: store });
      // A Read call: counted by name only.
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', tool_name: 'Read', prompt_id: 'turn-11',
        cwd: '/tmp/fixture-repo',
        tool_input: { file_path: '/tmp/fixture-repo/notes.md', content: INPUT_SENTINEL },
      });
      // An edit tool: counted by name AND as an edit path.
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', tool_name: 'Edit', prompt_id: 'turn-11',
        cwd: '/tmp/fixture-repo',
        tool_input: { file_path: '/tmp/fixture-repo/notes.md', old_string: INPUT_SENTINEL, new_string: INPUT_SENTINEL },
      });
      // A second Read: the counter, not a second row.
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', tool_name: 'Read', prompt_id: 'turn-11',
        cwd: '/tmp/fixture-repo', tool_input: { command: INPUT_SENTINEL },
      });
      const all = rows();
      assert.equal(all.length, 1, 'one row for the turn');
      assert.deepEqual(JSON.parse(all[0].tools_json), { Read: 2, Edit: 1 });
      assert.equal(all[0].edit_paths, 1);
      assert.equal(all[0].session_role, 'other', 'a tool call with no decision row names no role');
      // NOTHING of the tool input is anywhere in the row — the whole point of the names-only rule.
      const serialized = JSON.stringify(all[0]);
      assert.equal(serialized.includes(INPUT_SENTINEL), false, 'no tool input text may be stored');
      assert.equal(serialized.includes('notes.md'), false, 'nor a file path');
    } finally {
      ingress.configure({});
    }
  });

  test('the owner-writing check tool bumps check_calls; other tools never do', () => {
    const ingress = require('../lib/api/ingress');
    try {
      ingress.configure({ turnRouteLedger: store });
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-12',
        tool_name: 'mcp__memda__memda_writing_check', tool_input: { text: 'private draft' },
      });
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-12',
        tool_name: 'mcp__memda__memda_memory_recall', tool_input: { query: 'private query' },
      });
      const row = rows()[0];
      assert.equal(row.check_calls, 1);
      assert.deepEqual(JSON.parse(row.tools_json), {
        'mcp__memda__memda_writing_check': 1, 'mcp__memda__memda_memory_recall': 1,
      });
      assert.equal(JSON.stringify(row).includes('private'), false);
    } finally {
      ingress.configure({});
    }
  });

  test('a PostToolUse with NO tool name (the Codex stream) records nothing', () => {
    const ingress = require('../lib/api/ingress');
    try {
      ingress.configure({ turnRouteLedger: store });
      ingress.observeCodexLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', turn_id: 'turn-13',
      });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='turn_routes'").get().n, 0,
        'no row, and not even the table: a nameless call writes nothing');
    } finally {
      ingress.configure({});
    }
  });

  test('a subagent tool call never lands on the lead turn (it inherits the lead session id)', () => {
    const ingress = require('../lib/api/ingress');
    try {
      ingress.configure({ turnRouteLedger: store });
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', tool_name: 'Bash',
        prompt_id: 'turn-14', agent_id: 'subagent-fixture-1',
      });
      assert.equal(rows().length, 0);
    } finally {
      ingress.configure({});
    }
  });
});

describe('the publish gate counters ride the SAME op', () => {
  const SINK_TEXT = 'PUBLISHED-TEXT-that-must-not-be-stored';

  test('the ledger API forwards isSink/denied as booleans and nothing else', async () => {
    const seen = [];
    const api = ledger.createTurnRouteLedger({ transport: (action, payload) => { seen.push({ action, payload }); return { ok: true }; } });
    await api.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-20', toolName: 'mcp__slack__slack_send_message', isSink: true, denied: false });
    assert.equal(seen[0].payload.isSink, true);
    assert.equal(seen[0].payload.denied, false);
    // A truthy non-boolean is NOT a count: only the literal `true` sets either flag.
    await api.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-20', toolName: 'Bash', isSink: 'yes', denied: 1 });
    assert.equal(seen[1].payload.isSink, false);
    assert.equal(seen[1].payload.denied, false);
  });

  // The same op carries the turn's DESTINATION and the refusal's reason
  // code — both bounded to their closed vocabularies before they reach the wire.
  test('the ledger API bounds sinkSurface and denyReasons to their closed vocabularies', async () => {
    const seen = [];
    const api = ledger.createTurnRouteLedger({ transport: (action, payload) => { seen.push({ action, payload }); return { ok: true }; } });
    await api.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-24', toolName: 'mcp__slack__slack_send_message',
      sinkSurface: 'chat', denyReasons: { no_check: 2, bogus_code: 5, other_surface: 0, too_long: 1.5 },
    });
    assert.equal(seen[0].payload.sinkSurface, 'chat');
    assert.deepEqual(seen[0].payload.denyReasons, { no_check: 2 }, 'only the known codes, only whole counts');
    // A sink surface the ledger does not know is '' — never a value stored as if it were a surface.
    await api.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-24', toolName: 'Bash', sinkSurface: 'constructor' });
    assert.equal(seen[1].payload.sinkSurface, '');
    assert.equal(seen[1].payload.denyReasons, null, 'no reasons passed, none invented');
  });

  test('the store merges the surface (last non-empty wins) and ADDS the reason counts', () => {
    store.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-25', toolName: 'mcp__memda__memda_writing_check',
      isCheck: true, sinkSurface: 'chat',
    });
    store.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-25', toolName: 'mcp__slack__slack_send_message',
      sinkSurface: 'chat', denyReasons: { no_check: 1 },
    });
    // A later call that observed no surface (a Read) must NOT erase the one the turn already named.
    store.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-25', toolName: 'Read' });
    store.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-25', toolName: 'mcp__gmail__gmail_send_message',
      sinkSurface: 'email', denyReasons: { no_check: 1, other_surface: 2 },
    });
    const row = rows().find((candidate) => candidate.prompt_id === 'turn-25');
    assert.equal(row.sink_surface, 'email', 'the last surface the turn observed');
    assert.deepEqual(JSON.parse(row.deny_reasons_json), { no_check: 2, other_surface: 2 });
    // Read back through the ledger's own read, which parses the counts for its callers.
    const read = ledger.listTurnRoutes(db, { sinceMs: 0 }).find((candidate) => candidate.prompt_id === 'turn-25');
    assert.equal(read.sink_surface, 'email');
    assert.deepEqual(read.deny_reasons, { no_check: 2, other_surface: 2 });
  });

  test('the store counts sink_calls and sink_denied on the turn row', () => {
    store.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-21', toolName: 'mcp__slack__slack_send_message', isSink: true });
    store.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-21', toolName: 'mcp__slack__slack_send_message', denied: true });
    const row = rows()[0];
    assert.equal(row.sink_calls, 1, 'a publish counts once');
    assert.equal(row.sink_denied, 1, 'a refusal counts once, and is not also a publish');
    assert.equal(row.check_calls, 0);
  });

  test('ingress counts a sink PostToolUse by name only (the Codex stream) and stores no text', () => {
    const ingress = require('../lib/api/ingress');
    try {
      ingress.configure({ turnRouteLedger: store });
      // The wrapper's own verdict (Claude): the field, never the text.
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-22',
        tool_name: 'mcp__slack__slack_send_message', owner_sink: { surface: 'slack', words: 40, text: SINK_TEXT },
      });
      // The Codex PostToolUse stream sends no field at all — the NAME alone is the sink fact.
      ingress.observeCodexLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', turn_id: 'turn-23',
        tool_name: 'mcp__google_docs__batch_update',
      });
      // A non-sink call on the same turn is counted as a tool name, never as a sink.
      ingress.observeLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-22', tool_name: 'Read',
      });
      const row = rows().find((candidate) => candidate.prompt_id === 'turn-22');
      assert.equal(row.sink_calls, 1);
      assert.equal(row.sink_denied, 0);
      assert.equal(JSON.stringify(row).includes(SINK_TEXT), false, 'the published text never reaches the ledger');
      // The Codex row is keyed by its own turn id (`turn_id`), so a Codex sink call lands
      // on the same row its prompt-time decision would — never on a second, empty-key one.
      const codexRow = rows().find((candidate) => candidate.prompt_id === 'turn-23');
      assert.equal(codexRow.sink_calls, 1, 'the Codex sink stream counts too');
      assert.equal(codexRow.sink_denied, 0);
      assert.equal(rows().filter((candidate) => candidate.prompt_id === '').length, 0,
        'a Codex turn names its turn id, so no row is written under the empty key');
    } finally {
      ingress.configure({});
    }
  });
});

describe('a ledger failure is logged once and never fails the turn', () => {
  test('a throwing store is swallowed by the broker and reported exactly once per process', async () => {
    const { createAgentMemoryBroker } = require('../lib/agent-memory-broker');
    const lines = [];
    const realError = console.error;
    console.error = (line) => { lines.push(String(line)); };
    try {
      // The ledger with a DEAD transport (a wedged owner RPC): its own once-per-process report is
      // what this test pins, and the broker must still answer both turns.
      const throwing = ledger.createTurnRouteLedger({
        transport: () => { throw new Error('owner worker is wedged: DETAIL-THAT-MUST-NOT-BE-LOGGED'); },
      });
      const broker = createAgentMemoryBroker({
        recall: () => Promise.resolve({ status: 'ok', prompt_context: 'ctx', included_ids: [] }),
        resolveSession: () => Promise.resolve({
          session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex', repository_id: null,
        }),
        turnRoutes: throwing,
        sessionRole: () => 'owner',
      });
      for (const promptId of ['turn-a', 'turn-b']) {
        const result = await broker.prepare({
          ctm_session_id: 'sess-owner-1', provider_session_id: 'prov-1', process_generation: 3, client: 'codex',
          prompt: 'Check the deploy checklist status.', prompt_id: promptId,
        });
        assert.equal(result.status, 'ok', 'the turn is answered even when the ledger is dead');
      }
      const ledgerLines = lines.filter((line) => line.includes('[turn-route]'));
      assert.equal(ledgerLines.length, 1, 'exactly one reason-code line for the process');
      assert.match(ledgerLines[0], /reason=ledger_write_failed/);
      assert.equal(lines.join('\n').includes('DETAIL-THAT-MUST-NOT-BE-LOGGED'), false, 'never the error text');
    } finally {
      console.error = realError;
      ledger.resetLedgerFailureReportForTest();
    }
  });

  test('a REJECTING store is the same non-failure, and the ledger never rejects', async () => {
    const injected = ledger.createTurnRouteLedger({
      transport: () => Promise.reject(new Error('owner rpc failed')),
      logFailure: () => {},
    });
    await assert.doesNotReject(() => injected.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-z', toolName: 'Read',
    }));
    assert.deepEqual(await injected.recordToolCall({ sessionId: '', toolName: 'Read' }), { ok: false, reason: 'invalid_session' });
    assert.deepEqual(await injected.recordToolCall({ sessionId: 'sess-owner-1', toolName: '' }), { ok: false, reason: 'tool_name_missing' });
    assert.deepEqual(await injected.recordRouteDecision({ sessionId: 'sess-owner-1', sessionRole: 'nonsense' }),
      { ok: false, reason: 'invalid_session_role' });
  });
});

describe('listTurnRoutes', () => {
  function seed() {
    for (let i = 0; i < 5; i += 1) {
      store.recordRouteDecision({
        sessionId: `sess-${i}`, promptId: `turn-${i}`, atMs: 1000 + i, sessionRole: 'owner',
        routerVersion: 'job-kind/v1', source: 'v1', v1Family: 'code', v1Author: 'worker',
      });
    }
  }

  test('rows since a time, newest first, bounded by limit', () => {
    seed();
    const all = ledger.listTurnRoutes(db, { sinceMs: 0, limit: 100 });
    assert.equal(all.length, 5);
    assert.deepEqual(all.map((row) => row.prompt_id), ['turn-4', 'turn-3', 'turn-2', 'turn-1', 'turn-0']);
    const bounded = ledger.listTurnRoutes(db, { sinceMs: 0, limit: 2 });
    assert.deepEqual(bounded.map((row) => row.prompt_id), ['turn-4', 'turn-3']);
    const since = ledger.listTurnRoutes(db, { sinceMs: 1003, limit: 100 });
    assert.deepEqual(since.map((row) => row.prompt_id), ['turn-4', 'turn-3']);
    // The default limit is 5000, and a nonsense limit falls back to it rather than
    // silently returning nothing.
    assert.equal(ledger.MAX_DEFAULT_LIST_LIMIT, 5000);
    assert.equal(ledger.listTurnRoutes(db, { sinceMs: 0 }).length, 5);
    assert.equal(ledger.listTurnRoutes(db, { sinceMs: 0, limit: 0 }).length, 5);
    assert.deepEqual(ledger.listTurnRoutes(null), []);
    assert.deepEqual(ledger.listTurnRoutes({}), []);
  });

  test('the row shape carries the tool map as an object and the bounded counters', () => {
    seed();
    store.recordToolCall({ sessionId: 'sess-0', promptId: 'turn-0', atMs: 2000, toolName: 'Bash' });
    store.recordEditPath({ sessionId: 'sess-0', promptId: 'turn-0', atMs: 2001 });
    const row = ledger.listTurnRoutes(db, { sinceMs: 1000 }).find((r) => r.prompt_id === 'turn-0');
    assert.deepEqual(row.tools, { Bash: 1 });
    assert.equal(row.edit_paths, 1);
    assert.equal(row.check_calls, 0);
    assert.equal(row.sink_calls, 0);
    assert.equal(row.sink_denied, 0);
    assert.equal(row.session_role, 'owner');
    // The read carries the two destination facts too — a turn that observed no sink and
    // no denial says so with the DDL's own defaults, never a missing key.
    assert.equal(row.sink_surface, '');
    assert.deepEqual(row.deny_reasons, {});
    assert.equal(row.v1_family, 'code');
    assert.equal(row.v1_author, 'worker');
  });
});

describe('retention and the owner-op registration', () => {
  test('rows older than 180 days are pruned by the next decision write', () => {
    const DAY = 24 * 60 * 60 * 1000;
    store.recordRouteDecision({ sessionId: 'sess-old', promptId: 'turn-old', atMs: 1000, sessionRole: 'owner' });
    const now = 1000 + 200 * DAY;
    const later = createTurnRoutesStore({ getDb: () => db, now: () => now });
    later.recordRouteDecision({ sessionId: 'sess-new', promptId: 'turn-new', atMs: now, sessionRole: 'owner' });
    assert.deepEqual(rows().map((row) => row.prompt_id), ['turn-new']);
  });

  test('the ledger\'s owner actions are registered on db.js\'s mutation surface', () => {
    const dbModule = require('../db');
    for (const action of Object.values(ledger.OWNER_OPS)) {
      assert.equal(typeof dbModule[action], 'function', `${action} is exported by db.js`);
      assert.ok(Object.prototype.hasOwnProperty.call(dbModule.DB_OWNER_MUTATION_ACTIONS, action),
        `${action} is a DB_OWNER_MUTATION_ACTIONS key (that is what makes db-owner-client route it)`);
    }
  });
});

// The classification of the ledger's table is what keeps it in the file Memda reads.
test('turn_routes is classified firehose (the base task-manager.db file)', () => {
  const { TABLE_DOMAINS } = require('../lib/db-domain-tables');
  assert.equal(TABLE_DOMAINS.turn_routes, 'firehose');
});

// ── one row per turn ──────────
// ONE ledger row per turn: the route decision (written at prompt time) and the turn's tool calls
// (written from the PostToolUse stream) must meet on the SAME row, in EITHER arrival order.
//
// The split this pins (measured on the hub): the prompt-time writer reached the broker through
// lib/api/agent-memory.js#prepareHook, which passed no `prompt_id`, so the decision row was stored
// under '' while every tool row carried the provider's own turn id — 12 rows with a verdict and no
// tools, 73 rows with tools and no verdict, 0 with both. These cases drive the REAL prompt-time entry
// point and the REAL hook ingress (only the owner RPC is the injected store), so a regression to the
// old keying fails here rather than only on a live machine.
describe('the decision and the turn\'s tool calls write the SAME row', () => {
  /** The real ledger over the temp database — only the owner RPC is replaced by the store. */
  function realLedger() {
    return ledger.createTurnRouteLedger({
      transport: (action, payload) => {
        if (action === ledger.OWNER_OPS.decision) return store.recordRouteDecision(payload);
        if (action === ledger.OWNER_OPS.toolCall) return store.recordToolCall(payload);
        return store.recordEditPath(payload);
      },
    });
  }

  // The invariant: rows that hold BOTH halves (a verdict AND at least one tool call).
  function bothHalves() {
    if (!db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='turn_routes'").get().n) return 0;
    return db.prepare("SELECT COUNT(*) AS n FROM turn_routes WHERE v1_family IS NOT NULL AND tools_json <> '{}'").get().n;
  }

  /** A Claude Code session, as CTM's own metadata describes one (interactive tab, provider alias). */
  function claudeSession() {
    return { id: 'sess-owner-1', sessionToken: 'prov-1', _modelProcessGeneration: 3, cmd: 'claude' };
  }

  const PROMPT_TEXT = 'Check the deploy checklist status for the release.';

  /**
   * Drive the REAL prompt-time path: bin/claude-hook.js's UserPromptSubmit body ->
   * lib/api/ingress.js#composeMemoryNotice -> lib/api/agent-memory.js#prepareHook -> broker.prepare
   * -> the ledger's decision write. The wrapper hoists `prompt_id`/`turn_id` to the top level of the
   * body, which is exactly the payload handed to prepareHook here.
   */
  async function claudePromptTurn({ promptId, turnId } = {}) {
    const { resolveRuntimeGoalToken } = require('../lib/runtime-goal-api');
    const api = require('../lib/api/agent-memory');
    const saved = {};
    for (const key of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']) {
      saved[key] = process.env[key];
      process.env[key] = 'tok-fixture';
    }
    api.configure({
      getSession: (id) => (id === 'sess-owner-1' ? claudeSession() : null),
      recordSessionDiagnostic: () => {},
      recall: () => Promise.resolve({ status: 'ok', prompt_context: 'briefing text', included_ids: ['note-1'] }),
      turnRoutes: realLedger(),
      sessionRole: () => 'owner',
    });
    try {
      const req = { headers: { authorization: `Bearer ${resolveRuntimeGoalToken(process.env)}` } };
      const result = await api.prepareHook(req, {
        ctm_id: 'sess-owner-1', session_id: 'prov-1', process_generation: 3,
        hook_event_name: 'UserPromptSubmit', memory_query: PROMPT_TEXT,
        ...(promptId === undefined ? {} : { prompt_id: promptId }),
        ...(turnId === undefined ? {} : { turn_id: turnId }),
      });
      assert.equal(result && result.status, 'ok', 'the prompt-time path answers a briefing');
    } finally {
      api._resetForTest();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }

  /** One PostToolUse through the REAL hook ingress (the Claude `start` route's own observer). */
  function claudeToolCall(payload) {
    ingressObserver().observeLeadWork('PostToolUse', payload);
  }

  function ingressObserver() {
    return require('../lib/api/ingress');
  }

  function readRow(promptId) {
    return rows().find((candidate) => candidate.prompt_id === promptId) || null;
  }

  test('a decision then two tool calls of the same turn leave ONE row with the verdict and both tools', async () => {
    await claudePromptTurn({ promptId: 'turn-meet-a' });
    try {
      ingressObserver().configure({ turnRouteLedger: realLedger() });
      claudeToolCall({
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-a',
        tool_name: 'Read', tool_input: { file_path: '/tmp/fixture-repo/notes.md' },
      });
      claudeToolCall({
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-a',
        tool_name: 'Edit', tool_input: { file_path: '/tmp/fixture-repo/notes.md' },
      });
    } finally {
      ingressObserver().configure({});
    }

    const all = rows();
    assert.equal(all.length, 1, 'one turn, one row — the decision and its tool calls never split');
    const row = all[0];
    assert.equal(row.prompt_id, 'turn-meet-a', 'the row is keyed by the provider\'s own turn id');
    assert.notEqual(row.v1_family, null, 'the decision half is on the row');
    assert.deepEqual(JSON.parse(row.tools_json), { Read: 1, Edit: 1 }, 'both tool calls are on the SAME row');
    assert.equal(row.edit_paths, 1, 'the edit path rides the same row');
    assert.equal(bothHalves(), 1, "the invariant query returns 1");
  });

  test('the tools arriving BEFORE the decision still meet on one row', async () => {
    ingressObserver().configure({ turnRouteLedger: realLedger() });
    try {
      claudeToolCall({
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-b', tool_name: 'Read',
      });
      claudeToolCall({
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-b', tool_name: 'Bash',
      });
    } finally {
      ingressObserver().configure({});
    }
    // The tool rows exist first (v1_family NULL) — exactly the 73-row shape the hub stored.
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].v1_family, null);

    await claudePromptTurn({ promptId: 'turn-meet-b' });

    assert.equal(rows().length, 1, 'the decision upserts the tool row instead of stacking a second');
    const row = readRow('turn-meet-b');
    assert.notEqual(row.v1_family, null);
    assert.deepEqual(JSON.parse(row.tools_json), { Read: 1, Bash: 1 }, 'the tool counters survive the decision');
    assert.equal(bothHalves(), 1);
  });

  test('two turns of one session stay two rows; either half alone still writes one row', async () => {
    await claudePromptTurn({ promptId: 'turn-meet-c1' });
    await claudePromptTurn({ promptId: 'turn-meet-c2' });
    try {
      ingressObserver().configure({ turnRouteLedger: realLedger() });
      claudeToolCall({ ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-c1', tool_name: 'Read' });
      claudeToolCall({ ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-c2', tool_name: 'Grep' });
      // A turn whose prompt never reached the broker: tools and no decision.
      claudeToolCall({ ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', prompt_id: 'turn-meet-c3', tool_name: 'Read' });
    } finally {
      ingressObserver().configure({});
    }
    // A decision with no tool call this turn is its own row too.
    await claudePromptTurn({ promptId: 'turn-meet-c4' });

    const byId = new Map(rows().map((row) => [row.prompt_id, row]));
    assert.deepEqual([...byId.keys()].sort(), ['turn-meet-c1', 'turn-meet-c2', 'turn-meet-c3', 'turn-meet-c4']);
    assert.notEqual(byId.get('turn-meet-c1').v1_family, null);
    assert.notEqual(byId.get('turn-meet-c2').v1_family, null);
    assert.equal(byId.get('turn-meet-c3').v1_family, null, 'tools with no decision: one row, no verdict');
    assert.equal(byId.get('turn-meet-c4').tools_json, '{}', 'a decision with no tool call: one row, no tools');
    assert.equal(bothHalves(), 2, 'exactly the two turns that had both halves');
  });

  test('a Codex turn (turn_id, no prompt_id) also meets its decision row', async () => {
    // Codex's native memory hook normalizes the prompt boundary to `prompt_id` when it posts
    // (lib/agent-memory-hook-client.js#turnKeyOf), and its PostToolUse stream carries `turn_id`.
    await claudePromptTurn({ promptId: 'turn-meet-codex' });
    try {
      ingressObserver().configure({ turnRouteLedger: realLedger() });
      ingressObserver().observeCodexLeadWork('PostToolUse', {
        ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', turn_id: 'turn-meet-codex',
        tool_name: 'mcp__google_docs__batch_update',
      });
    } finally {
      ingressObserver().configure({});
    }
    assert.equal(rows().length, 1, 'the Codex tool row keys on turn_id, the same turn the decision wrote');
    assert.equal(readRow('turn-meet-codex').sink_calls, 1);
    assert.equal(bothHalves(), 1);
  });

  test('a payload with neither id still writes one row, under the honest empty key', async () => {
    try {
      ingressObserver().configure({ turnRouteLedger: realLedger() });
      claudeToolCall({ ctm_id: 'sess-owner-1', hook_event_name: 'PostToolUse', tool_name: 'Read' });
    } finally {
      ingressObserver().configure({});
    }
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].prompt_id, '', 'no id is never invented — the row says the provider named none');
  });
});

describe('turnKeyOf is the ONE key rule', () => {
  test('prompt_id wins over turn_id; each alone is used; neither is derived', () => {
    assert.equal(ledger.turnKeyOf({ prompt_id: 'p-1' }), 'p-1');
    assert.equal(ledger.turnKeyOf({ turn_id: 't-1' }), 't-1');
    assert.equal(ledger.turnKeyOf({ prompt_id: 'p-1', turn_id: 't-1' }), 'p-1', 'a provider that grows turn_id cannot relabel a turn');
    assert.equal(ledger.turnKeyOf({ prompt_id: '', turn_id: 't-1' }), 't-1', 'an empty spelling falls through to the other');
    assert.equal(ledger.turnKeyOf({}), '');
    assert.equal(ledger.turnKeyOf(null), '');
    assert.equal(ledger.turnKeyOf('not-an-object'), '');
    // A control-character-bearing key is dropped to '' — the same rule the store keys on.
    assert.equal(ledger.turnKeyOf({ prompt_id: 'p\u0000x' }), '');
  });
});

// ── destination columns and prior-route read ─────
// The two additive columns, the turn's destination on the row, and the prior-route read that lets a
// turn inherit writing mode from what the PREVIOUS turn did.

describe('`sink_surface` and `deny_reasons_json` reach an existing database', () => {
  // The pre-change table, verbatim (the 16 columns lib/migrations/v72-turn-routes.js created before this
  // change). A database on a machine that has not been upgraded still has exactly this shape.
  const OLD_DDL = `
    CREATE TABLE turn_routes (
      session_id TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      session_role TEXT NOT NULL,
      router_version TEXT NOT NULL,
      label TEXT,
      source TEXT NOT NULL,
      probability REAL,
      v1_family TEXT,
      v1_author TEXT,
      tools_json TEXT NOT NULL DEFAULT '{}',
      sink_calls INTEGER NOT NULL DEFAULT 0,
      sink_denied INTEGER NOT NULL DEFAULT 0,
      check_calls INTEGER NOT NULL DEFAULT 0,
      edit_paths INTEGER NOT NULL DEFAULT 0,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (session_id, prompt_id)
    ) STRICT;
  `;

  function columnNames() {
    return db.prepare('PRAGMA table_info(turn_routes)').all().map((column) => column.name);
  }

  test('a FRESH table carries both columns from the DDL', () => {
    store.recordToolCall({ sessionId: 'sess-owner-1', promptId: 'turn-m1', toolName: 'Read' });
    const names = columnNames();
    assert.ok(names.includes('sink_surface'), 'a fresh database has the destination column');
    assert.ok(names.includes('deny_reasons_json'), 'and the reason counts');
    assert.equal(names.length, 18);
  });

  test('a PRE-CHANGE table is upgraded in place, and its existing rows keep their values', () => {
    db.exec('DROP TABLE IF EXISTS turn_routes');
    db.exec(OLD_DDL);
    db.prepare(`INSERT INTO turn_routes (session_id, prompt_id, at_ms, session_role, router_version, source)
                VALUES (?, ?, ?, ?, ?, ?)`).run('sess-owner-1', 'turn-old', 1000, 'owner', 'job-kind/v1', 'v1');
    assert.equal(columnNames().includes('sink_surface'), false, 'the fixture really predates the column');

    // The next write over the same handle ensures the schema first (the store's ensureOnce path).
    const upgraded = createTurnRoutesStore({ getDb: () => db, now: () => 1_700_000_000_000 });
    upgraded.recordToolCall({
      sessionId: 'sess-owner-1', promptId: 'turn-m2', toolName: 'mcp__slack__slack_send_message',
      isSink: true, sinkSurface: 'chat', denyReasons: { no_check: 1 },
    });

    const names = columnNames();
    assert.ok(names.includes('sink_surface'));
    assert.ok(names.includes('deny_reasons_json'));
    assert.equal(new Set(names).size, names.length, 'no column was added twice');
    const oldRow = rows().find((row) => row.prompt_id === 'turn-old');
    assert.equal(oldRow.session_role, 'owner', 'the pre-existing row survived the ALTER TABLE');
    assert.equal(oldRow.sink_surface, '', 'it takes the column DEFAULT, never NULL');
    assert.equal(oldRow.deny_reasons_json, '{}');
    const newRow = rows().find((row) => row.prompt_id === 'turn-m2');
    assert.equal(newRow.sink_surface, 'chat');
    assert.deepEqual(JSON.parse(newRow.deny_reasons_json), { no_check: 1 });
  });

  test('the ensure is idempotent: a second store over the same handle adds nothing and throws nothing', () => {
    db.exec('DROP TABLE IF EXISTS turn_routes');
    db.exec(OLD_DDL);
    for (let i = 0; i < 3; i += 1) {
      const another = createTurnRoutesStore({ getDb: () => db, now: () => 1_700_000_000_000 + i });
      another.recordToolCall({ sessionId: 'sess-owner-1', promptId: `turn-m3-${i}`, toolName: 'Read' });
    }
    const names = columnNames();
    assert.deepEqual(names, [
      'session_id', 'prompt_id', 'at_ms', 'session_role', 'router_version', 'label', 'source', 'probability',
      'v1_family', 'v1_author', 'tools_json', 'sink_calls', 'sink_denied', 'check_calls', 'edit_paths',
      'evidence_json', 'sink_surface', 'deny_reasons_json',
    ], 'the columns are the DDL\'s, in the DDL\'s order, added exactly once');
  });
});

describe('writing mode follows what the PREVIOUS turn did', () => {
  const SESSION_ID = 'sess-owner-1';

  /** The real ledger, over the temp database — the transport seam only replaces the owner RPC. */
  function realLedger() {
    return ledger.createTurnRouteLedger({
      transport: (action, payload) => {
        if (action === ledger.OWNER_OPS.decision) return store.recordRouteDecision(payload);
        if (action === ledger.OWNER_OPS.toolCall) return store.recordToolCall(payload);
        return store.recordEditPath(payload);
      },
    });
  }

  /**
   * The ledger object the broker is handed in production (lib/api/agent-memory.js:462 passes the
   * ledger MODULE, which carries both the writers and the bounded prior-route read). `previousTurnRoute`
   * is left unset so the broker resolves the read itself, exactly as it does in the serving process.
   */
  function ledgerModuleOverTempDb() {
    return {
      ...realLedger(),
      previousTurnRouteForSession: (sessionId, options) => ledger.previousTurnRouteForSession(sessionId, { ...options, db }),
    };
  }

  /** A broker whose recall seam records the arguments it was called with (where `prior_route` rides). */
  function brokerWith(calls, { previousTurnRoute } = {}) {
    const { createAgentMemoryBroker } = require('../lib/agent-memory-broker');
    return createAgentMemoryBroker({
      recall: (args) => { calls.push(args); return Promise.resolve({ status: 'ok', prompt_context: 'ctx', included_ids: [] }); },
      resolveSession: () => Promise.resolve({
        session_id: SESSION_ID, provider_session_id: 'prov-1', process_generation: 3, client: 'claude', repository_id: null,
      }),
      turnRoutes: ledgerModuleOverTempDb(),
      sessionRole: () => 'owner',
      ...(previousTurnRoute === undefined ? {} : { previousTurnRoute }),
    });
  }

  function prompt(broker, promptId) {
    return broker.prepare({
      ctm_session_id: SESSION_ID, provider_session_id: 'prov-1', process_generation: 3, client: 'claude',
      prompt: 'Check the deploy checklist status for the release.', prompt_id: promptId,
    });
  }

  test('a turn after a REFUSED publish is routed owner_prose for that turn\'s surface', async () => {
    const calls = [];
    // The previous turn: a Slack publish the gate refused (the row names its destination, `chat`).
    store.recordToolCall({
      sessionId: SESSION_ID, promptId: 'turn-prev-denied', atMs: 1_700_000_000_000,
      toolName: 'mcp__slack__slack_send_message', isSink: false, denied: true,
      sinkSurface: 'chat', denyReasons: { no_check: 1 },
    });
    const result = await prompt(brokerWith(calls), 'turn-now-1');
    assert.equal(result.status, 'ok');
    assert.deepEqual(calls[0].prior_route, { label: 'owner_prose', surface: 'chat' });
  });

  test('a turn after a writing CHECK ran is routed owner_prose for the surface it ran for', async () => {
    const calls = [];
    store.recordToolCall({
      sessionId: SESSION_ID, promptId: 'turn-prev-check', atMs: 1_700_000_000_000,
      toolName: 'mcp__memda__memda_writing_check', isCheck: true, sinkSurface: 'email',
    });
    await prompt(brokerWith(calls), 'turn-now-2');
    assert.deepEqual(calls[0].prior_route, { label: 'owner_prose', surface: 'email' });
  });

  test('a turn whose previous row saw NO writing activity keeps the base route, and invents no surface', async () => {
    const calls = [];
    store.recordToolCall({ sessionId: SESSION_ID, promptId: 'turn-prev-read', atMs: 1_700_000_000_000, toolName: 'Read' });
    await prompt(brokerWith(calls), 'turn-now-3');
    assert.equal('prior_route' in calls[0], false, 'no previous outcome, no route to inherit');
  });

  test('a previous row with activity but NO surface names no surface key at all', async () => {
    const calls = [];
    store.recordToolCall({
      sessionId: SESSION_ID, promptId: 'turn-prev-nosurface', atMs: 1_700_000_000_000,
      toolName: 'mcp__slack__slack_send_message', isSink: true,
    });
    await prompt(brokerWith(calls), 'turn-now-4');
    assert.deepEqual(calls[0].prior_route, { label: 'owner_prose' }, 'never a fabricated default surface');
  });

  test('the read skips the CURRENT turn\'s own row (a replayed prompt reads the turn before it)', async () => {
    const calls = [];
    // The current prompt's own row already exists (the decision landed before a replay) and shows a
    // chat publish; the turn before it saw nothing. The read must not answer from the row it is for.
    store.recordToolCall({
      sessionId: SESSION_ID, promptId: 'turn-now-5', atMs: 1_700_000_000_500,
      toolName: 'mcp__slack__slack_send_message', isSink: true, sinkSurface: 'chat',
    });
    store.recordToolCall({ sessionId: SESSION_ID, promptId: 'turn-prev-5', atMs: 1_700_000_000_000, toolName: 'Read' });
    await prompt(brokerWith(calls), 'turn-now-5');
    assert.equal('prior_route' in calls[0], false, 'the row for THIS turn is excluded, not inherited');
  });

  test('CTM_OWNER_SINK_SURFACE=0 leaves the base route as it was', async () => {
    const calls = [];
    const previous = process.env.CTM_OWNER_SINK_SURFACE;
    process.env.CTM_OWNER_SINK_SURFACE = '0';
    try {
      store.recordToolCall({
        sessionId: SESSION_ID, promptId: 'turn-prev-flag', atMs: 1_700_000_000_000,
        toolName: 'mcp__slack__slack_send_message', isSink: false, denied: true, sinkSurface: 'chat',
      });
      await prompt(brokerWith(calls), 'turn-now-6');
    } finally {
      if (previous === undefined) delete process.env.CTM_OWNER_SINK_SURFACE;
      else process.env.CTM_OWNER_SINK_SURFACE = previous;
    }
    assert.equal('prior_route' in calls[0], false, 'the flag off restores the pre-change route input');
  });

  test('a prior-route read that throws never fails the prompt, and logs a reason code only', async () => {
    const calls = [];
    const lines = [];
    const realError = console.error;
    console.error = (line) => { lines.push(String(line)); };
    try {
      store.recordToolCall({
        sessionId: SESSION_ID, promptId: 'turn-prev-throw', atMs: 1_700_000_000_000,
        toolName: 'mcp__slack__slack_send_message', isSink: true, sinkSurface: 'chat',
      });
      const result = await prompt(brokerWith(calls, {
        previousTurnRoute: () => { throw new Error('PRIVATE-DETAIL-THAT-MUST-NOT-BE-LOGGED'); },
      }), 'turn-now-7');
      assert.equal(result.status, 'ok', 'the prompt is answered whatever the ledger does');
      assert.equal('prior_route' in calls[0], false, 'an unreadable ledger leaves the base route');
    } finally {
      console.error = realError;
    }
    const reported = lines.filter((line) => line.includes('[agent-memory]'));
    assert.equal(reported.length, 1, 'exactly one line for the failure');
    assert.match(reported[0], /reason=prior_route_read_failed/);
    assert.equal(lines.join('\n').includes('PRIVATE-DETAIL-THAT-MUST-NOT-BE-LOGGED'), false, 'never the error text');
  });

  test('the read is ONE indexed row and does not delay the prompt (measured where it runs)', (t) => {
    for (let i = 0; i < 5; i += 1) {
      store.recordRouteDecision({
        sessionId: `sess-${i}`, promptId: `turn-${i}`, atMs: 1000 + i, sessionRole: 'owner',
        routerVersion: 'job-kind/v1', source: 'v1', v1Family: 'code', v1Author: 'worker',
      });
    }
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT sink_calls, sink_denied, check_calls, sink_surface
        FROM turn_routes WHERE session_id = ? AND prompt_id <> ?
       ORDER BY at_ms DESC, prompt_id DESC LIMIT 1
    `).all('sess-0', '').map((step) => String(step.detail)).join(' | ');
    assert.match(plan, /SEARCH turn_routes USING/, `the read is an index search, not a scan: ${plan}`);
    assert.equal(plan.includes('SCAN turn_routes'), false, `no full scan of the ledger: ${plan}`);

    // The read is ONE indexed row and must not delay the prompt. The structural evidence is the
    // plan assertion above (one SEARCH on the ledger's index, never a SCAN); the per-round assertion is
    // the WORK COUNTER — the read answers the same newest-older row 200 times. The elapsed time is
    // REPORTED, never asserted: `tools/test-timing-lint.js` TM-2 forbids a test that bounds a measured
    // duration (and its KEEP ceiling is full), so the number belongs on this run's diagnostic line.
    const ROUNDS = 200;
    const startedAt = process.hrtime.bigint();
    for (let i = 0; i < ROUNDS; i += 1) {
      const row = ledger.previousTurnRouteForSession('sess-0', { db, excludePromptId: 'turn-x' });
      assert.equal(row.check_calls, 0, 'the read answers the newest earlier row on every round');
    }
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    t.diagnostic(`prior-route read: ${ROUNDS} reads in ${elapsedMs.toFixed(2)} ms `
      + `(${(elapsedMs / ROUNDS).toFixed(4)} ms per read) on a real better-sqlite3 file handle; plan: ${plan}`);
  });
});
