'use strict';

const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

/*
 * missing-transcript-conv-default.test.js — guards the wiring for:
 *   (A) preserve the server-backed session surface when a local transcript is missing,
 *   (B) confine the "can't resume" warning to the resume-blocked card (no blocking toast),
 *   (C) one card for both providers: "Resume from stored history" (resume-from-store endpoint).
 *
 * The card logic lives in browser-only code (index.html, runtime-20.js) that has no node-testable
 * seam, so those arms are pinned at the source level (the same approach used for the
 * background-agents running-status wiring). The endpoints are exercised for real via their
 * injectable handlers.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const { listRegisteredRoutes } = require('../lib/api-router');
const { readLogicalSource } = require('../tests/helpers/source-slice');
// `server.js` is a split loader, so its pre-split program (every top-level statement
// in the original order) comes from readLogicalSource; every other entry has no manifest and
// falls through to the plain read, exactly as before.
const read = (rel) => (rel === 'server.js'
  ? readLogicalSource('packages/ctm/server.js')
  : fs.readFileSync(path.join(repoRoot, rel), 'utf8'));

describe('server: missing-transcript preflight branch', () => {
  const server = read('server.js');
  const preparedCreate = read('lib/session-create/prepared.js');
  const resolveLaunchParams = read('lib/create/resolve-launch-params.js');
  // the "the ladder's preflight wins over the plan's own resume preflight"
  // rule now lives once, in the shared hook both launch paths call.
  const agentCliUpdateWait = read('lib/agent-cli-update-wait.js');

  it('confines the warning to the session page — both missing codes are deterministic (no-toast) failures', () => {
    // Deterministic preflight failures route through _notifyResumePreflightFailure, which sends a
    // quarantine `resume-blocked` (no interrupting toast) rather than the toast+error transient path.
    assert.match(server, /_DETERMINISTIC_PREFLIGHT_CODES = new Set\(\[[\s\S]*?'missing_claude_transcript'/);
    assert.match(server, /require\('\.\/lib\/session-create\/prepared'\)\.createPreparedSessionCreate\(/);
    assert.match(preparedCreate, /_notifyPreparedResumePreflightFailure\(id, ws, result\.plan\.agentType \|\| initialAgentType, resumePreflight\)/);
    assert.match(server, /_notifyResumePreflightFailure\(id, ws, agentType, resumePreflight\)/);
  });

  it('stashes the resume ladder answer for BOTH missing codes without selecting a client surface', () => {
    assert.match(server, /MISSING_TRANSCRIPT_CODES\.has\(resumePreflight\.code\) && existingSession/);
    assert.match(server, /existingSession\._resumeRung = \{/);
    assert.doesNotMatch(server, /missing_claude_transcript' && existingSession/);
  });

  it('clears the in-memory field for both providers when a launch proceeds', () => {
    assert.match(resolveLaunchParams, /createAgentType === 'claude' \|\| createAgentType === 'codex'\) && claudeResumeId/);
    assert.match(resolveLaunchParams, /existingSession\._resumeRung = null;/);
  });

  it('both launch paths ask the ladder before the block is reported, and re-plan once a copy is restored', () => {
    assert.match(server, /const rungHook = await _resolveMissingTranscriptRung\(task\.session_id, launchPlanResult\.plan, detectAgentType\(task\.cmd\)\)/);
    assert.match(preparedCreate, /const rungHook = await _resolveMissingTranscriptRung\(id, result\.plan, initialAgentType\)/);
    // hoisted the per-site `rungHook.preflight || <plan>.resume?.preflight`
    // choice into lib/agent-cli-update-wait.js (the same rule the removed lines pinned here): the
    // shared hook computes it once and both launch paths report the answer it hands back, so the
    // ladder's preflight still wins over the plan's own resume preflight on both paths.
    assert.match(agentCliUpdateWait, /preflight: rungHook\?\.preflight \|\| plan\?\.resume\?\.preflight,/);
    assert.match(server, /const cliHook = await agentCliUpdateWait\.runAgentCliUpdateHook\(\{ plan: launchPlanResult\.plan, rungHook, site: 'deferred',/);
    assert.match(server, /if \(launchPlanResult\.plan\?\.blockReason\) \{[\s\S]{0,800}?cliHook\.preflight,/);
    assert.match(preparedCreate, /const cliHook = await runAgentCliUpdateHook\(\{ plan: result\.plan, rungHook, site: 'create',/);
    assert.match(preparedCreate, /const resumePreflight = cliHook\.preflight;/);
    assert.match(preparedCreate, /result = await runLaunchPlan\(result\.plan\)/);
    assert.match(server, /launchPlanResult = await runDeferredLaunchPlan\(launchPlanResult\.plan\)/);
    assert.match(read('workers/transcript-archive-worker.js'), /case 'restore': return archiver\.restoreUnit/);
  });

  it('returns the enriched preflight for a deep-frozen launch plan instead of assigning it', async () => {
    const vm = require('node:vm');
    const start = server.indexOf('async function _resolveMissingTranscriptRung(');
    const end = server.indexOf('\nfunction _notifyPreparedResumePreflightFailure', start);
    assert.ok(start > 0 && end > start, 'function slice found');
    const enrichedPreflight = { ok: false, code: 'missing_claude_transcript', resumeRung: 'restore', restoreError: 'not_primary', coverage: { turns: 3 } };
    const context = {
      module: { exports: {} },
      require: (name) => {
        if (name === './lib/resume-from-store-client') return { resolveResumeRungOffThread: async () => ({}) };
        if (name === './lib/resume-rung-enrich') return { enrichMissingTranscriptFailure: async () => ({ restored: false, preflight: enrichedPreflight }) };
        throw new Error('unexpected require ' + name);
      },
      dbModule: { getSessionIdentity: () => ({ primaryAgent: {} }), getDbPath: () => '' },
      SESSION_TRANSCRIPT_TRASH_ROOT: '',
      _restoreTranscriptFromArchive: async () => ({}),
      errorSink: { report() {} },
    };
    vm.createContext(context);
    vm.runInContext(server.slice(start, end) + '\nmodule.exports = { _resolveMissingTranscriptRung };', context);
    const original = { ok: false, code: 'missing_claude_transcript' };
    const resume = Object.freeze({ preflight: Object.freeze(original) });
    const plan = Object.freeze({ blockReason: Object.freeze({ code: 'missing_claude_transcript' }), resume, agentType: 'claude' });
    const out = await context.module.exports._resolveMissingTranscriptRung('abcdef12', plan, 'claude');
    assert.strictEqual(out.restored, false);
    assert.strictEqual(out.preflight.resumeRung, 'restore');
    assert.strictEqual(out.preflight.restoreError, 'not_primary');
    assert.strictEqual(plan.resume.preflight.resumeRung, undefined, 'the frozen plan is left untouched');
    const clean = Object.freeze({ resume: Object.freeze({ preflight: Object.freeze({ ok: true }) }) });
    const pass = await context.module.exports._resolveMissingTranscriptRung('abcdef12', clean, 'claude');
    assert.strictEqual(pass.restored, false);
    assert.strictEqual(pass.preflight, clean.resume.preflight);
  });

  it('broadcasts resumeRung in the session payload and the ladder fields in every resume-blocked message', () => {
    assert.match(server, /resumeRung: s\._resumeRung \|\| null,/);
    // the rung-wire builder moved to lib/resume-blocked-wire.js (server.js imports it now),
    // so the call reads `resumeBlockedRungWire` — same payload shape, same argument.
    assert.match(server, /resumeBlockedWire\(id, blockedInfo, \{ agentType, rungWire: resumeBlockedRungWire\(blockedInfo\) \}\)/);
    assert.match(server, /resumeBlockedRung: resumeBlocked\?\.resumeRung/);
  });
});

describe('client: one resume-blocked card for both missing-transcript codes', () => {
  const streamView = read('public/js/stream-view.js');
  const index = readDashboardClientSource(repoRoot);

  it('activation resolves the server-backed preference, then the blocked-store default, then CLI', () => {
    assert.match(streamView, /function applySessionSurfacePreference\(sessionId, opts\)/);
    assert.match(streamView, /_sessionSurfacePreference\(sessionId\)/);
    assert.match(streamView, /const blockedDefault = _defaultSurfaceForBlockedSession\(sessionId\);/);
    assert.match(streamView, /_streamState\.navigationView \|\| _viewModeForSurface\(preference \|\| 'cli'\)/);
    assert.doesNotMatch(streamView, /ctm-default-session-view/);
    // The default never writes a preference: applySessionSurfacePreference stays remember:false.
    const start = streamView.indexOf('function applySessionSurfacePreference(');
    assert.match(streamView.slice(start, start + 1600), /remember: false/);
  });

  const sliceFn = (src, name) => {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' found');
    return src.slice(start, src.indexOf('\n}\n', start) + 3);
  };

  it('a blocked session (resume.phase blocked, schema 2) does not force the terminal surface (live function)', () => {
    const vm = require('node:vm');
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(sliceFn(read('public/js/terminal/runtime-20.js'), '_resumeRequiresTerminalSurface') + '\nthis.fn = _resumeRequiresTerminalSurface;', ctx);
    assert.strictEqual(ctx.fn({ resume: { schemaVersion: 2, phase: 'blocked' } }), false);
    assert.strictEqual(ctx.fn({ meta: { resume: { schemaVersion: 2, phase: 'blocked' } } }), false);
    assert.strictEqual(ctx.fn({ resume: { schemaVersion: 2, phase: 'loading' } }), true, 'sanity: the live function does force loading');
  });

  it('the real applySessionSurfacePreference opens a store-rung blocked session on Conv without locking navigation', () => {
    const vm = require('node:vm');
    const sessions = new Map();
    const calls = [];
    const context = {
      state: { sessions },
      window: {},
      _streamState: { navigationView: 'terminal' },
      _resolveSessionView: (id, requested) => requested,
      setSessionView: (id, view, opts) => { calls.push({ view, opts }); return view; },
    };
    vm.createContext(context);
    const src = ['_surfaceForViewMode', '_viewModeForSurface', '_sessionSurfacePreference', '_defaultSurfaceForBlockedSession', 'applySessionSurfacePreference']
      .map((n) => sliceFn(streamView, n)).join('\n');
    vm.runInContext(src + '\nthis.apply = applySessionSurfacePreference; this.getDefault = _defaultSurfaceForBlockedSession;', context);
    const run = (record) => {
      sessions.set('x', record);
      calls.length = 0;
      context._streamState.navigationView = 'terminal';
      context.apply('x');
      return { view: calls[0].view, remember: calls[0].opts.remember, nav: context._streamState.navigationView };
    };
    assert.deepStrictEqual(run({ _resumeBlocked: true, _resumeBlockedRung: 'store', meta: {} }), { view: 'conversation', remember: false, nav: 'terminal' });
    assert.strictEqual(run({ _resumeBlocked: true, _resumeBlockedRung: 'fresh', meta: {} }).view, 'terminal');
    assert.strictEqual(run({ _resumeBlocked: true, _resumeBlockedRung: 'store', meta: { surfacePreference: 'cli' } }).view, 'terminal');
    assert.strictEqual(run({ _resumeBlocked: false, _resumeBlockedRung: '', meta: {} }).view, 'terminal');
    // with no navigation intent the default does not become one
    sessions.set('x', { _resumeBlocked: true, _resumeBlockedRung: 'store', meta: {} });
    context._streamState.navigationView = null;
    context.apply('x');
    assert.strictEqual(context._streamState.navigationView, null);
    assert.strictEqual(context.getDefault('missing'), '');
  });

  it('getPreferredSessionView agrees with the blocked default', () => {
    assert.match(streamView, /_sessionSurfacePreference\(id\) \|\| _defaultSurfaceForBlockedSession\(id\) \|\| 'cli'/);
  });

  it('onSessionResumeBlocked re-applies the surface once, on the transition into store, on the active tab only', () => {
    const vm = require('node:vm');
    const runtime = read('public/js/terminal/runtime-20.js');
    const sessions = new Map([['t1', { container: {}, _snapshotRetryTimer: null }], ['t2', { container: {}, _snapshotRetryTimer: null }]]);
    let applied = [];
    const noop = () => {};
    const context = {
      state: { sessions, activeTab: 't1' },
      _clearRestoreRetryNarration: noop, _resumeBlockedFactsOf: () => ({}), _applySessionLifecycleState: noop,
      _clearSessionLifecycle: noop, _setSessionLifecycleBanner: noop, _clearSessionRestoreUiState: noop,
      _syncTerminalInputOwnership: noop, _renderResumeBlockedOverlay: () => true, _mountResumeBlockedSession: noop,
      _clearExhaustedResumeBlock: noop, onSessionRestoreFailed: noop, clearTimeout,
      _sessionSurfacePreference: (id) => (id === 't2pref' ? 'cli' : ''),
      applySessionSurfacePreference: (id) => applied.push(id),
    };
    vm.createContext(context);
    vm.runInContext(sliceFn(runtime, 'onSessionResumeBlocked') + '\nthis.fn = onSessionResumeBlocked;', context);
    context.fn({ id: 't1', code: 'missing_claude_transcript', resumeRung: 'store' });
    assert.deepStrictEqual(applied, ['t1']);
    context.fn({ id: 't1', code: 'missing_claude_transcript', resumeRung: 'store' });
    assert.deepStrictEqual(applied, ['t1'], 'an identical repeat message never re-applies');
    context.fn({ id: 't2', code: 'missing_claude_transcript', resumeRung: 'store' });
    assert.deepStrictEqual(applied, ['t1'], 'a non-active tab never re-applies');
    sessions.set('t1', { container: {}, _resumeBlockedRung: 'fresh' });
    context.fn({ id: 't1', code: 'missing_claude_transcript', resumeRung: 'store' });
    assert.deepStrictEqual(applied, ['t1', 't1'], 'fresh -> store is a transition');
  });

  it('the rung is stored on the client record where the blocked flag is set and cleared', () => {
    const runtime = read('public/js/terminal/runtime-20.js');
    assert.match(runtime, /s\._resumeBlockedRung = String\(\(msg && msg\.resumeRung\) \|\| ''\);/);
    assert.strictEqual((runtime.match(/s\._resumeBlockedRung = '';/g) || []).length, 1);
    assert.strictEqual((read('public/index.html').match(/_resumeBlockedRung = '';/g) || []).length, 2);
  });

  it('surface changes persist through the session preference protocol', () => {
    assert.match(streamView, /type: 'session-surface-preference'/);
    assert.match(streamView, /surfacePreference = surface/);
    assert.match(streamView, /surface_preference = surface/);
  });

  it('the Claude-only banner and its fork launcher are gone; the card is the only surface', () => {
    // Names are assembled so this file itself never contains the retired identifiers.
    const retired = ['session-transcript-', 'missing-banner', '|start', 'NewSessionFromHistory|_launch', 'ClaudeFork|_applyLocal', 'TranscriptMissing'].join('');
    assert.doesNotMatch(index, new RegExp(retired));
    assert.doesNotMatch(streamView, /_ctmSyncLocalTranscriptMissingBanner/);
    assert.doesNotMatch(read('public/css/app.css'), new RegExp(['stmb', '-|session-transcript-', 'missing-banner'].join('')));
    // onSessionResumeBlocked no longer diverts the Claude code away from the card.
    const start = index.indexOf('function onSessionResumeBlocked(msg)');
    const end = index.indexOf('function _ensureTerminalSessionClientShape', start);
    assert.doesNotMatch(index.slice(start, end), /missing_claude_transcript/);
  });

  it('the card offers the store, restore, start-fresh and conversation actions, store first when says so', () => {
    assert.match(index, /function _appendResumeBlockedActions\(actions, s, msg\)/);
    assert.match(index, /'Resume from stored history'/);
    assert.match(index, /'Restore and resume'/);
    assert.match(index, /Restore lands with the archive work/);
    assert.match(index, /\b(?:msg|m)\.offerStoreFirst === true/);
    assert.match(index, /\/api\/session\/resume-from-store/);
    assert.match(index, /\/api\/session\/restore-transcript/);
    assert.match(index, /function _resumeBlockedActionsFor\(msg\)/);
    assert.match(index, /'Check again'/);
    assert.match(index, /CTM has \$\{Number\(st\.human\) \|\| 0\} prompts \(\$\{total\} turns\) of this conversation/);
  });

  it('the sessions-list projection rebuilds the card with the ladder fields', () => {
    assert.match(index, /resumeRung: sess\.resumeBlockedRung \|\| ''/);
    assert.match(index, /coverage: sess\.resumeBlockedCoverage \|\| null/);
    assert.match(index, /offerStoreFirst: sess\.resumeBlockedOfferStoreFirst === true/);
    assert.match(index, /origin: sess\.resumeBlockedOrigin \|\| 'unknown'/);
  });

  it('the desktop fork resumes through the shared resume spec', () => {
    assert.match(index, /function _launchResumedAgentSession\(provider, agentSessionId, cwd, label, ctmSessionId\)/);
    assert.match(index, /_clientResumeSpecFor\(provider, agentSessionId\)/);
  });
});

describe('api: resume-from-store endpoint', () => {
  const routeModule = read('lib/api/resume-from-store.js');
  const server = read('server.js');

  it('registers the POST route in the api router and wires it in server.js', () => {
    require('../lib/api/resume-from-store').register();
    assert.ok(listRegisteredRoutes().some((r) => r.method === 'POST' && r.spec === '/api/session/resume-from-store'));
    assert.ok(listRegisteredRoutes().some((r) => r.method === 'GET' && r.spec === '/api/session/resume-rung'));
    assert.ok(listRegisteredRoutes().some((r) => r.method === 'POST' && r.spec === '/api/session/restore-transcript'));
    assert.match(server, /resumeFromStoreApi\.configure\(/);
    assert.match(server, /resumeFromStoreApi\.register\(\)/);
  });

  it('maps no_history to 409, serves claude and codex, rejects other providers; the deterministic fork module is gone', () => {
    assert.match(routeModule, /error: 'no_history'/);
    assert.match(routeModule, /send\(res, 409/);
    assert.match(routeModule, /provider !== 'claude' && provider !== 'codex'/);
    assert.match(routeModule, /send\(res, 400, \{ error: 'unsupported_provider' \}\)/);
    assert.match(routeModule, /writeCodexRollout/);
    assert.equal(fs.existsSync(path.join(repoRoot, 'lib', 'history-fork.js')), false);
  });
});
