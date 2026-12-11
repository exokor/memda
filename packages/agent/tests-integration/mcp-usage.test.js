'use strict';
/**
 * lib/mcp-usage.js — in-memory per-day tool-call counters that flush as deltas
 * (brain.upsertMcpToolUsage, migration 89's `mcp_tool_usage` and migration 108's
 * `mcp_tool_outcomes`).
 *
 * The MCP dispatcher calls recordToolCall() on every tools/call, so the things that must
 * hold are: (1) calls for the same day+tool+client collapse into ONE legacy aggregate row,
 * (2) calls for the same day+tool+client+surface+outcome+reason collapse into ONE semantic
 * bucket, (3) each call counts exactly once in EACH aggregate, (4) a flush hands the
 * deltas over exactly once — an empty flush writes nothing, and a FAILED flush keeps both
 * aggregates for the next attempt without losing calls that arrived mid-flush, and
 * (5) arbitrary tool/client/reason strings collapse onto fixed keys instead of minting new
 * ones (bounded cardinality).
 *
 * The real mcp-contract is required FIRST (below) so the served vocabulary is loaded before
 * any recording happens — the test asserts against the actual tool names, never a local
 * allowlist.
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');

const contract = require('../mcp-contract');
const observation = require('../lib/mcp-usage-observation');
const usage = require('../lib/mcp-usage');
const createMcpUsageStore = require('../brain/mcp-usage-store');
const { ensureMcpToolOutcomesSchema } = require('../brain/mcp-usage-schema');

// Two served tools used as fixtures throughout. Asserted (not assumed): a renamed tool
// must fail here rather than silently bucket every call as `unknown_tool`.
const TOOL_A = 'search_memories';
const TOOL_B = 'memda_context_hint';
for (const name of [TOOL_A, TOOL_B]) {
  assert.ok(contract.MCP_TOOLS.some((tool) => tool.name === name), `${name} must be a served tool`);
}

// The legacy mcp_tool_usage DDL as migration 89 / brain/schema.js create it, so the store
// can be exercised against a real handle without booting the brain (no bare db.initDb).
const LEGACY_DDL = `
  CREATE TABLE IF NOT EXISTS mcp_tool_usage (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client));
`;

function storeOn(db) {
  return createMcpUsageStore({ getDb: () => db });
}

function freshDb() {
  const db = new Database(':memory:');
  db.exec(LEGACY_DDL);
  ensureMcpToolOutcomesSchema(db);
  return db;
}

function drain() {
  // Clear whatever the previous test left behind without touching the writer.
  usage.setUsageWriter(() => 0);
  return usage.flushNow();
}

beforeEach(async () => {
  await drain();
});

describe('mcp-usage recordToolCall / flushNow', () => {
  it('collapses two calls for the same day+tool+client into one row', async () => {
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', ms: 30, ok: true });
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', ms: 12, ok: true });

    const deltas = usage.peekToolCallDeltas();
    assert.strictEqual(deltas.length, 1, 'one aggregate row per day+tool+client');
    assert.deepStrictEqual(
      { ...deltas[0], day: '<day>' },
      { day: '<day>', tool: TOOL_A, client: 'claude', calls: 2, errors: 0, total_ms: 42 },
    );
    assert.strictEqual(deltas[0].day, usage.utcDay());

    const written = [];
    usage.setUsageWriter(async (rows) => { written.push(rows); return rows.length; });
    assert.strictEqual(await usage.flushNow(), 1);
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0][0].calls, 2);
  });

  it('exports the loaded usage-schema version and its fixed vocabularies', () => {
    assert.strictEqual(usage.USAGE_SCHEMA_VERSION, 2, 'raised the loaded usage schema with the serialized flush + truthful shutdown result');
    assert.deepStrictEqual(observation.OUTCOME_VALUES, ['ok', 'empty', 'degraded', 'refused', 'error', 'unknown']);
    assert.deepStrictEqual(observation.SURFACE_VALUES, ['automatic', 'explicit', 'health', 'unknown']);
    assert.deepStrictEqual(observation.CLIENT_VALUES, ['claude', 'codex', 'gemini', 'cursor', 'opencode', 'dsh', 'unknown', 'supervisor']);
    assert.ok(observation.REASON_VALUES.includes('scope_not_permitted'));
    assert.ok(observation.REASON_VALUES.includes('recall_degraded'));
    assert.ok(!observation.REASON_VALUES.includes('http_503'), 'raw transport text is not a code');
  });

  it('counts failures separately, keeps distinct clients apart, and defaults a missing client', async () => {
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', ms: 5, ok: true });
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', ms: 7, ok: false });
    usage.recordToolCall({ tool: TOOL_A, client: 'codex', ms: 1, ok: true });
    usage.recordToolCall({ tool: TOOL_A, ms: 3, ok: true });

    const byClient = new Map(usage.peekToolCallDeltas().map((row) => [row.client, row]));
    assert.strictEqual(byClient.size, 3);
    assert.strictEqual(byClient.get('claude').calls, 2);
    assert.strictEqual(byClient.get('claude').errors, 1);
    assert.strictEqual(byClient.get('claude').total_ms, 12);
    assert.strictEqual(byClient.get('codex').calls, 1);
    // A missing client is an explicit `unknown` label, never an empty-string key.
    assert.strictEqual(byClient.get('unknown').calls, 1);
    assert.ok(!byClient.has(''), 'no historical-style blank-client key is minted for a new call');
  });

  it('writes nothing on a second (empty) flush', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 3 });
    let writes = 0;
    usage.setUsageWriter(async () => { writes += 1; return 1; });

    assert.strictEqual(await usage.flushNow(), 1);
    assert.strictEqual(await usage.flushNow(), 0, 'nothing accumulated ⇒ nothing written');
    assert.strictEqual(writes, 1, 'the writer is not called for an empty flush');
  });

  it('ignores a missing tool name and a bad ms without throwing', () => {
    assert.doesNotThrow(() => usage.recordToolCall({}));
    assert.doesNotThrow(() => usage.recordToolCall({ tool: TOOL_A, ms: 'nonsense', ok: true }));
    assert.deepStrictEqual(usage.peekToolCallDeltas(), [{ day: usage.utcDay(), tool: TOOL_A, client: 'unknown', calls: 1, errors: 0, total_ms: 0 }]);
  });

  it('keeps BOTH aggregates when the writer fails, including calls that arrive mid-flush', async () => {
    usage.recordToolCall({ tool: TOOL_B, surface: 'automatic', ms: 9, ok: true, outcome: 'degraded', reason: 'recall_degraded' });
    usage.recordToolCall({ tool: TOOL_B, surface: 'automatic', ms: 1, ok: false, outcome: 'error', reason: 'transport' });
    usage.setUsageWriter(async () => {
      // A concurrent arrival while the write is in flight — it must ADD to the merged-back
      // deltas, not overwrite them.
      usage.recordToolCall({ tool: TOOL_B, surface: 'automatic', ms: 5, ok: true, outcome: 'degraded', reason: 'recall_degraded' });
      throw new Error('owner worker unavailable');
    });

    await assert.rejects(() => usage.flushNow(), /owner worker unavailable/);
    const kept = usage.peekToolCallDeltas();
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].calls, 3, 'the failed deltas are merged back, not lost');
    assert.strictEqual(kept[0].errors, 1);
    assert.strictEqual(kept[0].total_ms, 15);

    const keptBuckets = usage.peekToolOutcomeDeltas().sort((a, b) => b.calls - a.calls);
    assert.deepStrictEqual(
      keptBuckets.map(({ outcome, reason, calls, total_ms }) => ({ outcome, reason, calls, total_ms })),
      [
        { outcome: 'degraded', reason: 'recall_degraded', calls: 2, total_ms: 14 },
        { outcome: 'error', reason: 'transport', calls: 1, total_ms: 1 },
      ],
      'both semantic buckets survive the failed flush, with the mid-flush call added',
    );

    usage.setUsageWriter(async (rows) => rows.length);
    assert.strictEqual(await usage.flushNow(), 1);
    assert.deepStrictEqual(usage.peekToolCallDeltas(), []);
    assert.deepStrictEqual(usage.peekToolOutcomeDeltas(), []);
  });

  it('records semantic outcomes independently of RPC success', () => {
    // A protocol success with a degraded domain answer: legacy errors 0, bucket degraded.
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 4, ok: true, outcome: 'degraded', reason: 'recall_degraded' });
    // A typed domain refusal: still a successful RPC (ok:true), never a transport error.
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 1, ok: true, outcome: 'refused', reason: 'scope_not_permitted' });
    // A genuine transport failure: legacy error AND an error bucket.
    usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 2, ok: false, outcome: 'error', reason: 'timeout-is-not-a-code' });

    const legacy = usage.peekToolCallDeltas();
    assert.strictEqual(legacy.length, 1);
    assert.strictEqual(legacy[0].calls, 3);
    assert.strictEqual(legacy[0].errors, 1, 'only the real transport failure is a legacy error');

    const buckets = usage.peekToolOutcomeDeltas();
    assert.strictEqual(buckets.length, 3);
    const byOutcome = new Map(buckets.map((row) => [row.outcome, row]));
    assert.deepStrictEqual(
      { ...byOutcome.get('degraded'), calls: undefined, total_ms: undefined },
      { day: usage.utcDay(), tool: TOOL_A, client: 'claude', surface: 'explicit', outcome: 'degraded', reason: 'recall_degraded', calls: undefined, total_ms: undefined },
    );
    assert.strictEqual(byOutcome.get('refused').reason, 'scope_not_permitted');
    // Arbitrary text is not a code: it collapses to `other` rather than becoming a key.
    assert.strictEqual(byOutcome.get('error').reason, 'other');
  });

  it('collapses arbitrary tool/client/surface/reason values onto fixed keys (bounded cardinality)', () => {
    for (const tool of ['not_a_tool', 'another_bogus_name', TOOL_A]) {
      usage.recordToolCall({ tool, client: 'some-future-client', surface: 'weird-surface', ms: 1, ok: true, outcome: 'made-up', reason: { message: 'raw provider text' } });
    }
    const legacy = usage.peekToolCallDeltas();
    assert.strictEqual(legacy.length, 2, 'two arbitrary names ⇒ ONE unknown_tool key plus the real tool');
    const unknownLegacy = legacy.find((row) => row.tool === 'unknown_tool');
    assert.strictEqual(unknownLegacy.calls, 2);
    assert.strictEqual(unknownLegacy.client, 'unknown');

    const buckets = usage.peekToolOutcomeDeltas();
    assert.strictEqual(buckets.length, 2, 'arbitrary labels never mint extra bucket keys');
    const unknownBucket = buckets.find((row) => row.tool === 'unknown_tool');
    assert.deepStrictEqual(
      { client: unknownBucket.client, surface: unknownBucket.surface, outcome: unknownBucket.outcome, reason: unknownBucket.reason },
      { client: 'unknown', surface: 'unknown', outcome: 'unknown', reason: 'other' },
    );
  });

  it('normalizes observation helpers to the closed vocabularies', () => {
    assert.strictEqual(observation.normalizeTool(TOOL_A), TOOL_A);
    assert.strictEqual(observation.normalizeTool('nope'), 'unknown_tool');
    assert.strictEqual(observation.normalizeClient('supervisor'), 'supervisor');
    assert.strictEqual(observation.normalizeClient('ctm'), 'unknown');
    assert.strictEqual(observation.normalizeSurface('health'), 'health');
    assert.strictEqual(observation.normalizeSurface(null), 'unknown');
    assert.strictEqual(observation.normalizeOutcome('refused'), 'refused');
    assert.strictEqual(observation.normalizeOutcome('OK'), 'unknown');
    assert.strictEqual(observation.normalizeReason('deadline'), 'deadline');
    assert.strictEqual(observation.normalizeReason('http_503'), 'other');
    assert.strictEqual(observation.normalizeReason(['scope_not_permitted']), 'other');
    assert.strictEqual(observation.normalizeReason(undefined), '');
    assert.strictEqual(observation.normalizeReason(''), '');
  });

  it('derives outcomes from result SHAPE only, never from text', () => {
    assert.deepStrictEqual(observation.observeToolResult({ status: 'ok' }), { outcome: 'ok', reason: '' });
    assert.deepStrictEqual(observation.observeToolResult({ status: 'empty', reason: 'not_found' }), { outcome: 'empty', reason: 'not_found' });
    assert.deepStrictEqual(observation.observeToolResult({ status: 'degraded', reason: 'recall_degraded' }), { outcome: 'degraded', reason: 'recall_degraded' });
    assert.deepStrictEqual(observation.observeToolResult({ status: 'refused', reason: 'scope_not_permitted' }), { outcome: 'refused', reason: 'scope_not_permitted' });
    assert.deepStrictEqual(observation.observeToolResult({ status: 'error' }), { outcome: 'error', reason: '' });
    // Explicit error precedence.
    assert.deepStrictEqual(observation.observeToolResult({}, { unknownTool: true }), { outcome: 'error', reason: 'unknown_tool' });
    assert.deepStrictEqual(observation.observeToolResult(null, { thrown: true }), { outcome: 'error', reason: 'exception' });
    assert.deepStrictEqual(observation.observeToolResult({ isError: true, status: 'ok' }), { outcome: 'error', reason: 'tool_error' });
    assert.deepStrictEqual(observation.observeToolResult({}, { isError: true }), { outcome: 'error', reason: 'tool_error' });
    // No verdict is invented: an untyped ok:false, a text blob or a nested payload stays unknown.
    assert.deepStrictEqual(observation.observeToolResult({ ok: false }), { outcome: 'unknown', reason: '' });
    assert.deepStrictEqual(observation.observeToolResult({ content: [{ type: 'text', text: 'Error: refused' }] }), { outcome: 'unknown', reason: '' });
    assert.deepStrictEqual(observation.observeToolResult({ result: { status: 'ok' } }), { outcome: 'unknown', reason: '' });
    assert.deepStrictEqual(observation.observeToolResult(undefined), { outcome: 'unknown', reason: '' });
    // An unrecognised status is not guessed at, but its reason code is still normalized.
    assert.deepStrictEqual(observation.observeToolResult({ status: 'weird', reason: 'transport' }), { outcome: 'unknown', reason: 'transport' });
  });

  it('captures the tool vocabulary exactly once and never widens it', () => {
    const original = contract.MCP_TOOLS;
    assert.strictEqual(observation.configureToolVocabulary(original), original, 'the ORIGINAL array is returned unchanged');
    const later = [{ name: 'injected_tool' }];
    assert.strictEqual(observation.configureToolVocabulary(later), later, 'a later call returns its own input');
    // The already-configured vocabulary wins, so a later call cannot add a key.
    assert.strictEqual(observation.normalizeTool('injected_tool'), 'unknown_tool');
    assert.strictEqual(observation.normalizeTool(TOOL_A), TOOL_A);
  });
});

// The transport completion owner and the bounded telemetry-label reader
// (lib/mcp-usage-dispatch.js). This is the pure matrix; the ACTUAL dispatcher seam (formatter
// throw, unknown tool, the real tools/call return) is exercised in
// tests-integration/mcp-session-memory.test/init/02.js against a live brain fixture.
describe('mcp-usage-dispatch completion + requestContext', () => {
  const dispatch = require('../lib/mcp-usage-dispatch');

  function completion(overrides = {}) {
    const records = [];
    const complete = dispatch.createToolCallCompletion({
      tool: TOOL_A,
      context: { memoryTelemetry: { client: 'codex', surface: 'automatic' } },
      recordToolCall: (record) => records.push(record),
      ...overrides,
    });
    return { complete, records };
  }

  it('records exactly once per invocation and returns the exact envelope reference', () => {
    const { complete, records } = completion();
    const envelope = { response: { jsonrpc: '2.0', id: 1, result: { status: 'ok' } } };
    assert.strictEqual(complete({ status: 'ok' }, envelope), envelope);
    assert.strictEqual(complete({ status: 'ok' }, envelope), envelope, 'a second completion is a no-op');
    assert.strictEqual(records.length, 1);
    assert.deepStrictEqual(records[0], {
      tool: TOOL_A, client: 'codex', surface: 'automatic', ms: records[0].ms, ok: true, outcome: 'ok', reason: '',
    });
    assert.ok(Number.isInteger(records[0].ms) && records[0].ms >= 0, 'ms is a monotonic non-negative integer');
  });

  it('classifies thrown and unknown-tool completions as errors, never as successes', () => {
    // The FLAGS decide the legacy transport verdict — a NON-NULL raw result must not make a
    // thrown/unknown-tool completion look like an RPC success.
    const raw = { status: 'ok' };
    const thrown = completion();
    thrown.complete(raw, { response: {} }, { thrown: true });
    assert.deepStrictEqual(thrown.records[0], {
      tool: TOOL_A, client: 'codex', surface: 'automatic', ms: thrown.records[0].ms, ok: false, outcome: 'error', reason: 'exception',
    });
    const unknown = completion();
    unknown.complete(raw, { response: {} }, { unknownTool: true });
    assert.equal(unknown.records[0].ok, false);
    assert.equal(unknown.records[0].outcome, 'error');
    assert.equal(unknown.records[0].reason, 'unknown_tool');
    // A typed DOMAIN refusal with no throw keeps its RPC success: semantic and protocol outcomes are
    // independent, and the legacy `errors` counter must not move for a `refused` domain answer.
    const domain = completion();
    domain.complete({ status: 'refused', reason: 'scope_not_permitted' }, { response: {} });
    assert.equal(domain.records[0].ok, true, 'a typed domain refusal is still an RPC success');
    assert.equal(domain.records[0].outcome, 'refused');
    assert.equal(domain.records[0].reason, 'scope_not_permitted');
    // An isError result WITHOUT a throw is a semantic tool error that keeps the legacy RPC success
    // (`ok: true`): protocol success and domain success are separate facts, so only the outcome/reason
    // move — never the legacy transport verdict.
    const isError = completion();
    isError.complete({ isError: true }, { response: {} });
    assert.equal(isError.records[0].ok, true, 'no throw: the legacy verdict is unchanged');
    assert.equal(isError.records[0].outcome, 'error');
    assert.equal(isError.records[0].reason, 'tool_error');
  });

  it('leaves the response untouched and stays silent when the recorder throws', () => {
    const { complete } = completion({ recordToolCall: () => { throw new Error('counter exploded'); } });
    const envelope = { response: { jsonrpc: '2.0', id: 2, result: { status: 'ok' } } };
    assert.strictEqual(complete({ status: 'ok' }, envelope), envelope);
  });

  it('collapses an unproven transport label to unknown instead of widening a metric key', () => {
    const { complete, records } = completion({
      context: { memoryTelemetry: { client: 'some-random-caller', surface: 'tools/call' } },
    });
    complete({ status: 'ok' }, { response: {} });
    assert.equal(records[0].client, 'unknown');
    assert.equal(records[0].surface, 'unknown');
  });

  describe('requestContext', () => {
    // A provably on-box request: loopback socket peer, loopback Host, no forwarding markers.
    const loopbackReq = (headers = {}) => ({
      headers: { host: '127.0.0.1', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    });

    it('invokes the caller-door bearer verdict exactly once and retains it verbatim', () => {
      let calls = 0;
      const ctx = dispatch.requestContext(loopbackReq({ 'x-memda-memory-client': 'claude', 'x-memda-memory-surface': 'explicit' }), () => {
        calls += 1;
        return true;
      });
      assert.equal(calls, 1, 'exactly one bearer check');
      assert.equal(ctx.bearerOk, true);
      assert.deepStrictEqual(ctx.memoryTelemetry, { client: 'claude', surface: 'explicit' });
    });

    it('honours no label without a valid bearer, even on loopback', () => {
      const ctx = dispatch.requestContext(
        loopbackReq({ 'x-memda-memory-client': 'claude', 'x-memda-memory-surface': 'explicit' }),
        () => false,
      );
      assert.equal(ctx.bearerOk, false);
      assert.deepStrictEqual(ctx.memoryTelemetry, { client: 'unknown', surface: 'unknown' });
    });

    it('honours no label off loopback, even with a valid bearer', () => {
      const ctx = dispatch.requestContext({
        headers: { host: '10.0.0.5', 'x-memda-memory-client': 'claude', 'x-memda-memory-surface': 'automatic' },
        socket: { remoteAddress: '10.0.0.5' },
      }, () => true);
      assert.equal(ctx.bearerOk, true);
      assert.deepStrictEqual(ctx.memoryTelemetry, { client: 'unknown', surface: 'unknown' });
    });

    it('collapses arrays, comma-joined duplicates and unrecognised values to unknown', () => {
      const bearer = () => true;
      assert.deepStrictEqual(dispatch.requestContext(loopbackReq({
        'x-memda-memory-client': ['claude', 'codex'], 'x-memda-memory-surface': 'health',
      }), bearer).memoryTelemetry, { client: 'unknown', surface: 'health' });
      assert.deepStrictEqual(dispatch.requestContext(loopbackReq({
        'x-memda-memory-client': 'claude,codex', 'x-memda-memory-surface': 'explicit',
      }), bearer).memoryTelemetry, { client: 'unknown', surface: 'explicit' });
      assert.deepStrictEqual(dispatch.requestContext(loopbackReq({
        'x-memda-memory-client': 'not-a-client', 'x-memda-memory-surface': 'not-a-surface',
      }), bearer).memoryTelemetry, { client: 'unknown', surface: 'unknown' });
      assert.deepStrictEqual(dispatch.requestContext(loopbackReq(), bearer).memoryTelemetry,
        { client: 'unknown', surface: 'unknown' }, 'an absent label is unknown');
    });
  });
});

describe('brain/mcp-usage-store writer + reads', () => {
  it('writes both aggregates through the real store, in one call, and reads them back', async () => {
    const db = freshDb();
    try {
      const store = storeOn(db);
      usage.setUsageWriter((rows, outcomeRows) => store.upsertMcpToolUsage(rows, outcomeRows));
      usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 10, ok: true, outcome: 'degraded', reason: 'recall_degraded' });
      usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 5, ok: false, outcome: 'error', reason: 'transport' });
      await usage.flushNow();
      assert.deepStrictEqual(
        db.prepare('SELECT day, tool, client, calls, errors, total_ms FROM mcp_tool_usage').all(),
        [{ day: usage.utcDay(), tool: TOOL_A, client: 'claude', calls: 2, errors: 1, total_ms: 15 }],
        'the legacy row keeps its exact historical shape',
      );
      assert.deepStrictEqual(
        db.prepare('SELECT surface, outcome, reason, calls, total_ms FROM mcp_tool_outcomes ORDER BY outcome').all(),
        [
          { surface: 'explicit', outcome: 'degraded', reason: 'recall_degraded', calls: 1, total_ms: 10 },
          { surface: 'explicit', outcome: 'error', reason: 'transport', calls: 1, total_ms: 5 },
        ],
      );
      const read = store.getMcpToolUsage({ days: 30 });
      assert.deepStrictEqual(read.rows, [{ tool: TOOL_A, calls: 2, errors: 1, total_ms: 15, avg_ms: 8 }]);
      assert.deepStrictEqual(read.breakdown, [
        { tool: TOOL_A, client: 'claude', surface: 'explicit', outcome: 'degraded', reason: 'recall_degraded', calls: 1, total_ms: 10 },
        { tool: TOOL_A, client: 'claude', surface: 'explicit', outcome: 'error', reason: 'transport', calls: 1, total_ms: 5 },
      ]);
    } finally {
      usage.setUsageWriter(null);
      db.close();
    }
  });

  it('commits both aggregates in ONE transaction: a failing bucket insert rolls the legacy write back', () => {
    // A BEFORE INSERT trigger aborts the SECOND statement in the transaction at RUN time
    // (a missing table would fail at prepare time and prove nothing). If the two aggregates
    // were written in separate transactions, the legacy row would already be committed.
    const db = freshDb();
    try {
      db.exec("CREATE TRIGGER fail_outcome_insert BEFORE INSERT ON mcp_tool_outcomes BEGIN SELECT RAISE(ABORT, 'injected bucket failure'); END");
      const store = storeOn(db);
      assert.throws(
        () => store.upsertMcpToolUsage(
          [{ day: '2026-11-08', tool: TOOL_A, client: 'claude', calls: 1, errors: 0, total_ms: 3 }],
          [{ day: '2026-11-08', tool: TOOL_A, client: 'claude', surface: 'explicit', outcome: 'ok', reason: '', calls: 1, total_ms: 3 }],
        ),
        /injected bucket failure/,
      );
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM mcp_tool_usage').get().n, 0,
        'the legacy insert is part of the same transaction and rolled back with it');
      assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM mcp_tool_outcomes').get().n, 0);
    } finally {
      db.close();
    }
  });

  it('accepts the legacy single-array call and keeps the window inclusive of today', () => {
    const db = freshDb();
    try {
      const store = storeOn(db);
      const fixed = Date.UTC(2026, 9, 18, 12, 0, 0);
      const day = (ms) => new Date(ms).toISOString().slice(0, 10);
      assert.strictEqual(store.upsertMcpToolUsage([
        { day: day(fixed), tool: TOOL_A, client: 'claude', calls: 1, errors: 0, total_ms: 1 },
        { day: day(fixed - 29 * 86400000), tool: TOOL_A, client: 'claude', calls: 2, errors: 0, total_ms: 2 },
        { day: day(fixed - 30 * 86400000), tool: TOOL_A, client: 'claude', calls: 4, errors: 0, total_ms: 4 },
      ]), 3, 'a legacy single-array call still works (no bucket rows required)');

      const window30 = store.getMcpToolUsage({ days: 30, now: fixed });
      assert.strictEqual(window30.since_day, '2026-09-19');
      assert.deepStrictEqual(window30.rows, [{ tool: TOOL_A, calls: 3, errors: 0, total_ms: 3, avg_ms: 1 }],
        'today is inclusive and the boundary day 30 days back is excluded');
      assert.deepStrictEqual(window30.breakdown, [], 'no bucket rows ⇒ an empty diagnostic page, not an error');
      assert.strictEqual(store.getMcpToolUsage({ days: 31, now: fixed }).rows[0].calls, 7);
      assert.strictEqual(store.getMcpToolUsage({ days: 90, now: fixed }).since_day, '2026-07-21');
      assert.strictEqual(store.getMcpToolUsage({ days: 0, now: fixed }).since_day, '2026-10-18', 'clamped to 1 day');
      assert.strictEqual(store.getMcpToolUsage({ days: 500, now: fixed }).since_day, '2026-07-21', 'clamped to 90 days');
    } finally {
      db.close();
    }
  });

  it('bounds the diagnostic breakdown at 1000 grouped rows without truncating the legacy totals', () => {
    const db = freshDb();
    try {
      const store = storeOn(db);
      const rows = [];
      const buckets = [];
      for (let i = 0; i < 1200; i += 1) {
        rows.push({ day: '2026-11-08', tool: TOOL_A, client: 'claude', calls: 1, errors: 0, total_ms: 1 });
        buckets.push({ day: '2026-11-08', tool: TOOL_A, client: 'claude', surface: 'explicit', outcome: 'ok', reason: `r${i}`, calls: 1, total_ms: 1 });
      }
      store.upsertMcpToolUsage(rows, buckets);
      const read = store.getMcpToolUsage({ days: 30, now: Date.UTC(2026, 10, 8, 12, 0, 0) });
      assert.strictEqual(read.breakdown.length, 1000, 'the page bound is explicit');
      assert.strictEqual(read.rows[0].calls, 1200, 'legacy totals are never truncated by the bound');
      assert.strictEqual(read.rows[0].total_ms, 1200);
    } finally {
      db.close();
    }
  });
});

// stop() now resolves to the fixed truthful shape
// {state, flushed_rows, pending_rows, pending_calls, lost_tail_unknown, reason} — a
// failed final attempt reports `pending` with lost_tail_unknown, never a fake 0.
const FLUSHED = (flushedRows) => ({
  state: 'flushed', flushed_rows: flushedRows, pending_rows: 0, pending_calls: 0, lost_tail_unknown: false, reason: null,
});

describe('mcp-usage flushNow serialization', () => {
  it('joins concurrent callers onto ONE in-flight write instead of overlapping', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    let writes = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    usage.setUsageWriter(async (rows) => { writes += 1; await gate; return rows.length; });

    const first = usage.flushNow();
    const second = usage.flushNow();
    assert.strictEqual(second, first, 'the second caller joins the SAME in-flight promise');
    release();
    assert.strictEqual(await first, 1);
    assert.strictEqual(await second, 1);
    assert.strictEqual(writes, 1, 'never an overlapping write');
  });

  it('keeps the explicit caller failure (and its additive merge-back) for flushNow()', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    let fail = true;
    usage.setUsageWriter(async (rows) => {
      if (fail) { fail = false; usage.recordToolCall({ tool: TOOL_B, ms: 3 }); throw new Error('owner worker unavailable'); }
      return rows.length;
    });
    await assert.rejects(() => usage.flushNow(), /owner worker unavailable/);
    const rows = usage.peekToolCallDeltas();
    assert.strictEqual(rows.length, 2, 'the failed snapshot merged back additively WITH the mid-flight arrival');
    assert.strictEqual(rows.reduce((n, row) => n + row.calls, 0), 2);
  });

  it('a SYNCHRONOUS writer throw clears in-flight, so the next flush really retries (regression)', async () => {
    // Before the fix the writer ran inline, so a sync throw settled the flush while
    // `_inFlight` was still null: the cleanup had nothing to clear and the module was
    // left holding an already-rejected promise, so every later flush rejoined a dead
    // write and the merged-back deltas were never retried.
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    let calls = 0;
    usage.setUsageWriter(() => { calls += 1; throw new Error('synchronous writer failure'); });
    await assert.rejects(() => usage.flushNow(), /synchronous writer failure/);
    await assert.rejects(() => usage.flushNow(), /synchronous writer failure/);
    assert.strictEqual(calls, 2, 'the second flush must reach the writer, not a cached rejection');
    assert.strictEqual(usage.peekToolCallDeltas().reduce((n, row) => n + row.calls, 0), 1, 'and the delta is still owed');
  });

  it('a writer that reenters flushNow() joins the current promise and starts no second write', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    let writes = 0;
    let reentrant = null;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    usage.setUsageWriter(async (rows) => {
      writes += 1;
      // Not awaited: joining an in-flight promise is not self-await, it is the guard
      // against a writer that recurses into the module it is servicing.
      reentrant = usage.flushNow();
      await gate;
      return rows.length;
    });
    const first = usage.flushNow();
    release();
    assert.strictEqual(await first, 1);
    assert.strictEqual(reentrant, first, 'the reentrant call joined the SAME in-flight write');
    assert.strictEqual(writes, 1, 'never an overlapping write');
  });
});

describe('mcp-usage startMcpUsageFlusher', () => {
  it('flushes on its interval and reports the truthful final result from stop()', async () => {
    const written = [];
    usage.recordToolCall({ tool: TOOL_A, ms: 4 });
    const stop = usage.startMcpUsageFlusher({
      intervalMs: 10,
      writer: async (rows) => { written.push(...rows); return rows.length; },
    });

    const result = await stop();
    assert.deepStrictEqual(result, FLUSHED(1), 'stop() flushes whatever accumulated, and says so');
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0].tool, TOOL_A);
    assert.strictEqual(stop(), stop(), 'a repeated stop() returns the SAME completion promise');
    assert.strictEqual(await stop(), result, 'and the same result object');
  });

  it('does not keep the process alive (unref) and reports a failed final attempt as pending, never 0', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 1 });
    const stop = usage.startMcpUsageFlusher({ intervalMs: 5, writer: async () => { throw new Error('nope'); } });
    const result = await stop();
    assert.deepStrictEqual(result, {
      state: 'pending', flushed_rows: 0, pending_rows: 2, pending_calls: 1, lost_tail_unknown: true, reason: 'writer_failed',
    }, 'a rejected write is ambiguous, so the tail is unknown and the deltas are kept');
    assert.strictEqual(usage.peekToolCallDeltas().length, 1, 'the failed final attempt keeps its deltas');
  });

  it('joins an in-flight flush (success) and then writes the arrivals it left behind', async () => {
    const writes = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    usage.setUsageWriter(async (rows) => { writes.push(rows); await gate; return rows.length; });
    const stop = usage.startMcpUsageFlusher({ intervalMs: 60000 });
    const inFlight = usage.flushNow();
    usage.recordToolCall({ tool: TOOL_B, ms: 3 });
    release();
    assert.strictEqual(await inFlight, 1);

    const result = await stop();
    assert.deepStrictEqual(result, FLUSHED(1));
    assert.deepStrictEqual(writes.map((rows) => rows[0].tool), [TOOL_A, TOOL_B], 'the arrival lands in the ONE final attempt');
  });

  it('joins an in-flight flush that FAILED and writes the restored deltas exactly once', async () => {
    let fail = true;
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    usage.setUsageWriter(async (rows) => {
      if (fail) { fail = false; throw new Error('owner worker unavailable'); }
      return rows.length;
    });
    const stop = usage.startMcpUsageFlusher({ intervalMs: 60000 });
    const inFlight = usage.flushNow();
    usage.recordToolCall({ tool: TOOL_B, ms: 3 });
    await assert.rejects(() => inFlight, /owner worker unavailable/);

    const result = await stop();
    assert.deepStrictEqual(result, FLUSHED(2), 'the restored delta and the mid-flight arrival are both written');
    assert.deepStrictEqual(usage.peekToolCallDeltas(), []);
    assert.deepStrictEqual(usage.peekToolOutcomeDeltas(), []);
  });

  it('logs a fixed reason and counts, never the writer exception text', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      usage.recordToolCall({ tool: TOOL_A, ms: 1 });
      usage.setUsageWriter(async () => { throw new Error('SECRET-writer-token'); });
      const result = await usage.startMcpUsageFlusher({ intervalMs: 1000 })();
      assert.strictEqual(result.state, 'pending');
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.length >= 1, 'the failure is reported');
    assert.ok(warnings.every((line) => !line.includes('SECRET-writer-token')), 'never the exception text');
    assert.ok(
      warnings.some((line) => line.includes('reason=writer_failed') && line.includes('pending_calls=1')),
      `fixed reason + counts only: ${warnings.join(' | ')}`,
    );
  });

  it('reports pending (tail_arrived_during_flush) when calls land DURING the final write', async () => {
    usage.recordToolCall({ tool: TOOL_A, ms: 2 });
    let enteredResolve;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    let releaseFinal;
    const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
    usage.setUsageWriter(async (rows) => { enteredResolve(); await finalGate; return rows.length; });
    const stop = usage.startMcpUsageFlusher({ intervalMs: 60000 });

    const stopping = stop();          // the ONE final attempt, blocked inside the writer
    await entered;                    // causal barrier: the write is in flight
    usage.recordToolCall({ tool: TOOL_B, ms: 3 });
    releaseFinal();

    const result = await stopping;
    assert.deepStrictEqual(result, {
      state: 'pending', flushed_rows: 1, pending_rows: 2, pending_calls: 1, lost_tail_unknown: true, reason: 'tail_arrived_during_flush',
    }, 'a write that succeeded while calls landed cannot be reported as flushed');
    assert.strictEqual(stop(), stopping, 'stop stays one idempotent promise');
    assert.strictEqual(await stop(), result, 'and one result');
    assert.strictEqual(usage.peekToolCallDeltas().reduce((n, row) => n + row.calls, 0), 1, 'the arrived tail is retained, never silently dropped');
  });

  it('beginShutdown() is a synchronous, repeatable pause that starts no write; the later stop flushes once', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const written = [];
    usage.recordToolCall({ tool: TOOL_A, ms: 4 });
    const stop = usage.startMcpUsageFlusher({
      intervalMs: 1000,
      writer: async (rows) => { written.push(...rows); return rows.length; },
    });

    stop.beginShutdown();
    stop.beginShutdown();                       // repeatable
    t.mock.timers.tick(5000);                   // interval ticks after the pause
    assert.strictEqual(written.length, 0, 'no periodic write can start after beginShutdown()');
    assert.strictEqual(usage.peekToolCallDeltas().length, 1, 'nor is the pending delta written early');

    usage.recordToolCall({ tool: TOOL_B, ms: 5 });   // arrives after the pause
    const result = await stop();
    assert.deepStrictEqual(result, FLUSHED(2), 'the later stop writes the final accumulated rows exactly once');
    assert.deepStrictEqual(written.map((row) => row.tool), [TOOL_A, TOOL_B]);
    t.mock.timers.tick(5000);
    assert.strictEqual(written.length, 2, 'stop leaves no timer behind');
  });

  it('flushes on the timer without an explicit stop()', async (t) => {
    // Drive the interval with the mock clock instead of sleeping on the wall
    // clock, so this cannot flake under load and needs no hardcoded delay.
    t.mock.timers.enable({ apis: ['setInterval'] });
    const seen = [];
    let resolveFlushed;
    const flushed = new Promise((resolve) => { resolveFlushed = resolve; });
    const stop = usage.startMcpUsageFlusher({
      intervalMs: 1000,
      writer: async (rows) => { seen.push(...rows); resolveFlushed(); return rows.length; },
    });
    usage.recordToolCall({ tool: TOOL_B, ms: 2 });
    t.mock.timers.tick(1000);
    await flushed;
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].calls, 1);
    await stop();
  });
});

// The COHESIVE lifecycle the daemon actually runs — the one
// factory starts the real flusher and returns the shutdown owner, so main() never
// re-inlines the writer wiring. This drives the REAL startMcpUsageShutdown with no
// HTTP server (admission is absent, not failed) and a fake owner-writer bridge: no
// DB, no initDb, no service boot, no real clock.
describe('mcp-usage startMcpUsageShutdown (cooperative lifecycle)', () => {
  it('starts the real flusher, writes the canonical op + BOTH deltas, and closes its timer', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const writes = [];
    const shutdown = require('../lib/mcp-usage-shutdown').startMcpUsageShutdown(null, async (op, rows, outcomeRows) => {
      writes.push({ op, rows, outcomeRows });
      return rows.length;
    });

    usage.recordToolCall({ tool: TOOL_A, client: 'claude', surface: 'explicit', ms: 4, ok: true, outcome: 'degraded', reason: 'recall_degraded' });
    const drained = shutdown.begin();                 // synchronous pause + the ONE admission close
    assert.strictEqual(shutdown.drain(), drained, 'begin() hands back the one captured drain promise');
    t.mock.timers.tick(60000);
    assert.strictEqual(writes.length, 0, 'begin() stops the real interval before any write');

    const flushed = await shutdown.flush();
    assert.deepStrictEqual(flushed, FLUSHED(1), 'the final stop reports what it actually wrote');
    assert.deepStrictEqual(writes.map((w) => w.op), ['upsertMcpToolUsage'], 'the canonical owner op');
    assert.strictEqual(writes[0].rows.length, 1);
    assert.strictEqual(writes[0].rows[0].tool, TOOL_A);
    assert.strictEqual(writes[0].outcomeRows.length, 1, 'the semantic delta rides the SAME call');
    assert.strictEqual(writes[0].outcomeRows[0].outcome, 'degraded');

    assert.deepStrictEqual(shutdown.report([{ name: 'telemetry_flush' }]), FLUSHED(1), 'an unconfirmed drain is never reported, but an absent server is not a failure');
    t.mock.timers.tick(120000);
    assert.strictEqual(writes.length, 1, 'flush leaves no real timer behind');
  });
});
