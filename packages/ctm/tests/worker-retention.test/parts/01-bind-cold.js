'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');



// The server.js slices call loadWorkerColdMarkers and _stampWorkerRouteDecision (same cold
// pass); bind the real helpers. The stamp is cut from the caller's own server.js text, so binding it
// adds no source read of its own.
function stampFromSource(serverSrc) {
  const start = serverSrc.indexOf('function _stampWorkerRouteDecision(');
  const end = serverSrc.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, '_stampWorkerRouteDecision not found in server.js -- update the marker');
  // eslint-disable-next-line no-new-func -- executes the real server.js text, not a copy.
  return new Function(`${serverSrc.slice(start, end + 2)}\nreturn _stampWorkerRouteDecision;`)();
}
function bindColdMarkers(fn, serverSrc) {
  const stamp = stampFromSource(serverSrc);
  return (sess, cold, db) => fn(sess, cold, db, require('../../../lib/session-create/worker-observability').loadWorkerColdMarkers, stamp);
}

async function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-retention-'));
  try {
    return await fn(dataDir);
  } finally {
    await S.delegateWorker._terminalJournalSettled(); // markWorkerTerminal journals fire-and-forget
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function writeReport(dataDir, id) {
  const reportsDir = path.join(dataDir, 'worker-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportPath = path.join(reportsDir, `${id}.md`);
  fs.writeFileSync(reportPath, '# report');
  return reportPath;
}

// A tiny in-memory stand-in for db.js's worker_sessions surface -- exactly the four
// functions delegate-worker.js's retention code calls (insertWorkerSession/getWorkerSession/
// updateWorkerSession/listLiveWorkerSessions), never the real sqlite file.
function makeFakeDb() {
  const rows = new Map();
  return {
    rows,
    events: [], // ordered 'hidden_at' stamps and 'broadcast' calls (makeDeps' broadcastSessionList spy)
    // The derived-transcript-link writer's call log -- [agentSessionId, jsonlPath]
    // per call. The in-memory fake has no agent_sessions row, so this recorder IS the observable
    // surface for "the resume linked the derived path".
    links: [],
    updateAgentSessionTranscriptLink(agentSessionId, jsonlPath) {
      this.links.push([agentSessionId, jsonlPath]);
      return { updated: 1 };
    },
    // getWorkerStatus (delegate-worker.js) also reads this -- unrelated to worker_sessions,
    // it's the pre-existing agent_sessions lookup; every fixture here has no such row.
    getAgentSessionByCtmId() { return null; },
    insertWorkerSession(row) {
      rows.set(row.ctm_session_id, {
        ctm_session_id: row.ctm_session_id,
        parent_ctm_session_id: row.parent_ctm_session_id || '',
        parent_input: row.parent_input || '',
        agent: row.agent || 'claude',
        route_alias: row.route_alias || '',
        model: row.model || '',
        report_path: row.report_path || '',
        created_at: row.created_at || new Date().toISOString(),
        launch_json: row.launch_json || '', runtime_json: row.runtime_json || '', generation: row.generation || 1,
        terminal_at: '', terminal_status: '', failure_json: '',
        consumed_at: '', acknowledged_at: '', hidden_at: '', hide_at: '',
      });
    },
    getWorkerSession(id) {
      return rows.has(id) ? { ...rows.get(id) } : null;
    },
    updateWorkerSession(id, patch) {
      const row = rows.get(id);
      if (!row) return false;
      if (patch.hidden_at && this.failHiddenStamp) { if (typeof this.failHiddenStamp === 'number') this.failHiddenStamp -= 1; throw new Error('boom-stamp'); }
      Object.assign(row, patch);
      if (patch.hidden_at) this.events.push('hidden_at');
      return true;
    },
    listLiveWorkerSessions() {
      return Array.from(rows.values()).filter((r) => !r.hidden_at).map((r) => ({ ...r }));
    },
  };
}

// The two read signals live in
// runtime_json (lead_seen, report_delivered_at_ms) and are generation-fenced. These
// helpers write them the way the product does (merge, never replace) so a test can put a row in
// "the lead has read this" state before calling rearmRetention.
function markLeadSeen(db, id, { generation = 1, atMs }) {
  const row = db.getWorkerSession(id);
  const runtime = row.runtime_json ? JSON.parse(row.runtime_json) : {};
  runtime.lead_seen = { generation, at_ms: atMs };
  db.updateWorkerSession(id, { runtime_json: JSON.stringify(runtime) });
}

// "the owner has opened it": the same runtime_json slot the view-frame writer stamps.
function markOwnerOpened(db, id, { generation = 1, atMs }) {
  const row = db.getWorkerSession(id);
  const runtime = row.runtime_json ? JSON.parse(row.runtime_json) : {};
  runtime.owner_opened_at_ms = { generation, at_ms: atMs };
  db.updateWorkerSession(id, { runtime_json: JSON.stringify(runtime) });
}

function withBudgetDataDir(dataDir, fn) {
  const prior = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  const restore = () => { if (prior === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prior; };
  return Promise.resolve().then(fn).finally(restore);
}

// The generation-fence deferral: a PROXIED exit
// retires behind one real temp-journal read, so its writes land in whatever the row/session are by then.
// This body injects that transition deliberately in the exit's own synchronous turn -- a controlled
// row/session swap across real temp file IO, never an actual resume/PTY/provider run -- and expects the
// successor (live, or already exited with its terminal window still open) to be untouched: same row
// snapshot, no new generation-2 journal record, no sentinel.
async function assertGen1ExitLeavesSuccessorUntouched(t, { successorExitCode, successorExited }) {
  await withTempDataDir(async (dataDir) => withBudgetDataDir(dataDir, async () => {
    const { createRequestBudgetStore } = require('../../../lib/model-proxy/request-budget-store');
    const id = crypto.randomUUID();
    const journalRecords = (generation) => {
      const file = path.join(dataDir, 'worker-request-budgets', `${id}.${generation}.jsonl`);
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    };
    const db = makeFakeDb();
    // Generation 1: the fixture exactly -- a proxied recipe with a 128-request policy, its
    // journaled stop record, and a 128/128 runtime.
    db.insertWorkerSession({
      ctm_session_id: id, generation: 1, route_alias: 'glm-route',
      launch_json: JSON.stringify({ route: 'glm-route', requestPolicy: { maxProviderRequests: 128 } }),
      runtime_json: JSON.stringify({ generation: 1, requestBudget: { generation: 1, requestCount: 128 } }),
    });
    const stop = { type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 128, used: 128, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 7 };
    await createRequestBudgetStore({ identity: { ctmSessionId: id, generation: 1, modelId: 'm', routeId: 'glm-route' }, dataDir }).append(stop);
    const gen1StopJournalBeforeExit = journalRecords(1);
    assert.ok(gen1StopJournalBeforeExit.some((record) => record.type === 'stop'), 'fixture: the generation-1 stop record is journaled before the exit');
    const oldSession = makeWorkerSession({ agent: 'codex', exitCode: 1, terminalOk: false });
    oldSession.id = id;
    oldSession._workerGeneration = 1;
    oldSession._exited = true;
    oldSession._workerTurnCounter.feed(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 403 Forbidden: provider_request_budget, url: http://127.0.0.1:3459/r/x/v1/responses' } }) + '\n');

    // This body's storage surface mirrors db.js's generation fence: an optional third options argument whose
    // expectedGeneration is checked against the CURRENT row, refused with `false` on mismatch, otherwise
    // handed to the same in-memory fake (an absent guard is the unchanged legacy two-argument write).
    // Every attempt is recorded so a failure can name each patch and its guard -- the invariant asserted
    // below is the successor's own state and artifacts, never this log's existence.
    const attempts = [];
    const baseUpdateWorkerSession = db.updateWorkerSession;
    db.updateWorkerSession = function (workerId, patch = {}, options) {
      const expectedGeneration = options && Number.isSafeInteger(options.expectedGeneration) ? options.expectedGeneration : null;
      const current = this.rows.get(workerId);
      const rowGeneration = current ? Number(current.generation || 1) : null;
      const refused = expectedGeneration != null && rowGeneration !== expectedGeneration;
      attempts.push({ keys: Object.keys(patch), expectedGeneration, rowGeneration, refused });
      if (refused) return false;
      return baseUpdateWorkerSession.call(this, workerId, patch);
    };

    const sessions = new Map([[id, oldSession]]);
    S.delegateWorker.configure(makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    // setTimeout is mocked for this body's whole life, so no real 4h retention timer can stay armed.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = S.delegateWorker.retireWorkerOnExit(oldSession);
      assert.ok(pending && typeof pending.then === 'function', 'a proxied generation-1 exit retires behind one async stop-record read');
      assert.equal(db.getWorkerSession(id).generation, 1, 'precondition: the deferred read began against the generation-1 row');
      assert.equal(db.getWorkerSession(id).terminal_status, '', 'not stamped before the stop record is read');

      // The controlled transition, still in the exit's own synchronous turn: the row AND the sessions
      // entry now belong to a fresh generation-2 successor whose terminal window is still open.
      const successorRow = {
        ...db.getWorkerSession(id), generation: 2, runtime_json: JSON.stringify({ generation: 2 }),
        terminal_at: '', terminal_status: '', failure_json: '', hide_at: '',
      };
      db.rows.set(id, successorRow);
      const successorSession = makeWorkerSession({ agent: 'codex', exitCode: successorExitCode, terminalOk: false });
      successorSession.id = id;
      successorSession._workerGeneration = 2;
      successorSession._exited = successorExited;
      sessions.set(id, successorSession);
      const successorSnapshot = db.getWorkerSession(id);

      await pending;
      await S.delegateWorker._terminalJournalSettled();

      // ONE observation, collected before the first invariant assert: the whole successor row snapshot (its
      // runtime_json stop/terminalCode, terminal_at, terminal_status, failure_json, hide_at), its own
      // generation-2 journal records, the sentinel, and the untouched generation-1 stop journal.
      const sentinelPath = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
      const observation = {
        successorRow: db.getWorkerSession(id),
        gen2JournalRecords: journalRecords(2),
        sentinel: fs.existsSync(sentinelPath) ? JSON.parse(fs.readFileSync(sentinelPath, 'utf8')) : null,
        gen1StopJournal: journalRecords(1),
      };
      assert.deepEqual(observation, {
        successorRow: successorSnapshot,
        gen2JournalRecords: [],
        sentinel: null,
        gen1StopJournal: gen1StopJournalBeforeExit,
      }, `successor state/artifacts changed across the generation-1 exit's deferred read; writes attempted: ${JSON.stringify(attempts)}`);
    } finally {
      await S.delegateWorker._terminalJournalSettled();
      S.delegateWorker._resetRetentionTimersForTest();
      t.mock.timers.reset();
    }
  }));
}

// _hideWorker (delegate-worker.js) is async (it awaits the injected destroySession before
// stamping hidden_at in a `finally`) -- t.mock.timers.tick() only runs the timer callback
// synchronously up to its first await, so a test asserting on the POST-hide state (hidden_at
// stamped, the finally block done) must flush a few microtask turns after tick() before
// reading that state back.
async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeWorkerSession({ agent = 'claude', exitCode = 0, terminalOk = true } = {}) {
  const observer = new S.WorkerStreamObserver({ agent });
  if (terminalOk) {
    if (agent === 'claude') observer.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\n');
    else observer.feed(JSON.stringify({ type: 'turn.completed' }) + '\n');
  }
  return { agentRole: 'worker', _exitCode: exitCode, _workerTurnCounter: observer, _workerAlias: 'anthropic-oauth' };
}

// destroyCalls is populated by the injected `destroySession` -- the contract (hide =
// _destroySession(deleteSession:true); never unlink/DELETE /api/session/delete the row) is
// exercised at server.js's own layer; from delegate-worker.js's side, the only observable
// surface is "did it call the ONE injected destroySession hook, with what args".
function makeDeps({ dataDir, db, sessions, destroyCalls, isOpenByOwner }) {
  return {
    getDataDir: () => dataDir,
    getSession: (id) => sessions.get(id) || null,
    dbModule: db,
    findProjectConfig: () => null, // -> AUTO_CLEAR_AFTER_MS (no .ctm.json override in these tests)
    // Only tests that want the open-in-a-viewer guard pass this; every other fixture leaves
    // it undefined, which _hideWorker reads as "nothing is open".
    ...(isOpenByOwner ? { isOpenByOwner } : {}),
    destroySession: async (id, reason, opts) => {
      destroyCalls.push({ id, reason, opts });
      sessions.delete(id); // simulate deleteSession:true removing it from the live map
      return true;
    },
    retireStartupTask: async () => ({ retired: true }),
    broadcastSessionList: (arg) => { if (db.events) db.events.push(arg === true ? 'broadcast' : 'broadcast?'); },
  };
}

// Exactly one broadcast, and only after hidden_at landed.
function assertHideBroadcastOnce(db) {
  assert.deepEqual(db.events, ['hidden_at', 'broadcast'], 'one broadcast, strictly after the hidden_at stamp');
}

function makeContinuationFixture(dataDir, {
  live = false, createFails = false, transcriptExists = true,
  // `linked: false` is the production shape this change repairs -- an agent_sessions row
  // whose jsonl_path was never recorded, next to a worker recipe that knows the cwd. The derived
  // file is written where Claude Code would have written it (encodeClaudeProjectEntry), so the
  // test exercises the real derivation + the real transcript reader, never a stub.
  linked = true, derivedFileExists = false, headSessionId = null, claudeConfigDir = null,
} = {}) {
  const id = crypto.randomUUID();
  const reportPath = path.join(dataDir, 'worker-reports', `${id}.md`);
  const transcriptPath = path.join(dataDir, `${id}.provider-transcript.jsonl`);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  if (transcriptExists) fs.writeFileSync(transcriptPath, '{"provider":"fixture"}\n');
  fs.writeFileSync(reportPath, '# generation 1 report');
  fs.writeFileSync(path.join(path.dirname(reportPath), `${id}.last.md`), 'generation 1 final message');
  const db = makeFakeDb();
  db.insertWorkerSession({
    // The row's parent IS the live lead the resumes call as, so a default
    // fixture resume is same-lead and passes the ownership check.
    ctm_session_id: id, parent_ctm_session_id: 'lead-ctm-id', agent: 'claude', route_alias: 'route-x', model: 'model-x',
    report_path: reportPath, generation: 1,
    launch_json: JSON.stringify({ briefPath: '/tmp/brief.md', cwd: '/tmp/project', agent: 'claude', model: 'model-x', route: 'route-x', allowedTools: ['Read'], maxTurns: 8, mcpServerNames: [], inheritUserSettings: false, cleanupPeriodDays: 14 }),
    runtime_json: JSON.stringify({ generation: 1, turns: 1, exitCode: 0, finalText: 'generation 1 final result', providerThreadId: '' }),
  });
  Object.assign(db.rows.get(id), { terminal_at: '2026-09-29T12:00:00.000Z', terminal_status: 'exited', hide_at: '2026-10-01T12:00:00.000Z' });
  const configDir = claudeConfigDir || path.join(dataDir, 'claude-config');
  // An unlinked row is the resume preflight's derived-path branch. project_path is the
  // recipe cwd ('/tmp/project' in launch_json) exactly as the real upsert stores it.
  const derivedPath = S.deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'provider-session-1', claudeConfigDir: configDir });
  if (derivedFileExists) {
    fs.mkdirSync(path.dirname(derivedPath), { recursive: true });
    fs.writeFileSync(derivedPath, JSON.stringify({ sessionId: headSessionId ?? 'provider-session-1', type: 'user' }) + '\n');
  }
  const agentRow = {
    agent_session_id: 'provider-session-1', provider: 'claude', jsonl_path: linked ? transcriptPath : '',
    title: 'worker title', cwd: '/tmp/project', ...(linked ? {} : { project_path: '/tmp/project' }),
  };
  db.getAgentSessionByCtmId = () => agentRow;
  const sessions = new Map();
  // Caller door
  // every resume must resolve its caller to a LIVE lead. The fixture
  // supplies one -- 'lead-ctm-id', a non-worker session (no worker_sessions row; makeFakeDb
  // is id-aware, so getWorkerSession('lead-ctm-id') stays null) whose fresh posture reads
  // ctm_launch/none -> today's argv.
  sessions.set('lead-ctm-id', { id: 'lead-ctm-id', cwd: '/tmp/project' });
  if (live) sessions.set(id, { id, agentRole: 'worker', _workerAlias: 'route-x', _workerToken: 'old-revoked-token', _exitCode: 0, ptyProcess: null });
  const created = [];
  const revoked = [];
  const mintedOptions = [];
  const destroyed = [];
  let minted = 0;
  const deps = {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['anthropic-messages'] }],
    oauthProxySupervisor: {
      isRunning: () => true, start: () => ({ ok: true }), waitForHealth: async () => true,
      pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }),
      probeRouteGeneration: async () => ({ generation_succeeded: false, failure: { class: 'quota', code: 'quota_exceeded' } }),
      mintWorkerToken: async (options) => { mintedOptions.push(options); return `fresh-token-${++minted}`; },
      revokeWorkerToken: async (token) => { revoked.push(token); },
    },
    createSession: async (msg) => {
      created.push(msg);
      if (createFails) throw new Error('spawn failed');
      const session = { id: msg.id, _exitCode: null, ptyProcess: {} };
      sessions.set(msg.id, session);
      return session;
    },
    getSession: (workerId) => sessions.get(workerId) || null,
    destroySession: async (workerId, reason, options) => { destroyed.push({ workerId, reason, options }); sessions.delete(workerId); return true; },
    dbModule: db,
    claudeConfigDir: configDir,
  };
  return {
    id, reportPath, transcriptPath, derivedPath, claudeConfigDir: configDir, agentRow,
    db, sessions, created, revoked, destroyed, deps, mintedOptions, mintedCount: () => minted,
  };
}

// The durable terminal stamp: on the
// primary held the SQLite write lock for a long stretch of back-to-back transactions, so
// the old bounded retry ran out and two finished workers stayed
// listed as live for hours. The retry now re-arms the WHOLE call with NO attempt ceiling
// and a delay capped at TERMINAL_STAMP_RETRY_CAP_MS (5 s); the chain ends only when the write
// lands, or the re-read row is already terminal / hidden / gone. These tests pin that contract.
function captureTerminalStampLogs(t) {
  const warns = [], logs = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.join(' ')); });
  t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
  return { warns, logs };
}

// A fake writer that throws a transient lock error for the first `failures` STAMP writes only
// (a patch carrying terminal_at), exactly as the tests above count attempts: hide_at /
// event-receipt writes are other callers and must not consume the budget.
function busyStampWriter(db, { failures, code = 'SQLITE_WRITE_LOCK_BUSY' }) {
  const realUpdate = db.updateWorkerSession.bind(db);
  const state = { attempts: 0 };
  db.updateWorkerSession = (workerId, patch) => {
    if (patch && 'terminal_at' in patch) {
      state.attempts += 1;
      if (state.attempts <= failures) throw Object.assign(new Error('busy'), { code });
    }
    return realUpdate(workerId, patch);
  };
  return state;
}

// Records every setTimeout delay armed while the test runs (the corrupt test's
// t.mock.method idiom). A retry timer is recognisable by its delay -- the chain caps at
// TERMINAL_STAMP_RETRY_CAP_MS (5 s), while the retirement timer a landed stamp arms is
// 1 h (AUTO_CLEAR_AFTER_MS) -- so the two are told apart by delay, never guessed.
function trackSetTimeoutDelays(t) {
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...rest) => {
    delays.push(delay);
    return realSetTimeout(fn, delay, ...rest);
  });
  return delays;
}

// Busy on the first three stamp attempts: attempt 1 at t=0, then one retry per tick below.
// Arms a pending retry at 300 ms; the caller then mutates the row before the next tick.
async function driveThreeBusyAttempts(t, db, id, dataDir, delays) {
  const writer = busyStampWriter(db, { failures: 3 });
  S.delegateWorker.configure(makeDeps({ dataDir, db, sessions: new Map([[id, { agentRole: 'worker', id }]]), destroyCalls: [] }));
  const nowMs = 1_700_000_000_000;
  S.delegateWorker.markWorkerTerminal(id, { terminalStatus: 'report_ready', now: () => nowMs });
  for (const delay of [100, 200]) {
    t.mock.timers.tick(delay);
    await flushMicrotasks();
  }
  assert.equal(writer.attempts, 3, 'three busy stamp attempts before the row is mutated');
  assert.deepEqual(delays, [100, 200, 300], 'the chain is parked on a 300 ms retry');
  return { writer, nowMs };
}

// ---- Boot truth: a boot stamp records the worker's real
// outcome when durable evidence exists -- a report file, or the journal's budget stop -- and
// `ctm_restarted` means exactly "no durable evidence of an outcome". All of these run the
// real retireLostWorker/retireSurvivingWorker against a temp reports dir, a fake db and the
// real getWorkerStatus, no timers.

// A deps double with a publishWorkerEvent spy, so the published terminal event's status can
// be asserted without a real parent channel (worker-observability keeps evidence strings).
function makeBootDeps({ dataDir, db, sessions, published }) {
  const deps = makeDeps({ dataDir, db, sessions, destroyCalls: [] });
  return { ...deps, publishWorkerEvent: (receipt) => { published.push(receipt); } };
}

// Reads back the terminal sentinel markWorkerTerminal (via worker-ledger) wrote, if any.
function readSentinel(dataDir, id) {
  const file = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

// The create half: a create that resolves but leaves no live session will never
// reach an exit handler, so createWorkerSession gives the admission slot back itself.
// Caller door
// every create must resolve to a LIVE lead, so the fixture pre-populates
// one -- 'lead-ctm-id', a non-worker Claude lead over the temp cwd (fresh posture
// ctm_launch/none -> today's argv) -- and defaults parentAgentSessionId to it.
async function createWithSession(sessionFactory, {
  captureDetails = false,
  parentAgentSessionId = 'lead-ctm-id',
  workerProfile = 'legacy',
  harness,
  route,
  model,
  effort,
  providers = [],
  captureWorkerProgress: captureProgress,
  deferWorkerRow = false,
  beforeDeferredInsert,
} = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-create-'));
  try {
    const briefPath = path.join(cwd, 'brief.md');
    fs.writeFileSync(briefPath, '# brief\n\n## Files owned\n\n- `src/example.js`\n');
    const db = makeFakeDb();
    const sessions = new Map();
    sessions.set('lead-ctm-id', { id: 'lead-ctm-id', cwd });
    const events = [];
    const mintedOptions = [];
    let deferredRow = null;
    let finishStartupPersistence = null;
    let deferredRowInserted = false;
    S.delegateWorker.configure({
      getDataDir: () => cwd,
      oauthProxyPort: () => 3459,
      findProjectConfig: () => ({ data: {} }),
      homedir: () => cwd,
      listProviders: async () => providers,
      oauthProxySupervisor: {
        isRunning: () => true,
        start: () => ({ ok: true }),
        waitForHealth: async () => true,
        pushRoutesNow: async () => {},
        probeRoute: async () => ({ reachable: true }),
        mintWorkerToken: async (options) => { mintedOptions.push(options); return 'ctmw_' + '1'.repeat(32); },
        revokeWorkerToken: async () => {},
      },
      createSession: async ({ id, workerRow }) => {
        if (workerRow && !deferWorkerRow) db.insertWorkerSession(workerRow);
        if (workerRow && deferWorkerRow) deferredRow = workerRow;
        const s = sessionFactory(id);
        if (deferWorkerRow && s) s._startupPersistence = new Promise((resolve) => { finishStartupPersistence = resolve; });
        if (s) sessions.set(id, s);
        return { id };
      },
      getSession: (id) => sessions.get(id) || null,
      publishWorkerEvent: (event) => {
        events.push(event);
        if (deferredRow && event.kind === 'started' && !deferredRowInserted) {
          deferredRowInserted = true;
          queueMicrotask(() => {
            const row = beforeDeferredInsert ? beforeDeferredInsert(deferredRow, sessions.get(deferredRow.ctm_session_id), db) || deferredRow : deferredRow;
            db.insertWorkerSession(row);
            finishStartupPersistence(true);
          });
        }
      },
      ...(captureProgress ? { captureWorkerProgress: captureProgress } : {}),
      dbModule: db,
    });
    const result = await S.delegateWorker.createWorkerSession({ cwd, briefPath, agent: 'claude', harness, workerProfile, parentAgentSessionId, route, model, effort });
    const snapshot = S.admission.snapshot()['anthropic-oauth'];
    return captureDetails ? {
      snapshot,
      events,
      result,
      deferredRowInserted,
      sessions,
      workerRow: db.getWorkerSession(result.ctm_session_id),
      mintedOptions,
      status: await S.delegateWorker.getWorkerStatusWithProgress(result.ctm_session_id),
      renderedBriefText: result.rendered_brief_path ? fs.readFileSync(result.rendered_brief_path, 'utf8') : '',
    } : snapshot;
  } finally {
    // markWorkerTerminal journals the terminal record and stamps the terminal sentinel
    // fire-and-forget (worker-ledger.js journalTerminal/writeTerminalSentinel); both write
    // into this temp cwd, which is BOTH the worker cwd and this fixture's getDataDir(). Await
    // the same settle hook withTempDataDir uses before removing the tree: a mkdir/writeFile/
    // rename still in flight re-creates worker-reports/ or worker-request-budgets/ between
    // rmSync's readdir and its rmdir, and rmSync then fails ENOTEMPTY on this directory.
    await S.delegateWorker._terminalJournalSettled();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// ---- "the lead has been told" = acknowledged; closing a lead releases its finished workers ----

function setupToldFixture(dataDir, { status }) {
  const id = crypto.randomUUID();
  const db = makeFakeDb();
  db.insertWorkerSession({ ctm_session_id: id, parent_ctm_session_id: 'lead-told', agent: 'claude', route_alias: 'anthropic-oauth', report_path: status === 'report_ready' ? writeReport(dataDir, id) : '' });
  const receipt = { receipt_id: `r-${id}`, kind: 'terminal', generation: 1, worker_id: id, parent_ctm_session_id: 'lead-told', at_ms: 1_700_000_000_000, evidence: { status } };
  db.updateWorkerSession(id, { runtime_json: JSON.stringify({ event_receipts: [receipt] }) });
  const sessions = new Map();
  const session = makeWorkerSession({ terminalOk: status === 'report_ready' });
  session.id = id;
  sessions.set(id, session);
  const destroyCalls = [];
  S.delegateWorker.configure(makeDeps({ dataDir, db, sessions, destroyCalls }));
  return { id, db, sessions, session, destroyCalls, receipt };
}

// One log line per successful hide naming who
// told the worker to go; a failing hidden_at stamp warns and never broadcasts.
function captureLogs(t) {
  const logs = [];
  const warns = [];
  t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
  t.mock.method(console, 'warn', (...args) => { warns.push(args.join(' ')); });
  return { logs, warns, retention: () => logs.filter((l) => /^\[worker-retention\] hidden /.test(l)) };
}

function setupTerminalWorker(dataDir, { terminalAtMs, parent = 'leadlead-0000', status = 'report_ready', extra = {} } = {}) {
  const id = crypto.randomUUID();
  const db = makeFakeDb();
  db.insertWorkerSession({ ctm_session_id: id, parent_ctm_session_id: parent, agent: 'claude' });
  db.updateWorkerSession(id, { terminal_at: new Date(terminalAtMs).toISOString(), terminal_status: status, ...extra });
  const sessions = new Map();
  const session = makeWorkerSession(); session.id = id; sessions.set(id, session);
  S.delegateWorker.configure(makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
  return { id, db, sessions };
}
exports.bindColdMarkers = bindColdMarkers;
exports.withTempDataDir = withTempDataDir;
exports.writeReport = writeReport;
exports.makeFakeDb = makeFakeDb;
exports.markLeadSeen = markLeadSeen;
exports.markOwnerOpened = markOwnerOpened;
exports.withBudgetDataDir = withBudgetDataDir;
exports.assertGen1ExitLeavesSuccessorUntouched = assertGen1ExitLeavesSuccessorUntouched;
exports.flushMicrotasks = flushMicrotasks;
exports.makeWorkerSession = makeWorkerSession;
exports.makeDeps = makeDeps;
exports.assertHideBroadcastOnce = assertHideBroadcastOnce;
exports.makeContinuationFixture = makeContinuationFixture;
exports.captureTerminalStampLogs = captureTerminalStampLogs;
exports.busyStampWriter = busyStampWriter;
exports.trackSetTimeoutDelays = trackSetTimeoutDelays;
exports.driveThreeBusyAttempts = driveThreeBusyAttempts;
exports.makeBootDeps = makeBootDeps;
exports.readSentinel = readSentinel;
exports.createWithSession = createWithSession;
exports.setupToldFixture = setupToldFixture;
exports.captureLogs = captureLogs;
exports.setupTerminalWorker = setupTerminalWorker;
