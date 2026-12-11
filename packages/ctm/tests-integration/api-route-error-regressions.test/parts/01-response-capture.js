'use strict';
const S = require('../state');



function responseCapture() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(value = '') {
      this.body = String(value);
      this.writableEnded = true;
    },
  };
}

function recordingSink() {
  const reports = [];
  return {
    reports,
    report(scope, error, details) {
      reports.push({ scope, error, details });
    },
  };
}

function jsonRequest(method, body) {
  const req = S.Readable.from([JSON.stringify(body)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function parkRouteFixture({ session = {}, payload = {}, decision = {} } = {}) {
  // Same seam the route-delegation test at :153 exercises: configure() the real
  // handler with stub deps, POST a real PreToolUse body, and read back what the
  // park path raised. A park never answers the HTTP request until the human
  // decides, so the body below parks synchronously via a stub parkHookApproval
  // that captures the raise arguments (the real one awaits the deadline).
  const raised = [];
  const addApprovalDecisionCalls = [];
  const diag = [];
  const deps = {
    now: Date.now,
    findLiveSessionByAnyId: () => session,
    approvalHook: require('../../../lib/approval-hook'),
    resolveClaudeApprovalHookResponse: S.resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    recordSessionDiagnostic: (id, event, details) => diag.push({ id, event, details }),
    parkHookApproval: async (sess, context, decisionArg, label) => {
      // Mirrors server.js's _parkHookApproval: compute the Pending title, then
      // write the escalation row the Pending tab groups under (the raise in the
      // real server consumes the same decision/context this stub captures).
      const parts = S.approvalAgentModule.escalationCommandParts(context);
      const title = (parts && parts.title) || label;
      raised.push({ sessionId: sess.id, label, title, decision: decisionArg, context });
      const escalationRecord = require('../../../lib/approval-hook').escalationRecordFromPark(
        sess.id, context, decisionArg, label, parts,
      );
      await deps.dbModule.addApprovalDecision(escalationRecord);
      return 'ask';
    },
    approvalAgent: { decideApproval: async () => decision },
    dbModule: { addApprovalDecision: async (input) => { addApprovalDecisionCalls.push(input); return 1; } },
    logError: () => {},
    logWarn: () => {},
    logInfo: () => {},
  };
  S.permissionsApi.configure(deps);
  return { raised, addApprovalDecisionCalls, diag, deps };
}

async function postHookPayload(fixtureSetup, payloadBody) {
  const payload = JSON.stringify(payloadBody);
  const res = responseCapture();
  await new Promise((resolve) => {
    S.permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(payload);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

// ---------------------------------------------------------------------------
// usage-ledger read model: GET /api/sessions/:id/usage reads
// <dataDir>/usage.db through the read pool and answers schema_version 3,
// POST /api/usage/backfill asks the ONE ledger client for a run, and
// GET /api/usage/health reports the ledger lane. All driven through the
// configure() seam with a fake read pool + fake ledger client.
// ---------------------------------------------------------------------------

function ledgerFixture({ ledger = null } = {}) {
  const calls = [];
  const reports = [];
  let mode = 'ok';
  // The pool result now carries durable source coverage, an INTERNAL
  // path-bearing hint list, session totals/revision and the observed context snapshot. The
  // absolute paths below are deliberately real-looking: the API must not let one out.
  const sourceEntry = (over = {}) => ({
    path: '/Users/someone/.claude/projects/-x/prov-1.jsonl',
    provider: 'claude',
    session_id: 'prov-1',
    agent_id: '',
    role: 'self',
    expected: true,
    observed: true,
    status: 'current',
    reason: null,
    expected_size: 120,
    observed_size: 120,
    expected_modified_at: '2026-10-15T13:44:33Z',
    expected_modified_ms: 1760535873000,
    observed_modified_ms: 1760535933000,
    read_offset: 120,
    parser_version: 3,
    source_status: 'current',
    observed_at: 1760535933000,
    ...over,
  });
  S.usageApi.configure({
    getDbPath: () => '/internal/usage.db',
    usageLedger: () => ledger,
    reportError: (name, error) => reports.push({ name, error }),
    requestOnActiveReadPool: async (op, payload, opts) => {
      calls.push({ op, payload, opts });
      if (mode === 'throw') throw Object.assign(new Error('pool unavailable'), { code: 'ETIMEDOUT' });
      if (op === 'readUsageLedgerSession') {
        if (mode === 'missing') return { available: false, reason: 'ledger_missing' };
        return {
          available: true,
          scope: {
            provider_sessions: [{
              session_id: 'prov-1', provider: 'claude', ctm_session_id: 's-1', role: 'self',
              source_path: '/Users/someone/.claude/projects/-x/prov-1.jsonl',
              expected_size: 120, expected_modified_at: '2026-10-15T13:44:33Z', expected_compact_bak_size: null,
            }],
            native_sources: [{
              session_id: 'prov-1', provider: 'claude', ctm_session_id: 's-1', role: 'native',
              source_path: '/Users/someone/.claude/projects/-x/subagents/agent-1.jsonl',
              expected_size: 30, expected_modified_at: '2026-10-15T13:44:33Z', expected_compact_bak_size: null,
            }],
            delegated_ctm_sessions: ['ctm-hidden'],
            missing_mappings: [{ ctm_session_id: 'ctm-orphan', role: 'delegated', provider_session_id: null, reason: 'no_provider_mapping' }],
            scope_truncated: false,
            truncation_reasons: [],
          },
          coverage: {
            files_total: 2, files_current: 1, files_error: 1, bytes_total: 100, bytes_read: 80, skipped_lines: 3,
            expected_source_count: 2, discovered_source_count: 2,
            expected_sources: [sourceEntry()],
            discovered_sources: [sourceEntry()],
            missing_sources: [sourceEntry({
              path: '/Users/someone/.claude/projects/-x/missing.jsonl', status: 'missing', reason: 'not_in_ledger',
              observed: false, observed_size: null, observed_modified_ms: null, observed_at: null,
              read_offset: null, parser_version: null, source_status: null,
              // A stored failure message, exactly as the writer records it: an errno prefix plus the
              // absolute path it was reading. The public projection must publish the CLASS only.
              error: "EACCES: permission denied, open '/Users/someone/.claude/projects/-x/missing.jsonl'",
            })],
            stale_sources: [],
            unknown_sources: [],
            files_shown: 2, sources_truncated: false,
            last_observed_at: '2026-10-15T13:45:33.000Z',
            complete: false,
            scope_truncated: false,
            truncation_reasons: [],
            unverified: ['hidden_sdk_requests'],
          },
          totals: {
            calls: 7, input: 158, output: 49, output_lower_bound: 3, cache_read: 0, cache_write_5m: 0,
            cache_write_1h: 0, reasoning: 0, cost_micros: 1580, unpriced_calls: 0,
            first_ts: 110, last_ts: 400, by: 'calls',
          },
          revision: 7,
          availability: { call_identity: true, prompt_metadata: true, prompt_aliases: true, revision: true },
          rollup: [{ session_id: 'prov-1', prompt_id: 'p1', agent_id: '', model: 'claude-opus-4-6', calls: 2, input: 10, output: 4 }],
          rollup_truncated: false,
          prompts: [{
            session_id: 'prov-1', prompt_id: 'p1', ts: 5, preview: 'hi',
            provider_message_digest: 'digest-1', kind: 'human', text: 'hi', text_truncated: false,
            text_available: true, text_bytes: 2, detail_available: true, overview_text_truncated: false,
            aliases: ['digest-1'], aliases_truncated: false,
          }],
          prompts_truncated: false,
          overview_text_truncated: false,
          overview_text_omitted: 0,
          overview_text_bytes: 2,
          aliases_truncated: false,
          alias_rows: 1,
          agents: [{ session_id: 'prov-1', agent_id: 'a1', spawn_prompt_id: 'p1' }],
          agents_total: 1,
          agents_truncated: false,
          reported: [{ session_id: 'prov-1', total_cost_usd: 0.5, model_usage: {} }],
          price_version: 'v1',
          last_context: {
            provider_session_id: 'prov-1', provider: 'claude', tokens_ctx: 1234,
            tokens_window: 200000, tokens_exact: true, observed_at: '2026-10-15T14:00:00Z',
          },
          source_hints: [{
            provider: 'claude', session_id: 'prov-1', ctm_session_id: 's-1', role: 'self',
            path: '/Users/someone/.claude/projects/-x/prov-1.jsonl',
            expected_size: 120, expected_modified_at: '2026-10-15T13:44:33Z',
          }],
        };
      }
      if (op === 'readUsageLedgerCalls') {
        return { available: true, calls: [{ call_key: 'k1', session_id: 'prov-1', ts: 5, input: 3, output: 1 }], next: { before_ts: 5, before_key: 'k1' } };
      }
      throw new Error(`unexpected pool op ${op}`);
    },
  });
  return { calls, reports, setMode: (value) => { mode = value; } };
}
exports.responseCapture = responseCapture;
exports.recordingSink = recordingSink;
exports.jsonRequest = jsonRequest;
exports.parkRouteFixture = parkRouteFixture;
exports.postHookPayload = postHookPayload;
exports.ledgerFixture = ledgerFixture;
