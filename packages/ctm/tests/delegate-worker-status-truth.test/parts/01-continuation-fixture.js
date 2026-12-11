'use strict';
// @test-inputs: ../../fixtures/worker-request-budgets/c0de0000.1.jsonl
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const RETRY_LIMIT_429_TEXT = 'exceeded retry limit, last status: 429 Too Many Requests';



function continuationFixture(t, { profile = 'legacy', capability = true, createFails = false, pinRevision = '', capabilityBasis = '', leadPosture = undefined, lead = null, resolveAgentModelsOffThread = null, resolveRoute = null, agent = 'claude', ownedPaths = undefined, liveRows = undefined } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-continuation-'));
  // node:test runs t.after hooks in registration order: stop the guard (aborting its in-flight git capture) before the dir goes away.
  t.after(() => { if (session && session._progressGuard) session._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  // The caller-authority check:
  // a resume is refused unless the caller resolves to a LIVE lead. The
  // fixture supplies one -- 'lead-ctm-id', by default a non-worker Claude lead whose fresh
  // posture reads ctm_launch/none (today's argv); pass `lead` (+ resolveAgentModelsOffThread)
  // for a Codex lead with turn-context evidence.
  const leadSession = lead || { id: 'lead-ctm-id', cwd: dir };
  const capabilityRow = capability ? [{
    model_id: 'glm-model', harness: 'claude-code', state: 'conformant', revision: 9,
    expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'anthropic-messages',
    count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null,
    reasoning_field: null, effort_params: null, default_effort: 'high',
  }] : [];
  let row = {
    ctm_session_id: id, generation: 1, agent, route_alias: 'glm-route', model: 'glm-model',
    // The fixture lead IS the row's parent, so a default resume is same-lead
    // and passes the ownership check; the refusal cases below mutate the parent to build them.
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed',
    report_path: path.join(dir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({
      cwd: dir, agent, harness: agent === 'dsh' ? 'dsh-acp' : 'claude-code', workerProfile: profile,
      route: 'glm-route', model: 'glm-model', briefPath: path.join(dir, 'brief.md'),
      originalBriefSha256: 'original-hash', renderedBriefSha256: 'rendered-hash',
      renderedBriefPath: path.join(dir, 'brief.md'),
      // The stored generation-1 scope a resume re-issues or replaces.
      ...(Array.isArray(ownedPaths) ? { ownedPaths } : {}),
      ...(pinRevision ? { capabilityRevision: String(pinRevision) } : {}),
      ...(capabilityBasis ? { capabilityBasis } : {}),
      ...(leadPosture !== undefined ? { leadPosture } : {}),
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  const tokenOptions = [];
  const admissionCalls = [];
  const launchOptions = [];
  const sessionCreates = [];
  const rowWrites = [];
  const dbModule = {
    getWorkerSession: (workerId) => (workerId === id ? row : null),
    getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
    updateWorkerSession: (_id, patch) => { rowWrites.push(patch); row = { ...row, ...patch }; return true; },
    // The scope-overlap gate reads the live ledger. Defined only when a test supplies rows
    // (an array, or a `(dir) => rows` builder for a row whose cwd is the fixture's temp dir), so the
    // default fixture keeps exercising the "no ledger on this deps object" path.
    ...(liveRows ? { listLiveWorkerSessions: () => (typeof liveRows === 'function' ? liveRows(dir) : liveRows) } : {}),
  };
  const continuation = S.createWorkerContinuation({
    getDeps: () => ({
      dbModule, getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? leadSession : null), findProjectConfig: () => ({ data: {} }),
      ...(resolveAgentModelsOffThread ? { resolveAgentModelsOffThread } : {}),
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async (options) => { tokenOptions.push(options); return 'fresh-token'; },
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => {
        if (createFails) return null;
        sessionCreates.push(options);
        session = { id, ...options };
        return session;
      },
    }),
    admission: {
      admit: (route) => { admissionCalls.push(['admit', route]); return { ok: true }; },
    },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      // resolveRoute is overridable so a test can drive the "stored route/model no longer resolves
      // identically" branch. The default is the identity stub every other resume test uses.
      resolveRoute: resolveRoute || (async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid', workerCapabilities: capabilityRow })),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: (options) => { launchOptions.push(options); return { cmd: 'claude', args: [], env: {} }; },
      tokenTtlMs: 60000,
    },
  });
  return { continuation, id, leadId: 'lead-ctm-id', dir, getRow: () => row, getSession: () => session, tokenOptions, admissionCalls, launchOptions, sessionCreates, rowWrites };
}

// ── The task-scoped resume rule ──
// A proxied resume reads the real task ledger (readTaskLedger over the per-generation
// journals in a temp dataDir), mints with the task carry, refuses at the task ceiling, and
// accepts the user's extra_leases. The fixture writes REAL journals with the REAL store.

// Writes one generation journal with the real store: a terminal record carrying the
// generation's requests/outputTokens and its final lease (a lease record only when the
// lease renewed past 1 -- the store rejects a lease record below 2), plus a v2 admit
// whose limits carry the task carry so readTaskLedger sees the ceiling.
async function writeGenerationJournal(dataDir, ctmSessionId, generation, { requests, outputTokens, endLease, leaseCeiling, terminalStatus = 'report_ready', failureClass = '' }) {
  const store = S.createRequestBudgetStore({ identity: { ctmSessionId, generation }, dataDir });
  const limits = { revision: 'exec-profile-v1', maxProviderRequests: 324, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 32000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000, priorRequests: 0, priorOutputTokens: 0, startLease: endLease, leaseCeiling };
  await store.append({ type: 'admit', requestId: `${generation}-1`, generation, reservation: 10, deadlineAt: Date.now() + limits.deadlineMs, limits, at: 1000 + generation });
  if (endLease >= 2) await store.append({ type: 'lease', generation, lease: endLease, at: 1001 + generation });
  return store.append(require('../../../lib/model-proxy/request-budget-store').buildTerminalRecord({
    generation, at: 2000 + generation, unit: 'request', providerRequests: requests, outputTokens,
    status: terminalStatus, failureClass,
  }));
}

// A proxied continuation fixture: the recipe carries a requestPolicy (isProxiedRecipe), a
// dataDir is injected so readTaskLedger reads the temp journals, and updateWorkerSession is
// counted so the ceiling refusal can prove no row write happened.
async function proxiedContinuationFixture(t, { terminalStatus = 'report_ready', failureClass = '', extraRuntime = {}, journals = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-resume-'));
  t.after(() => { if (session && session._progressGuard) session._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  const reportPath = path.join(dir, 'worker-reports', `${id}.md`);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  for (const journal of journals) await writeGenerationJournal(dir, id, journal.generation, journal);
  let row = {
    ctm_session_id: id, generation: journals.length || 1, agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: terminalStatus,
    failure_json: failureClass ? JSON.stringify({ class: failureClass, code: 'provider_request_budget' }) : '',
    report_path: reportPath,
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', route: 'glm-route', model: 'glm-model',
      briefPath: path.join(dir, 'brief.md'), renderedBriefPath: path.join(dir, 'brief.md'),
      requestPolicy: { revision: 'exec-profile-v1', maxProviderRequests: 324, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 32000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000 },
      executionProfile: { values: { maxProviderRequests: 324, maxOutputTokensTotal: 100000, deadlineMs: 1800000 } },
    }),
    runtime_json: JSON.stringify({ generation: journals.length || 1, ...extraRuntime }),
  };
  const tokenOptions = [];
  const updates = [];
  const destroyed = [];
  const launches = [];
  // The caller-authority check: the resume caller must resolve to a LIVE lead -- same fixture lead as
  // continuationFixture above (a non-worker session whose fresh posture reads null).
  const leadSession = { id: 'lead-ctm-id', cwd: dir };
  const dbModule = {
    getWorkerSession: (workerId) => (workerId === id ? row : null),
    getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
    updateWorkerSession: (_id, patch) => { updates.push(patch); row = { ...row, ...patch }; return true; },
  };
  const continuation = S.createWorkerContinuation({
    getDeps: () => ({
      dbModule, getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? leadSession : null), findProjectConfig: () => ({ data: {} }),
      getDataDir: () => dir,
      oauthProxySupervisor: {
        isRunning: () => true,
        mintWorkerToken: async (options) => { tokenOptions.push(options); return 'fresh-token'; },
        revokeWorkerToken: async () => {},
      },
      oauthProxyPort: () => 3999,
      destroySession: async (workerId, reason, opts) => { destroyed.push({ workerId, reason, opts }); session = null; return true; },
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { session = { id, ...options }; return session; },
    }),
    admission: {
      admit: () => ({ ok: true }),
    },
    helpers: {
      resolveParent: (deps, parentInput) => (parentInput === 'lead-ctm-id'
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid' }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => reportPath, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: (options) => { launches.push(options); return { cmd: 'claude', args: [], env: {} }; },
      tokenTtlMs: 60000,
    },
  });
  return { continuation, id, leadId: 'lead-ctm-id', getRow: () => row, tokenOptions, updates, destroyed, launches, dir, reportPath, getSession: () => session };
}

function makeDeps({ dataDir, session, row, workerRow } = {}) {
  return {
    getDataDir: () => dataDir,
    getSession: () => session || null,
    dbModule: {
      getAgentSessionByCtmId: () => row || null,
      getWorkerSession: () => workerRow || null,
    },
  };
}

function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-status-'));
  try {
    return fn(dataDir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function writeReport(dataDir, id) {
  const reportsDir = path.join(dataDir, 'worker-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, `${id}.md`), '# report');
}

// The Codex --output-last-message fallback file.
function writeLastMessage(dataDir, id, text = 'last message text') {
  const reportsDir = path.join(dataDir, 'worker-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, `${id}.last.md`), text);
}

// --- Stream fixtures, one per (agent, terminal signal) -- these are the real stdout-
// equivalent shapes the acceptance criteria reference (event shapes / learn.chatgpt.com non-interactive
// mode docs), fed through the real WorkerStreamObserver, not mocked. ---
function jsonl(obj) { return JSON.stringify(obj) + '\n'; }

function feedTerminalSignal(observer, agent, signal) {
  if (agent === 'claude') {
    if (signal === 'ok') {
      observer.feed(jsonl({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 }));
    } else if (signal === 'error_429') {
      observer.feed(jsonl({ type: 'result', subtype: 'error_during_execution', is_error: true, result: RETRY_LIMIT_429_TEXT }));
    } else if (signal === 'max_turns') {
      observer.feed(jsonl({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 60 }));
    }
  } else {
    if (signal === 'ok') {
      observer.feed(jsonl({ type: 'turn.completed', usage: {} }));
    } else if (signal === 'error_429') {
      observer.feed(jsonl({ type: 'turn.failed', error: { message: RETRY_LIMIT_429_TEXT } }));
    }
  }
}

function feedActivity(observer, agent) {
  if (agent === 'claude') {
    observer.feed(jsonl({ type: 'assistant', message: { id: 'msg_1' } }));
  } else {
    observer.feed(jsonl({ type: 'turn.started' }));
  }
}

function feedThrottle(observer) {
  // Only Claude emits a mid-stream throttle signal (system/api_retry). Codex never
  // emits one -- its 429 is only ever visible once the terminal error arrives (the table,
  // "throttled" row, Codex column: "none emitted; inferred when the terminal error message
  // contains 429"), which the failed-status rows below already cover.
  observer.feed(jsonl({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5, error_status: 429, error: 'rate_limited' }));
}

function buildRow({ agent, signal, activity, throttle, exitCode, reportPresent }) {
  return (dataDir, id) => {
    if (reportPresent) writeReport(dataDir, id);
    const observer = new S.WorkerStreamObserver({ agent });
    if (activity) feedActivity(observer, agent);
    if (throttle) feedThrottle(observer);
    if (signal) feedTerminalSignal(observer, agent, signal);
    return { session: { _exitCode: exitCode, _workerTurnCounter: observer }, row: { agent_role: 'worker' } };
  };
}

// ---- The lead's hook notice -------------------------------------------------------------
function noticeFixture() {
  const notices = require('../../../lib/session-create/worker-notices');
  const obs = require('../../../lib/session-create/worker-observability');
  notices._resetForTest();
  const rows = new Map();
  const calls = { list: 0 };
  const dbModule = {
    getWorkerSession: (id) => rows.get(id) || null,
    updateWorkerSession: (id, patch) => { rows.set(id, { ...rows.get(id), ...patch }); return true; },
    listTerminalWorkerSessionsSince: (since) => {
      calls.list += 1;
      return [...rows.values()].filter((r) => r.parent_ctm_session_id && r.terminal_at && r.terminal_at >= since);
    },
  };
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule, getSession: () => null }),
    readWorkerRuntime: (row) => (row && row.runtime_json ? JSON.parse(row.runtime_json) : {}),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  const addWorker = (id, parent, atMs) => rows.set(id, { ctm_session_id: id, parent_ctm_session_id: parent, generation: 1, terminal_at: new Date(atMs).toISOString(), runtime_json: '' });
  return { notices, rows, calls, dbModule, publish, addWorker };
}

// Terminal scope audit and denied tool calls.
function scopeAuditFixture(t, { owned, changed, untracked = [], denied = [] }) {
  const obs = require('../../../lib/session-create/worker-observability');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of [...changed, ...untracked]) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), 'x\n'); }
  const id = crypto.randomUUID();
  const reportPath = path.join(dir, '.reports', `${id}.md`);
  const briefPath = path.join(dir, '.reports', `${id}.brief.md`);
  let row = {
    ctm_session_id: id, generation: 1, agent: 'claude', report_path: reportPath, terminal_at: '2026-10-11T00:00:00.000Z', terminal_status: 'exited',
    launch_json: JSON.stringify({ cwd: dir, ownedPaths: owned, workerProfile: 'implementation', renderedBriefPath: briefPath, briefPath }),
    runtime_json: '',
  };
  const observer = new S.WorkerStreamObserver({ agent: 'claude', now: () => 7 });
  for (const d of denied) observer.feed(`${JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Edit', tool_input: { file_path: d } })}\n`);
  const session = { _workerTurnCounter: observer, _workerGeneration: 1 };
  const runGit = async (args) => {
    if (args[0] === 'status') return Buffer.from([...changed.map((f) => ` M ${f}\0`), ...untracked.map((f) => `?? ${f}\0`)].join(''));
    if (args[0] === 'rev-parse') return Buffer.from('abc\n');
    return Buffer.alloc(0);
  };
  const o = obs.createWorkerObservability({
    getDeps: () => ({
      dbModule: { getWorkerSession: () => row, updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; } },
      getSession: () => session, runGit,
    }),
    readWorkerRuntime: (r) => (r && r.runtime_json ? JSON.parse(r.runtime_json) : null),
    getBaseStatus: () => ({ status: 'exited', generation: 1 }),
  });
  return { o, id, getRow: () => row, dir };
}

// The incident row's two unlabelled spend numbers and its invisible stalls.
function incidentBudgetSnapshot() {
  const { createRequestBudget } = require('../../../lib/model-proxy/request-budget');
  const records = fs.readFileSync(path.join(S.__dirname, 'fixtures/worker-request-budgets/c0de0000.1.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const L = records.find((r) => r.type === 'admit').limits;
  const budget = createRequestBudget({
    identity: { ctmSessionId: 's', generation: 1, modelId: 'm', routeId: 'r' },
    policy: { revision: L.revision, maxProviderRequests: L.maxProviderRequests, maxOutputTokensTotal: L.maxOutputTokensTotal, maxOutputTokensPerRequest: L.maxOutputTokensPerRequest, maxConsecutiveTruncationsNoAction: L.maxConsecutiveTruncationsNoAction, deadlineMs: L.deadlineMs },
    carry: { priorRequests: L.priorRequests, priorOutputTokens: L.priorOutputTokens, startLease: L.startLease, leaseCeiling: L.leaseCeiling },
    records,
  });
  const snapshot = budget.snapshot();
  budget.dispose();
  return snapshot;
}
exports.continuationFixture = continuationFixture;
exports.writeGenerationJournal = writeGenerationJournal;
exports.proxiedContinuationFixture = proxiedContinuationFixture;
exports.makeDeps = makeDeps;
exports.withTempDataDir = withTempDataDir;
exports.writeReport = writeReport;
exports.writeLastMessage = writeLastMessage;
exports.jsonl = jsonl;
exports.feedTerminalSignal = feedTerminalSignal;
exports.feedActivity = feedActivity;
exports.feedThrottle = feedThrottle;
exports.buildRow = buildRow;
exports.noticeFixture = noticeFixture;
exports.scopeAuditFixture = scopeAuditFixture;
exports.incidentBudgetSnapshot = incidentBudgetSnapshot;
