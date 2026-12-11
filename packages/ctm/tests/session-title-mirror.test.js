'use strict';

// Unit tests for lib/session-title-mirror.js — mirrorSessionTitle. Everything (db, adapters,
// getTitleSpec) is dependency-injected: no real DB, no real adapter, no provider branching.
//
// The shared pure title-policy module's suites live at the BOTTOM of this file — folded in rather than
// added as a new tests/*.test.js, because tests/ sits at its lint/test-file-count ceiling (2571).
// @test-inputs: ../lib/session-title/policy.js ../lib/program/membership.js

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { mirrorSessionTitle, isUuidLike } = require('../lib/session-title-mirror');

function fakeDb(row, { resolveSession = {}, setCalls = [] } = {}) {
  return {
    getSessionTitleMirror: () => row,
    resolveSession: () => resolveSession,
    setSessionTitleMirror: (sessionId, patch) => { setCalls.push({ sessionId, patch }); },
  };
}

const CLAUDE_SPEC = { kind: 'agentSdk', launchArgs: (n) => ['-n', n] };
const CODEX_SPEC = { kind: 'appServerJsonRpc' };

describe('isUuidLike', () => {
  it('matches a canonical UUID', () => {
    assert.strictEqual(isUuidLike('5e55efc0-5e55-4359-83af-25bacb2127fb'), true);
  });
  it('rejects a normal title', () => {
    assert.strictEqual(isUuidLike('Fix the login bug'), false);
  });
  it('rejects empty/undefined', () => {
    assert.strictEqual(isUuidLike(''), false);
    assert.strictEqual(isUuidLike(undefined), false);
  });
});

describe('mirrorSessionTitle', () => {
  it('renamed Codex session with provider_resume_id mirrors via codex adapter, persists mirrored+value', async () => {
    const setCalls = [];
    const codexCalls = [];
    const db = fakeDb(
      { title: 'Fix Login Bug', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-123', agent_session_id: 'agent-9' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-1',
      getTitleSpec: () => CODEX_SPEC,
      adapters: {
        codex: {
          setCodexThreadName: async (args) => { codexCalls.push(args); return { state: 'mirrored', reason: '', error: '' }; },
        },
      },
    });
    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(codexCalls.length, 1);
    assert.strictEqual(codexCalls[0].threadId, 'thread-123');
    assert.strictEqual(codexCalls[0].name, 'Fix Login Bug');
    assert.strictEqual(setCalls.length, 1);
    assert.strictEqual(setCalls[0].patch.state, 'mirrored');
    assert.strictEqual(setCalls[0].patch.value, 'Fix Login Bug');
  });

  it('renamed Claude session mirrors via claude adapter with agent_session_id + dir=cwd', async () => {
    const setCalls = [];
    const claudeCalls = [];
    const db = fakeDb(
      { title: 'Refactor DB layer', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'claude', agent_session_id: 'claude-abc', cwd: '/Users/example-x/proj' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-2',
      getTitleSpec: () => CLAUDE_SPEC,
      adapters: {
        claude: {
          setClaudeSessionTitle: async (args) => { claudeCalls.push(args); return { state: 'mirrored', reason: '', error: '' }; },
        },
      },
    });
    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(claudeCalls.length, 1);
    assert.strictEqual(claudeCalls[0].sessionId, 'claude-abc');
    assert.strictEqual(claudeCalls[0].dir, '/Users/example-x/proj');
    assert.strictEqual(claudeCalls[0].title, 'Refactor DB layer');
  });

  it('renamed Memda session (no titleSpec) → unsupported/no_title_spec, no adapter call', async () => {
    const setCalls = [];
    const db = fakeDb(
      { title: 'My Memda Session', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'memda' }, setCalls }
    );
    let claudeCalled = false;
    let codexCalled = false;
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-3',
      getTitleSpec: () => null,
      adapters: {
        claude: { setClaudeSessionTitle: async () => { claudeCalled = true; return { state: 'mirrored', reason: '', error: '' }; } },
        codex: { setCodexThreadName: async () => { codexCalled = true; return { state: 'mirrored', reason: '', error: '' }; } },
      },
    });
    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(outcome.reason, 'no_title_spec');
    assert.strictEqual(claudeCalled, false);
    assert.strictEqual(codexCalled, false);
    assert.strictEqual(setCalls[0].patch.state, 'unsupported');
  });

  it('no provider id → unsupported/no_provider_id; after id appears, second call mirrors', async () => {
    const setCalls = [];
    const db = fakeDb(
      { title: 'Later Named', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: '', agent_session_id: '' }, setCalls }
    );
    const first = await mirrorSessionTitle({ db, sessionId: 'ctm-4', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(first.state, 'unsupported');
    assert.strictEqual(first.reason, 'no_provider_id');

    const codexCalls = [];
    db.resolveSession = () => ({ provider: 'codex', provider_resume_id: 'thread-999', agent_session_id: '' });
    const second = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-4',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async (a) => { codexCalls.push(a); return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(second.state, 'mirrored');
    assert.strictEqual(codexCalls.length, 1);
    assert.strictEqual(codexCalls[0].threadId, 'thread-999');
  });

  it('title_mirror_value already equals title and state is mirrored → no adapter call', async () => {
    const setCalls = [];
    let codexCalled = false;
    const db = fakeDb(
      { title: 'Already Mirrored', userRenamed: true, state: 'mirrored', value: 'Already Mirrored', at: '2026-01-01T00:00:00Z' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-x' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-5',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => { codexCalled = true; return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(outcome.reason, 'already_mirrored');
    assert.strictEqual(codexCalled, false);
    // No adapter call means no NEW persist either.
    assert.strictEqual(setCalls.length, 0);
  });

  it('uuid-like title → unsupported/uuid_like_name, no adapter call', async () => {
    const setCalls = [];
    let codexCalled = false;
    const db = fakeDb(
      { title: '5e55efc0-5e55-4359-83af-25bacb2127fb', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-x' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-6',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => { codexCalled = true; return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(outcome.reason, 'uuid_like_name');
    assert.strictEqual(codexCalled, false);
  });

  it('no row at all → unsupported/no_user_title, does not call db.setSessionTitleMirror', async () => {
    const setCalls = [];
    const db = fakeDb(null, { setCalls });
    const outcome = await mirrorSessionTitle({ db, sessionId: 'ctm-7', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(outcome.reason, 'no_user_title');
    assert.strictEqual(setCalls.length, 0);
  });

  it('row exists but not user-renamed → unsupported/no_user_title, persists', async () => {
    const setCalls = [];
    const db = fakeDb({ title: 'AI Title', userRenamed: false, state: '', value: '', at: '' }, { setCalls });
    const outcome = await mirrorSessionTitle({ db, sessionId: 'ctm-8', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(outcome.reason, 'no_user_title');
    assert.strictEqual(setCalls.length, 1);
  });

  it('adapter failure maps through: state failed persists with the adapter error', async () => {
    const setCalls = [];
    const db = fakeDb(
      { title: 'Will Fail', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-fail' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-9',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => ({ state: 'failed', reason: '', error: 'boom' }) } },
    });
    assert.strictEqual(outcome.state, 'failed');
    assert.strictEqual(outcome.error, 'boom');
    assert.strictEqual(setCalls[0].patch.state, 'failed');
    assert.strictEqual(setCalls[0].patch.value, ''); // value stays row.value ('') on non-mirrored outcome
  });

  it('a throwing db read (getSessionTitleMirror) resolves {state:"failed"}, never rejects', async () => {
    const setCalls = [];
    const db = {
      getSessionTitleMirror: () => { throw new Error('SQLITE_BUSY: database is locked'); },
      resolveSession: () => ({}),
      setSessionTitleMirror: (sessionId, patch) => { setCalls.push({ sessionId, patch }); },
    };
    const outcome = await mirrorSessionTitle({ db, sessionId: 'ctm-10', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(outcome.state, 'failed');
    assert.match(outcome.error, /database is locked/);
    assert.strictEqual(setCalls.length, 1);
    assert.strictEqual(setCalls[0].patch.state, 'failed');
  });

  it('a rejecting adapter promise (not a resolved {state:"failed"}) resolves {state:"failed"}, never rejects', async () => {
    const setCalls = [];
    const db = fakeDb(
      { title: 'Will Reject', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-reject' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-11',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => { throw new Error('ECONNRESET'); } } },
    });
    assert.strictEqual(outcome.state, 'failed');
    assert.match(outcome.error, /ECONNRESET/);
    assert.strictEqual(setCalls.length, 1);
    assert.strictEqual(setCalls[0].patch.state, 'failed');
  });

  it('a throwing setSessionTitleMirror on the happy path still resolves the real outcome, never rejects', async () => {
    const db = fakeDb(
      { title: 'Fine Title', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-ok' } }
    );
    db.setSessionTitleMirror = () => { throw new Error('SQLITE_BUSY: database is locked'); };
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-12',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => ({ state: 'mirrored', reason: '', error: '' }) } },
    });
    assert.strictEqual(outcome.state, 'mirrored');
  });

  it('a throwing setSessionTitleMirror on the catch-all path (persisting a failed outcome) still resolves {state:"failed"}, never rejects', async () => {
    const db = {
      getSessionTitleMirror: () => { throw new Error('SQLITE_BUSY: database is locked'); },
      resolveSession: () => ({}),
      setSessionTitleMirror: () => { throw new Error('also busy'); },
    };
    const outcome = await mirrorSessionTitle({ db, sessionId: 'ctm-13', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(outcome.state, 'failed');
    assert.match(outcome.error, /database is locked/);
  });
});

describe('force skips the already-mirrored short-circuit on a relink/resume repoint', () => {
  it('force:true with a mirrored row of the SAME value still calls the adapter once', async () => {
    const setCalls = [];
    let codexCalls = 0;
    const db = fakeDb(
      { title: 'Already Mirrored', userRenamed: true, state: 'mirrored', value: 'Already Mirrored', at: '2026-01-01T00:00:00Z' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-new' }, setCalls }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-force-1',
      getTitleSpec: () => CODEX_SPEC,
      force: true,
      adapters: { codex: { setCodexThreadName: async () => { codexCalls += 1; return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(codexCalls, 1, 'force:true must skip the already_mirrored short-circuit and call the adapter');
    assert.strictEqual(setCalls.length, 1);
  });

  it('without force, a mirrored row of the same value still short-circuits (existing behavior unchanged)', async () => {
    let codexCalls = 0;
    const db = fakeDb(
      { title: 'Already Mirrored', userRenamed: true, state: 'mirrored', value: 'Already Mirrored', at: '2026-01-01T00:00:00Z' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-new' } }
    );
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-force-2',
      getTitleSpec: () => CODEX_SPEC,
      adapters: { codex: { setCodexThreadName: async () => { codexCalls += 1; return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(outcome.state, 'mirrored');
    assert.strictEqual(outcome.reason, 'already_mirrored');
    assert.strictEqual(codexCalls, 0, 'without force the short-circuit must still apply');
  });

  it('force:true still respects the userRenamed=false rule (no_user_title, no adapter call)', async () => {
    let codexCalls = 0;
    const db = fakeDb({ title: 'AI Title', userRenamed: false, state: 'mirrored', value: 'AI Title', at: '' });
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: 'ctm-force-3',
      getTitleSpec: () => CODEX_SPEC,
      force: true,
      adapters: { codex: { setCodexThreadName: async () => { codexCalls += 1; return { state: 'mirrored', reason: '', error: '' }; } } },
    });
    assert.strictEqual(outcome.reason, 'no_user_title');
    assert.strictEqual(codexCalls, 0);
  });
});

describe('concurrent mirrorSessionTitle calls for one session coalesce', () => {
  it('two concurrent calls for the same sessionId: adapter invoked once, both promises resolve to the same outcome', async () => {
    const setCalls = [];
    let codexCalls = 0;
    let releaseAdapter;
    const adapterGate = new Promise((resolve) => { releaseAdapter = resolve; });
    const db = fakeDb(
      { title: 'Concurrent Rename', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-concurrent' }, setCalls }
    );
    const adapters = {
      codex: {
        setCodexThreadName: async (args) => {
          codexCalls += 1;
          await adapterGate;
          return { state: 'mirrored', reason: '', error: '', args };
        },
      },
    };
    const call1 = mirrorSessionTitle({ db, sessionId: 'ctm-coalesce-1', getTitleSpec: () => CODEX_SPEC, adapters });
    const call2 = mirrorSessionTitle({ db, sessionId: 'ctm-coalesce-1', getTitleSpec: () => CODEX_SPEC, adapters });
    assert.strictEqual(call1, call2, 'concurrent calls for the same sessionId must return the SAME in-flight promise');
    releaseAdapter();
    const [outcome1, outcome2] = await Promise.all([call1, call2]);
    assert.strictEqual(codexCalls, 1, 'the adapter must be invoked exactly once for two concurrent callers');
    assert.strictEqual(outcome1.state, 'mirrored');
    assert.deepStrictEqual(outcome1, outcome2);
    assert.strictEqual(setCalls.length, 1);
  });

  it('a call after the in-flight attempt has settled runs again (not permanently memoized)', async () => {
    const db = fakeDb(
      { title: 'Runs Again', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-again' } }
    );
    let codexCalls = 0;
    const adapters = { codex: { setCodexThreadName: async () => { codexCalls += 1; return { state: 'mirrored', reason: '', error: '' }; } } };
    const first = await mirrorSessionTitle({ db, sessionId: 'ctm-coalesce-2', getTitleSpec: () => CODEX_SPEC, adapters, force: true });
    const second = await mirrorSessionTitle({ db, sessionId: 'ctm-coalesce-2', getTitleSpec: () => CODEX_SPEC, adapters, force: true });
    assert.strictEqual(first.state, 'mirrored');
    assert.strictEqual(second.state, 'mirrored');
    assert.strictEqual(codexCalls, 2, 'a call after settlement is a genuinely new attempt, not served from the stale memo');
  });
});

// Client half. A brand-new WS dispatch type ('renamed' as a broadcast-to-all live message) moves the
// checked-in ws-client-live-golden census, which cannot land under this repo's
// isolated-commit rule without --no-verify. So the mirror surfacing rides the EXISTING
// 'sessions' list refresh instead: onSessionsList's per-row merge already reconciles the
// label/title straight from the row (`existing.meta = sess`) and now also calls
// _applyTitleMirrorFromSessionRow for the toast gate. public/index.html is a big
// non-module inline script (no export surface), so — matching the established idiom in
// tests/client-health-wiring.test.js — these are source-contract regex checks against the
// extracted function bodies rather than a require() + DOM harness.
describe('client: mirror surfaced through the sessions list + rename fetch error handling (source contract)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { functionSpans, readDashboardClientSource } = require('../bin/dashboard-client-source');
  const html = readDashboardClientSource(path.join(__dirname, '..'));

  function functionSource(name) {
    const span = functionSpans(html).find(candidate => candidate.name === name);
    assert.ok(span, `${name} not found in the bounded dashboard function source`);
    return span.text;
  }

  function sliceFunctionBody(signature) {
    const match = /function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(signature);
    assert.ok(match, `expected a named function signature, got: ${signature}`);
    return functionSource(match[1]);
  }

  it('does NOT add a new WS dispatch type: no case \'renamed\' and no onRenamedEcho (census-safe)', () => {
    assert.doesNotMatch(html, /case 'renamed':/, "must not dispatch a 'renamed' WS message type — that would move the checked-in ws-client-live-golden census");
    assert.doesNotMatch(html, /function onRenamedEcho\(/, 'onRenamedEcho must not survive — replaced by _applyTitleMirrorFromSessionRow, called from the sessions-list merge');
  });

  it('onSessionsList\'s per-row merge calls _applyTitleMirrorFromSessionRow after reconciling the row', () => {
    const body = functionSource('onSessionsList');
    const metaAssignment = body.indexOf('existing.meta = window.CTMSessionListDelta.ownRowMeta(isMemdaSession ? _clientMemdaSessionMeta(sess) : sess);');
    const mirrorCall = body.indexOf('_applyTitleMirrorFromSessionRow(sess.id, existing, sess)');
    assert.ok(metaAssignment >= 0, 'onSessionsList must assign the incoming row to existing.meta');
    assert.ok(mirrorCall > metaAssignment, 'the title mirror must run after existing.meta receives the incoming row');
    assert.equal(
      (body.match(/_applyTitleMirrorFromSessionRow\(sess\.id, existing, sess\)/g) || []).length,
      1,
      'onSessionsList must call the mirror with exactly sess.id, existing, and sess once in its per-row merge',
    );
  });

  it('_applyTitleMirrorFromSessionRow toasts ONLY on a NEW failed titleMirror.at, once per distinct event', () => {
    const body = functionSource('_applyTitleMirrorFromSessionRow');
    assert.match(body, /at\s*===\s*prevAt/, 'must compare against a per-session memo of the last-seen titleMirror.at (no re-toast on every list broadcast)');
    assert.match(body, /existing\._titleMirrorSeenAt\s*=\s*at/, 'must update the per-session memo before/after deciding to toast');
    assert.match(body, /mirror\.state\s*!==\s*'failed'/, "must gate the toast on mirror.state === 'failed' (unsupported/mirrored render nothing)");
    assert.match(body, /key:\s*'rename-mirror-failed:'\s*\+\s*sessionId/, 'must use a per-session de-dup key for the mirror-failed toast');
    assert.match(body, /type:\s*'warning'/, 'the mirror-failed toast must be type: warning');
    // 'unsupported' and 'mirrored' must render nothing: the ONLY toast(...) call in this
    // function must be inside the `state === 'failed'` branch — i.e. exactly one toast(...) call.
    const toastCalls = body.match(/\btoast\(/g) || [];
    assert.strictEqual(toastCalls.length, 1, '_applyTitleMirrorFromSessionRow must call toast() exactly once, only for the failed state');
  });

  it('the FIRST sight of a session seeds the memo without toasting (no stale toast on page reload)', () => {
    const body = functionSource('_applyTitleMirrorFromSessionRow');
    assert.match(
      body,
      /existing\._titleMirrorSeenAt\s*===\s*undefined/,
      'must distinguish "never seen before" (undefined) from "seen with an empty at" (falsy but defined) so a persisted failed mirror from a PRIOR page session does not re-toast on the first sessions-list merge after a reload',
    );
    // The seed-only-on-first-sight branch must return BEFORE the toast gate below it —
    // i.e. it must appear earlier in the function body than the toast(...) call.
    const seedIndex = body.search(/existing\._titleMirrorSeenAt\s*===\s*undefined/);
    const toastIndex = body.indexOf('toast(');
    assert.ok(seedIndex >= 0 && toastIndex >= 0 && seedIndex < toastIndex, 'the first-sight seed check must run before the toast gate');
  });

  it('all four rename fetch sites finalize the optimistic UI BEFORE the fetch, then fire-and-forget check res.ok and revert + toast on failure', () => {
    const sites = [
      'function startRenameSession(sessionId, labelEl) {',
      'function startRenameReviewTitle(titleEl) {',
      'function startRenameReviewTabLabel(labelEl) {',
      'function startRenameRecentSession(sessionId, spanEl) {',
    ];
    for (const signature of sites) {
      const body = sliceFunctionBody(signature);
      // The visible finalize (render trio) must run BEFORE the fetch call, not be gated behind an
      // awaited round-trip.
      const renderIndex = body.search(/renderSessionList\(\);[\s\S]{0,80}renderFilteredSessions\(\);[\s\S]{0,80}renderTabs\(\);|renderFilteredSessions\(\);[\s\S]{0,80}renderSessionList\(\);[\s\S]{0,80}renderTabs\(\);/);
      const fetchIndex = body.indexOf('fetch(`/api/sessions/rename');
      assert.ok(renderIndex >= 0, `${signature}: must call the render trio (renderSessionList/renderFilteredSessions/renderTabs)`);
      assert.ok(fetchIndex >= 0, `${signature}: must call the rename fetch`);
      assert.ok(renderIndex < fetchIndex, `${signature}: the render trio (visible finalize) must appear BEFORE the fetch( call — the finalize must not wait on the network round-trip`);
      assert.doesNotMatch(body, /await fetch\(`\/api\/sessions\/rename/, `${signature}: must NOT await the rename fetch (fire-and-forget; only the failure path reverts)`);
      assert.match(body, /\.then\(\(res\)\s*=>\s*\{\s*if \(!res\.ok\) throw new Error/, `${signature}: must check res.ok in a .then() and throw on failure`);
      assert.match(body, /\.catch\(\(err\)\s*=>\s*\{/, `${signature}: must handle the failure in a .catch()`);
      assert.match(body, /_revertOptimisticRename\(sessionId,/, `${signature}: must revert the optimistic label on failure`);
      assert.match(body, /_toastRenameFailed\(sessionId,\s*err\)/, `${signature}: must show the keyed error toast on failure`);
    }
  });

  it('_revertOptimisticRename re-runs the render trio so every surface reflects the revert', () => {
    const body = sliceFunctionBody('function _revertOptimisticRename(sessionId, revertText) {');
    assert.match(body, /renderSessionList\(\)/, '_revertOptimisticRename must call renderSessionList()');
    assert.match(body, /renderFilteredSessions\(\)/, '_revertOptimisticRename must call renderFilteredSessions()');
    assert.match(body, /renderTabs\(\)/, '_revertOptimisticRename must call renderTabs()');
  });

  it('_toastRenameFailed uses the rename-failed: keyed error toast', () => {
    const body = sliceFunctionBody('function _toastRenameFailed(sessionId, err) {');
    assert.match(body, /type:\s*'error'/);
    assert.match(body, /key:\s*'rename-failed:'\s*\+\s*sessionId/);
  });
});

// Source-contract exhaustiveness checks. The outbound mirror MUST be fire-and-forget from every
// call site that can trigger a CTM user rename — an `await mirrorSessionTitle` on the rename response
// path would make a provider round-trip block the user's rename request. And the
// inbound half (applyProviderTitle, an agent's OWN name filling an unnamed session)
// must NEVER be able to write a user-renamed (`user_renamed=1`) row — only a real CTM
// user rename calls setSessionTitleNew(..., true, ...); the agent-name tier always
// passes `false`. These are plain source slices (house idiom, matching the client block
// above for public/index.html) rather than a require()+mock harness, so a future edit
// that reintroduces either mistake fails this test without needing a live DB/provider.
describe('source contract: mirrorSessionTitle stays fire-and-forget; applyProviderTitle never sets user_renamed', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const mirrorSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-title-mirror.js'), 'utf8');

  function sliceJsFunctionBody(source, signature, label) {
    const start = source.indexOf(signature);
    assert.ok(start >= 0, `${signature} not found in ${label}`);
    const rest = source.slice(start + signature.length);
    const relative = rest.search(/\n(?:async )?function /);
    const end = relative >= 0 ? start + signature.length + relative : start + 4000;
    return source.slice(start, end);
  }

  for (const signature of [
    'function _persistSessionRenameOnDbOwner(sessionId, liveSessionId, title, source) {',
    'function apiRenameSession(req, res) {',
    'function handleRename(ws, msg) {',
  ]) {
    it(`${signature.split('(')[0]} never awaits mirrorSessionTitle (fire-and-forget only)`, () => {
      const body = sliceJsFunctionBody(serverSource, signature, 'server.js');
      assert.doesNotMatch(body, /await\s+mirrorSessionTitle/, `${signature}: must not await mirrorSessionTitle — the rename response must not block on a provider round-trip`);
    });
  }

  it('applyProviderTitle never calls setSessionTitleNew with userRenamed=true (agent names never win tier 1)', () => {
    const body = sliceJsFunctionBody(mirrorSource, 'function applyProviderTitle(o = {}) {', 'lib/session-title-mirror.js');
    assert.doesNotMatch(body, /setSessionTitleNew\([^)]*,\s*true/, 'applyProviderTitle must never call setSessionTitleNew(..., true, ...) — only an explicit CTM user rename may set user_renamed=1');
  });
});

// Every unsupported/failed mirror outcome now carries its REASON into the
// persisted patch, and db.setSessionTitleMirror composes it into title_mirror_error as
// `reason + (error ? ': ' + error : '')`. Before this an `unsupported` row could sit with an empty
// error and no recorded cause at all.
describe('mirror outcomes persist a reason', () => {
  async function attempt(row, o = {}) {
    const setCalls = [];
    const db = fakeDb(row, { resolveSession: o.resolveSession || {}, setCalls });
    const outcome = await mirrorSessionTitle({
      db,
      sessionId: o.sessionId || 'ctm-reason',
      getTitleSpec: o.getTitleSpec || (() => CODEX_SPEC),
      adapters: o.adapters || {},
    });
    return { outcome, patch: setCalls[0]?.patch };
  }

  it('unsupported/no_title_spec persists the reason', async () => {
    const { outcome, patch } = await attempt({ title: 'Named', userRenamed: true, state: '', value: '', at: '' }, { getTitleSpec: () => null, resolveSession: { provider: 'memda' } });
    assert.strictEqual(outcome.state, 'unsupported');
    assert.strictEqual(patch.state, 'unsupported');
    assert.strictEqual(patch.reason, 'no_title_spec');
    assert.strictEqual(patch.error, '');
  });

  it('unsupported/no_provider_id persists the reason', async () => {
    const { outcome, patch } = await attempt(
      { title: 'Named', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: '', agent_session_id: '' } }
    );
    assert.strictEqual(outcome.reason, 'no_provider_id');
    assert.strictEqual(patch.reason, 'no_provider_id');
  });

  it('unsupported/uuid_like_name persists the reason', async () => {
    const { outcome, patch } = await attempt(
      { title: '5e55efc0-5e55-4359-83af-25bacb2127fb', userRenamed: true, state: '', value: '', at: '' },
      { resolveSession: { provider: 'codex', provider_resume_id: 'thread-x' } }
    );
    assert.strictEqual(outcome.reason, 'uuid_like_name');
    assert.strictEqual(patch.reason, 'uuid_like_name');
  });

  it('unsupported/no_user_title persists the reason', async () => {
    const { outcome, patch } = await attempt({ title: 'AI Title', userRenamed: false, state: '', value: '', at: '' });
    assert.strictEqual(outcome.reason, 'no_user_title');
    assert.strictEqual(patch.reason, 'no_user_title');
  });

  it('a failed adapter outcome with no reason of its own still persists adapter_failed alongside the error', async () => {
    const { outcome, patch } = await attempt(
      { title: 'Will Fail', userRenamed: true, state: '', value: '', at: '' },
      {
        resolveSession: { provider: 'codex', provider_resume_id: 'thread-fail' },
        adapters: { codex: { setCodexThreadName: async () => ({ state: 'failed', reason: '', error: 'boom' }) } },
      }
    );
    assert.strictEqual(outcome.state, 'failed');
    assert.strictEqual(outcome.error, 'boom');
    assert.strictEqual(patch.reason, 'adapter_failed');
    assert.strictEqual(patch.error, 'boom');
  });

  it('a thrown mirror attempt persists the exception reason with the message', async () => {
    const setCalls = [];
    const db = {
      getSessionTitleMirror: () => { throw new Error('SQLITE_BUSY: database is locked'); },
      resolveSession: () => ({}),
      setSessionTitleMirror: (sessionId, patch) => { setCalls.push({ sessionId, patch }); },
    };
    const outcome = await mirrorSessionTitle({ db, sessionId: 'ctm-reason-throw', getTitleSpec: () => CODEX_SPEC, adapters: {} });
    assert.strictEqual(outcome.state, 'failed');
    assert.strictEqual(setCalls[0].patch.reason, 'exception');
    assert.match(setCalls[0].patch.error, /database is locked/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The shared PURE title-policy module (lib/session-title/policy.js) — the one primitive every
// title writer consumes: the ranks, SQL/JS rank parity in a real SQLite, the view resolver, and the
// drift predicate.
const Database = require('better-sqlite3');
const policy = require('../lib/session-title/policy');
const {
  TITLE_SOURCES, TITLE_STATUSES, AI_TITLE_MAX_CHARS, AI_TITLE_MAX_GENERATIONS, AI_TITLE_MIN_REWRITE_MS,
  titleRank, titleRankSql, INCOMING_RANK_SQL, canWrite, dueForDriftRetitle, resolveTitleView,
} = policy;

describe('the source ranks', () => {
  it('exports exactly the policy surface', () => {
    // isUuidLike (the one UUID recogniser) plus the shared envelope rule (ENVELOPE_TITLE_RE /
    // isEnvelopeTitle), the row→membership reader (membershipForRow), and `resolvePayloadTitleView`
    // (the payload-site wrapper: a row whose view arrived resolved WITHOUT membership is re-resolved
    // WITH the row's own). The policy surface is these 16 names; anything else is a second home for
    // a rule.
    assert.deepEqual(Object.keys(policy).sort(), [
      'AI_TITLE_MAX_CHARS', 'AI_TITLE_MAX_GENERATIONS', 'AI_TITLE_MIN_REWRITE_MS', 'ENVELOPE_TITLE_RE',
      'INCOMING_RANK_SQL', 'TITLE_SOURCES', 'TITLE_STATUSES', 'canWrite', 'dueForDriftRetitle',
      'isEnvelopeTitle', 'isUuidLike', 'membershipForRow', 'resolvePayloadTitleView', 'resolveTitleView',
      'titleRank', 'titleRankSql',
    ]);
  });

  it('maps each source to its fixed rank', () => {
    assert.equal(TITLE_SOURCES.user, 50);
    assert.equal(TITLE_SOURCES.program, 40);
    assert.equal(TITLE_SOURCES.provider_title, 30);
    assert.equal(TITLE_SOURCES.ai_title, 20);
    assert.equal(TITLE_SOURCES.default, 10);
    assert.equal(TITLE_SOURCES[''], 0);
    assert.equal(TITLE_SOURCES.repair, 0);
  });

  it('titleRank returns 50/40/30/20/10/0 for each source', () => {
    assert.equal(titleRank({ title_source: 'user' }), 50);
    assert.equal(titleRank({ title_source: 'program' }), 40);
    assert.equal(titleRank({ title_source: 'provider_title' }), 30);
    assert.equal(titleRank({ title_source: 'ai_title' }), 20);
    assert.equal(titleRank({ title_source: 'default' }), 10);
    assert.equal(titleRank({ title_source: '' }), 0);
    assert.equal(titleRank({ title_source: 'repair' }), 0);
    assert.equal(titleRank({ title_source: 'nonsense' }), 0);
    assert.equal(titleRank({}), 0);
    assert.equal(titleRank(null), 0);
  });

  it('a legacy user_renamed=1 ranks 50 whatever title_source holds', () => {
    assert.equal(titleRank({ user_renamed: 1, title_source: '' }), 50);
    assert.equal(titleRank({ user_renamed: 1, title_source: 'ai_title' }), 50);
  });

  it('title_source=user ranks 50 on its own, without the legacy flag', () => {
    assert.equal(titleRank({ user_renamed: 0, title_source: 'user' }), 50);
    assert.equal(titleRank({ title_source: 'user' }), 50);
  });

  it('accepts the camelCase payload shape', () => {
    assert.equal(titleRank({ titleSource: 'provider_title' }), 30);
    assert.equal(titleRank({ titleSource: 'ai_title' }), 20);
    assert.equal(titleRank({ userRenamed: true, titleSource: 'default' }), 50);
    assert.equal(titleRank({ userRenamed: false, titleSource: 'program' }), 40);
  });

  it('the constants are the policy literals', () => {
    assert.equal(AI_TITLE_MAX_CHARS, 60);
    assert.equal(AI_TITLE_MAX_GENERATIONS, 6);
    assert.equal(AI_TITLE_MIN_REWRITE_MS, 20 * 60 * 1000);
    assert.equal(TITLE_STATUSES.includes('user_renamed'), true);
    assert.equal(TITLE_STATUSES.includes('program_named'), true);
    assert.equal(TITLE_STATUSES.includes('generated'), true);
    assert.equal(TITLE_STATUSES.includes('regenerated'), true);
    assert.equal(TITLE_STATUSES.includes('failed'), true);
  });
});

describe('titleRankSql() parity with titleRank over an 8-row fixture', () => {
  // 8 rows: every rank value, the legacy user_renamed flag, AND a bare `title_source='user'` row with
  // the flag cleared — the case the review caught (the SQL CASE has both rank-50 arms, so it agrees
  // with titleRank() even where the two fields disagree).
  const FIXTURE = Object.freeze([
    { id: 'user', title_source: 'user', user_renamed: 1 },
    { id: 'user_source_only', title_source: 'user', user_renamed: 0 },
    { id: 'program', title_source: 'program', user_renamed: 0 },
    { id: 'provider', title_source: 'provider_title', user_renamed: 0 },
    { id: 'ai', title_source: 'ai_title', user_renamed: 0 },
    { id: 'default', title_source: 'default', user_renamed: 0 },
    { id: 'none', title_source: '', user_renamed: 0 },
    { id: 'legacy', title_source: 'ai_title', user_renamed: 1 },
  ]);

  it('SQL rank == titleRank for every fixture row', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE ctm_sessions (id TEXT, title_source TEXT, user_renamed INTEGER)');
      const insert = db.prepare('INSERT INTO ctm_sessions (id, title_source, user_renamed) VALUES (?, ?, ?)');
      for (const row of FIXTURE) insert.run(row.id, row.title_source, row.user_renamed);

      const rows = db.prepare(`SELECT id, title_source, user_renamed, ${titleRankSql()} AS rank FROM ctm_sessions ORDER BY rowid`).all();
      assert.equal(rows.length, 8);
      for (const row of rows) {
        assert.equal(row.rank, titleRank(row), `rank mismatch for ${row.id}`);
      }
      assert.deepEqual(rows.map((r) => r.rank), [50, 50, 40, 30, 20, 10, 0, 50]);
    } finally {
      db.close();
    }
  });

  it('honours a custom table alias', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE ctm_sessions (id TEXT, title_source TEXT, user_renamed INTEGER)');
      db.prepare('INSERT INTO ctm_sessions VALUES (?, ?, ?)').run('x', 'program', 0);
      const row = db.prepare(`SELECT ${titleRankSql('s')} AS rank FROM ctm_sessions s`).get();
      assert.equal(row.rank, 40);
    } finally {
      db.close();
    }
  });

  it('INCOMING_RANK_SQL ranks a bound source like TITLE_SOURCES', () => {
    const db = new Database(':memory:');
    try {
      const rank = (source) => db.prepare(`SELECT ${INCOMING_RANK_SQL} AS rank`).get(source).rank;
      assert.equal(rank('user'), 50);
      assert.equal(rank('program'), 40);
      assert.equal(rank('provider_title'), 30);
      assert.equal(rank('ai_title'), 20);
      assert.equal(rank('default'), 10);
      assert.equal(rank(''), 0);
      assert.equal(rank('repair'), 0);
    } finally {
      db.close();
    }
  });

  it('the SQL CASE is the policy literal', () => {
    assert.equal(titleRankSql(), "CASE WHEN COALESCE(ctm_sessions.user_renamed,0)=1 THEN 50"
      + " WHEN ctm_sessions.title_source='user' THEN 50"
      + " WHEN ctm_sessions.title_source='program' THEN 40 WHEN ctm_sessions.title_source='provider_title' THEN 30"
      + " WHEN ctm_sessions.title_source='ai_title' THEN 20 WHEN ctm_sessions.title_source='default' THEN 10 ELSE 0 END");
  });

  it('canWrite is rank(incoming) >= rank(stored)', () => {
    assert.equal(canWrite({ title_source: 'ai_title' }, 'ai_title'), true);
    assert.equal(canWrite({ title_source: 'ai_title' }, 'default'), false);
    assert.equal(canWrite({ title_source: 'provider_title' }, 'ai_title'), false);
    assert.equal(canWrite({ title_source: 'provider_title' }, 'user'), true);
    assert.equal(canWrite({ title_source: 'ai_title' }, 'user'), true);
    assert.equal(canWrite({ user_renamed: 1, title_source: '' }, 'program'), false);
    assert.equal(canWrite({ title_source: '' }, 'repair'), true);
  });
});

describe('resolveTitleView', () => {
  it('adds the lane prefix for a worker membership, base stays unprefixed', () => {
    const view = resolveTitleView(
      { title: 'fix pin test', title_source: 'ai_title' },
      { role: 'worker', laneSlug: 'ai-title-logic' });
    assert.equal(view.text, 'ai-title-logic: fix pin test');
    assert.equal(view.base, 'fix pin test');
    assert.equal(view.prefix, 'ai-title-logic: ');
    assert.equal(view.source, 'ai_title');
    assert.equal(view.rank, 20);
  });

  it('never doubles an already-prefixed stored title', () => {
    const view = resolveTitleView(
      { title: 'ai-title-logic: fix pin test', title_source: 'ai_title' },
      { role: 'worker', laneSlug: 'ai-title-logic' });
    assert.equal(view.text, 'ai-title-logic: fix pin test');
    assert.equal(view.base, 'fix pin test');
  });

  it('an empty stored title falls back to the first human message', () => {
    const view = resolveTitleView({ title: '', first_message: 'do the thing' }, null);
    assert.equal(view.text, 'do the thing');
    assert.equal(view.base, 'do the thing');
    assert.equal(view.rank, 0);
    assert.equal(view.prefix, '');
  });

  it('rank 0 with a rename_name resolves to the rename_name', () => {
    const view = resolveTitleView({ title: '', rename_name: 'my name', first_message: 'x' }, null);
    assert.equal(view.base, 'my name');
    assert.equal(view.text, 'my name');
  });

  it('does not prefix a non-worker membership (tl / em / null)', () => {
    for (const membership of [{ role: 'tl', laneSlug: 'ai-title-logic' }, { role: 'em', laneSlug: 'ai-title-logic' }, null]) {
      const view = resolveTitleView({ title: 'plain', title_source: 'user', user_renamed: 1 }, membership);
      assert.equal(view.prefix, '');
      assert.equal(view.text, 'plain');
    }
  });

  it('follows the fallback chain: stored(rank>0) → rename_name → first_message → last_user_content → first_assistant_text', () => {
    const chain = {
      title: '', rename_name: '', first_message: 'fm', last_user_content: 'luc', first_assistant_text: 'fat',
    };
    assert.equal(resolveTitleView(chain, null).base, 'fm');
    assert.equal(resolveTitleView({ ...chain, rename_name: 'rn' }, null).base, 'rn');
    assert.equal(resolveTitleView({ last_user_content: 'luc', first_assistant_text: 'fat' }, null).base, 'luc');
    assert.equal(resolveTitleView({ first_assistant_text: 'fat' }, null).base, 'fat');
    assert.equal(resolveTitleView({}, null).base, '');
  });

  it('accepts the camelCase payload shape', () => {
    assert.equal(resolveTitleView({ firstMessage: 'fm', renameName: 'rn' }).base, 'rn');
    assert.equal(resolveTitleView({ firstMessage: 'fm' }).base, 'fm');
    assert.equal(resolveTitleView({ title: 'stored', titleSource: 'ai_title' }).source, 'ai_title');
  });

  it('fallback is the first human message trimmed to 120 chars', () => {
    const long = 'x'.repeat(200);
    const view = resolveTitleView({ title: 'stored', title_source: 'user', user_renamed: 1, first_message: long }, null);
    assert.equal(view.base, 'stored');
    assert.equal(view.fallback.length, 120);
    assert.equal(view.fallback, 'x'.repeat(120));
  });
});

describe('dueForDriftRetitle', () => {
  const OLD = '2000-01-01T00:00:00.000Z';
  const base = { titleSource: 'ai_title', titleUpdatedAt: OLD };

  it('is due at the checkpoints (1→5), (5→10), (10→20)', () => {
    assert.equal(dueForDriftRetitle({ ...base, userMsgCount: 5, titleAiMsgCount: 1, titleAiGenerations: 1 }), true);
    assert.equal(dueForDriftRetitle({ ...base, userMsgCount: 10, titleAiMsgCount: 5, titleAiGenerations: 2 }), true);
    assert.equal(dueForDriftRetitle({ ...base, userMsgCount: 20, titleAiMsgCount: 10, titleAiGenerations: 3 }), true);
  });

  it('is not due below the checkpoint', () => {
    assert.equal(dueForDriftRetitle({ ...base, userMsgCount: 4, titleAiMsgCount: 1, titleAiGenerations: 1 }), false);
  });

  it('is not due for a source other than ai_title', () => {
    assert.equal(dueForDriftRetitle({ ...base, titleSource: 'user', userMsgCount: 50, titleAiMsgCount: 1, titleAiGenerations: 1 }), false);
    assert.equal(dueForDriftRetitle({ ...base, titleSource: 'provider_title', userMsgCount: 50, titleAiMsgCount: 1, titleAiGenerations: 1 }), false);
  });

  it('is not due once generations reach the cap', () => {
    assert.equal(dueForDriftRetitle({ ...base, userMsgCount: 200, titleAiMsgCount: 1, titleAiGenerations: 6 }), false);
  });

  it('is not due when the last write was under 20 min ago', () => {
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    assert.equal(dueForDriftRetitle(
      { titleSource: 'ai_title', userMsgCount: 5, titleAiMsgCount: 1, titleAiGenerations: 1, titleUpdatedAt: new Date(now - 60 * 1000).toISOString() },
      now), false);
    assert.equal(dueForDriftRetitle(
      { titleSource: 'ai_title', userMsgCount: 5, titleAiMsgCount: 1, titleAiGenerations: 1, titleUpdatedAt: new Date(now - 21 * 60 * 1000).toISOString() },
      now), true);
  });

  it('treats a missing or invalid titleUpdatedAt as old enough', () => {
    assert.equal(dueForDriftRetitle({ titleSource: 'ai_title', userMsgCount: 5, titleAiMsgCount: 1, titleAiGenerations: 1 }), true);
    assert.equal(dueForDriftRetitle({ titleSource: 'ai_title', userMsgCount: 5, titleAiMsgCount: 1, titleAiGenerations: 1, titleUpdatedAt: 'not-a-date' }), true);
  });
});
