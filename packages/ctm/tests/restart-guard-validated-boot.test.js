'use strict';

// The validated-boot GUARD is gone.
// This file pins what SURVIVES in the door
// (server/parts/52-restart-guard.js): the on-disk HEAD's read-only verdict is recorded on the
// restart's `requested` ledger row (headSha + validatedBoot), but it NEVER refuses the restart. The
// harness is the sliced one -- server/state.js is replaced through `require.cache` and the part is
// loaded against a plain object, because booting server.js here would need real ports and workers.
//
// Cases:
//   * RED/GREEN -- POST /api/restart/ctm on a box whose HEAD is ahead of V still PROCEEDS (no 409),
//     and its `requested` row carries `validatedBoot.verdict === 'main_ahead_of_validated'` + `headSha`.
//     git is a fake pinned at S._validatedBootRunGit, so no process is spawned (unit tier).
//   * apiRestartCtm is `async`, so a throw from restartCtmInProcess must be answered 500
//     `{ error: 'internal_error' }` and reported, never left as an unhandled rejection.
//   * update-gate keeps ok/gate/reason exactly, and `restart_gate` is additive (it carries no
//     `guard_on`: there is no guard switch any more).

const { describe, it, after } = require('node:test');
const assert = require('node:assert');

const STATE_PATH = require.resolve('../server/state.js');
after(() => {
  delete require.cache[STATE_PATH];
  delete require.cache[require.resolve('../server/parts/52-restart-guard.js')];
});

describe('restart guard validated-boot observability', () => {
  const reported = [];
  const S = {
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    // sessions is empty in both cases, so a minimal verdict shape is enough; the throw case below replaces this with a
    // thrower to reach apiRestartCtm's catch.
    summarizeRestartGuard: () => ({ blockingCount: 0, blockers: [], restorableCount: 0, totalCount: 0, preflight: null }),
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    errorSink: { report: (scope, error) => reported.push({ scope, error }) },
    _restartLedger: {
      guardApiRestart: () => false,
      requesterFromRequest: (req, extra) => ({ source: 'test', clientId: extra.clientId, sessionId: extra.sessionId }),
      ledgerRestartAttempt: (input) => { S._lastRestartAttempt = input; return { restartId: 'restart-test-vb' }; },
      appendRestartLedgerEntry: (entry) => { S._lastRefusalRow = entry; return true; },
    },
    _bootBuildSha: 'test-build-sha',
    _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
    wss: { clients: new Set() },
    // The committed path's teardown touches these; the deadline helper below is where it STOPS, so no
    // step runs, nothing exits and no port is touched (same stub as tests/restart-guard.test.js).
    closeWebSocketClients: async () => ({}),
    stopAcceptingHttpRequests: async () => ([]),
    runtimeGoalContinuationDispatcher: { close() {} },
    serverConfig: {},
    quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
    sdNotify: { stopping() {} },
    _createTeardownExpiry: () => () => {},
    _withTeardownDeadline: () => new Promise(() => {}),
  };
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  const part = require('../server/parts/52-restart-guard.js');

  const makeRes = () => ({
    statusCode: null,
    headers: null,
    headersSent: false,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  });
  const jsonOf = (res) => JSON.parse(res.body || '{}');

  it('RED/GREEN: a HEAD ahead of V proceeds (no 409), and the requested row records the verdict + headSha', async () => {
    const HEAD = `0220c9bfbfa7${'0'.repeat(28)}`;
    const V0 = `6ad7be328019${'0'.repeat(28)}`;
    // No `S._isPrimaryInstance` and no guard env: the door consults NO switch any more -- the verdict
    // is computed for every restart, primary or not.
    S._validatedBootRunGit = async (args) => {
      if (args[1] === 'HEAD') return HEAD;
      if (args.includes('refs/landing/validated/main')) return V0;
      if (args[0] === 'merge-base') throw Object.assign(new Error('not an ancestor'), { code: 1 });
      throw new Error(`unexpected git argv ${JSON.stringify(args)}`);
    };
    S._lastRestartAttempt = undefined;
    S._lastRefusalRow = undefined;
    try {
      const res = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
      // The guard is GONE: a HEAD ahead of V is accepted exactly like any other restart.
      assert.strictEqual(res.statusCode, 200, res.body);
      assert.strictEqual(jsonOf(res).ok, true);
      // ... and the read-only verdict is still recorded on the requested row (observability only).
      assert.strictEqual(S._lastRestartAttempt.headSha, HEAD);
      assert.deepStrictEqual(S._lastRestartAttempt.validatedBoot, { verdict: 'main_ahead_of_validated', validated: V0 });
      // No refusal row was written -- nothing refused.
      assert.strictEqual(S._lastRefusalRow, undefined, 'an accepted restart writes no refusal row');
    } finally {
      delete S._validatedBootRunGit;
      S.sessions.clear();
    }
  });

  it('RED/GREEN: a git failure never blocks the restart (it fails open as `unreadable`)', async () => {
    S._validatedBootRunGit = async () => { throw Object.assign(new Error('fatal: not a git repository'), { code: 128 }); };
    S._lastRestartAttempt = undefined;
    try {
      const res = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
      assert.strictEqual(res.statusCode, 200, res.body);
      assert.strictEqual(S._lastRestartAttempt.headSha, null, 'no head sha when the read failed');
      assert.deepStrictEqual(S._lastRestartAttempt.validatedBoot, { verdict: 'unreadable', validated: null });
    } finally {
      delete S._validatedBootRunGit;
      S.sessions.clear();
    }
  });

  it('a throw from restartCtmInProcess answers 500 internal_error and is reported, never unhandled', async () => {
    const boom = new Error('guard snapshot exploded');
    const priorSummarize = S.summarizeRestartGuard;
    S.summarizeRestartGuard = () => { throw boom; }; // restartCtmInProcess calls this first
    try {
      // The alternative to the local try/catch is an unhandled rejection: prove the call RESOLVES and
      // answers, i.e. the rejection never escaped.
      let unhandled = null;
      const onUnhandled = (reason) => { unhandled = reason; };
      process.on('unhandledRejection', onUnhandled);
      try {
        const res = makeRes();
        await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
        assert.strictEqual(res.statusCode, 500);
        assert.deepStrictEqual(jsonOf(res), { error: 'internal_error' });
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
      }
      // Give the microtask queue a turn so a stray rejection would have fired.
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(unhandled, null, 'no unhandled rejection escaped');
      assert.ok(reported.some((r) => r.scope === 'restart:api-restart-ctm' && r.error === boom), 'the throw reached the error sink');
    } finally {
      S.summarizeRestartGuard = priorSummarize;
    }
  });

  // ----------------------------------------------------------------------------------------------
  // The read-only restart
  // gate, served ADDITIVELY. This is the contract fleet-apply depends on: whatever the gate says,
  // `ok`/`gate`/`reason` keep the exact values they had before.
  // ----------------------------------------------------------------------------------------------
  it('update-gate keeps ok/gate/reason exactly, and restart_gate is additive', async () => {
    S._isPrimaryInstance = false;
    try {
      // (1) a clear gate: the pre-restart_gate body, byte for byte on the three keys fleet-apply reads.
      const clear = makeRes();
      await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, clear);
      assert.strictEqual(clear.statusCode, 200);
      const clearBody = jsonOf(clear);
      assert.strictEqual(clearBody.ok, true);
      assert.strictEqual(clearBody.gate, 'clear');
      assert.strictEqual(clearBody.reason, 'no_blocking_sessions');
      // The validated-boot blocker is gone, so the gate carries no `guard_on` switch either. `boot` is the
      // additive process identity.
      assert.deepStrictEqual(Object.keys(clearBody.restart_gate).sort(), ['boot', 'checked_at', 'ctm', 'intent', 'last_restart', 'memda']);
      assert.strictEqual(clearBody.restart_gate.ctm.allowed, true);

      // (2) a blocking gate: the same three keys, unchanged, with the new block beside them.
      const priorSummarize = S.summarizeRestartGuard;
      S.summarizeRestartGuard = () => ({ blockingCount: 1, blockers: [{ id: 's1', reason: 'open_turn' }], restorableCount: 1, totalCount: 1, preflight: null });
      try {
        const blocked = makeRes();
        await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, blocked);
        assert.strictEqual(blocked.statusCode, 409);
        const blockedBody = jsonOf(blocked);
        assert.strictEqual(blockedBody.ok, false);
        assert.strictEqual(blockedBody.gate, 'blocked');
        assert.strictEqual(blockedBody.reason, 'active_sessions_would_be_interrupted');
        assert.strictEqual(blockedBody.active_sessions, 1);
        assert.ok('restart_gate' in blockedBody, 'the gate rides the blocked body too');
      } finally {
        S.summarizeRestartGuard = priorSummarize;
      }
    } finally {
      S._isPrimaryInstance = false;
      S.sessions.clear();
    }
  });
});
