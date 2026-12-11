'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '1';

const brain = require('../brain');
const { handleModelAdminApi } = require('../http/model-admin');
const { handleUsageAccountingApi } = require('../http/usage-accounting-api');
const ctmDb = require('@memda/ctm/db');
const contextTruth = require('@memda/ctm/lib/runtime-context-truth');

function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
    end(chunk) { if (chunk) this.body += chunk.toString(); resolveDone(); },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

test('canonical accounting observations reject unbounded query values before reading', async () => {
  const req = makeJsonReq('GET');
  const res = makeRes();
  await handleUsageAccountingApi(req, res, new URL('http://localhost/api/models/accounting-observations?session_id=' + 'x'.repeat(161)), {
    readBrain: async () => { throw new Error('must not read'); },
  });
  await res.done;
  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).code, 'invalid_usage_query');
});

test('canonical accounting endpoint never returns internal owner failures', async () => {
  const req = makeJsonReq('GET');
  const res = makeRes();
  await handleUsageAccountingApi(req, res, new URL('http://localhost/api/models/accounting-observations?session_id=session-1'), {
    readBrain: async () => { throw new Error('SQLITE_ERROR /private/secret.db token=abc'); },
  });
  await res.done;
  assert.equal(res.statusCode, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.error, 'usage owner unavailable');
  assert.equal(JSON.stringify(body).includes('secret.db'), false);
});

test('a refused Memda schema-2 read answers 503 and logs the owner error code once', async () => {
  const req = makeJsonReq('GET');
  const res = makeRes();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    await handleUsageAccountingApi(req, res, new URL('http://localhost/api/models/accounting-summary?schema=2&session_id=session-1'), {
      readBrain: async () => { throw Object.assign(new Error('refused'), { code: 'MEMDA_BRAIN_READ_FORBIDDEN' }); },
    });
    await res.done;
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(res.statusCode, 503);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('MEMDA_BRAIN_READ_FORBIDDEN'));
});

test('schema-2 accounting-summary passes the canonical reader only supported filters', async () => {
  const Database = require('better-sqlite3');
  const { ensureUsageSchema } = require('@memda/shared/usage-store');
  const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');
  const { readCanonicalUsage } = require('@memda/shared/usage-canonical-read');
  const captured = [];
  const req = makeJsonReq('GET');
  const res = makeRes();
  await handleUsageAccountingApi(req, res, new URL('http://localhost/api/models/accounting-summary?schema=2&owner=memda&session_id=s1&scope=session&price_view=latest_recorded&grouping=jev&limit=100&group_limit=1000'), {
    readBrain: async (method, args) => { captured.push([method, ...args]); return {}; },
  });
  await res.done;
  assert.equal(res.statusCode, 200);
  const input = captured[0][1];
  assert.equal(Object.hasOwn(input.filters, 'limit'), false);
  assert.equal(input.filters.grouping, 'jev');
  const db = new Database(':memory:');
  try {
    ensureUsageSchema(db); ensureUsageReportingSchema(db);
    const result = readCanonicalUsage({ db, owner: 'memda', filters: input.filters, limit: input.limit, after: input.after, priceView: input.priceView, groupLimit: input.groupLimit });
    assert.equal(result.schema_version, 2);
  } finally { db.close(); }
});

test('accounting reporting awaits closed Memda writes and rejects forbidden operations', async () => {
  let committed = false;
  const req = makeJsonReq('POST', { owner: 'memda', op: 'saveUsageBudgetTarget', args: [{ budget_id: 'x' }] });
  const res = makeRes();
  await handleUsageAccountingApi(req, res, new URL('http://localhost/api/models/accounting-reporting'), {
    writeBrain: async (method, args) => { assert.equal(method, 'saveUsageBudgetTarget'); await Promise.resolve(); committed = true; return { saved: args[0].budget_id }; },
  });
  await res.done;
  assert.equal(committed, true); assert.equal(res.statusCode, 200); assert.equal(JSON.parse(res.body).result.saved, 'x');
  const forbidden = makeJsonReq('POST', { owner: 'memda', op: 'purgeUsageReporting', args: [] }); const denied = makeRes();
  await handleUsageAccountingApi(forbidden, denied, new URL('http://localhost/api/models/accounting-reporting'), { writeBrain: async () => { throw new Error('must not write'); } }); await denied.done;
  assert.equal(denied.statusCode, 400);
});

test('usage-ledger POST records a CTM-shaped row; usage-summary buckets it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-summary-'));
  const previousCtmDbPath = process.env.CTM_DB_PATH;
  process.env.CTM_DB_PATH = path.join(dir, 'task-manager.db');
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  ctmDb.initDb(process.env.CTM_DB_PATH);
  try {
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-current',
      providerId: 'anthropic-default',
      modelId: 'claude-current',
      displayName: 'Claude Current',
      capabilities: ['chat'],
      costPer1mInput: 1,
      costPer1mOutput: 5,
    });
    brain.upsertModelProvider({ id: 'openai-default', name: 'OpenAI', type: 'openai', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'openai-default:gpt-5.5',
      providerId: 'openai-default',
      modelId: 'gpt-5.5',
      displayName: 'GPT 5.5',
      capabilities: ['code'],
      costPer1mInput: 2,
      costPer1mOutput: 8,
    });
    brain.setModelDefault('chat', 'anthropic-default:claude-current', 'single', 1);
    brain.setModelDefault('coding', 'openai-default:gpt-5.5', 'single', 1);
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-codex-runtime',
      agentSessionId: 'agent-codex-runtime',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 1000,
      contextTokens: 800,
      contextWindow: 200000,
      createdAtMs: 1000,
    });
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-codex-runtime',
      agentSessionId: 'agent-codex-runtime',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 3500,
      contextTokens: 1600,
      contextWindow: 200000,
      createdAtMs: 2000,
    });
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-claude-runtime',
      agentSessionId: 'agent-claude-runtime',
      adapter: 'claude',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      totalTokens: 2000,
      contextTokens: 1000,
      contextWindow: 200000,
      createdAtMs: 1500,
    });

    // CTM reports a default-model call (session-summary) via the write endpoint.
    const post = await dispatch('/api/models/usage-ledger', 'POST', {
      source: 'ctm',
      feature: 'session-summary',
      sessionId: 'ctm-sess-1',
      requestId: 'ctm-req-1',
      providerType: 'anthropic',
      modelId: 'claude-haiku-4-5-20251001',
      routeLabel: 'ctm-summary',
      usage: { input_tokens: 800, output_tokens: 40 },
    });
    assert.equal(post.status, 200);
    assert.equal(post.body.ok, true);
    assert.equal(post.body.duplicate, false);

    // A second POST with the same (source, requestId) dedups.
    const dup = await dispatch('/api/models/usage-ledger', 'POST', {
      source: 'ctm', feature: 'session-summary', requestId: 'ctm-req-1',
      providerType: 'anthropic', modelId: 'claude-haiku-4-5-20251001',
      usage: { input_tokens: 999, output_tokens: 999 },
    });
    assert.equal(dup.body.duplicate, true);

    // A Memda chat call (the default-model, other process).
    await dispatch('/api/models/usage-ledger', 'POST', {
      source: 'memda.chat', feature: 'chat', requestId: 'chat-1',
      providerType: 'anthropic', modelId: 'claude-haiku-4-5-20251001',
      routeLabel: 'memda-chat',
      usage: { input_tokens: 1200, output_tokens: 100 },
    });
    // A coding-agent-model call (separate bucket).
    await dispatch('/api/models/usage-ledger', 'POST', {
      source: 'memda.coding', feature: 'coding_turn', requestId: 'code-1',
      providerType: 'openai', modelId: 'gpt-5.5',
      routeLabel: 'coding-default',
      usage: { input_tokens: 50000, output_tokens: 300 },
    });

    const summary = await dispatch('/api/models/usage-summary?window=all', 'GET');
    assert.equal(summary.status, 200);
    const b = summary.body;
    assert.equal(b.window, 'all');
    assert.equal(b.schema_version, 2);
    assert.ok(b.generated_at, 'summary should include generation time');
    // Totals across all four unique rows (dup did not add).
    assert.equal(b.totals.calls, 3);
    // Default-model split: Memda chat vs CTM.
    assert.ok(b.defaultModel.memda, 'expected a memda.chat bucket');
    assert.equal(b.defaultModel.memda.input_tokens, 1200);
    assert.ok(b.defaultModel.ctm, 'expected a CTM default bucket');
    assert.equal(b.defaultModel.ctm.input_tokens, 800);
    // Coding-agent bucket kept separate.
    assert.ok(b.coding, 'expected a memda.coding bucket');
    assert.equal(b.coding.input_tokens, 50000);
    // Source + model rows make the model identity visible in the UI.
    assert.ok(b.bySourceModel.some((r) => (
      r.source === 'memda.coding'
      && r.provider_type === 'openai'
      && r.model_id === 'gpt-5.5'
      && r.calls === 1
    )));
    assert.ok(b.bySourceModel.some((r) => (
      r.source === 'ctm'
      && r.provider_type === 'anthropic'
      && r.model_id === 'claude-haiku-4-5-20251001'
    )));
    assert.ok(b.byRoute.some((r) => r.route_label === 'coding-default' && r.source === 'memda.coding'));
    assert.ok(b.byCostSource.some((r) => r.cost_source === 'model_registry' && r.calls === 1));
    // claude-haiku-4-5-20251001 has no registry row, but the seeded
    // model_facts table (checked-in golden) now prices it before the
    // bundled fallback table is ever consulted — cost_source is 'model-facts'.
    assert.ok(b.byCostSource.some((r) => r.cost_source === 'model-facts' && r.calls >= 1));
    assert.equal(b.costConfidence.missing_rows, 0);
    assert.ok(b.costConfidence.estimated_rows >= 3);
    assert.equal(b.currentDefaults.routes.memda_chat.model_id, 'claude-current');
    assert.equal(b.currentDefaults.routes.memda_coding.model_id, 'gpt-5.5');
    // Per-feature and per-session breakdowns present.
    assert.ok(b.byFeature.some((r) => r.feature === 'session-summary' && r.source === 'ctm'));
    assert.ok(b.bySession.some((r) => r.session_id === 'ctm-sess-1'));
    assert.ok(b.agentUsage, 'expected CTM runtime token snapshot summary');
    assert.equal(b.agentUsage.totals.sessions, 2);
    assert.equal(b.agentUsage.totals.latest_total_tokens, 5500);
    assert.equal(b.agentUsage.totals.observed_delta_tokens, 2500);
    assert.ok(b.agentUsage.byAdapter.some((r) => r.adapter === 'codex' && r.latest_total_tokens === 3500));
    assert.ok(b.agentUsage.byAdapter.some((r) => r.adapter === 'claude' && r.latest_total_tokens === 2000));
  } finally {
    try { ctmDb.closeDb(); } catch {}
    brain.closeDb(true);
    if (previousCtmDbPath == null) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = previousCtmDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage-summary reads CTM runtime snapshots through read-only fallback when CTM db module is closed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-runtime-fallback-'));
  const previousCtmDbPath = process.env.CTM_DB_PATH;
  const previousDirectRead = process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
  const ctmPath = path.join(dir, 'task-manager.db');
  process.env.CTM_DB_PATH = ctmPath;
  process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = '1';
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  ctmDb.initDb(ctmPath);
  try {
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-fallback-runtime',
      agentSessionId: 'agent-fallback-runtime',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 1000,
      contextTokens: 900,
      contextWindow: 200000,
      createdAtMs: 1000,
    });
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-fallback-runtime',
      agentSessionId: 'agent-fallback-runtime',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      totalTokens: 4200,
      contextTokens: 1800,
      contextWindow: 200000,
      createdAtMs: 2000,
    });
    ctmDb.closeDb();

    const summary = await dispatch('/api/models/usage-summary?window=all', 'GET');
    assert.equal(summary.status, 200);
    assert.ok(summary.body.agentUsage, 'expected read-only CTM runtime fallback summary');
    assert.equal(summary.body.agentUsage.unavailable, false);
    assert.equal(summary.body.agentUsage.totals.sessions, 1);
    assert.equal(summary.body.agentUsage.totals.latest_total_tokens, 4200);
    assert.equal(summary.body.agentUsage.totals.observed_delta_tokens, 3200);
    assert.ok(summary.body.agentUsage.byAdapter.some((r) => r.adapter === 'codex' && r.latest_total_tokens === 4200));
  } finally {
    try { ctmDb.closeDb(); } catch {}
    brain.closeDb(true);
    if (previousCtmDbPath == null) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = previousCtmDbPath;
    if (previousDirectRead == null) delete process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
    else process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = previousDirectRead;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A runtime snapshot with no recorded context window
// reports ctx_pct: null, never the old silent 0 (0% looked identical to
// "verified, fully empty" — indistinguishable from a genuinely unknown
// window). Exercised through the read-only-fallback path (_usageRuntimeSnapshot
// in http/model-admin.js, the code under test) — the closed-ctmDb setup
// mirrors the existing "read-only fallback" test above.
test('usage-summary: a runtime snapshot with no context window records a null ctx_pct, not 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-null-ctxpct-'));
  const previousCtmDbPath = process.env.CTM_DB_PATH;
  const previousDirectRead = process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
  const ctmPath = path.join(dir, 'task-manager.db');
  process.env.CTM_DB_PATH = ctmPath;
  process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = '1';
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  ctmDb.initDb(ctmPath);
  try {
    contextTruth.recordRuntimeTokenUsage(ctmDb, {
      ctmSessionId: 'ctm-unknown-window',
      agentSessionId: 'agent-unknown-window',
      adapter: 'codex',
      provider: 'openai',
      model: 'unknown-model',
      totalTokens: 500,
      contextTokens: 300,
      // contextWindow deliberately omitted — unknown.
      createdAtMs: 1000,
    });
    ctmDb.closeDb();

    const summary = await dispatch('/api/models/usage-summary?window=all', 'GET');
    assert.equal(summary.status, 200);
    const session = summary.body.agentUsage.bySession.find((r) => r.ctm_session_id === 'ctm-unknown-window');
    assert.ok(session, 'expected the unknown-window session in bySession');
    assert.equal(session.ctx_pct, null);
    assert.equal(session.context_window, 0);
  } finally {
    try { ctmDb.closeDb(); } catch {}
    brain.closeDb(true);
    if (previousCtmDbPath == null) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = previousCtmDbPath;
    if (previousDirectRead == null) delete process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB;
    else process.env.CTM_ALLOW_DIRECT_SESSION_CONTEXT_DB = previousDirectRead;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage-summary treats local Ollama ledger rows as local/free cost', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-local-free-'));
  const previousCtmDbPath = process.env.CTM_DB_PATH;
  process.env.CTM_DB_PATH = path.join(dir, 'missing-task-manager.db');
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    brain.upsertModelProvider({ id: 'ollama-local', name: 'Ollama (Local)', type: 'ollama', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'ollama-local:gemma4:e4b',
      providerId: 'ollama-local',
      modelId: 'gemma4:e4b',
      displayName: 'Gemma 4 E4B',
      capabilities: ['chat'],
      enabled: 1,
    });
    brain.recordModelUsage({
      source: 'ctm',
      feature: 'background',
      requestId: 'local-free-summary-1',
      providerType: 'ollama',
      modelId: 'gemma4:e4b',
      usage: { input_tokens: 23081, output_tokens: 0 },
    });

    const summary = await dispatch('/api/models/usage-summary?window=all', 'GET');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.totals.calls, 1);
    assert.equal(summary.body.totals.cost_usd, 0);
    assert.equal(summary.body.totals.missing_cost_rows, 0);
    assert.equal(summary.body.costConfidence.missing_rows, 0);
    assert.equal(summary.body.costConfidence.local_free_rows, 1);
    assert.equal(summary.body.costConfidence.coverage, 1);
    assert.ok(summary.body.byCostSource.some((r) => r.cost_source === 'local_free' && r.calls === 1));
  } finally {
    brain.closeDb(true);
    if (previousCtmDbPath == null) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = previousCtmDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage-summary window filter narrows the range', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-usage-window-'));
  const previousCtmDbPath = process.env.CTM_DB_PATH;
  process.env.CTM_DB_PATH = path.join(dir, 'missing-task-manager.db');
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    brain.recordModelUsage({ source: 'ctm', occurredAt: old, feature: 'session-title', modelId: 'm', requestId: 'old-1', usage: { input_tokens: 10, output_tokens: 1 } });
    brain.recordModelUsage({ source: 'ctm', feature: 'session-title', modelId: 'm', requestId: 'fresh-1', usage: { input_tokens: 20, output_tokens: 2 } });

    const wk = await dispatch('/api/models/usage-summary?window=7d', 'GET');
    assert.equal(wk.body.totals.calls, 1, 'only the fresh row is within 7d');
    const all = await dispatch('/api/models/usage-summary?window=all', 'GET');
    assert.equal(all.body.totals.calls, 2);
  } finally {
    brain.closeDb(true);
    if (previousCtmDbPath == null) delete process.env.CTM_DB_PATH;
    else process.env.CTM_DB_PATH = previousCtmDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
