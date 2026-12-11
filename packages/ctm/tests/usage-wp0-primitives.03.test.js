'use strict';
// Session usage truth:
//  (1) the real-shape transcript fixtures and their hand-computed expectation sidecars;
//  (2) the recursive child -> root agent-session mapping.
//
// The sidecar numbers below are arithmetic done by hand from the raw fixture lines, written as
// literals on purpose. No adapter exists yet, and re-deriving the expectations with
// a parser would only prove the parser agrees with itself. The raw-line checks here are limited
// to structural facts (line counts, which ids appear, which lines carry which output count).

const { test } = require('node:test');
const assert = require('node:assert/strict');
function ledgerReportingFixture(rows, overrides = {}) {
  const requests = [];
  const metadata = { available: true, revision: 17, scope_fingerprint: 'a'.repeat(64), scope: { provider_sessions: [
    { session_id: 'provider-one', provider: 'claude', role: 'self', source_path: '/private/never-export' },
  ], missing_mappings: [] }, coverage: { complete: true, files_total: 1, files_current: 1,
    expected_source_count: 1, discovered_source_count: 1, raw_error: '/private/never-export', expected_sources: [{ path: '/private/never-export' }] },
  prompts: [{ session_id: 'provider-one', prompt_id: 'prompt-one', text: '<pasted_content>overview</pasted_content>', overview_text_truncated: true },
    { session_id: 'provider-one', prompt_id: 'purged', text: null }], ...overrides };
  return { requests, metadata, options: { dbPath: 'mock-db', ctmSessionId: 'ctm-one', now: () => Date.parse('2026-10-15T12:00:00Z'),
    requestOnActiveReadPool: async (op, payload) => {
      requests.push({ op, payload });
      if (op === 'readUsageLedgerSession') return metadata;
      const selected = rows.filter((row) => (payload.fromTs == null || row.ts >= payload.fromTs) && (payload.toTs == null || row.ts < payload.toTs)
        && (payload.model == null || row.model === payload.model));
      return { available: true, revision: 17, scope_fingerprint: 'a'.repeat(64), calls: selected, next: null };
    } } };
}
function ledgerReportingCall(overrides = {}) {
  return { call_key: 'call-one', session_id: 'provider-one', provider: 'claude', agent_id: '', prompt_id: 'prompt-one', model: 'exact-model',
    ts: Date.parse('2026-10-01T00:00:00Z'), input: 10, cache_read: 20, cache_write_5m: 3, cache_write_1h: 4, output: 5,
    reasoning: 1, output_final: 1, request_id: 'request-one', identity_conflict: 0, cost_micros: 1000017, price_version: 'price-v1', ...overrides };
}
function ledgerBudgetTarget(overrides = {}) {
  return { budget_id: 'ledger-budget', version: 1, name: 'Current estimate', target_amount: '2', currency: 'USD', scope_kind: 'session',
    scope_identity: 'ctm-one', session_id: 'ctm-one', period_rule: 'month', timezone: 'UTC', price_view: 'latest_recorded', cost_basis: 'model_estimate', ...overrides };
}
test('current ledger export API validates queries and uses safe download headers, budget API uses current read pool', async () => {
  const api = require('../lib/api/usage-reporting');
  const fixture = ledgerReportingFixture([ledgerReportingCall()]);
  const target = ledgerBudgetTarget();
  api.configure({ getDbPath: () => 'mock-db', now: fixture.options.now, ctmOwner: {}, requestJson: async () => { throw new Error('not called'); },
    requestOnActiveReadPool: async (op, payload, options) => op === 'readUsageReporting' ? { target } : fixture.options.requestOnActiveReadPool(op, payload, options) });
  function response() { return { status: null, headers: null, body: '', writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } }; }
  const exported = response();
  await api.handle({ method: 'GET' }, exported, new URL('http://test/api/sessions/ctm-one/usage/export?format=json'));
  assert.equal(exported.status, 200); assert.equal(JSON.parse(exported.body).evidence_kind, 'session_usage_ledger');
  assert.equal(exported.headers['Content-Disposition'], 'attachment; filename="session-usage.json"');
  assert.doesNotMatch(exported.body, /private\/never-export|prompt_text/);
  for (const suffix of ['?format=xml', '?include_prompt_text=true']) {
    const invalid = response(); await api.handle({ method: 'GET' }, invalid, new URL('http://test/api/sessions/ctm-one/usage/export' + suffix));
    assert.equal(invalid.status, 400);
  }
  const badId = response(); await api.handle({ method: 'GET' }, badId, new URL('http://test/api/sessions/bad%2Fid/usage/export?format=json'));
  assert.equal(badId.status, 400);
  const report = response(); await api.handle({ method: 'GET' }, report, new URL('http://test/api/usage/budget-report?owner=ctm&budget_id=ledger-budget&session_id=ctm-one'));
  assert.equal(report.status, 200); assert.equal(JSON.parse(report.body).report.known_spend, '1.000017');
  assert.ok(fixture.requests.every((request) => !request.payload.method));
  api.configure({ getDbPath: () => 'mock-db', now: fixture.options.now, requestOnActiveReadPool: async (op) => {
    if (op === 'readUsageLedgerSession') return fixture.metadata;
    throw Object.assign(new Error('/private/internal detail'), { code: 'USAGE_REPORT_CONFLICT' });
  } });
  const conflict = response(); await api.handle({ method: 'GET' }, conflict, new URL('http://test/api/sessions/ctm-one/usage/export?format=json'));
  assert.equal(conflict.status, 409); assert.equal(JSON.parse(conflict.body).code, 'usage_reporting_conflict');
  assert.doesNotMatch(conflict.body, /private/);
});
test('ledger CSV 4000 calls and 200 roots stores large metadata once below 8MiB', async () => {
  const { readSessionEvidence, renderLedgerCsv, EXPORT_BYTES } = require('../lib/usage-ledger/reporting');
  const calls = Array.from({ length: 4000 }, (_, index) => ledgerReportingCall({ call_key: 'call-' + index,
    session_id: 'provider-' + (index % 200), ts: 100000 - index }));
  const fixture = ledgerReportingFixture(calls);
  fixture.metadata.scope.provider_sessions = Array.from({ length: 200 }, (_, index) => ({
    session_id: 'provider-' + index, provider: index % 2 ? 'claude' : 'codex', role: index ? 'delegated' : 'self',
  }));
  fixture.options.requestOnActiveReadPool = async (op, payload) => {
    if (op === 'readUsageLedgerSession') return fixture.metadata;
    const start = payload.beforeKey == null ? 0 : Number(payload.beforeKey.slice('call-'.length)) + 1;
    const page = calls.slice(start, start + payload.limit), last = page.at(-1);
    return { available: true, revision: 17, scope_fingerprint: 'a'.repeat(64), calls: page,
      next: start + page.length < calls.length ? { before_ts: last.ts, before_key: last.call_key } : null };
  };
  const manifest = await readSessionEvidence(fixture.options), csv = renderLedgerCsv(manifest);
  assert.equal(manifest.row_count, 4000); assert.equal(manifest.truncated, false);
  assert.ok(Buffer.byteLength(csv) < EXPORT_BYTES);
  const lines = csv.trimEnd().split('\n'), header = lines[0].split(',');
  assert.equal(lines.length, 4002, 'header, one manifest row, and all call rows');
  for (let index = 0; index < calls.length; index++) {
    const fields = lines[index + 2].split(',');
    const value = (name) => fields[header.indexOf(name)];
    assert.equal(value('row_kind'), 'call'); assert.equal(value('call_key'), 'call-' + index);
    assert.equal(value('ctm_session_id'), 'ctm-one'); assert.equal(value('revision'), '17');
    assert.equal(value('scope_json'), ''); assert.equal(value('coverage_json'), ''); assert.equal(value('price_versions_json'), '');
    for (const [key, expected] of Object.entries({ input: '10', cache_read: '20', cache_write_5m: '3', cache_write_1h: '4', output: '5', reasoning: '1' })) assert.equal(value(key), expected);
    assert.equal(value('cost_decimal'), '1.000017');
  }
});
test('current ledger export rejects changed core scope even when ledger revision stays 17', async () => {
  const { readSessionEvidence } = require('../lib/usage-ledger/reporting');
  const fixture = ledgerReportingFixture([]);
  let calls = 0;
  fixture.options.requestOnActiveReadPool = async (op, payload) => {
    if (op === 'readUsageLedgerSession') return fixture.metadata;
    assert.equal(payload.expectedRevision, 17);
    assert.equal(payload.expectedScopeFingerprint, 'a'.repeat(64));
    calls++;
    return { available: true, revision: 17, scope_fingerprint: (calls === 1 ? 'a' : 'b').repeat(64),
      calls: [ledgerReportingCall({ call_key: 'scoped-' + calls })], next: calls === 1 ? { before_ts: 100, before_key: 'scope-page' } : null };
  };
  await assert.rejects(readSessionEvidence(fixture.options), { code: 'USAGE_REPORT_CONFLICT' });
  assert.equal(calls, 2);
});
