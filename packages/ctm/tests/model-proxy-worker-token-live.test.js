'use strict';

// The proxy is a SEPARATE process that usually survives a CTM restart (adopt or handoff), so a new CTM
// cannot infer a worker's credential from its own memory (ask the authority). These cases pin the
// two halves the proxy owes that caller:
//   * `isWorkerTokenLive(ctmSessionId, generation)` -- the truth behind the admin GET's new `live`
//     field. A journal-RECOVERED snapshot answers 200 too (tokens.js budgetSnapshotForWorker), so the
//     status code alone cannot tell a live credential from a tombstone; this predicate can.
//   * `stopWorkerBudget(..., {kind:'worker_exited'})` -- the stop revokes EVERY entry of that exact binding,
//     including an imported (handoff) row whose `budget` is null, which the stop loop alone skips.
//
// Unit tier: no child process, no port, and no fs write outside a mkdtemp the case owns.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tokens = require('../lib/model-proxy/tokens');

const SESSION = '5e55fb2c-5e55-4941-8953-1127d0010616';
const OTHER_SESSION = '5e55c768-5e55-4ca2-85ee-4b728895ae12';
const ALIAS = 'route-x';
const MODEL = 'vendor/model-x';
const POLICY = { maxProviderRequests: 4, maxOutputTokensTotal: 32768, maxConsecutiveTruncationsNoAction: 2, maxOutputTokensPerRequest: 16384, deadlineMs: 60000 };

// No policy -> the in-memory register path: the entry exists with `budget: null` and no timer, which is
// also the exact shape a handoff import produces (tokens.js exportAll/importAll).
const mint = (overrides = {}) => tokens.mintWorkerToken({
  ctmSessionId: SESSION, aliases: [ALIAS], ttlMs: 60000, generation: 1, modelId: MODEL, routeId: ALIAS,
  harness: 'claude-code', policyRevision: 'exec-profile-v1', ...overrides,
});

const registerLead = () => tokens.registerLeadToken({
  token: `ctml_${'b'.repeat(32)}`,
  ctmSessionId: SESSION,
  aliases: [ALIAS],
  bindings: [{ alias: ALIAS, wireModelId: MODEL, harness: 'claude-code', metadataRevision: 'c'.repeat(64) }],
  processGeneration: 1,
  purpose: 'routed-primary',
  delegateScope: true,
  harness: 'claude-code',
});

describe('tokens.isWorkerTokenLive', () => {
  beforeEach(() => tokens.resetTokens());
  afterEach(() => tokens.resetTokens());

  it('a live worker entry answers true, and revoked / expired / another generation / another session answer false', () => {
    const token = mint();
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true, 'the entry just minted is live');
    // The admin query arrives as a string; the comparison is on Number(generation).
    assert.equal(tokens.isWorkerTokenLive(SESSION, '1'), true, 'a string generation compares numerically');
    // "any generation" mode: no generation to compare, so presence answers.
    assert.equal(tokens.isWorkerTokenLive(SESSION), true);

    assert.equal(tokens.isWorkerTokenLive(SESSION, 2), false, 'another generation is not this binding');
    assert.equal(tokens.isWorkerTokenLive(OTHER_SESSION, 1), false, 'another session is not this binding');

    // Expiry is read from the caller's clock, so no test sleeps.
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1, Date.now() + 60001), false, 'past expiresAt');
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1, Date.now() - 1), true, 'still inside expiresAt');

    assert.equal(tokens.revokeWorkerToken(token), true);
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false, 'a revoked entry is not live');
    assert.equal(tokens.isWorkerTokenLive(SESSION), false, 'any-generation never resurrects a revoked entry');
  });

  it('a lead entry of the same session is never a worker answer, and malformed input is false, never a throw', () => {
    registerLead();
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false, 'a lead entry is not a worker credential');
    assert.equal(tokens.isWorkerTokenLive(SESSION), false, 'nor in any-generation mode');

    for (const badSession of [undefined, null, 42, {}, [], true, Symbol('session')]) {
      assert.equal(tokens.isWorkerTokenLive(badSession, 1), false, `session ${String(badSession)}`);
    }
    assert.equal(tokens.isWorkerTokenLive('', 1), false, 'the empty session id names nothing');
    for (const badGeneration of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'x', {}, [], true, Symbol('g')]) {
      assert.equal(tokens.isWorkerTokenLive(SESSION, badGeneration), false, `generation ${String(badGeneration)}`);
    }
  });

  it('an entry minted without a binding never answers for a generation, and a per-session entry is the only match', () => {
    // A token whose mint carried no generation/modelId has `binding: null` -- it authorizes, but it
    // names no generation, so no generation query may claim it.
    mint({ generation: undefined, modelId: undefined });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false, 'no binding, no generation answer');
    assert.equal(tokens.isWorkerTokenLive(SESSION), true, 'the presence question still sees the live entry');
  });
});

describe('tokens.stopWorkerBudget worker_exited revoke', () => {
  beforeEach(() => tokens.resetTokens());
  afterEach(() => tokens.resetTokens());

  const importCurrentRegistry = () => {
    const rows = tokens.exportAll();
    tokens.resetTokens();
    assert.equal(tokens.importAll(rows), rows.length, 'the exported rows re-register verbatim');
    return rows;
  };

  it("worker_exited revokes an imported (budget:null) entry, authorize then fails, and the result is {accepted:true, revoked:1}", async () => {
    const token = mint();
    importCurrentRegistry();
    assert.equal(tokens.workerBinding(token).generation, 1, 'the imported row kept its binding');
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true, 'an imported (handoff) entry is live');
    assert.deepEqual(tokens.authorize(token, ALIAS), { ok: true }, 'precondition: the imported token authorizes');

    const stopped = await tokens.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' });
    assert.deepEqual(stopped, { accepted: true, revoked: 1 }, 'no budget existed, and the entry is still revoked');

    assert.deepEqual(tokens.authorize(token, ALIAS), { ok: false, reason: 'revoked' });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false);
  });

  it("every other kind keeps its exact behaviour on the same budget-null entry", async () => {
    mint();
    importCurrentRegistry();
    assert.deepEqual(await tokens.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_lead_stop', mode: 'now' }),
      { accepted: false, code: 'worker_budget_not_found' }, 'a lead stop still finds no budget');
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true, 'and revokes nothing');

    // A non-worker generation is not this binding: the revoke stays scoped.
    assert.deepEqual(await tokens.stopWorkerBudget(SESSION, { generation: 2, kind: 'worker_exited', mode: 'now' }),
      { accepted: false, code: 'worker_budget_not_found' });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true);
    assert.deepEqual(await tokens.stopWorkerBudget(OTHER_SESSION, { generation: 1, kind: 'worker_exited', mode: 'now' }),
      { accepted: false, code: 'worker_budget_not_found' });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true);
    // The default kind of the route body is worker_lead_stop: omitted kind must stay non-revoking.
    assert.deepEqual(await tokens.stopWorkerBudget(SESSION, { generation: 1 }),
      { accepted: false, code: 'worker_budget_not_found' });
    assert.equal(tokens.workerBinding(tokens.exportAll()[0].token).generation, 1);

    // The revoking kind still wins when it is the one asked for.
    assert.deepEqual(await tokens.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_exited' }),
      { accepted: true, revoked: 1 });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false);
  });

  it('a live budget is still stopped, and its stopNow result carries revoked', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-token-live-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const token = await mint({ policy: POLICY, dataDir });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), true);

    const stopped = await tokens.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_exited', mode: 'now', reason: 'worker exited', requestedBy: 'ctm-exit' });
    assert.equal(stopped.accepted, true, JSON.stringify(stopped));
    assert.equal(stopped.revoked, 1, 'the revoke count rides beside the stop');
    assert.equal(stopped.stop.kind, 'worker_exited');
    assert.equal(stopped.stop.requestedBy, 'ctm-exit');
    assert.deepEqual(tokens.authorize(token, ALIAS), { ok: false, reason: 'revoked' });
    assert.equal(tokens.isWorkerTokenLive(SESSION, 1), false, 'can never keep a worker the proxy refuses');
  });

  it('a lead entry of the same session is never revoked by a worker_exited stop', async () => {
    registerLead();
    assert.deepEqual(await tokens.stopWorkerBudget(SESSION, { generation: 1, kind: 'worker_exited', mode: 'now' }),
      { accepted: false, code: 'worker_budget_not_found' }, 'the lead entry is no worker credential');
    assert.equal(tokens.tokenEntry(`ctml_${'b'.repeat(32)}`) !== null, true, 'the lead entry is untouched');
    assert.equal(tokens.leadTokenBinding(`ctml_${'b'.repeat(32)}`).ctmSessionId, SESSION);
  });
});

// `importAll` re-registers every worker row with `budget: null`, and `admitRequest` answers a
// budget-less entry `{accepted:true, exempt:true}` — so a handoff successor that only imported would
// silently stop enforcing the caps, deadline and lease of every worker it carried. The rebuild reads
// each row's own journal (the authority for that generation's accounting) and adopts a real handle.
