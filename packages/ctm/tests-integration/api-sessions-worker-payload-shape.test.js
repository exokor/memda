'use strict';

// The PRODUCER half of the
// report-citation contract. CTM is the ONLY counter of a report's distinct `file:line`
// citations, and every worker status payload must carry that count -- whatever text its
// report_source names -- whether or not the caller asked for the report text. The consumer half
// (Memda's helper-rules hook) drives the SAME fixture in
// packages/shared/fixtures/worker-status-payloads.json, so the two sides cannot drift.
//
// The routes are driven through the real router (`dispatchApi`) and the real
// lib/api/sessions.js handlers with fake req/res; the payload itself is the real
// getWorkerStatus, read through the real getWorkerStatusWithProgress the routes use, over
// hand-built dbModule mocks and REAL report files in a temp data dir. Nothing here touches a
// live CTM instance, a port, or the network: `?watch=off` on every wait keeps the production
// watcher from ever starting, and every worker driven through a wait is already terminal, so
// no waiter parks for real (the one non-terminal wait asks for the 1000 ms floor and times
// out).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const sessionsApi = require('../lib/api/sessions');
const delegateWorker = require('../lib/session-create/delegate-worker');
const workerNotices = require('../lib/session-create/worker-notices');
// The whole-set wait's own waiter registry, and the REAL terminal receipt
// producer the wake comes from in production (a DB row going terminal publishes through it).
const workerObservability = require('../lib/session-create/worker-observability');
// The shared condition poller -- a park barrier is waited on, never slept out.
const { waitFor } = require('../../../tools/wait-for');
const { WorkerStreamObserver } = require('../lib/worker-turn-counter');
const workerAdmission = require('../lib/worker-admission');
const { dispatchApi } = require('../lib/api-router');
const { getDataDir } = require('../lib/data-dir');
const { countReportCitations } = require('@memda/shared/report-citations');
const FIXTURE = require('@memda/shared/fixtures/worker-status-payloads.json');

const RUNTIME_TOKEN = 'payload-shape-test-token-' + 's'.repeat(24);
const LEAD_RAW = 'lead-thread';
const LEAD_CTM_ID = 'lead-live';
// The three keys lib/api/sessions.js's workerStatusReadPayload deletes unless ?include_report=1.
// They are the ONLY difference between the plain status body and the include body, so the
// non-include shape checks pin them ABSENT rather than merely unchecked.
const INCLUDE_ONLY = ['report_text', 'report_text_truncated', 'final_result'];
// The keys a
// NON-terminal whole-set wake no longer carries -- `worker` (the woken worker's full status payload),
// the wait's own `waited_ms`, and the watcher's own record. They are the four keys of the shared
// fixture's wait_no_id_timeout variant that the slim answer drops; `?verbose=1` restores them.
const SLIM_NON_TERMINAL = ['worker', 'waited_ms', 'watcher_reason', 'watcher_decisions'];

// Three DISTINCT citations: the repeated src/alpha.js:12 is one row, not two.
const REPORT_3 = [
  '# Worker report',
  '',
  'Fixed at `src/alpha.js:12` and src/beta.ts:340.',
  'See (lib/gamma.mjs:7) too.',
  'src/alpha.js:12 appears again and must not count twice.',
].join('\n');
// Two distinct citations, the Codex --output-last-message fallback shape.
const LAST_MESSAGE_2 = 'Done. Changed src/one.js:5 and lib/two.ts:99.\n';
// Two distinct citations arriving through the provider result instead of a file.
const FINAL_RESULT_2 = 'Finished: src/only.js:1 and lib/other.mjs:22 are the evidence.';

const STATE = { dir: null, sessions: {}, rows: [], savedToken: undefined, dbModule: null, consumedCalls: [], diagnostics: [] };

// A worker id is a UUID (delegate-worker.js's SESSION_ID_RE), so every fixture worker gets a
// real one -- one per test, so no two tests can share a report file.
const IDS = {
  shape: crypto.randomUUID(),
  // The whole-set step runs on a SECOND worker of the same lead, because the
  // worker its single-id step just handed over is delivered and is deliberately not answered twice.
  citationSet: crypto.randomUUID(),
  codex: crypto.randomUUID(),
  working: crypto.randomUUID(),
  eisdir: crypto.randomUUID(),
  rename: crypto.randomUUID(),
  final: crypto.randomUUID(),
  capped: crypto.randomUUID(),
  // The delivery-stamp workers (one per test, so no two share a report file).
  delivered: crypto.randomUUID(),
  notice: crypto.randomUUID(),
  liveShape: crypto.randomUUID(),
  // The reap-once workers (one per test, as above).
  reapDelivered: crypto.randomUUID(),
  reapLive: crypto.randomUUID(),
  reapResumed: crypto.randomUUID(),
  reapFlagOff: crypto.randomUUID(),
  reapStampFail: crypto.randomUUID(),
  // The credential-release / provisional-label workers (one per case, as above).
  release: crypto.randomUUID(),
  budgetStop: crypto.randomUUID(),
  provisional: crypto.randomUUID(),
  // One row per case,
  // so no two cases can share a report file (the file-backed 'finalizing' shape is per worker id).
  swfIncident: crypto.randomUUID(),
  swfNoBudget: crypto.randomUUID(),
  swfEmptyFinal: crypto.randomUUID(),
  swfGenMismatch: crypto.randomUUID(),
  swfCodex: crypto.randomUUID(),
  swfBudgetFail: crypto.randomUUID(),
  swfConsume: crypto.randomUUID(),
  // The phase-independent mtime rule (final_answer value), driven through the real route.
  swfMtime: crypto.randomUUID(),
  swfMtimeRewritten: crypto.randomUUID(),
};

// The observer's own accounting is covered by its own suite; this test only needs a payload
// whose types match the fixture, so the representative numbers are set directly.
function richObserver(agent = 'claude') {
  const observer = new WorkerStreamObserver({ agent });
  observer._count = 42;
  observer._lastActivityAt = 1761350400000;
  observer._contextTokens = 120000;
  observer._peakContextTokens = 140000;
  observer._compactions = [];
  observer._toolCounts = { Read: 23, Grep: 18, Bash: 8, Write: 1 };
  observer._writerActions = 1;
  observer._readToolCalls = 41;
  observer._providerThreadId = 'thread-shaped';
  return observer;
}

function launchRecipe(overrides = {}) {
  return JSON.stringify({
    generation: 1,
    agent: 'claude',
    harness: 'claude-code',
    workerProfile: 'review',
    route: 'route-proxied',
    requestPolicy: { maxRequestsTotal: 324, maxOutputTokensTotal: 100000 },
    ownedPaths: ['/tmp/ctm-fixture/**'],
    originalBriefSha256: '1'.repeat(64),
    renderedBriefSha256: '2'.repeat(64),
    renderedBriefPath: '/tmp/ctm-fixture/worker-reports/brief.md',
    leadPosture: { source: 'ctm_launch', sandbox: 'none', network: 'on', cwd: '/tmp/ctm-fixture' },
    ...overrides,
  });
}

function runtimeState(overrides = {}) {
  return JSON.stringify({
    generation: 1,
    turns: 42,
    exitCode: null,
    lastActivityAt: 1761350400000,
    requestBudget: {
      requestCount: 29,
      knownOutputTokens: 48000,
      spend: { usd: 0.054, pricedRequests: 29, unpricedRequests: 0 },
      pricingBasis: 'model_registry',
    },
    costUsd: 0.42,
    providerThreadId: 'thread-shaped',
    ...overrides,
  });
}

function reportsDir() { return path.join(STATE.dir, 'worker-reports'); }

function writeReportFile(id, text) {
  fs.mkdirSync(reportsDir(), { recursive: true });
  fs.writeFileSync(path.join(reportsDir(), `${id}.md`), text);
}

function writeLastMessageFile(id, text) {
  fs.mkdirSync(reportsDir(), { recursive: true });
  fs.writeFileSync(path.join(reportsDir(), `${id}.last.md`), text);
}

// A report path that EXISTS but cannot be read: the probe's existence check passes (so report_present
// is true and report_source is 'report' -- the source selection runs for a live report too), the
// read throws EISDIR.
function makeReportPathADirectory(id) {
  fs.mkdirSync(path.join(reportsDir(), `${id}.md`), { recursive: true });
}

function workerRow({ id, agent = 'claude', terminalStatus = 'report_ready', terminalAt = '2026-10-24T00:00:00.000Z', launch = {}, runtime = {}, generation = 1 }) {
  return {
    ctm_session_id: id,
    parent_ctm_session_id: LEAD_CTM_ID,
    generation,
    agent,
    route_alias: 'route-proxied',
    model: 'model-shaped',
    terminal_status: terminalStatus,
    terminal_at: terminalAt,
    consumed_at: '',
    acknowledged_at: '',
    hide_at: '',
    report_path: path.join(reportsDir(), `${id}.md`),
    launch_json: launchRecipe(launch),
    runtime_json: runtimeState(runtime),
  };
}

function liveSession(id, { exitCode = null, observer = richObserver() } = {}) {
  return { id, _exitCode: exitCode, _workerGeneration: 1, _workerTurnCounter: observer };
}

// The one world the routes and the status reader both read. Rows/sessions are replaced per
// test; the deps closures below stay valid because they read STATE lazily.
function configureWorld() {
  const dbModule = {
    getWorkerSession: (id) => STATE.rows.find((row) => row.ctm_session_id === id) || null,
    getAgentSessionByCtmId: () => ({ agent_role: 'worker' }),
    listWorkerSessionsByParent: (parent) => STATE.rows.filter((row) => row.parent_ctm_session_id === parent),
    // The read path's delivery stamp writes the row's runtime_json (the same column the
    // notice path and the receipt writers use), so the mock has to accept it.
    updateWorkerSession: (id, patch = {}) => {
      const row = STATE.rows.find((item) => item.ctm_session_id === id);
      if (!row) return false;
      Object.assign(row, patch);
      return true;
    },
  };
  STATE.dbModule = dbModule;
  delegateWorker.configure({
    getDataDir: () => STATE.dir,
    getSession: (id) => STATE.sessions[id] || null,
    dbModule,
  });
  sessionsApi.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    fs,
    getSession: (id) => STATE.sessions[id] || null,
    dbModule,
    delegateWorker: {
      ...delegateWorker,
      // The wait routes only need a caller scope; the worker's own parent comes from its row.
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_CTM_ID, parent_resolution: 'live' }),
      // The retention stamps write the same two columns the real ones do, WITHOUT arming their
      // real timers (retireWorkerLater): the payload reader and the predicate both read those
      // columns back, so a no-op stub would make the claim unprovable. markConsumed is idempotent
      // exactly like the real one (lib/session-create/delegate-worker/parts/02-retire-worker.js:149).
      markAcknowledged: (id) => {
        STATE.consumedCalls.push(`ack:${id}`);
        const row = STATE.rows.find((item) => item.ctm_session_id === id);
        if (row && !row.acknowledged_at) row.acknowledged_at = '2026-10-24T00:04:00.000Z';
      },
      // genuinely idempotent, like the real one: it returns at once for a row already consumed, so a
      // worker is recorded as consumed EXACTLY ONCE however many read sites reach for it. (The real
      // markConsumed has TWO production callers on one report_ready read -- the file-read site in
      // this part and _reportPreviouslyDelivered's own stamp -- so a call-count stub would
      // report two deliveries for one read.)
      markConsumed: (id) => {
        const row = STATE.rows.find((item) => item.ctm_session_id === id);
        if (!row || row.consumed_at) return;
        STATE.consumedCalls.push(`consumed:${id}`);
        row.consumed_at = '2026-10-24T00:04:00.000Z';
      },
      markAgentConsumed: () => {},
    },
    // Error paths: the stamp failure's diagnostic lands here instead of in the
    // process's real diagnostic store.
    recordSessionDiagnostic: (sessionId, type, data) => { STATE.diagnostics.push({ sessionId, type, data }); },
    oauthProxySupervisor: {},
  });
}

async function drive(pathname, method = 'GET') {
  const req = { method, headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } };
  const res = {
    statusCode: null,
    body: null,
    writableEnded: false,
    on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  await dispatchApi(req, res, new URL(`http://127.0.0.1${pathname}`));
  return res;
}

async function readOk(pathname) {
  const res = await drive(pathname);
  assert.equal(res.statusCode, 200, `${pathname} answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res.body;
}

function _typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

// The reusable shape check. Every key the variant declares must be PRESENT on `live`
// with a compatible type -- a fixture `null` asserts presence only (the real value is
// status-dependent), an array accepts only an array, a plain object only a plain object, and
// everything else is compared by `typeof`. A key named in `omit` must be ABSENT, which is how
// the ?include_report=1-only keys are pinned to the route that adds them. A nested `worker`
// object is checked recursively, one level (the whole-set wait's nested payload).
function shapeProblems(variant, live, { omit = [], prefix = '' } = {}) {
  if (!live || typeof live !== 'object' || Array.isArray(live)) {
    return [`${prefix || 'payload'} is not an object (${_typeOf(live)})`];
  }
  const problems = [];
  for (const [key, expected] of Object.entries(variant)) {
    const where = prefix ? `${prefix}.${key}` : key;
    if (omit.includes(key)) {
      if (Object.prototype.hasOwnProperty.call(live, key)) {
        problems.push(`key "${where}" must be ABSENT on this route, saw ${_typeOf(live[key])}`);
      }
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(live, key)) { problems.push(`key "${where}" is missing`); continue; }
    if (expected === null) continue;
    const actual = live[key];
    const expectedType = _typeOf(expected);
    const actualType = _typeOf(actual);
    if (key === 'worker' && expectedType === 'object' && actualType === 'object') {
      problems.push(...shapeProblems(expected, actual, { prefix: where }));
      continue;
    }
    if (expectedType !== actualType) problems.push(`key "${where}" is ${actualType}, expected ${expectedType}`);
  }
  return problems;
}

function assertShape(variant, live, { name = 'payload', omit = [] } = {}) {
  assert.deepEqual(shapeProblems(variant, live, { omit }), [], `${name} does not match the shared fixture`);
}

function variant(name) {
  const found = FIXTURE.variants[name];
  assert.ok(found && typeof found === 'object', `fixture variant "${name}" exists`);
  return found;
}

test.before(() => {
  STATE.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp0-worker-payload-'));
  STATE.savedToken = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  configureWorld();
  // The router is a module-level singleton: register() runs exactly once per process.
  sessionsApi.register();
});

test.after(() => {
  if (STATE.savedToken === undefined) delete process.env.CTM_TOKEN;
  else process.env.CTM_TOKEN = STATE.savedToken;
  fs.rmSync(STATE.dir, { recursive: true, force: true });
});

// The shared worker-watch `.delivered` marker is a FILE under the
// runner's own data dir (`<dataDir>/worker-watch/<lead>/<worker>.delivered`), so it outlives one test
// in a file that reuses worker ids -- and a marker left by another case would suppress a delivery
// this case's assertions describe as the first one. Dropped between cases; the per-test delivery stamps are
// row columns, and `resetWorld` already replaces those.
test.beforeEach(() => {
  fs.rmSync(path.join(getDataDir(), 'worker-watch'), { recursive: true, force: true });
});

function resetWorld({ rows = [], sessions = {} } = {}) {
  STATE.rows = rows;
  STATE.sessions = { [LEAD_CTM_ID]: { id: LEAD_CTM_ID, type: 'claude' }, ...sessions };
  STATE.consumedCalls = [];
  STATE.diagnostics = [];
}

test('the citation count rides the status-by-id, wait-by-id and whole-set payloads of one worker', async () => {
  const id = IDS.shape;
  writeReportFile(id, REPORT_3);
  resetWorld({
    rows: [workerRow({ id })],
    // The worker has exited: a report written while its process is alive is provisional and
    // never ends a wait, so a terminal wake needs a real exit.
    sessions: { [id]: liveSession(id, { exitCode: 0 }) },
  });

  // 1. plain status read, no ?include_report=1
  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.report_source, 'report');
  assert.equal(status.report_citation_rows, 3, 'three distinct file:line citations');
  assert.equal(status.report_chars, REPORT_3.length);
  assert.equal('report_text' in status, false, 'no include_report means no text');
  assertShape(variant('status_by_id'), status, { name: 'status-by-id', omit: INCLUDE_ONLY });

  // 2. the same worker read through the single-id wait
  const wait = await readOk(`/api/sessions/${id}/worker-status?wait_ms=1000&lead_agent_session_id=${LEAD_RAW}&watch=off`);
  assert.equal(wait.woke_on, 'terminal');
  assert.equal(wait.report_citation_rows, 3, 'a wait wake carries the same count as the status body');
  assertShape(variant('wait_by_id'), wait, { name: 'wait-by-id', omit: INCLUDE_ONLY });

  // 3. the whole-set wait's nested worker -- which never carries report_text at all. The
  // fact step 2 just handed this lead is DELIVERED, so the wait that answers below is
  // about a SECOND worker of the same lead; the delivered one is left alone (it is not mail again,
  // whichever route delivered it first).
  const other = IDS.citationSet;
  writeReportFile(other, REPORT_3);
  STATE.rows.push(workerRow({ id: other }));
  STATE.sessions[other] = liveSession(other, { exitCode: 0 });
  const set = await readOk(`/api/sessions/workers/wait?lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off`);
  assert.equal(set.worker.ctm_session_id, other, 'the wait names an undelivered worker of the same lead');
  assert.equal(set.worker.report_citation_rows, 3, 'the nested worker answers with the count too');
  assert.equal(set.worker.report_chars, REPORT_3.length);
  assertShape(variant('wait_no_id'), set, { name: 'wait-no-id' });

  // 4. ?include_report=1 adds exactly the three text keys back and changes no count
  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_citation_rows, 3);
  assert.equal(include.report_text, REPORT_3);
  assert.equal(include.report_text_truncated, false);
  // No provider result text was ever captured for this worker: the include path adds the key
  // back, it does not invent a value.
  assert.equal(include.final_result, null);
  assertShape(variant('status_by_id'), include, { name: 'status-by-id (include_report)' });
});

test('a Codex worker with no report file counts its last-message fallback', async () => {
  const id = IDS.codex;
  writeLastMessageFile(id, LAST_MESSAGE_2);
  resetWorld({
    rows: [workerRow({
      id,
      agent: 'codex',
      terminalStatus: 'exited',
      terminalAt: '2026-10-24T00:01:00.000Z',
      launch: { agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation', route: 'route-codex', requestPolicy: undefined },
      runtime: { turns: 17, exitCode: 0, requestBudget: null, costUsd: null, providerThreadId: 'thread-codex' },
    })],
  });

  // The nested worker of the whole-set wait is the shape the fixture's codex_exited variant
  // describes (it is the only shape that carries ctm_session_id). It is read FIRST on purpose: a
  // status read of an exited worker is itself the acknowledgement (markAcknowledged stamps
  // acknowledged_at), so a wait issued after it is by design no longer answered at once -- that is
  // the retention fact, not the payload shape under test here.
  const set = await readOk(`/api/sessions/workers/wait?lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off`);
  assert.equal(set.woke_on, 'terminal');
  assert.equal(set.worker.ctm_session_id, id);
  assert.equal(set.worker.report_citation_rows, 2);
  assertShape(variant('codex_exited'), set.worker, { name: 'codex-exited' });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'exited');
  assert.equal(status.report_present, false);
  assert.equal(status.report_source, 'last_message');
  assert.equal(status.report_citation_rows, 2, 'both citations of the last-message file are counted');
  assert.equal(status.report_chars, LAST_MESSAGE_2.length);
  assert.equal(status.harness, 'codex-cli');
  assert.equal('report_read_error' in status, false, 'a readable file reports no read error');
});

test('a worker that has not terminalized yet reports null/null, never a fake zero', async () => {
  const id = IDS.working;
  resetWorld({
    rows: [workerRow({ id, terminalStatus: '', terminalAt: '', launch: { workerProfile: 'implementation' } })],
    sessions: { [id]: liveSession(id) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'working');
  assert.equal(status.report_citation_rows, null);
  assert.equal(status.report_chars, null);
  assert.equal('report_read_error' in status, false);

  // The non-terminal whole-set wait asks for the 1000 ms floor and times out with no woken
  // worker, which is the wait_no_id_timeout variant -- minus the four keys slimmed away from a
  // NON-terminal answer (the nested `worker` payload and the wait's own bookkeeping).
  const set = await readOk(`/api/sessions/workers/wait?lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off`);
  assert.equal(set.woke_on, 'timeout');
  assert.equal('worker' in set, false, 'a non-terminal wake carries no nested worker payload');
  assertShape(variant('wait_no_id_timeout'), set, { name: 'wait-no-id-timeout', omit: SLIM_NON_TERMINAL });
});

test('a report path that cannot be read degrades to 0/0 with report_read_error and never throws', async () => {
  const id = IDS.eisdir;
  makeReportPathADirectory(id);
  resetWorld({
    rows: [workerRow({ id })],
    sessions: { [id]: liveSession(id) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  // The process is alive, so the word is non-terminal; the report fields below are unchanged.
  assert.equal(status.status, 'working', 'the existence probe still sees a present path');
  assert.equal(status.report_present, true);
  assert.equal(status.report_source, 'report');
  assert.equal(status.report_citation_rows, 0);
  assert.equal(status.report_chars, 0);
  assert.equal(status.report_read_error, 'EISDIR');

  // The ?include_report=1 reader has the same posture: 200, empty text, no throw.
  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_citation_rows, 0);
  assert.equal(include.report_text, '');
  assert.equal(include.report_read_error, 'EISDIR');
});

test('the shape check fails when a variant key is renamed in memory', async () => {
  const id = IDS.rename;
  writeReportFile(id, REPORT_3);
  resetWorld({ rows: [workerRow({ id })], sessions: { [id]: liveSession(id) } });
  const status = await readOk(`/api/sessions/${id}/worker-status`);

  const renamed = JSON.parse(JSON.stringify(variant('status_by_id')));
  renamed.report_origin = renamed.report_source;
  delete renamed.report_source;

  // Control: the untouched variant passes on this very payload...
  assertShape(variant('status_by_id'), status, { name: 'control', omit: INCLUDE_ONLY });
  // ...so the failure below is the rename, not an unrelated mismatch.
  assert.throws(
    () => assertShape(renamed, status, { name: 'renamed', omit: INCLUDE_ONLY }),
    /key "report_origin" is missing/,
  );
  assert.throws(
    () => assertShape(renamed, status, { name: 'renamed', omit: INCLUDE_ONLY }),
    /does not match the shared fixture/,
  );
});

test('report_source final_result counts the provider result text, and the route wait shape holds', async () => {
  const id = IDS.final;
  resetWorld({
    rows: [workerRow({
      id,
      terminalStatus: 'exited',
      terminalAt: '2026-10-24T00:02:00.000Z',
      launch: { workerProfile: 'implementation' },
      runtime: { turns: 4, exitCode: 0, finalText: FINAL_RESULT_2, providerThreadId: 'thread-final' },
    })],
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'exited');
  assert.equal(status.report_source, 'final_result');
  assert.equal(status.report_citation_rows, 2);
  assert.equal(status.report_chars, FINAL_RESULT_2.length);

  // The route-scoped wait answers admission, not a worker payload. A real quota hold is
  // registered first so the answer carries the route's own admission row (the fixture's
  // object) rather than the null an unheld alias reports.
  assert.equal(
    workerAdmission.restoreQuotaHold('r-1', { class: 'quota', retry_after_ms: 60000 }, { observedAtMs: Date.now() }),
    true,
    'the route alias starts this process unheld, so the restore applies',
  );
  const route = await readOk(`/api/sessions/workers/wait?lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&route=r-1&watch=off`);
  assert.equal(route.route, 'r-1');
  assert.equal(route.worker, undefined);
  assert.equal(route.admission.quota_held, true);
  assertShape(variant('wait_by_route'), route, { name: 'wait-by-route' });
});

// The read is bounded by WORKER_REPORT_TEXT_CAP_BYTES (64 KiB) and strips the trailing U+FFFD a
// mid-character cut leaves behind. A citation that appears only AFTER the cap must therefore not
// be counted, and report_chars must be the CAPPED length, never the file's length.
test('the count comes from the 64 KiB-bounded read, and a mid-character cut is not counted', async () => {
  const id = IDS.capped;
  const early = 'src/early.js:3\n';
  const late = ' late src/late.js:9\n';
  // The euro sign straddles byte 65535, so the capped slice ends one byte inside it.
  const text = `${early}${'x'.repeat(65535 - early.length)}€${late}`;
  assert.ok(Buffer.byteLength(text) > 65536, 'the report is longer than the cap in bytes');
  writeReportFile(id, text);
  resetWorld({ rows: [workerRow({ id })], sessions: { [id]: liveSession(id) } });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.report_citation_rows, 1, 'only the citation inside the cap is counted');
  assert.equal(status.report_chars, 65535, 'the byte cap, minus the stripped U+FFFD');
  assert.ok(status.report_chars < text.length, 'the counted text is shorter than the file');

  // An UNCAPPED read of the very same text finds both citations, so the 1 above is the bound
  // doing its job and not an accident of the citation regex.
  assert.equal(countReportCitations(text), 2);
});

// --- one report delivery per generation ---------

// The stamp the read path writes, as the row carries it. It is NOT one of the retention stamps:
// those are shared with the worker-watch "stopped" notice path (worker-notices.js:190-203
// _stampTold), which hands the lead a notice and never the report, so the notice test below would
// fail if this were consumed_at.
function deliveredGenerationOf(id) {
  const row = STATE.rows.find((item) => item.ctm_session_id === id);
  const runtime = row && row.runtime_json ? JSON.parse(row.runtime_json) : {};
  return runtime.report_delivered_generation === undefined ? null : runtime.report_delivered_generation;
}

test('the first read that returns report_text says so and stamps; the next read of the same generation says delivered', async () => {
  const id = IDS.delivered;
  writeReportFile(id, REPORT_3);
  // The worker's process has EXITED: a report written while it is still alive is provisional and
  // is not its final report, so it is not delivered yet either.
  resetWorld({ rows: [workerRow({ id })], sessions: { [id]: liveSession(id, { exitCode: 0 }) } });

  const first = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(first.report_previously_delivered, false, 'this read IS the delivery');
  assert.equal(first.report_text, REPORT_3);
  assert.equal(deliveredGenerationOf(id), 1, 'the read stamps the generation it delivered');

  const second = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(second.report_previously_delivered, true, 'the same generation is not delivered twice');
  // The text goes over ONCE per generation. The later read answers with the
  // location, the digest and the fact instead -- CTM no longer re-sends the bytes at all.
  assert.equal('report_text' in second, false, 'a repeat delivery carries no text');
  assert.equal(second.report_already_returned, true);
  assert.equal(second.report_path, first.report_path, 'the location is still named');
  assert.equal(second.report_sha256, crypto.createHash('sha256').update(REPORT_3, 'utf8').digest('hex'));

  // A plain (non-include) read returned no text, so it neither delivered nor stamped -- and it
  // still reports the fact truthfully.
  const plain = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(plain.report_previously_delivered, true);
  assert.equal('report_text' in plain, false);

  // A resume is a NEW generation: the report is delivered again.
  STATE.rows[0].generation = 2;
  STATE.sessions[id]._workerGeneration = 2;
  const resumed = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.report_previously_delivered, false, 'generation 2 has not been delivered yet');
  assert.equal(resumed.report_text, REPORT_3, 'a new generation hands its text over again');
  assert.equal(deliveredGenerationOf(id), 2);
});

test('the worker-watch "stopped" notice alone is NOT a delivery -- the report still arrives', async () => {
  const id = IDS.notice;
  writeReportFile(id, REPORT_3);
  resetWorld({ rows: [workerRow({ id })], sessions: { [id]: liveSession(id, { exitCode: 0 }) } });
  const row = STATE.rows[0];

  // The REAL notice path (worker-notices.js enqueueNotice -> drainNotices -> markDelivered ->
  // _stampTold) with only its retention writer stubbed out: the real markConsumed would arm a
  // four-hour retirement timer, which is the reason this file stubs those two everywhere.
  const stamped = [];
  const noticeDelegate = {
    markConsumed: () => { stamped.push('consumed'); row.consumed_at = '2026-10-24T00:03:00.000Z'; },
    markAcknowledged: () => { stamped.push('acknowledged'); row.acknowledged_at = '2026-10-24T00:03:00.000Z'; },
  };
  workerNotices.enqueueNotice({
    receipt_id: 'receipt-notice-1', worker_id: id, generation: 1, kind: 'terminal',
    parent_ctm_session_id: LEAD_CTM_ID, at_ms: Date.now(), evidence: { status: 'report_ready' },
  });
  const drained = workerNotices.drainNotices(LEAD_CTM_ID, {
    now: Date.now(), dbModule: STATE.dbModule, delegateWorker: noticeDelegate, stateDir: STATE.dir,
  });
  assert.equal(drained.notices.length, 1, 'the terminal notice is on the queue');
  assert.equal(drained.notices[0].text.includes(REPORT_3), false, 'the notice carries no report text');
  drained.commit();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stamped, ['consumed'], 'the notice path stamps the RETENTION stamp, as it always did');
  assert.equal(row.consumed_at, '2026-10-24T00:03:00.000Z');

  // The lead's own read is still the first delivery, and it still carries the text.
  const read = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(read.report_previously_delivered, false, 'a notice is not a report delivery');
  assert.equal(read.report_text, REPORT_3);
});

test('(fixture) the shared lead_view fixture IS a live non-terminal status body', async () => {
  const id = IDS.liveShape;
  resetWorld({
    rows: [workerRow({ id, terminalStatus: '', terminalAt: '', launch: { workerProfile: 'implementation' } })],
    sessions: { [id]: liveSession(id) },
  });
  const status = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(status.status, 'working');
  assert.equal(status.report_previously_delivered, false, 'nothing has been delivered yet');
  // Every key the Memda lead-view test budgets against is a key the real body carries -- with the
  // types it carries (a fixture null asserts presence only).
  const fixture = { ...FIXTURE.lead_view.working };
  delete fixture.report_text_truncated; // the route sets it only on the include paths that read text
  assertShape(fixture, status, { name: 'lead_view.working' });
});

// --- a credential
// release is not a generation verdict, and a finished worker is never "provisional" ---------------
//
// worker-boot-retire.js#releaseWorkerCredential journals the proxy's credential release
// (`kind:'worker_exited'`, `requestedBy:'ctm-exit'`) through the SAME store a real budget stop uses,
// and getWorkerStatus ranks a journaled stop FIRST -- so a worker that wrote its report and ended read
// back as `status:"failed" code:"worker_exited"` (160 report_ready workers in 48 h; 292 false
// failures reached leads). A worker whose own evidence is terminal keeps its own status, while a
// stop that really says something about the work still fails it.

// This case drives the ROUTE, not the reader underneath it. The HTTP
// worker-status handler asks `delegateWorker.getWorkerStatusWithProgress`, which re-derived `failed`
// from `runtime_json.requestBudget.terminalCode` a SECOND time (the third reader of the same false
// failure). The reader `memda_worker_status`/the ledgers use was fixed; this applies the shared
// `isCredentialRelease` rule to that overlay too, so the surface a lead actually reads agrees.
test('the route reads a report_ready worker carrying a worker_exited stop as report_ready, not failed', async () => {
  const id = IDS.release;
  writeReportFile(id, REPORT_3);
  const release = { generation: 1, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' };
  resetWorld({
    rows: [workerRow({ id, runtime: { exitCode: 0, requestBudget: { requestCount: 324, stop: release, terminalCode: release.kind } } })],
    sessions: { [id]: liveSession(id, { exitCode: 0 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'report_ready', 'the credential release is not this worker\'s verdict');
  assert.equal(status.failure, null, 'and it is not reported as a failure either');
  assert.equal(status.report_provisional, false, 'a finished worker is never provisional (only a live report_ready is)');
  assert.equal(status.report_citation_rows, 3, 'the report it did write is still counted');

  // The row-level copy of the release alone (`persistStopRecord` writes the kind beside the stop)
  // must not resurrect the failure a reader cannot see the `stop` for.
  resetWorld({ rows: [workerRow({ id, runtime: { exitCode: 0, requestBudget: { terminalCode: 'worker_exited' } } })] });
  const onlyCopied = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(onlyCopied.status, 'report_ready', 'a copied terminalCode alone is not a failure either');
});

test('a REAL journaled budget stop still reads failed, and never "provisional"', async () => {
  const id = IDS.budgetStop;
  writeReportFile(id, REPORT_3);
  const stop = { generation: 1, kind: 'provider_request_budget', limit: 324, used: 324, unit: 'request' };
  resetWorld({
    rows: [workerRow({ id, runtime: { exitCode: null, requestBudget: { requestCount: 324, stop, terminalCode: stop.kind } } })],
    // The process is still ALIVE when the proxy stops it on budget: the status is final, so the
    // label must not read "failed (provisional: its process is still running)" -- the self-
    // contradiction this case pins down.
    sessions: { [id]: liveSession(id, { exitCode: null }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'failed');
  assert.equal(status.failure.code, 'provider_request_budget', 'the real stop is still the verdict');
  assert.equal(status.failure.class, 'budget');
  assert.equal(status.report_provisional, false, 'a final status is never provisional');

  // The control: a LIVE worker with a report is provisional and NOT terminal -- only the word
  // moved, the flag was not dropped.
  const live = IDS.provisional;
  writeReportFile(live, REPORT_3);
  resetWorld({
    rows: [workerRow({ id: live, terminalStatus: '', terminalAt: '' })],
    sessions: { [live]: liveSession(live, { exitCode: null }) },
  });
  const interim = await readOk(`/api/sessions/${live}/worker-status`);
  assert.equal(interim.status, 'working');
  assert.equal(interim.report_provisional, true, 'a report written while the process is alive is interim');
});

// --- Reap once --------
//
// The whole-set wait (no worker id) answers at once only with a worker whose CURRENT terminal
// generation has NOT been handed to this lead. It used to select on consumed_at, which the
// worker-watch notice path also stamps, so a report delivered on the PARKED path (delivery stamp only) and a
// worker already told by a notice (consumed_at only) both answered a wait the lead had no mail for.

// The whole-set wait's own request, deliberately NOT awaited: these cases observe the wait while it
// is parked (nothing answered) and then turn the live worker terminal through the real producer.
function startDrive(pathname) {
  const req = { method: 'GET', headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } };
  const res = {
    statusCode: null,
    body: null,
    writableEnded: false,
    on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { res, done: dispatchApi(req, res, new URL(`http://127.0.0.1${pathname}`)) };
}

// The waiter is registered synchronously, before the handler's first status read, so the registry
// holding it is proof the request parked rather than a timing guess (tools/wait-for.js owns the
// deadline -- the hang guard -- so this is a predicate poll, never a sleep).
function waitForParkedWait() {
  return waitFor(() => workerObservability.waiterCount() >= 1, { label: 'the whole-set wait parked' });
}

// The production terminal receipt producer over this file's world: the same publishWorkerEvent
// (lib/session-create/worker-observability.js) a real worker row going terminal calls, which is
// where the parked wait's wake comes from.
function publishTerminal(workerId) {
  return workerObservability.createWorkerObservability({
    getDeps: () => ({ dbModule: STATE.dbModule, getSession: (id) => STATE.sessions[id] || null }),
    readWorkerRuntime: (row) => (row && row.runtime_json ? JSON.parse(row.runtime_json) : null),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent(workerId, 'terminal', { at_ms: Date.now() });
}

// A delivered (delivery generation stamped), terminal row; the report file makes it deliverable again.
function deliveredTerminalRow(id) {
  return workerRow({ id, runtime: { report_delivered_generation: 1 } });
}

const WHOLE_SET = `/api/sessions/workers/wait?lead_agent_session_id=${LEAD_RAW}&wait_ms=1000&watch=off`;

test('a whole-set wait parks past a delivered terminal worker and returns the live one when it turns terminal', async () => {
  const a = IDS.reapDelivered;
  const b = IDS.reapLive;
  writeReportFile(a, REPORT_3);
  writeReportFile(b, REPORT_3);
  resetWorld({
    rows: [deliveredTerminalRow(a), workerRow({ id: b, terminalStatus: '', terminalAt: '' })],
    sessions: { [a]: liveSession(a, { exitCode: 0 }), [b]: liveSession(b) },
  });
  const { res, done } = startDrive(WHOLE_SET);
  try {
    await waitForParkedWait();
    assert.equal(res.statusCode, null, 'delivered mail does not answer the wait: A is never returned');
    // B goes terminal exactly as a real exit does: the row is stamped, then the receipt is published.
    Object.assign(STATE.rows.find((row) => row.ctm_session_id === b), { terminal_status: 'report_ready', terminal_at: '2026-10-24T00:05:00.000Z' });
    STATE.sessions[b]._exitCode = 0;
    publishTerminal(b);
    await done;
  } finally { workerNotices._resetForTest(); }

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.woke_on, 'terminal');
  assert.equal(res.body.worker.ctm_session_id, b, 'the wait returns the LIVE worker, never the delivered one');
  assert.equal(workerObservability.isFinalWorkerStatus(res.body.worker), true, 'the woken payload is the terminal one');
  assert.equal(deliveredGenerationOf(a), 1, "A's delivery stamp is untouched by this wait");
  assert.deepEqual(STATE.consumedCalls.filter((call) => call === `consumed:${a}`), [], 'A is not handed over again');
});

test('a report delivered on the parked path stamps the delivery generation and consumed_at, and the next whole-set wait does not answer with it', async () => {
  const a = IDS.reapDelivered;
  const b = IDS.reapLive;
  writeReportFile(a, REPORT_3);
  writeReportFile(b, REPORT_3);
  resetWorld({
    rows: [deliveredTerminalRow(a), workerRow({ id: b, terminalStatus: '', terminalAt: '' })],
    sessions: { [a]: liveSession(a, { exitCode: 0 }), [b]: liveSession(b) },
  });
  const { res, done } = startDrive(`${WHOLE_SET}&include_report=1`);
  try {
    await waitForParkedWait();
    Object.assign(STATE.rows.find((row) => row.ctm_session_id === b), { terminal_status: 'report_ready', terminal_at: '2026-10-24T00:05:00.000Z' });
    STATE.sessions[b]._exitCode = 0;
    publishTerminal(b);
    await done;
  } finally { workerNotices._resetForTest(); }

  assert.equal(res.body.worker.ctm_session_id, b);
  assert.equal(res.body.worker.report_text, REPORT_3, 'the parked path really handed the report over');
  assert.equal(deliveredGenerationOf(b), 1, 'the parked path stamps the delivery generation for the worker it delivered');
  assert.equal(STATE.rows.find((row) => row.ctm_session_id === b).consumed_at, '2026-10-24T00:04:00.000Z',
    'and the retention stamp is kept in step with it');

  // Both workers are terminal and both generations are delivered: the next whole-set wait has no mail.
  const second = await readOk(WHOLE_SET);
  assert.equal(second.woke_on, 'timeout', 'the second whole-set wait does not answer with the delivered worker');
  assert.equal('worker' in second, false, 'a non-terminal wake carries no nested worker payload');
});

test('a resumed worker (generation 2) is delivered once more, then never again', async () => {
  const id = IDS.reapResumed;
  writeReportFile(id, REPORT_3);
  resetWorld({ rows: [deliveredTerminalRow(id)], sessions: { [id]: liveSession(id, { exitCode: 0 }) } });
  // Generation 1 was delivered; the resume is a NEW generation.
  STATE.rows[0].generation = 2;
  STATE.sessions[id]._workerGeneration = 2;

  const first = await readOk(`${WHOLE_SET}&include_report=1`);
  assert.equal(first.woke_on, 'terminal');
  assert.equal(first.worker.ctm_session_id, id);
  assert.equal(first.worker.generation, 2);
  assert.equal(deliveredGenerationOf(id), 2, 'generation 2 is delivered once more');

  const second = await readOk(`${WHOLE_SET}&include_report=1`);
  assert.equal(second.woke_on, 'timeout', 'the same generation is never delivered twice');
  assert.equal('worker' in second, false, 'a non-terminal wake carries no nested worker payload');
});

test('with CTM_WORKER_WAIT_REAP_ONCE=0 the legacy predicate is used again', async () => {
  const id = IDS.reapFlagOff;
  writeReportFile(id, REPORT_3);
  const world = () => resetWorld({ rows: [deliveredTerminalRow(id)], sessions: { [id]: liveSession(id, { exitCode: 0 }) } });
  const saved = process.env.CTM_WORKER_WAIT_REAP_ONCE;
  try {
    process.env.CTM_WORKER_WAIT_REAP_ONCE = '0';
    world();
    const off = await readOk(WHOLE_SET);
    assert.equal(off.woke_on, 'terminal', 'the flag OFF ignores the delivery stamp: consumed_at is the only fact again');
    assert.equal(off.worker.ctm_session_id, id);

    process.env.CTM_WORKER_WAIT_REAP_ONCE = '';
    world();
    const empty = await readOk(WHOLE_SET);
    assert.equal(empty.woke_on, 'timeout', 'unset/empty reads ON: the delivered generation is not reaped');
  } finally {
    if (saved === undefined) delete process.env.CTM_WORKER_WAIT_REAP_ONCE;
    else process.env.CTM_WORKER_WAIT_REAP_ONCE = saved;
    world();
  }
});

test('a failed delivery stamp is reported (warn + session diagnostic), never swallowed', async () => {
  const id = IDS.reapStampFail;
  writeReportFile(id, REPORT_3);
  resetWorld({ rows: [workerRow({ id })], sessions: { [id]: liveSession(id, { exitCode: 0 }) } });
  const warns = [];
  const realWarn = console.warn;
  const realUpdate = STATE.dbModule.updateWorkerSession;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  STATE.dbModule.updateWorkerSession = () => {
    const error = new Error('disk I/O error');
    error.code = 'SQLITE_IOERR';
    throw error;
  };
  let read;
  try {
    read = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  } finally {
    STATE.dbModule.updateWorkerSession = realUpdate;
    console.warn = realWarn;
  }
  assert.equal(read.report_previously_delivered, false, 'the read still hands the report over (at-least-once, never a lost report)');
  assert.equal(read.report_text, REPORT_3);
  assert.ok(warns.some((line) => line.includes('[worker-wait] delivered-stamp failed') && line.includes('SQLITE_IOERR')),
    `a failed stamp is warned about: ${JSON.stringify(warns)}`);
  assert.ok(STATE.diagnostics.some((entry) => entry.type === 'worker-report-delivered-stamp-failed' && entry.sessionId === id),
    `and recorded as a session diagnostic: ${JSON.stringify(STATE.diagnostics)}`);
});

// ── finalization: the final answer supersedes a stale report file ──
//
// A delegated worker whose request allowance ran out is sent ONE finalization request with tools
// off (lib/model-proxy/worker-finalization.js) and CTM records `runtime_json.requestBudget =
// { generation, phase: 'finalizing', … }`. Its answer is stored as `runtime_json.finalText`
// (Claude) or `<id>.last.md` (Codex) — but the status reader picked the report FILE whenever it
// existed, and a file written before finalization can never have been updated after it. The lead
// was served "Run in progress" while the worker's final answer said the run had exited with
// failures (the incident worker, generation 3).
//
// When the CURRENT generation finalized and a final answer exists, that answer IS the report:
//   report_source 'last_message' (Codex last-message present) or 'final_result' (finalText), with
//   report_superseded 'finalization'. status stays 'report_ready', so ack/consume/dedup are
//   unchanged. The reader and the terminal sentinel share ONE pure predicate
//   (worker-ledger.js#reportSupersededBy), so they cannot drift.
//
// The reader cannot be reached from the unit file (tests/worker-report-delivered-once.test.js
// stubs `delegateWorker.getWorkerStatus`), and these cases need BOTH the reader AND the API — so they
// live here, over this file's real reader + real router + dbModule mock (the "server fixture").

const FINAL_TEXT = 'suite EXIT=1, 8 not ok';
const PROGRESS_TEXT = 'Run in progress — the outcome line is appended below as soon as the bounded run exits';

// The finalizing fact as the proxy persists it (request-budget.js:1001-1009). `phase:'finalizing'`
// plus the generation equal to the row's is the one condition.
function finalizingBudget(generation, over = {}) {
  return { generation, phase: 'finalizing', finalizationRequestId: 'fin-req-' + generation, ...over };
}

test('(incident replay): a finalized worker\'s final answer supersedes its older report file', async () => {
  const id = IDS.swfIncident;
  writeReportFile(id, PROGRESS_TEXT);
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      runtime: { generation: 3, exitCode: 1, finalText: FINAL_TEXT, requestBudget: finalizingBudget(3) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  // The reader: status is unchanged ('report_ready' — dedup/ack key off it), but the SOURCE is the
  // final answer, and the superseded fact is named.
  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'report_ready', 'the status itself is unchanged (no new status)');
  assert.equal(status.report_source, 'final_result', 'the final answer is the report, not the file');
  assert.equal(status.report_superseded, 'finalization', 'the file is labelled superseded by the finalization');
  assert.equal(status.report_present, true, 'the interim file stays present and readable');
  assert.equal(status.report_path, path.join(reportsDir(), `${id}.md`), '...and its location is still named');
  assert.equal(status.report_chars, FINAL_TEXT.length, 'the count follows the text report_source names');
  assert.equal(status.report_citation_rows, 0, 'the final text has no file:line citation');

  // The API: an include_report=1 read serves the FINAL text, never the stale file.
  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, FINAL_TEXT, 'the lead reads the final answer, not "Run in progress"');
  assert.notEqual(include.report_text, PROGRESS_TEXT);
  assert.equal(include.report_superseded, 'finalization');
});

test('without a finalization the report file is served exactly as before', async () => {
  const id = IDS.swfNoBudget;
  writeReportFile(id, PROGRESS_TEXT);
  resetWorld({
    rows: [workerRow({ id, runtime: { finalText: FINAL_TEXT } })],
    sessions: { [id]: liveSession(id, { exitCode: 0 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'report_ready');
  assert.equal(status.report_source, 'report', 'no finalization fact -> today\'s answer');
  assert.equal(status.report_superseded, null, 'and nothing is superseded');
  assert.equal(status.report_chars, PROGRESS_TEXT.length, 'the FILE text is counted');

  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, PROGRESS_TEXT, 'the file text is served');
});

test('finalized but with no final answer at all serves the file', async () => {
  const id = IDS.swfEmptyFinal;
  writeReportFile(id, PROGRESS_TEXT);
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      // phase 'finalizing' at the right generation, but the final answer is empty and no
      // <id>.last.md exists: nothing supersedes the file ("and a final answer exists").
      runtime: { generation: 3, exitCode: 1, finalText: '', requestBudget: finalizingBudget(3) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.report_source, 'report', 'no final answer -> the file is the only text');
  assert.equal(status.report_superseded, null);
  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, PROGRESS_TEXT);
});

test('a finalization of an OLDER generation never overrides a later generation\'s file', async () => {
  const id = IDS.swfGenMismatch;
  writeReportFile(id, PROGRESS_TEXT);
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      // Generation fence: the budget snapshot is generation 2, the row is generation 3.
      runtime: { generation: 3, exitCode: 1, finalText: FINAL_TEXT, requestBudget: finalizingBudget(2) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.report_source, 'report', 'a stale generation\'s finalization does not apply');
  assert.equal(status.report_superseded, null);
});

test('a Codex worker (last-message file present) finalized serves the last message', async () => {
  const id = IDS.swfCodex;
  writeReportFile(id, PROGRESS_TEXT);
  writeLastMessageFile(id, FINAL_TEXT);
  resetWorld({
    rows: [workerRow({
      id, agent: 'codex', generation: 2,
      launch: { agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation', route: 'route-codex', requestPolicy: undefined },
      runtime: { generation: 2, exitCode: 1, requestBudget: finalizingBudget(2) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'report_ready');
  assert.equal(status.report_source, 'last_message', 'the Codex final answer is the last-message file');
  assert.equal(status.report_superseded, 'finalization');

  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, FINAL_TEXT, 'the last-message text is served');
});

test('a budget failure for the generation still reads failed (precedence unchanged)', async () => {
  const id = IDS.swfBudgetFail;
  writeReportFile(id, PROGRESS_TEXT);
  const stop = { generation: 3, kind: 'provider_request_budget', limit: 324, used: 324, unit: 'request' };
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      runtime: { generation: 3, exitCode: null, finalText: FINAL_TEXT, requestBudget: finalizingBudget(3, { stop, terminalCode: stop.kind }) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: null }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'failed', 'the budget failure is the verdict, not report_ready');
  assert.equal(status.failure.code, 'provider_request_budget');
  assert.equal(status.report_superseded, null, 'a failed worker supersedes nothing');
});

test('an include_report=1 read of a superseded report_ready worker stamps consumed exactly once', async () => {
  const id = IDS.swfConsume;
  writeReportFile(id, PROGRESS_TEXT);
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      runtime: { generation: 3, exitCode: 1, finalText: FINAL_TEXT, requestBudget: finalizingBudget(3) },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, FINAL_TEXT);
  const consumed = STATE.consumedCalls.filter((call) => call === `consumed:${id}`);
  assert.equal(consumed.length, 1, `the superseded final answer is the report -- one consume stamp, got ${JSON.stringify(STATE.consumedCalls)}`);
});

// The provider-neutral `final_answer` rule + the lead correction: the phase-independent mtime rule --
// the row's runtime_json requestBudget is a LAGGING copy of the proxy's live snapshot, so at the exit
// instant it can still read phase 'working' for a generation that finalized (the incident).
// The predicate therefore ALSO supersedes when the report file was last written BEFORE the generation's
// last provider request started.
//
// ADVISORY ONLY (the correction): this rule fires for the ORDINARY flow too -- the worker writes its
// report in one request, then a later request just replies "done, see the report". There the file is
// STILL the report, so the reader keeps report_source 'report' and serves the file; report_superseded
// 'final_answer' only ADVISES that the final answer is newer, and the newer answer rides beside the
// file as `final_result` (so the Memda lead view — which carries final_result for 'final_answer' —
// lets the lead read both). Only 'finalization' swaps the source. This drives the whole path through
// the real reader + router.
const DONE_REPLY = 'Done — the report at the path I wrote covers everything.';
test('the ordinary flow (report, then a "done" reply) advises final_answer and still serves the file', async () => {
  const id = IDS.swfMtime;
  writeReportFile(id, PROGRESS_TEXT);
  // The report mtime is ~now; the last provider request starts a minute LATER (the worker's final turn
  // did not touch the file). phase stays 'working' -- the lagging snapshot -- so only the mtime rule
  // can catch this. `lastRequestStartedAt` is the explicit start the proxy persists.
  const lastRequestStartedAt = Date.now() + 60_000;
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      runtime: {
        generation: 3, exitCode: 1, finalText: DONE_REPLY,
        requestBudget: { phase: 'working', generation: 3, lastRequestStartedAt },
      },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.status, 'report_ready', 'the status itself is unchanged');
  assert.equal(status.report_source, 'report', 'the file is STILL the report -- final_answer is advisory');
  assert.equal(status.report_superseded, 'final_answer', '...but the final answer is newer (advisory fact)');
  assert.equal(status.report_present, true, 'the file stays present and readable');
  assert.equal(status.report_chars, PROGRESS_TEXT.length, 'the count follows the FILE, not the "done" reply');
  assert.equal('final_result' in status, false, 'the non-include body stays the three-key strip (Memda asks with include_report=1)');

  // Memda's memda_worker_status always fetches with include_report=1
  // (packages/agent/memory/ctm-context-client/parts/02-program-lane.js:232), so this is the body the lead
  // view projects non-verbosely -- and the newer answer must be readable in it.
  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, PROGRESS_TEXT, 'the lead reads the real report file, not the "done" reply');
  assert.notEqual(include.report_text, DONE_REPLY);
  // The newer answer rides BESIDE the file, in the payload the lead view projects (Memda adds it as
  // `final_result` for this advisory value), so the lead can still read both.
  assert.equal(include.final_result, DONE_REPLY, 'the newer final answer is carried beside the file');
});

test('a report rewritten in the final turn is NOT superseded (mtime at/after the request start)', async () => {
  const id = IDS.swfMtimeRewritten;
  writeReportFile(id, PROGRESS_TEXT);
  // The last provider request started a minute BEFORE the report was written: the worker's final turn
  // touched the file, so the file IS current and must be served as today.
  const lastRequestStartedAt = Date.now() - 60_000;
  resetWorld({
    rows: [workerRow({
      id, generation: 3,
      runtime: {
        generation: 3, exitCode: 1, finalText: FINAL_TEXT,
        requestBudget: { phase: 'working', generation: 3, lastRequestStartedAt },
      },
    })],
    sessions: { [id]: liveSession(id, { exitCode: 1 }) },
  });

  const status = await readOk(`/api/sessions/${id}/worker-status`);
  assert.equal(status.report_source, 'report', 'a file touched in the final turn is the report');
  assert.equal(status.report_superseded, null, 'nothing is superseded');
  assert.equal(status.report_text, undefined, 'no include_report means no text');

  const include = await readOk(`/api/sessions/${id}/worker-status?include_report=1`);
  assert.equal(include.report_text, PROGRESS_TEXT, 'the current file text is served');
});
