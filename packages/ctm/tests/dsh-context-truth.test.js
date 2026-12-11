'use strict';

// Tests for the ACP `usage_update` context read.
//
// The ACP `usage_update` payloads are read straight off the golden wire fixture so a wire change
// shows up here instead of in a hand-copied literal. No child process is spawned, no real DB and
// no real recorder is used (both are injected) and nothing is written to disk.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createDshContextTruth, buildDshContextBadge, DSH_CONTEXT_SOURCE } = require('../lib/acp/dsh-context-truth');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');
const ACP_SESSION_ID = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';
const CTM_SESSION_ID = 'ctm-dsh-context-truth';

// The golden exchange, read off the fixture rather than re-typed.
function goldenUsageUpdates() {
  return fs.readFileSync(FIXTURE_PATH, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((record) => record.msg && record.msg.method === 'session/update')
    .map((record) => record.msg.params.update)
    .filter((update) => update && update.sessionUpdate === 'usage_update');
}

const GOLDEN_USAGE_UPDATES = goldenUsageUpdates();

function fakeSession(overrides = {}) {
  return {
    id: CTM_SESSION_ID,
    agentType: 'dsh',
    agentSessionId: ACP_SESSION_ID,
    model_id: 'deepseek-v4p1-flash',
    ...overrides,
  };
}

// Recording sinks: the runtime-truth recorder, the exact-session-token writer and the diagnostic sink
// are all injected, so nothing here touches a real db or the real server helpers.
function rig(overrides = {}) {
  const records = [];
  const diagnostics = [];
  const deps = {
    recordRuntimeTokenUsage: (db, input) => { records.push({ db, input }); return { payload: input }; },
    db: { name: 'fake-db' },
    recordDiagnostic: (sessionId, event, details) => { diagnostics.push({ sessionId, event, details }); },
    now: () => 1_700_000_000_000,
    ...overrides,
  };
  return { truth: createDshContextTruth(deps), records, diagnostics, deps };
}

function inputs(records) {
  return records.map((record) => record.input);
}

describe('dsh context truth — ACP usage_update becomes runtime context truth', () => {
  test('the fixture carries exactly two usage_update snapshots (guards this suite against a fixture change)', () => {
    assert.equal(GOLDEN_USAGE_UPDATES.length, 2);
    assert.deepEqual(GOLDEN_USAGE_UPDATES.map((u) => u.used), [5815, 5837]);
    assert.deepEqual(GOLDEN_USAGE_UPDATES.map((u) => u.size), [131072, 131072]);
  });

  test('each usage_update records contextTokens/contextWindow with adapter dsh and the dsh source', () => {
    const { truth, records } = rig();
    const session = fakeSession();
    for (const update of GOLDEN_USAGE_UPDATES) truth.onUsageUpdate(session, update);

    assert.equal(records.length, 2);
    const [first, second] = inputs(records);
    assert.equal(first.ctmSessionId, CTM_SESSION_ID);
    assert.equal(first.agentSessionId, ACP_SESSION_ID);
    assert.equal(first.adapter, 'dsh');
    assert.equal(first.provider, 'dsh');
    assert.equal(first.model, 'deepseek-v4p1-flash');
    assert.equal(first.contextTokens, 5815);
    assert.equal(first.contextWindow, 131072);
    assert.equal(first.exact, true);
    assert.equal(first.source, 'dsh-usage-update');
    assert.equal(first.source, DSH_CONTEXT_SOURCE);
    assert.equal(first.idempotencyKey, `dsh-usage-update:${CTM_SESSION_ID}:5815:131072:deepseek-v4p1-flash`);
    assert.equal(second.contextTokens, 5837);
    assert.equal(second.contextWindow, 131072);
    // ACP has no cumulative count on the wire: no fabricated total, no cost.
    assert.equal('totalTokens' in first, false);
    assert.equal('cumulativeTotal' in first, false);
    assert.equal('costUsd' in first, false);
  });

  test('an identical repeat writes nothing (per-session signature)', () => {
    const { truth, records } = rig();
    const session = fakeSession();
    truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[0]);
    truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[0]);
    assert.equal(records.length, 1);

    // A different session with the same numbers is its own signature, not a duplicate.
    truth.onUsageUpdate(fakeSession({ id: 'ctm-other' }), GOLDEN_USAGE_UPDATES[0]);
    assert.equal(records.length, 2);
    // ... and a real change through the same session still records.
    truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[1]);
    assert.equal(records.length, 3);
  });

  test('used: 0 (the 0/0 guard) writes nothing', () => {
    const { truth, records } = rig();
    const session = fakeSession();
    assert.equal(truth.onUsageUpdate(session, { sessionUpdate: 'usage_update', used: 0, size: 131072 }), null);
    assert.equal(truth.onUsageUpdate(session, { sessionUpdate: 'usage_update', used: 0, size: 0 }), null);
    assert.equal(truth.onUsageUpdate(session, { sessionUpdate: 'usage_update', used: -5, size: 131072 }), null);
    assert.equal(records.length, 0);
  });

  test('a non-usage update (and a malformed one) writes nothing', () => {
    const { truth, records } = rig();
    const session = fakeSession();
    for (const update of [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
      { sessionUpdate: 'tool_call', toolCallId: 't1' },
      { sessionUpdate: 'config_option_update', configOptions: [] },
      {},
      null,
      undefined,
    ]) {
      assert.equal(truth.onUsageUpdate(session, update), null);
    }
    assert.equal(truth.onUsageUpdate(null, GOLDEN_USAGE_UPDATES[0]), null);
    assert.equal(records.length, 0);
  });

  test('a throwing recorder reports a diagnostic and never throws', () => {
    const { truth, records, diagnostics } = rig({
      recordRuntimeTokenUsage: () => { throw new Error('db is closed'); },
    });
    const session = fakeSession();
    let result;
    assert.doesNotThrow(() => { result = truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[0]); });
    // The truth write failed, so nothing was recorded — but the harness DID report this context, so the
    // chip badge still reflects it (the failure is reported, not swallowed silently).
    assert.equal(records.length, 0);
    assert.equal(result && result.ctx, 5815);
    assert.equal(truth.badgeForSession(session).ctx, 5815);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].sessionId, CTM_SESSION_ID);
    assert.equal(diagnostics[0].event, 'dsh-usage-runtime-truth-record-failed');
    assert.equal(diagnostics[0].details.error, 'db is closed');
  });

  test('the recorded row carries counts only — no token/key-looking string and no extra field', () => {
    const { truth, records } = rig();
    const session = fakeSession();
    for (const update of GOLDEN_USAGE_UPDATES) truth.onUsageUpdate(session, update);

    const allowed = new Set([
      'ctmSessionId', 'agentSessionId', 'adapter', 'provider', 'model',
      'contextTokens', 'contextWindow', 'exact', 'source', 'createdAtMs', 'idempotencyKey',
    ]);
    for (const input of inputs(records)) {
      assert.deepEqual(Object.keys(input).filter((key) => !allowed.has(key)), []);
    }
    const serialized = JSON.stringify(inputs(records));
    assert.equal(/sk-[A-Za-z0-9_-]{10,}|Bearer\s|api[_-]?key|MEMDA|CTM_TOKEN/i.test(serialized), false);
    // The prompt text the harness saw never reaches this channel either.
    assert.equal(serialized.includes('agent_message_chunk'), false);
    assert.equal(serialized.includes('tool_call'), false);
  });

  test('without a db or recorder the call is still safe (deps are optional)', () => {
    const truth = createDshContextTruth({});
    const session = fakeSession();
    assert.doesNotThrow(() => truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[0]));
    assert.equal(truth.badgeForSession(session).ctx, 5815);
  });
});

describe('dsh context truth — the chip badge read', () => {
  test('badgeForSession returns the recorded used/size for a dsh session', () => {
    const { truth } = rig();
    const session = fakeSession();
    assert.equal(truth.badgeForSession(session), null); // nothing recorded yet

    for (const update of GOLDEN_USAGE_UPDATES) truth.onUsageUpdate(session, update);
    const badge = truth.badgeForSession(session);
    assert.ok(badge, 'a dsh session with a recorded usage_update must have a badge');
    // The last usage_update wins — the chip shows live context use, not the first snapshot.
    assert.equal(badge.ctx, 5837);
    assert.equal(badge.window, 131072);
    assert.equal(badge.ctxWindow, 131072);
    assert.equal(badge.label, '5.8k');
    assert.equal(badge.contextLabel, '5.8k');
    assert.equal(badge.ctxPct, 4);
    assert.equal(badge.pctLeftNative, 96);
    assert.equal(badge.exact, true);
    assert.equal(badge.source, 'dsh-usage-update');
    assert.equal(badge.provider, 'dsh');
    assert.equal(badge.model, 'deepseek-v4p1-flash');
    assert.equal(badge.suppressPct, false);
    assert.equal(badge.fidelity, 'native');
    assert.equal(badge.contextTokens, 5837);
  });

  test('the badge is the same shape the token-summary read path publishes (ctx/ctxWindow/label/ctxPct)', () => {
    const badge = buildDshContextBadge({ contextTokens: 5815, contextWindow: 131072, model: 'm', createdAtMs: 7 });
    for (const key of ['ctx', 'window', 'ctxWindow', 'label', 'contextLabel', 'cumulativeLabel', 'totalLabel', 'ctxPct', 'pctLeftNative', 'exact', 'fidelity', 'source', 'provider', 'suppressPct', 'headline', 'windowSource', 'created_at_ms']) {
      assert.ok(key in badge, `badge is missing ${key}`);
    }
    assert.equal(badge.created_at_ms, 7);
    assert.equal(badge.total, 0);
    assert.equal(badge.cumulativeTotal, 0);
    assert.equal(badge.headline, 'context');
    assert.equal(badge.windowSource, 'acp-usage-update');
  });

  test('a 0/0 or junk snapshot leaves any prior badge intact', () => {
    const { truth } = rig();
    const session = fakeSession();
    truth.onUsageUpdate(session, GOLDEN_USAGE_UPDATES[1]);
    truth.onUsageUpdate(session, { sessionUpdate: 'usage_update', used: 0, size: 0 });
    truth.onUsageUpdate(session, { sessionUpdate: 'tool_call', toolCallId: 't' });
    assert.equal(truth.badgeForSession(session).ctx, 5837);
  });
});

// The part that cannot be exercised without booting server.js: the wiring itself. The
// behaviour above is proved against the real module; these assertions are the source contract that the
// dsh ACP observer and the chip read path are actually connected to it (and stay connected).
describe('server.js wiring contract (why the wiring is a source contract, not a boot test)', () => {
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  test('the dsh runtime observer feeds every session update to the context-truth recorder', () => {
    assert.match(serverSource, /const \{ createDshContextTruth \} = require\('\.\/lib\/acp\/dsh-context-truth'\);/);
    assert.match(serverSource, /const _dshContextTruth = createDshContextTruth\(\{ recordRuntimeTokenUsage: runtimeContextTruth\.recordRuntimeTokenUsage,/);
    assert.match(serverSource, /if \(s\) _dshContextTruth\.onUsageUpdate\(s, update\);/);
    // The runtime is fed by the real ACP observer, on the line that already fans out to the transcript
    // writer and the prompt lane.
    assert.match(serverSource, /onUpdate: \(id, update\) => \{ const s = sessions\.get\(id\); if \(s && s\._dshTranscript\) s\._dshTranscript\.onUpdate\(update\); if \(s\) _dshContextTruth\.onUsageUpdate\(s, update\); dshPromptLane\.onUpdate\(id, update\); \},/);
  });

  test('the chip read path serves a dsh badge (request-safe broadcast + the Memda-style heartbeat bypass)', () => {
    // The request-safe serve is decorated exactly like the heartbeat
    // serve, so the dsh badge stays first in the chain inside _decorateTokenStale.
    assert.match(serverSource, /if \(opts\.requestSafe\) \{[\s\S]{0,600}?return heartbeatToken\._decorateTokenStale\(s, (?:S\.)?_dshContextTruth\.badgeForSession\(s\) \|\| s\._lastTokenSummary \|\| s\._lastRuntimeContextTruth \|\| null, agentType\);/);
    // dsh joins memda in BOTH halves of the bypass: the off-thread truth batch that primes
    // s._lastRuntimeContextTruth, and the memo that must enter _sessionTokenSummary regardless of
    // transcript signature (dsh has none).
    const widenings = serverSource.match(/agentType === 'memda' \|\| agentType === 'dsh'/g) || [];
    assert.equal(widenings.length, 2);
  });

  test('the wiring never reads process.env in the lib (the flag lint forbids it)', () => {
    const libSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'acp', 'dsh-context-truth.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '') // comments may TALK about process.env; only code may not read it
      .replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/process\.env/.test(libSource), false);
  });
});
