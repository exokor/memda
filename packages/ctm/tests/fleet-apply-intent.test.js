'use strict';

// The DETACHED half of a
// "restart when idle" intent — `tools/fleet-apply.js --idle-restart --intent <id>`. The helper —
// blocks until the gate clears, restarts CTM exactly once and never forced, maps the verdict to the
// intent state, and for scope `all` restarts Memda FIRST.
//
// The whole box is FAKED: an injected `fetch` serves the update gate, the restart POST and `/readyz`;
// an injected `sleep`; an injected `checkoutTip` (no git). No process, no port, no real clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fleetApply = require('../../../tools/fleet-apply');
const store = require('../lib/restart-intent');

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';

let tmpRoot = '';
let seq = 0;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-apply-intent-'));
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

function makeEnv(overrides = {}) {
  seq += 1;
  const env = {
    CTM_DATA_DIR: path.join(tmpRoot, `data-${seq}`),
    // Deliberately NOT 3456/3457 (the live CTM/Memda): the intent helper builds its URLs from this
    // value, so a regression that lets the wait fall through to the GLOBAL fetch (the bug where
    // `fetchImpl` was not forwarded) must fail with ECONNREFUSED rather than restart the real box.
    CTM_PORT: '34567',
    CTM_RESTART_INHIBITOR_DIR: path.join(tmpRoot, `reg-${seq}`, 'restart-inhibitors'),
    CTM_RESTART_LEDGER_PATH: path.join(tmpRoot, `ledger-${seq}.jsonl`),
    ...overrides,
  };
  fs.mkdirSync(env.CTM_DATA_DIR, { recursive: true });
  return env;
}

function jsonRes(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function makeState(env) {
  return {
    env, calls: [], gateReads: 0, ctmPosts: [], memdaPosts: [], expiredPosts: [], blockedPolls: 0,
    memdaStatus: 200, onSleep: null, ledgerRows: [],
    // The helper GETs `/api/restart/intent` on the target before any restart.
    // `intentId`/`intentState` shape the DEFAULT answer (the intent the test created); a queued
    // `intentResponses` entry wins for the one call it is queued for, so a test can make the check fail
    // before the wait, after it, or only at one of them.
    intentGets: [], intentResponses: [], intentId: null, intentState: 'waiting',
  };
}

function makeFetch(state) {
  return async (url, options = {}) => {
    const u = String(url);
    const method = (options.method || 'GET').toUpperCase();
    state.calls.push({ url: u, method, headers: options.headers || null });
    if (u.includes('/api/instance/update-gate')) {
      state.gateReads += 1;
      const blocked = state.gateReads <= state.blockedPolls;
      return jsonRes(200, blocked
        ? { ok: false, active_sessions: 1, blocking_sessions: [{ id: 's1', label: 'security', why: 'approval_wait', why_text: 'waiting for your approval' }] }
        : { ok: true, active_sessions: 0 });
    }
    if (u.includes('/api/restart/intent/expired')) { state.expiredPosts.push(u); return jsonRes(200, { ok: true }); }
    if (u.includes('/api/restart/intent')) {
      state.intentGets.push(u);
      const queued = state.intentResponses.shift();
      if (queued) {
        if (queued.throws) throw new Error(queued.throws);
        return jsonRes(queued.status, queued.body);
      }
      return jsonRes(200, { ok: true, intent: { id: state.intentId, state: state.intentState } });
    }
    if (u.includes('/api/restart/memda')) { state.memdaPosts.push(u); return jsonRes(state.memdaStatus, { ok: state.memdaStatus === 200 }); }
    if (u.includes('/api/restart/ctm')) { state.ctmPosts.push(u); return jsonRes(200, { ok: true }); }
    if (u.includes('/readyz')) return jsonRes(200, { build: { sha: SHA } });
    return jsonRes(404, {});
  };
}

function run(state, intentId, { fetchImpl = makeFetch(state) } = {}) {
  state.intentId = intentId;
  return fleetApply.runFleetIdleRestart({
    intentId,
    env: state.env,
    fetchImpl,
    sleepImpl: async () => { if (state.onSleep) await state.onSleep(); },
    out: () => {},
    deps: { checkoutTip: () => SHA, appendIntentLedger: (row) => state.ledgerRows.push(row), logger: { log() {} } },
  });
}

test('waits while blocked, restarts CTM exactly once and never forced, intent ends done', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui', label: 'owner' }, env });
  const state = makeState(env);
  state.blockedPolls = 2;
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'done');
  assert.equal(state.ctmPosts.length, 1, 'exactly one CTM restart POST');
  assert.ok(!state.calls.some((c) => c.url.includes('force=true')), 'never force=true');
  assert.equal(store.readIntent({ env }).state, 'done');
  assert.ok(state.ledgerRows.some((row) => row.stage === 'waiting' && row.blockers.length === 1));
  assert.ok(state.ledgerRows.some((row) => row.stage === 'done'));
});

test('the wait never falls through to the GLOBAL fetch — the injected transport reaches it', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.blockedPolls = 1;
  const realFetch = globalThis.fetch;
  const leaked = [];
  // A regression that forgot to forward the injected transport made the wait use the GLOBAL fetch. With
  // a real CTM_PORT that is a real restart POST against whatever is listening — a live box. This test
  // is the lock: the global fetch must not be reached at all.
  globalThis.fetch = async (url) => { leaked.push(String(url)); throw new Error('global fetch must not be used'); };
  try {
    const outcome = await run(state, intent.id);
    assert.equal(outcome.status, 'done');
    assert.equal(state.ctmPosts.length, 1, 'the restart went through the INJECTED transport');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(leaked, [], 'the wait reached the global fetch');
});

test('last_blockers are written to the intent while waiting (from the gate body)', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui', label: 'owner' }, env });
  const state = makeState(env);
  state.blockedPolls = 1;
  // Snapshot the intent file on the SECOND gate read: the write from the blocked first poll is on disk
  // then, and the poll that follows clears it (the gate is clear), so the file alone cannot show it.
  let snapshot = null;
  const inner = makeFetch(state);
  const spyFetch = async (url, options) => {
    const res = await inner(url, options);
    if (String(url).includes('/api/instance/update-gate') && state.gateReads === 2) {
      snapshot = JSON.parse(fs.readFileSync(store.intentPath({ env }), 'utf8'));
    }
    return res;
  };
  await run(state, intent.id, { fetchImpl: spyFetch });
  assert.ok(snapshot, 'the wait read the gate a second time');
  assert.equal(snapshot.last_blockers.length, 1);
  assert.equal(snapshot.last_blockers[0].label, 'security');
  assert.equal(snapshot.last_blockers[0].why, 'approval_wait');
  assert.ok(state.ledgerRows.some((row) => row.stage === 'waiting' && row.blockers.length === 1));
});

test('a deadline that passed while blocked → expired, /expired POSTed, no restart', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  store.writeIntent({ ...intent, deadline_at: new Date(Date.now() - 1000).toISOString() }, { env });
  const state = makeState(env);
  state.blockedPolls = 5;
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'expired');
  assert.equal(state.ctmPosts.length, 0, 'nothing restarts on expiry');
  assert.equal(state.expiredPosts.length, 1, 'exactly one /expired report');
  assert.equal(store.readIntent({ env }).state, 'expired');
});

test('cancelling mid-wait stops the helper with no restart', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.blockedPolls = 5;
  // DELETE lands while the helper is sleeping between polls (the real ordering: the wait's own write
  // owns the poll, so a cancellation only ever lands between them).
  state.onSleep = async () => {
    state.onSleep = null;
    store.writeIntent({ ...store.readIntent({ env }), state: 'cancelled', verdict: 'cancelled' }, { env });
  };
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(state.ctmPosts.length, 0, 'a cancelled intent never restarts');
  // A restart is a POST (the read-only target-intent GET is not a restart); nothing restarts after the
  // cancellation lands.
  assert.equal(state.memdaPosts.length, 0);
  assert.equal(state.calls.filter((c) => c.method === 'POST' && c.url.includes('/api/restart/')).length, 0);
  assert.equal(store.readIntent({ env }).state, 'cancelled');
});

test('a non-waiting intent is a no-op cancelled', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', requester: { source: 'ui' }, env });
  store.cancel({ env });
  const state = makeState(env);
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(state.calls.length, 0, 'nothing is contacted for a non-waiting intent');
});

test('scope all restarts Memda (with intent=) strictly before the CTM POST', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'all', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'done');
  assert.equal(state.memdaPosts.length, 1);
  assert.match(state.memdaPosts[0], /intent=/);
  assert.equal(state.ctmPosts.length, 1);
  const memdaIndex = state.calls.findIndex((c) => c.url.includes('/api/restart/memda'));
  const ctmIndex = state.calls.findIndex((c) => c.url.includes('/api/restart/ctm'));
  assert.ok(memdaIndex >= 0 && ctmIndex >= 0 && memdaIndex < ctmIndex, 'Memda is restarted first');
});

test('a Memda failure fails the intent with no CTM restart', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'all', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.memdaStatus = 409;
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0, 'CTM is not restarted after a Memda failure');
  assert.equal(store.readIntent({ env }).state, 'failed');
});

// ── The helper restarts ONLY the CTM that holds the intent ─────────────────────────────────
// Before ANY restart POST the helper GETs `${baseUrl}/api/restart/intent` on the
// TARGET and proceeds only when it answers 200 with THIS id in state `waiting`. Anything else (404, a
// different id, no intent, a non-waiting state, a network error) is `failed` / `intent_not_on_target`
// with ZERO POSTs.

test('target 404s the intent check → failed/intent_not_on_target, zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.intentResponses = [{ status: 404, body: {} }];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0, 'no CTM restart on a target that does not own the intent');
  assert.equal(state.memdaPosts.length, 0, 'no Memda restart either');
  const read = store.readIntent({ env });
  assert.equal(read.state, 'failed');
  assert.equal(read.verdict, 'intent_not_on_target');
  assert.equal(state.ledgerRows.filter((row) => row.verdict === 'intent_not_on_target').length, 1, 'one ledger row');
});

test('target returns a DIFFERENT intent id → zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.intentResponses = [{ status: 200, body: { ok: true, intent: { id: 'rint_00000000000000ff', state: 'waiting' } } }];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0);
  assert.equal(store.readIntent({ env }).verdict, 'intent_not_on_target');
});

test('target answers 200 with NO intent → zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.intentResponses = [{ status: 200, body: { ok: true, intent: null } }];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0);
  assert.equal(store.readIntent({ env }).verdict, 'intent_not_on_target');
});

test('a network error on the target intent check → failed/intent_not_on_target, zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.intentResponses = [{ throws: 'ECONNREFUSED' }];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0);
  assert.equal(store.readIntent({ env }).verdict, 'intent_not_on_target');
});

test('target returns the right id but state canceled → zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.intentResponses = [{ status: 200, body: { ok: true, intent: { id: intent.id, state: 'cancelled' } } }];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.equal(state.ctmPosts.length, 0);
  assert.equal(store.readIntent({ env }).verdict, 'intent_not_on_target');
});

test('the check passes before the wait but fails after it → zero POSTs', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.blockedPolls = 0; // the gate is clear at once, so only the SECOND (pre-POST) check can fail
  state.intentResponses = [
    { status: 200, body: { ok: true, intent: { id: intent.id, state: 'waiting' } } },
    { status: 404, body: {} },
  ];
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'failed');
  assert.ok(state.intentGets.length >= 2, 'the check ran both before the wait and after it');
  assert.equal(state.ctmPosts.length, 0, 'the intent was replaced mid-wait, so nothing restarts');
  assert.equal(store.readIntent({ env }).verdict, 'intent_not_on_target');
});

test('matching id, waiting → exactly one non-force CTM POST and the requester string names owner=false', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'ctm', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui', label: 'owner pid=1' }, env });
  const state = makeState(env);
  state.blockedPolls = 1;
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'done');
  assert.equal(state.ctmPosts.length, 1, 'exactly one CTM restart POST');
  assert.ok(!state.ctmPosts[0].includes('force=true'), 'never forced');
  const ctmCall = state.calls.find((c) => c.method === 'POST' && c.url.includes('/api/restart/ctm'));
  assert.match(ctmCall.headers['X-CTM-Restart-Requester'], /owner=false/);
  assert.match(ctmCall.headers['X-CTM-Restart-Requester'], /label="owner pid=1"/);
});

// ── Every URL is built from the injected baseUrl, and a box with no CTM_PORT never fetches ──

test('every URL the helper fetches starts with the baseUrl the test gave it', async () => {
  const env = makeEnv();
  const { intent } = store.createOrReplace({ scope: 'all', deadlineMs: 2 * 60 * 60 * 1000, requester: { source: 'ui' }, env });
  const state = makeState(env);
  state.blockedPolls = 1;
  await run(state, intent.id);
  const baseUrl = `http://127.0.0.1:${env.CTM_PORT}`;
  assert.ok(state.calls.length > 0, 'the helper made calls');
  for (const call of state.calls) {
    assert.ok(call.url.startsWith(baseUrl), `${call.url} must start with ${baseUrl}`);
  }
});

test('env without CTM_PORT refuses and makes no fetch at all', async () => {
  const env = makeEnv();
  delete env.CTM_PORT;
  const { intent } = store.createOrReplace({ scope: 'ctm', requester: { source: 'ui' }, env });
  const state = makeState(env);
  const outcome = await run(state, intent.id);
  assert.equal(outcome.status, 'refused');
  assert.equal(state.calls.length, 0, 'a box that names no CTM_PORT is refused before any fetch');
});

test('parseIntentId: argv wins, then env, then null', () => {
  assert.equal(fleetApply.parseIntentId(['--idle-restart', '--intent', 'rint_abc'], {}), 'rint_abc');
  assert.equal(fleetApply.parseIntentId(['--idle-restart', '--intent=rint_xyz'], {}), 'rint_xyz');
  assert.equal(fleetApply.parseIntentId(['--idle-restart:rint_tail'], {}), 'rint_tail');
  assert.equal(fleetApply.parseIntentId(['--idle-restart'], { CTM_RESTART_INTENT_ID: 'rint_env' }), 'rint_env');
  assert.equal(fleetApply.parseIntentId(['--idle-restart'], {}), null);
});

test('isIdleRestartArgv: the fleet flag and the launcher tail both name the mode', () => {
  assert.equal(fleetApply.isIdleRestartArgv(['--idle-restart']), true);
  assert.equal(fleetApply.isIdleRestartArgv(['--idle-restart:rint_tail']), true);
  assert.equal(fleetApply.isIdleRestartArgv(['--local', 'abcdef1234']), false);
  assert.equal(fleetApply.isIdleRestartArgv([]), false);
});
