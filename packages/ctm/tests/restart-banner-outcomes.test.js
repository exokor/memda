'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe, before, after } = test;
const { decideRestartBanner, restartBannerFingerprint } = require('../public/js/restart-banner-policy');
// The shared desktop harness (live functions out of public/js/app/restart-banner.js): tests/helpers/restart-banner-harness.js.
const { functionSource, BANNER_SOURCE, BANNER, bannerConst, bannerEl, BANNER_IDS, desktopHarness } = require('./helpers/restart-banner-harness');
// The renderer writes a held outcome into the one banner element and reveals the override button.
// Evaluated out of the live source with a minimal DOM stand-in (same technique as
// tests/restart-banner-live-latch.test.js), so "the banner shows it" is measured, not assumed.
describe('renderer: a held outcome takes over the banner', () => {
  function elementStub(id) {
    const classes = new Set();
    return {
      id,
      dataset: {},
      hidden: false,
      textContent: '',
      title: '',
      attrs: {},
      classes,
      setAttribute(name, value) { this.attrs[name] = value; },
      contains() { return false; },
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
    };
  }

  function harness(state) {
    const els = Object.create(null);
    for (const id of ['restart-banner', 'restart-banner-msg', 'restart-banner-restart-group',
      'restart-banner-reload', 'restart-banner-resume', 'restart-banner-dismiss', 'restart-banner-restart-anyway']) {
      els[id] = elementStub(id);
    }
    const context = {
      state,
      RESTART_BANNER_DISMISS_LS: 'ctm.restartBannerDismissed',
      localStorage: { getItem: () => null, setItem: () => {} },
      document: { getElementById: (id) => els[id] || null },
      window: { RestartBannerPolicy: require('../public/js/restart-banner-policy') },
      closeRestartBannerMenu: () => {},
    };
    // renderRestartBanner reaches two module-scope helpers, the gate-line renderer and the restart-intent
    // helpers; inject the REAL bodies (same technique as _restartCtm) so the renderer under test is
    // production code.
    for (const name of ['_restartBannerActionIds', 'restartGateInfo', 'renderRestartGateLine',
      'restartIntentDismissStoreKey', '_readRestartIntentDismissed', 'restartIntentDuration', 'restartIntentInfo']) {
      context[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, name) + '); }')(context);
    }
    const renderer = new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, 'renderRestartBanner') + '); }');
    return { render: renderer(context), els };
  }

  const EMPTY_CTM = { reloadRequired: false, backendRestartRequired: false, protocolIncompatible: false, loadedBuildId: '', latestBuildId: '' };

  test('shows the policy sentence and reveals "Restart anyway" for a held outcome with an anyway action', () => {
    const POLICY = require('../public/js/restart-banner-policy');
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: { deadline_at: '2026-11-29T21:30:00Z' } } });
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM }, outcome } };
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner'].classes.has('active'), true, 'the banner is visible');
    assert.match(els['restart-banner-msg'].textContent, /^Restart refused — not run: /);
    assert.match(els['restart-banner-msg'].textContent, /daily backup is running/);
    assert.equal(els['restart-banner-restart-anyway'].hidden, false, 'the override button is shown');
    assert.equal(els['restart-banner-restart-group'].hidden, true, 'the ordinary restart group is suppressed');
    assert.equal(els['restart-banner'].dataset.fingerprint, '', 'a held outcome owns no dismissal fingerprint');
  });

  test('with no held outcome the override button stays hidden', () => {
    const state = {
      appRuntime: { latest: null },
      restartBanner: { ctm: { ...EMPTY_CTM, backendRestartRequired: true, loadedBuildId: '1a2b3c4d5', latestBuildId: '5d6e7f8a9' }, gate: { ctm: { allowed: true } } },
    };
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner-restart-anyway'].hidden, true);
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
  });

  test('a held declared-work outcome names the interrupted work on the override button', () => {
    const POLICY = require('../public/js/restart-banner-policy');
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { error: 'restart_inhibited', inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 } }] } });
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM }, outcome } };
    const { render, els } = harness(state);
    render();
    assert.match(els['restart-banner-msg'].textContent, /^Restart refused — not run: Restart held by 1 declared job: memda stage loop \(pid 12345\)\.$/);
    assert.equal(els['restart-banner-restart-anyway'].hidden, false);
    assert.equal(els['restart-banner-restart-anyway'].textContent, 'Restart anyway… (interrupts: memda stage loop)', 'the words ride the policy, never a literal');
    assert.equal(els['restart-banner-restart-group'].hidden, true, 'the plain Restart group is not offered while held');
  });
});
// ---------------------------------------------------------------------------
// Phone (owner decision): the phone shell says a refused restart in plain words too. The 409
// `unvalidated_boot`
// refusal and its `allow_unvalidated=1` waiver were REMOVED, so what remains is a held outcome whose
// overrides come from the SURVIVING refusals (a backup hold -> abandon_backup=true).
// public/m/more.js's renderRestartNotice draws the SAME text the desktop banner shows, from the shared
// public/js/restart-banner-policy.js helper, with a "Restart anyway" button that asks for confirmation
// first. The real function bodies are evaluated out of the live source, so this pins production
// behavior. (Extends this file rather than adding a new tests/ file — the phone coverage lives beside
// its desktop twin.)
// ---------------------------------------------------------------------------
describe('phone: renderRestartNotice says the refusal and offers a confirmed override', () => {
  const MORE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
  const POLICY = require('../public/js/restart-banner-policy');
  const BACKUP_BODY = {
    ok: false,
    error: 'backup_in_progress',
    backup: { started_at: '2026-11-29T21:00:00Z', deadline_at: '2026-11-29T21:30:00Z' },
    hint: 'a daily backup is running; POST ?abandon_backup=true to stop it',
  };

  // renderRestartNotice reads the shared helper off the global (the phone's index.html loads
  // /js/restart-banner-policy.js as a classic script, exactly like the desktop).
  before(() => { globalThis.RestartBannerPolicy = require('../public/js/restart-banner-policy'); });
  after(() => { delete globalThis.RestartBannerPolicy; });

  function buildRenderRestartNotice() {
    const src = `${functionSource(MORE_SOURCE, 'ctxValue')}\n${functionSource(MORE_SOURCE, 'renderRestartNotice')}`;
    const factory = new Function('context', `with (context) { ${src}\n return renderRestartNotice; }`);
    return factory({});
  }

  function buildRestartCtm({ confirmAnswer = false, respond } = {}) {
    const calls = { api: [], confirm: [] };
    const state = { restart: null, auth: { scopes: ['admin'] } };
    const context = { window: { confirm: (msg) => { calls.confirm.push(msg); return confirmAnswer; } }, setTimeout: () => 0, clearTimeout: () => {}, _phoneRestartWaitTimer: null };
    const src = `${functionSource(MORE_SOURCE, 'ctxValue')}\n${functionSource(MORE_SOURCE, 'describePhoneOutcome')}\n${functionSource(MORE_SOURCE, 'holdPhoneRestartWait')}\nasync ${functionSource(MORE_SOURCE, 'restartCtm')}`;
    const factory = new Function('context', `with (context) { ${src}\n return restartCtm; }`);
    const ctx = {
      api: async (requestPath, options) => {
        calls.api.push({ path: requestPath, options });
        return respond ? respond() : { ok: true, message: 'CTM server restarting.' };
      },
      state,
      setConnection: () => {},
      toast: () => {},
      renderMore: () => {},
    };
    return { restartCtm: factory(context), calls, ctx, state };
  }

  const renderNotice = buildRenderRestartNotice();
  const escCtx = { esc: (value) => String(value == null ? '' : value) };

  test('a backup-held outcome renders the policy sentence and a "Restart anyway" button', () => {
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: BACKUP_BODY });
    const html = renderNotice(escCtx, { status: 'outcome', outcome, message: '' }, true);
    assert.match(html, /class="restart-notice error"/, 'reuses the existing notice styling');
    assert.match(html, /Restart refused — not run/, 'names the refusal');
    assert.match(html, /daily backup is running/, 'the policy sentence for a backup hold');
    assert.match(html, /Restart anyway/, 'offers the override');
    assert.match(html, /id="restart-anyway-btn"/, 'the override button is the one the shell wires');
    assert.equal(html.includes('allow_unvalidated'), false, 'the removed waiver is never offered');
  });

  test('the existing blocked state is unchanged (still the Force restart path)', () => {
    const html = renderNotice(escCtx, { status: 'blocked', activeSessions: 2, blockingSessions: [], restorableSessions: 0 }, true);
    assert.match(html, /Force restart/);
    assert.equal(html.includes('restart-anyway-btn'), false, 'the override belongs to the refusal only');
  });

  test('the blocked notice reads the POLICY sentence, with the session names listed under it', () => {
    const outcome = require('../public/js/restart-banner-policy').describeRestartOutcome({
      service: 'ctm', status: 409, body: { error: 'Blocked: 2 sessions', active_sessions: 2, blocking_sessions: [{ label: 'fix-lane' }] },
    });
    const html = renderNotice(escCtx, { status: 'blocked', activeSessions: 2, blockingSessions: [{ label: 'fix-lane', why_text: 'open turn' }], outcome }, true);
    assert.match(html, /Restart not run/, 'the policy title for a session block');
    assert.match(html, /2 sessions would be interrupted: fix-lane\./, 'the policy body for a session block (same words as the desktop)');
    assert.match(html, /fix-lane — open turn/, 'the phone still lists the named blocker under the policy sentence');
    assert.match(html, /Force restart/, 'and keeps the existing force control');
    assert.equal(/Normal restart was blocked/.test(html), false, 'the pre-existing divergent copy is gone');
  });

  test('a 409 restart_requester_required takes the policy words, never the server hint', async () => {
    const hint = 'this request had no attributable requester';
    const { restartCtm, ctx, state } = buildRestartCtm({
      respond: () => { const err = new Error('refused'); err.status = 409; err.payload = { error: 'restart_requester_required', hint }; throw err; },
    });
    await restartCtm(ctx, false, false);
    assert.equal(state.restart.status, 'outcome', 'is a held policy outcome, not the ad-hoc "error" state');
    assert.equal(state.restart.outcome.case, 'ctm:restart_requester_required');
    assert.match(state.restart.outcome.body, /This page did not say who asked for the restart/);
    const html = renderNotice(escCtx, state.restart, true);
    assert.equal(html.includes(hint), false, 'the raw server hint reaches no phone surface');
    assert.match(html, /This page did not say who asked for the restart/, 'the policy sentence is what the phone shows');
  });

  test('a 409 blocked still routes to the blocked (Force restart) state — unchanged', async () => {
    const blocked = { error: 'Blocked: 1 session', active_sessions: 1, blocking_sessions: [], restorable_sessions: 0, total_sessions: 1 };
    const { restartCtm, ctx, state } = buildRestartCtm({
      confirmAnswer: false,
      respond: () => { const err = new Error('blocked'); err.status = 409; err.payload = blocked; throw err; },
    });
    await restartCtm(ctx, false, false);
    assert.equal(state.restart.status, 'blocked');
    assert.equal(state.restart.activeSessions, 1);
    // A session block carries the policy outcome too, so the sentence comes from the one table.
    assert.equal(state.restart.outcome.case, 'ctm:sessions');
    assert.match(state.restart.outcome.body, /1 session would be interrupted/);
  });
});
// ---------------------------------------------------------------------------
// The gate
// fact, the one outcome table, the two surfaces' wiring, the silence meta-test and the parity test.
// The policy is the single source of the words; the desktop renderer and the phone notice are driven
// out of their LIVE sources, so "the persistent surface changed" is measured, not assumed.
// ---------------------------------------------------------------------------
describe('the gate fact and the outcome table', () => {
  const {
    describeRestartGate, describeRestartOutcome, RESTART_OUTCOME_TEXTS, RESTART_RECONNECT_DEADLINE_MS,
  } = require('../public/js/restart-banner-policy');

  const staleCtm = { backendRestartRequired: true, reloadRequired: false, protocolIncompatible: false, loadedBuildId: 'aaa', latestBuildId: 'bbb' };
  const fmt = () => '21:30';

  test('the truth table — the CTM prompt follows the gate and is withheld while unknown', () => {
    const rows = [
      [{ ctm: { allowed: true } }, true, 'allowed'],
      [{ ctm: { allowed: 'confirm' } }, true, 'confirm'],
      [{ ctm: { allowed: false } }, false, 'refused'],
      [undefined, false, 'unknown'],
    ];
    for (const [gate, shown, label] of rows) {
      const d = decideRestartBanner({ ctm: staleCtm, gate, dismissedFingerprint: null });
      assert.equal(d.segments.includes('CTM backend restart required'), shown, `gate ${label}: prompt shown === ${shown}`);
      assert.equal(d.actions.includes('restart'), shown, `gate ${label}: restart action shown === ${shown}`);
    }
  });

  test('a non-CTM fact still renders while the CTM gate withholds', () => {
    const d = decideRestartBanner({ ctm: { ...staleCtm, protocolIncompatible: true }, gate: undefined });
    assert.equal(d.text, 'Terminal protocol mismatch — reload required', 'the blocking protocol fact is unaffected');
  });

  test('the deadline is the one 90 s number, and the policy still names no forbidden global', () => {
    assert.equal(RESTART_RECONNECT_DEADLINE_MS, 90000);
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'restart-banner-policy.js'), 'utf8');
    assert.equal(/\b(document|window|localStorage|Date)\b/.test(source), false);
    assert.equal(/setTimeout|setInterval/.test(source), false, 'no timer in the policy — the caller owns time');
  });

  test('describeRestartGate names the backup wait with its ONE confirmed waiver', () => {
    const o3 = describeRestartGate({ ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] } }, fmt);
    // The pre-press line is the
    // non-blocking warning form ("Restart will interrupt: …"), not the old "Update installed · waiting…".
    assert.equal(o3.line, 'Restart will interrupt: the daily backup (by 21:30).');
    assert.equal(o3.action.query, 'abandon_backup=true');

    assert.equal(describeRestartGate({ ctm: { allowed: true } }), null, 'no line while the door would accept');
    assert.equal(describeRestartGate(undefined), null, 'no line while the gate is unknown');
  });

  // Every outcome case has one input; the map's keys must be exactly the table's keys, so a case added
  // to the table without a test (or an input without a row) fails here.
  const sha = 'c'.repeat(40);
  const CASE_INPUTS = {
    'ctm:restart_requester_required': { service: 'ctm', status: 409, body: { error: 'restart_requester_required', hint: 'no requester' } },
    'ctm:internal_error': { service: 'ctm', status: 500, body: {} },
    'ctm:unknown_code': { service: 'ctm', status: 418, body: { error: 'teapot' } },
    'ctm:no_answer': { service: 'ctm', error: new Error('Failed to fetch') },
    'ctm:not_back': { service: 'ctm', phase: 'no_reconnect' },
    'ctm:restarted': { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted', boot_sha: sha } },
    'ctm:restarted_slow': { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted', exit_cause: 'teardown-deadline', step: 'old_process_exiting', boot_sha: sha } },
    // A matched restart onto the build it was already on is a SUCCESS, not "did not happen".
    'ctm:restarted_same_build': {
      service: 'ctm', phase: 'after_reconnect',
      receipt: { verdict: 'restarted', restart_id: 'r-same', boot_sha: sha },
      press: { restartId: 'r-same', bootIdAtPress: 'A', buildAtPress: sha },
    },
    // No receipt for THIS press, but the gate came from a NEW process boot.
    'ctm:restarted_untracked': {
      service: 'ctm', phase: 'after_reconnect',
      boot: { boot_id: 'B', build: 'b'.repeat(9) },
      press: { restartId: 'r-x', bootIdAtPress: 'A' },
    },
    'ctm:failed_after_restart': { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'failed', error_code: 'ready_timeout', boot_sha: sha } },
    'ctm:rolled_back': { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'rolled_back', boot_sha: sha } },
    'ctm:did_not_happen': { service: 'ctm', phase: 'after_reconnect', receipt: null },
    'ctm:backup_in_progress': { service: 'ctm', status: 409, body: { error: 'backup_in_progress', retry_after_s: 60, backup: { started_at: '2026-11-29T21:00:00Z', deadline_at: '2026-11-29T22:00:00Z' } } },
    'ctm:sessions': { service: 'ctm', status: 409, body: { error: 'Blocked: 2 sessions would be interrupted', active_sessions: 2, blocking_sessions: [{ label: 'fix-lane' }] } },
    // The declared-work hold on BOTH doors — same refusal body shape and the
    // same `override_inhibitors` waiver, but each names its OWN covering ids (a CTM hold and a Memda hold
    // are different registry entries).
    'ctm:restart_inhibited': {
      service: 'ctm', status: 409,
      body: {
        ok: false, error: 'restart_inhibited', build_change: true,
        inhibitors: [
          { id: 'inh_ctm_a', scopes: ['restart'], reason: 'memda stage loop', holder: { pid: 12345, host: 'h', cmd: 'node' }, created_at: '2026-11-29T20:00:00Z', expires_at: '2026-11-29T21:30:00Z' },
        ],
      },
    },
    'memda:restart_inhibited': {
      service: 'memda', status: 409,
      body: {
        ok: false, error: 'restart_inhibited', build_change: false,
        inhibitors: [
          { id: 'inh_memda_a', scopes: ['memda'], reason: 'nightly soak', holder: { pid: 999, host: 'h', cmd: 'node' }, created_at: '2026-11-29T20:00:00Z', expires_at: '2026-11-29T22:00:00Z' },
        ],
      },
    },
    'memda:ctm_restart_required': { service: 'memda', status: 409, body: { code: 'ctm_restart_required', next: 'Restart CTM first.' } },
    'memda:failed': { service: 'memda', status: 503, body: { message: 'native deps missing' } },
    'all:partial': { service: 'all', memda: { ok: true }, status: 500, body: {} },
  };

  test('the case map and the outcome table cover exactly the same rows', () => {
    assert.deepEqual(Object.keys(CASE_INPUTS).sort(), Object.keys(RESTART_OUTCOME_TEXTS).sort());
  });

  // The partial row delegates its control to the inner CTM row it reports on, so its actions are
  // the inner case's actions, not the table row's empty default. Every other row's actions are the row's.
  const ACTION_OVERRIDES = { 'all:partial': ['retry'] };

  for (const [key, input] of Object.entries(CASE_INPUTS)) {
    test(`outcome ${key}: exact title, non-empty body and actions`, () => {
      const o = describeRestartOutcome(input, fmt);
      const row = RESTART_OUTCOME_TEXTS[key];
      assert.equal(o.case, key, 'the branch key names the case (codes, never text)');
      assert.equal(o.title, row.title);
      assert.ok(o.body && o.body.length > 0, 'never silent');
      assert.deepEqual(o.actions.map((a) => a.id), ACTION_OVERRIDES[key] || row.actions.map((a) => a.id));
      assert.ok(['refused', 'failed', 'unknown', 'restarted', 'partial'].includes(o.kind));
    });
  }

  test('the body names the backup, never "sessions"', () => {
    const o = describeRestartOutcome(CASE_INPUTS['ctm:backup_in_progress'], fmt);
    assert.match(o.body, /daily backup is running/);
    assert.equal(/session/i.test(o.body), false, 'force cannot waive a backup, so it must not read as a session block');
  });

  test('unknown code: the generic row echoes the HTTP status and never returns null', () => {
    const o = describeRestartOutcome({ service: 'ctm', status: 503, body: { error: 'brand_new_code' } });
    assert.equal(o.case, 'ctm:unknown_code');
    assert.match(o.body, /HTTP 503/);
    assert.match(o.body, /brand_new_code/);
  });

  test('a transport error is "unknown", never "failed"', () => {
    const o = describeRestartOutcome({ service: 'ctm', error: new Error('Failed to fetch') });
    assert.equal(o.kind, 'unknown');
    assert.equal(o.title, 'Restart status unknown');
    assert.equal(o.actions.length, 0, 'the gate resolves it later — no button');
  });
});
describe('the desktop surface', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const desktop = desktopHarness;

  const staleCtm = () => ({ backendRestartRequired: true, reloadRequired: false, protocolIncompatible: false, loadedBuildId: 'aaa', latestBuildId: 'bbb' });
  const DOOR_GATE = { ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] } };

  test('a stale backend with a refusing gate shows NO banner and the warning line beside the control', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: staleCtm(), gate: DOOR_GATE } };
    const { context, els } = desktop(state);
    context.renderRestartBanner();
    assert.equal(els['restart-banner'].classes.has('active'), false, 'the refused action is not offered as a banner');
    assert.equal(els['restart-banner-msg'].textContent, '', 'no banner text');
    assert.equal(els['svc-ctm-restart-note'].hidden, false, 'the reason sits beside the control');
    assert.match(els['svc-ctm-restart-note'].textContent, /Restart will interrupt: the daily backup/);
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart', 'an owner page keeps the plain label');
  });

  test('the services-row control sends ONE plain request — the server decides, no confirm', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: staleCtm(), gate: DOOR_GATE } };
    const { context, els } = desktop(state);
    const sent = [];
    let confirmCalls = 0;
    context.svcAction = (...args) => { sent.push(args); };
    context.confirm = () => { confirmCalls += 1; return true; };
    context.renderRestartBanner();
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart');
    els['svc-ctm-restart'].onclick();
    // The press is the confirmation — the blockers are a warning line, never a gate.
    assert.deepEqual(sent, [['ctm', 'restart']], 'one plain press; the server decides (a 200 restarts, a 409 is held)');
    assert.equal(confirmCalls, 0, 'no confirm() stands between the press and the restart');
  });

  test('with the gate allowing, the row control is the plain svcAction again', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: staleCtm(), gate: { ctm: { allowed: true } } } };
    const { context, els } = desktop(state);
    const plain = [];
    context.svcAction = (...args) => { plain.push(args); };
    context.renderRestartBanner();
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart');
    els['svc-ctm-restart'].onclick();
    assert.deepEqual(plain, [['ctm', 'restart']], 'unchanged behaviour when nothing refuses');
  });

  test('the gate flipping to allowed on a later poll shows the banner with NO reload', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: staleCtm() } };
    const { context, els } = desktop(state);
    context.setRestartGateFacts(DOOR_GATE);
    assert.equal(els['restart-banner'].classes.has('active'), false);
    context.setRestartGateFacts({ ctm: { allowed: true, blockers: [] } });
    assert.equal(els['restart-banner'].classes.has('active'), true, 'upgrades by itself');
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
  });

  test('an unknown outcome holds "status unknown" on the banner and releases the in-flight latch', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktop(state);
    context.holdRestartUnknown();
    context._setRestartInFlight(false);
    assert.equal(els['restart-banner'].classes.has('active'), true);
    assert.match(els['restart-banner-msg'].textContent, /^Restart status unknown: /);
    assert.equal(calls.inFlight.at(-1), false, 'the latch is cleared');
  });

  test('with no reconnect in 90 s the banner says CTM is not back and the latch clears', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktop(state, { store: {} });
    context._setRestartInFlight(true);
    context.noteRestartAccepted({ restart_id: 'r-1' });
    const fire = [...calls.timers.values()][0];
    assert.ok(fire, 'the bounded wait is armed');
    fire();
    assert.match(els['restart-banner-msg'].textContent, /^CTM is not back: /);
    assert.equal(calls.inFlight.at(-1), false, '_restartInFlight cleared');
  });

  test('a reload with ctm.pendingRestart + a failed receipt resolves to "Restart failed"', () => {
    const store = {};
    // Pending record v2: bootIdAtPress is the OLD process's boot; the reload's gate carries the NEW
    // one, which is what proves the gate is fresh. The receipt is THIS press's (matched by id).
    store['ctm.pendingRestart'] = JSON.stringify({ restartId: 'r-2', bootIdAtPress: 'A', at: Date.now(), awaitingFresh: false });
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els } = desktop(state, { store });
    context.setRestartGateFacts({ ctm: { allowed: true }, boot: { boot_id: 'B', build: 'b'.repeat(9) }, last_restart: { restart_id: 'r-2', verdict: 'failed', error_code: 'ready_timeout', boot_sha: 'd'.repeat(40) } });
    assert.match(els['restart-banner-msg'].textContent, /^Restart failed: /, 'the receipt decides, never a silent success');
    assert.match(els['restart-banner-msg'].textContent, /ready_timeout/);
    assert.equal('ctm.pendingRestart' in store, false, 'the record is consumed');
  });

  test('a receipt verdict "restarted" reports the new build — as a success toast, not the banner', () => {
    const store = { 'ctm.pendingRestart': JSON.stringify({ restartId: 'r-3', bootIdAtPress: 'A', at: Date.now(), awaitingFresh: false }) };
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktop(state, { store });
    context.setRestartGateFacts({ ctm: { allowed: true }, boot: { boot_id: 'B', build: 'b'.repeat(9) }, last_restart: { restart_id: 'r-3', verdict: 'restarted', boot_sha: 'e'.repeat(40) } });
    // OWNER RULING: a successful restart is a brief notification, not a warning -- it never
    // takes the persistent banner over — the receipt still decides,
    // and "never a silent success" now means the transient success toast names the new build (this test
    // used to assert the same string on the banner text).
    assert.equal(els['restart-banner-msg'].textContent, '', 'a success is NOT a warning banner');
    assert.equal(calls.toasts.length, 1, 'the receipt verdict is announced once, never silently');
    assert.match(calls.toasts[0].message, /^Restarted: CTM restarted on eeeeeeeeeeee\./);
    assert.equal(calls.toasts[0].opts.type, 'success');
  });

  test('Restart All with Memda ok and CTM refused says the result is PARTIAL', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els } = desktop(state);
    context.holdRestartAnswer({ service: 'all', memda: { ok: true } }, { status: 500 }, {});
    assert.match(els['restart-banner-msg'].textContent, /^Partly restarted: /);
    assert.match(els['restart-banner-msg'].textContent, /Memda restarted\. CTM was not restarted/);
  });

  test('silence meta-test (desktop): EVERY outcome case changes the persistent banner text', () => {
    const cases = [
      { service: 'ctm', status: 409, body: { error: 'restart_requester_required' } },
      { service: 'ctm', status: 500, body: {} },
      { service: 'ctm', status: 418, body: { error: 'teapot' } },
      { service: 'ctm', error: new Error('Failed to fetch') },
      { service: 'ctm', phase: 'no_reconnect' },
      { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted', exit_cause: 'teardown-deadline', step: 's', boot_sha: 'a'.repeat(40) } },
      { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'rolled_back', boot_sha: 'a'.repeat(40) } },
      { service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: {} } },
      { service: 'ctm', status: 409, body: { error: 'restart_inhibited', inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 } }] } },
      { service: 'memda', status: 409, body: { error: 'restart_inhibited', inhibitors: [{ id: 'inh_memda_a', reason: 'nightly soak', holder: { pid: 999 } }] } },
      { service: 'memda', status: 409, body: { code: 'ctm_restart_required', next: 'Restart CTM first.' } },
      { service: 'all', memda: { ok: true }, status: 500, body: {} },
    ];
    for (const input of cases) {
      const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
      const { context, els } = desktop(state);
      context.holdRestartOutcome(POLICY.describeRestartOutcome(input));
      assert.ok(els['restart-banner-msg'].textContent.length > 0, `silent case: ${JSON.stringify(input).slice(0, 60)}`);
      assert.equal(els['restart-banner'].classes.has('active'), true, 'the persistent surface is visible');
    }
  });

  // The banner is the persistent surface for a
  // refused restart, so its outcome sentence must WRAP and read in full — the pre-fix CSS truncated it
  // to one ellipsised line at 1440 px, hiding the reason. This pins the stylesheet, not a screenshot.
  test('the banner outcome message is not styled to truncate (no ellipsis, no nowrap)', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
    const rule = (selector) => {
      const start = css.indexOf(`${selector} {`);
      assert.ok(start >= 0, `${selector} rule must exist`);
      return css.slice(start, css.indexOf('}', start));
    };
    const banner = rule('.restart-banner');
    assert.equal(/white-space:\s*nowrap/.test(banner), false, 'the banner row no longer forces one line');
    assert.match(banner, /white-space:\s*normal/, 'the banner row wraps its message');
    const msg = rule('.restart-banner-msg');
    assert.equal(/text-overflow:\s*ellipsis/.test(msg), false, 'the outcome sentence is never ellipsised');
    assert.equal(/white-space:\s*nowrap/.test(msg), false, 'the outcome sentence is never held to one line');
    assert.match(msg, /overflow-wrap:\s*anywhere/, 'a long commit sha wraps instead of being clipped');
  });
});
// Desktop truth cases live in tests/restart-banner-truth.test.js.
// ---------------------------------------------------------------------------
// The DECLARED-WORK HOLD.
// A `restart_inhibited` gate/409 names its holders (reason, pid, until — capped at 3 with "+N more"),
// and the ONE confirmed override ("Restart anyway… (interrupts: …)") sends `override_inhibitors=<ids>` —
// on the CTM door AND, for Restart All, on the Memda step too (the Memda door names ITS OWN ids;
// a second 409 is shown with its own override, never re-sent blindly). With no holders nothing
// changes. The change was WHERE the plain
// control sits: on an owner page the CTM row keeps the label "Restart" and the holders ride the ONE
// non-blocking warning line beside it (the server decides on the press), while the services-panel
// "Restart All" keeps its confirmed override (pinned in tests/restart-banner.test.js). Measured on
// the live policy + both shells' renderers.
// ---------------------------------------------------------------------------
describe('the declared-work hold names its holders and offers the ONE confirmed override', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const EMPTY_CTM = { reloadRequired: false, backendRestartRequired: false, protocolIncompatible: false, loadedBuildId: '', latestBuildId: '' };
  const fmt = () => '21:30';
  const holder = (id, reason, pid, until) => ({ id, scopes: ['restart'], reason, holder: { pid, host: 'h', cmd: 'node' }, ...(until ? { expires_at: until } : {}) });
  const HOLD = [
    holder('inh_a', 'memda stage loop', 12345, '2026-11-29T21:30:00Z'),
    holder('inh_b', 'nightly soak', 999, '2026-11-29T20:30:00Z'),
    holder('inh_c', 'migration', 1),
    holder('inh_d', 'extra', 7),
  ];
  const WAIVER = 'override_inhibitors=inh_a,inh_b,inh_c,inh_d';
  const ctmGate = (rows = HOLD, extra = {}) => ({ ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', inhibitors: rows, waiver: 'override_inhibitors' }] }, ...extra });
  const ctmHoldBody = (rows = HOLD, buildChange = true) => ({ ok: false, error: 'restart_inhibited', build_change: buildChange, inhibitors: rows });
  const MEMDA_HOLD = [holder('inh_memda_a', 'nightly soak', 999, '2026-11-29T22:00:00Z')];

  test('the gate line names every holder, caps at 3 with "+N more", and keeps the ONE override', () => {
    const info = POLICY.describeRestartGate(ctmGate(), fmt);
    // The pre-press line is the ONE non-blocking warning form naming what the
    // press would interrupt — the holder detail (pid/until) stays on the refusal BODY, not this line.
    assert.equal(info.line, 'Restart will interrupt: memda stage loop, nightly soak, migration, +1 more.');
    assert.equal(info.line.includes('extra'), false, 'only the first three holders are listed');
    assert.deepEqual(info.action, {
      label: 'Restart anyway… (interrupts: memda stage loop, nightly soak, migration, extra)',
      query: WAIVER,
      confirm: 'Restart CTM anyway? This interrupts these declared jobs: memda stage loop, nightly soak, migration, extra.',
    });
    assert.equal(info.allLabel, 'Restart All anyway… (interrupts: memda stage loop, nightly soak, migration, extra)');
    assert.match(info.allConfirm, /^Restart CTM and Memda anyway\? This interrupts these declared jobs: /);
  });

  test('the 409 body names the holders, shows the build it would boot, and offers the same waiver', () => {
    const o = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: ctmHoldBody(HOLD, true) }, fmt);
    assert.equal(o.case, 'ctm:restart_inhibited');
    assert.match(o.body, /^Restart held by 4 declared jobs \(a restart would boot a different build\): /);
    assert.match(o.body, /memda stage loop \(pid 12345, until 21:30\)/);
    assert.match(o.body, /\+1 more/);
    assert.equal(o.actions.find((a) => a.id === 'wait').label, 'Wait');
    const anyway = o.actions.find((a) => a.id === 'anyway');
    assert.equal(anyway.query, WAIVER);
    assert.match(anyway.label, /^Restart anyway… \(interrupts: memda stage loop, nightly soak, migration, extra\)$/);
    assert.match(anyway.confirm, /^Restart CTM anyway\? This interrupts these declared jobs: /);
    // Same build (build_change false) → no build note, and the holders are unchanged.
    assert.equal(/different build/.test(POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: ctmHoldBody(HOLD, false) }, fmt).body), false);
    // The pre-press warning line names the holders only; the "different build"
    // note stays on the refusal BODY (asserted at the top of this test), which is where the gate's own
    // `build_change` can appear — the line beside the control is not a second refusal surface.
    assert.equal(/different build/.test(POLICY.describeRestartGate(ctmGate(), fmt).line), false);
    assert.equal(/different build/.test(POLICY.describeRestartGate({ ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', build_change: true, inhibitors: HOLD }] } }, fmt).line), false);
  });

  test('one holder reads singular, and no holders leaves the warning fallback', () => {
    const one = POLICY.describeRestartGate(ctmGate([HOLD[0]]), fmt);
    assert.equal(one.line, 'Restart will interrupt: memda stage loop.');
    assert.equal(one.action.query, 'override_inhibitors=inh_a');
    assert.match(one.action.confirm, /This interrupts this declared job: memda stage loop\.$/);
    // No holders: an empty `restart_inhibited` blocker is not a hold (unchanged fallback) —
    // and the old "Restart is not available right now." wording is gone.
    assert.deepEqual(POLICY.describeRestartGate({ ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', inhibitors: [] }] } }, fmt), { line: 'Restart will interrupt running work.', action: null });
    // … and a 409 declaring `restart_inhibited` with no holders falls through to the generic row.
    assert.equal(POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { error: 'restart_inhibited', inhibitors: [] } }, fmt).case, 'ctm:unknown_code');
  });

  // Desktop shell: the live public/js/app/restart-banner.js renderers + the live public/index.html
  // handlers, so the label, the click target and the request are measured on production code.
  function bannerCtx(state) {
    const { context, els, calls } = desktopHarness(state);
    calls.restartCtm = [];
    calls.svcAction = [];
    Object.assign(context, {
      confirm: () => true,
      _restartAlreadyInFlight: () => false,
      _restartQuery: () => '&clientId=cid',
      _restartProgress: () => {},
      pollServiceStatus: () => {},
      _restartCtm: async (...args) => { calls.restartCtm.push(args); },
      svcAction: async (...args) => { calls.svcAction.push(args); },
      hideAppMenu: () => {},
      state,
    });
    for (const name of ['restartCtmAnyway', 'restartAllAnyway']) {
      context[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER, name) + '); }')(context);
    }
    return { context, els, calls };
  }

  test('while the gate holds, the CTM row stays plain "Restart" and the holders ride the warning line', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM, backendRestartRequired: true } } };
    const { context, els, calls } = bannerCtx(state);
    context.setRestartGateFacts(ctmGate());
    // An owner page never renames the CTM control — the blockers are a warning
    // line beside it, and the press sends ONE plain request for the SERVER to decide on.
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart');
    assert.equal(els['svc-ctm-restart-note'].hidden, false, 'the holder line sits where the control lives');
    assert.equal(els['svc-ctm-restart-note'].textContent, 'Restart will interrupt: memda stage loop, nightly soak, migration, +1 more.');
    assert.equal(els['svc-restart-all'].textContent, 'Restart All anyway… (interrupts: memda stage loop, nightly soak, migration, extra)');
    assert.equal(els['restart-banner-restart-group'].hidden, true, 'the banner offers no plain Restart while held');
    await els['svc-ctm-restart'].onclick();
    // The row no longer pre-waives: the server overrides the holds for its owner and a non-owner
    // page gets the 409, which the banner then holds with its OWN confirmed override.
    assert.deepEqual(calls.svcAction, [['ctm', 'restart']], 'one plain CTM press');
    assert.deepEqual(calls.restartCtm, [], 'the pre-press gate sends no waiver');
    await els['svc-restart-all'].onclick();
    assert.deepEqual(calls.svcAction[1], ['memda', 'restart', { confirmed: true, keepLatch: true, overrideInhibitors: WAIVER }]);
    assert.deepEqual(calls.restartCtm, [[false, false, { service: 'all', memda: { ok: true } }, WAIVER]]);
  });

  test('a plain restart that races a new hold shows the 409 holders and its own override (never a blind retry)', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM } } };
    const { context, els, calls } = bannerCtx(state);
    context.holdRestartAnswer({ service: 'ctm' }, { status: 409 }, ctmHoldBody(HOLD, true));
    assert.equal(state.restartBanner.outcome.case, 'ctm:restart_inhibited');
    assert.match(els['restart-banner-msg'].textContent, /^Restart refused — not run: Restart held by 4 declared jobs/);
    assert.equal(els['restart-banner-restart-anyway'].hidden, false);
    assert.equal(els['restart-banner-restart-anyway'].textContent, 'Restart anyway… (interrupts: memda stage loop, nightly soak, migration, extra)');
    assert.equal(els['restart-banner-restart-group'].hidden, true, 'a plain Restart is never offered beside a hold');
    await context.restartCtmAnyway();
    assert.deepEqual(calls.restartCtm, [[false, false, 'ctm', WAIVER]], 'the override rides the SAME request');
    assert.deepEqual(calls.svcAction, [], 'and never touches the Memda door');
    // A refused confirm sends nothing at all.
    calls.restartCtm.length = 0;
    context.holdRestartAnswer({ service: 'ctm' }, { status: 409 }, ctmHoldBody());
    context.confirm = () => false;
    await context.restartCtmAnyway();
    assert.deepEqual(calls.restartCtm, []);
  });

  test('a Memda-side 409 gets ITS OWN override, and the override goes to the Memda door', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM } } };
    const { context, els, calls } = bannerCtx(state);
    context.holdRestartAnswer({ service: 'memda' }, { status: 409 }, ctmHoldBody(MEMDA_HOLD, false));
    assert.equal(state.restartBanner.outcome.case, 'memda:restart_inhibited');
    assert.match(els['restart-banner-msg'].textContent, /^Memda restart refused — not run: Memda restart held by 1 declared job: nightly soak \(pid 999, until [^)]+\)\.$/, 'the banner names the holder in the caller\'s zone, never a raw ISO stamp');
    assert.equal(els['restart-banner-restart-anyway'].textContent, 'Restart anyway… (interrupts: nightly soak)');
    await context.restartCtmAnyway();
    assert.deepEqual(calls.svcAction, [['memda', 'restart', { confirmed: true, overrideInhibitors: 'override_inhibitors=inh_memda_a' }]], 'the waiver rides the door that refused');
    assert.deepEqual(calls.restartCtm, [], 'a Memda hold never restarts CTM');
    assert.equal(state.restartBanner.outcome, null, 'the hold is cleared once the owner acts');
  });

  test('svcAction forwards an override_inhibitors waiver on the Memda restart URL', async () => {
    const urls = [];
    const state = { token: 't', appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM } } };
    const { context } = bannerCtx(state);
    Object.assign(context, { fetch: async (url) => { urls.push(url); return { ok: false, status: 409, json: async () => ctmHoldBody(MEMDA_HOLD) }; } });
    const svcAction = new Function('context', 'with (context) { return (async ' + functionSource(INDEX, 'svcAction') + '); }')(context);
    await svcAction('memda', 'restart', { confirmed: true, keepLatch: true, overrideInhibitors: WAIVER });
    assert.equal(urls[0], `/api/restart/memda?token=t&clientId=cid&${WAIVER}`, 'the confirmed waiver reaches the door');
    assert.equal(state.restartBanner.outcome.case, 'memda:restart_inhibited');
    // … and with no waiver the URL is exactly the one it always was.
    urls.length = 0;
    await svcAction('memda', 'restart', { confirmed: true, keepLatch: true });
    assert.equal(urls[0], '/api/restart/memda?token=t&clientId=cid');
  });

  test('with no hold the panel and the banner are exactly as before', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: { ...EMPTY_CTM, backendRestartRequired: true, loadedBuildId: '1a2b3c4d5', latestBuildId: '5d6e7f8a9' } } };
    const { context, els } = bannerCtx(state);
    context.setRestartGateFacts({ ctm: { allowed: true, blockers: [] }, memda: { allowed: true, blockers: [] }, last_restart: null });
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart');
    assert.equal(els['svc-ctm-restart-note'].hidden, true);
    assert.equal(els['svc-restart-all'].textContent, 'Restart All');
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
    assert.equal(els['restart-banner-restart-group'].hidden, false, 'the ordinary restart group is offered');
    assert.equal(els['restart-banner-restart-anyway'].hidden, true);
  });
});
// Phone half: the SAME policy module drives public/m/more.js. renderRestartNotice,
// restartButtonLabel and the bounded reconnect wait are evaluated out of the live source.
describe('the phone surface', () => {
  const MORE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
  const POLICY = require('../public/js/restart-banner-policy');

  before(() => { globalThis.RestartBannerPolicy = POLICY; });
  after(() => { delete globalThis.RestartBannerPolicy; });

  function mountPhone(ctxExtra = {}) {
    const src = [
      functionSource(MORE, 'ctxValue'),
      functionSource(MORE, 'restartGateInfo'),
      functionSource(MORE, 'restartButtonLabel'),
      functionSource(MORE, 'renderRestartNotice'),
      functionSource(MORE, 'describePhoneOutcome'),
      functionSource(MORE, 'holdPhoneRestartWait'),
      functionSource(MORE, 'ensureRestartGate'),
      functionSource(MORE, 'resolvePhoneRestartState'),
      functionSource(MORE, 'requestRestartAnyway'),
      functionSource(MORE, 'requestCtmRestart'),
      functionSource(MORE, 'phoneRestartOutcomeDismissStoreKey'),
      functionSource(MORE, 'readPhoneRestartOutcomeDismissed'),
      functionSource(MORE, 'writePhoneRestartOutcomeDismissed'),
      'async ' + functionSource(MORE, 'restartCtm'),
    ].join('\n');
    const timers = { pending: new Map(), next: 1, cleared: [] };
    // OWNER RULING: the success dismissal is a localStorage write shared with the desktop.
    // A per-mount in-memory store (override with `store` in ctxExtra) keeps the phone tests hermetic.
    const store = ctxExtra.store || {};
    const context = {
      setTimeout(fn) { const id = timers.next++; timers.pending.set(id, fn); return id; },
      clearTimeout(id) { timers.cleared.push(id); timers.pending.delete(id); },
      _phoneRestartWaitTimer: null,
      _phoneRestartGateFetchId: null,
      localStorage: {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; },
      },
      ...ctxExtra,
    };
    const api = new Function('context', `with (context) { ${src}\n return { restartGateInfo, restartButtonLabel, renderRestartNotice, describePhoneOutcome, holdPhoneRestartWait, ensureRestartGate, resolvePhoneRestartState, requestRestartAnyway }; }`)(context);
    return { api, context, timers, store };
  }

  const ctxOf = (state, over = {}) => ({ esc: (v) => String(v == null ? '' : v), state, renderMore: () => {}, toast: () => {}, api: async () => ({}), setConnection: () => {}, ...over });
  const DOOR_GATE = { ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] } };

  test('a backup gate draws the warning line by the control and leaves the plain "Restart" label', () => {
    const { api } = mountPhone();
    const ctx = ctxOf({ restartGate: DOOR_GATE, restart: { status: 'idle' }, auth: { scopes: ['admin'] } });
    const info = api.restartGateInfo(ctx);
    // The phone's press is ONE tap and the server decides; the gate's
    // blockers ride the same non-blocking warning line the desktop row shows.
    assert.match(info.line, /^Restart will interrupt: the daily backup \(by .+\)\.$/, info.line);
    assert.equal(api.restartButtonLabel(ctx.state.restart), 'Restart', 'the control never claims a waiver it will not send');
    const html = api.renderRestartNotice(ctx, ctx.state.restart, true, info);
    assert.match(html, /restart-gate-wait/, 'the warning line sits where the control lives');
    assert.match(html, /Restart will interrupt: the daily backup/);
  });

  test('with no refusing gate the plain "Restart" label and no wait line come back', () => {
    const { api } = mountPhone();
    const ctx = ctxOf({ restartGate: { ctm: { allowed: true } }, restart: { status: 'idle' }, auth: { scopes: ['admin'] } });
    const info = api.restartGateInfo(ctx);
    assert.equal(info, null, 'no wait line while the door would accept');
    assert.equal(api.restartButtonLabel(ctx.state.restart), 'Restart');
    assert.equal(api.renderRestartNotice(ctx, ctx.state.restart, true, null).includes('restart-gate-wait'), false);
  });

  test('the label never claims a restart that has not been accepted', () => {
    const { api } = mountPhone();
    assert.equal(api.restartButtonLabel({ status: 'checking' }, null), 'Checking…');
    assert.equal(api.restartButtonLabel({ status: 'restarting' }, null), 'Restarting');
    assert.equal(api.restartButtonLabel({ status: 'outcome' }, null), 'Restart');
  });

  test('EVERY outcome reaches the phone notice with its exact words', () => {
    const { api } = mountPhone();
    const cases = [
      { service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: {} } },
      { service: 'ctm', status: 409, body: { error: 'Blocked: 1 session', active_sessions: 1 } },
      { service: 'ctm', status: 409, body: { error: 'restart_inhibited', build_change: true, inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 }, expires_at: '2026-11-29T21:30:00Z' }] } },
      { service: 'ctm', status: 500, body: {} },
      { service: 'ctm', status: 418, body: { error: 'teapot' } },
      { service: 'ctm', error: new Error('Failed to fetch') },
      { service: 'ctm', phase: 'no_reconnect' },
      { service: 'memda', status: 503, body: { message: 'native deps missing' } },
      { service: 'all', memda: { ok: true }, status: 500, body: {} },
    ];
    for (const input of cases) {
      const outcome = POLICY.describeRestartOutcome(input);
      const html = api.renderRestartNotice(ctxOf({ restart: { status: 'outcome', outcome } }), { status: 'outcome', outcome }, true, null);
      assert.match(html, /class="restart-notice error"/, `a persistent notice for ${outcome.case}`);
      assert.ok(html.includes(outcome.body), `the body is shown for ${outcome.case}`);
      assert.ok(html.includes(outcome.title), `the title is shown for ${outcome.case}`);
    }
  });

  test('a backup hold says the daily backup is running, never "sessions still active"', () => {
    const { api } = mountPhone();
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: {} } });
    const html = api.renderRestartNotice(ctxOf({}), { status: 'outcome', outcome }, true, null);
    assert.match(html, /daily backup is running/);
    assert.equal(/session/i.test(html), false, 'a backup cannot be waived by force, so it must not read as a session block');
  });

  // The phone follows the same rule — the holder line sits where the control lives,
  // the control is the confirmed override, and it sends the ONE waiver the refusal named.
  test('a restart_inhibited gate draws the warning line and leaves the plain "Restart" label', () => {
    const { api } = mountPhone();
    const gate = { ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', inhibitors: [{ id: 'inh_p', reason: 'memda stage loop', holder: { pid: 12345 }, expires_at: '2026-11-29T21:30:00Z' }] }] } };
    const ctx = ctxOf({ restartGate: gate, restart: { status: 'idle' }, auth: { scopes: ['admin'] } });
    const info = api.restartGateInfo(ctx);
    assert.equal(info.line, 'Restart will interrupt: memda stage loop.');
    assert.equal(api.restartButtonLabel(ctx.state.restart), 'Restart', 'one tap; the server decides');
    const html = api.renderRestartNotice(ctx, ctx.state.restart, true, info);
    assert.match(html, /restart-gate-wait/, 'the warning line sits where the control lives');
    assert.match(html, /Restart will interrupt: memda stage loop/);
  });

  test('"Restart anyway" sends the gate\'s override_inhibitors waiver; a NO sends nothing', async () => {
    const calls = { confirm: [], paths: [] };
    let answer = true;
    const { api } = mountPhone({ window: { confirm: (msg) => { calls.confirm.push(msg); return answer; } } });
    const gate = { ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', inhibitors: [{ id: 'inh_p', reason: 'memda stage loop', holder: { pid: 12345 } }] }] } };
    const state = { restartGate: gate, restart: { status: 'idle' }, auth: { scopes: ['admin'] } };
    const ctx = ctxOf(state, { api: async (requestPath) => { calls.paths.push(requestPath); return { ok: true }; } });
    await api.requestRestartAnyway(ctx);
    assert.equal(calls.confirm.length, 1, 'the override always asks first');
    assert.match(calls.confirm[0], /interrupts this declared job: memda stage loop/, 'the question names the work it interrupts');
    assert.deepEqual(calls.paths, ['/api/restart/ctm?override_inhibitors=inh_p'], 'a YES sends the one waiver the gate named');
    answer = false;
    calls.paths.length = 0;
    await api.requestRestartAnyway(ctx);
    assert.equal(calls.confirm.length, 2, 'the NO path still asked');
    assert.deepEqual(calls.paths, [], 'a NO sends nothing');
  });

  test('a held 409 restart_inhibited is what "Restart anyway" acts on (read first, never stale)', async () => {
    const calls = { paths: [] };
    const { api } = mountPhone({ window: { confirm: () => true } });
    const outcome = api.describePhoneOutcome(409, { ok: false, error: 'restart_inhibited', inhibitors: [{ id: 'inh_raced', reason: 'raced hold', holder: { pid: 42 } }] });
    assert.equal(outcome.case, 'ctm:restart_inhibited');
    const state = { restart: { status: 'outcome', outcome }, auth: { scopes: ['admin'] } };
    const html = api.renderRestartNotice(ctxOf(state), state.restart, true, null);
    assert.match(html, /id="restart-anyway-btn"/);
    assert.match(html, /Restart held by 1 declared job: raced hold/);
    await api.requestRestartAnyway(ctxOf(state, { api: async (requestPath) => { calls.paths.push(requestPath); return { ok: true }; } }));
    assert.deepEqual(calls.paths, ['/api/restart/ctm?override_inhibitors=inh_raced'], 'the held 409 names its own ids');
  });

  // A held refusal's own timestamps must read as LOCAL times on the phone, the
  // same dialect the desktop banner (restart-banner.js:169) and the phone's gate line already use.
  // `describePhoneOutcome` used to call the policy with no formatter, so `fmtDefault` printed the raw
  // ISO ("until 2026-12-03T21:30:00Z") — a wording no other restart surface shows.
  test('a held 409 renders "until"/backup times locally, never the raw ISO', () => {
    const { api } = mountPhone();
    const expiresAt = '2026-12-03T21:30:00Z';
    const hold = api.describePhoneOutcome(409, {
      ok: false,
      error: 'restart_inhibited',
      inhibitors: [{ id: 'inh_iso', reason: 'nightly gate', holder: { pid: 777 }, expires_at: expiresAt }],
    });
    const localUntil = new Date(Date.parse(expiresAt)).toLocaleTimeString();
    assert.match(hold.body, /nightly gate \(pid 777, until /, hold.body);
    assert.ok(hold.body.includes(`until ${localUntil})`), `expected the local time ${localUntil} in: ${hold.body}`);
    assert.ok(!hold.body.includes(expiresAt), `the raw ISO must not reach the phone: ${hold.body}`);
    // The phone's gate line keeps the same dialect (one formatter, not two). The
    // pre-press warning line names reasons only — its one clock is the backup window, still local.
    const info = api.restartGateInfo(ctxOf({
      restartGate: {
        ctm: {
          allowed: false,
          blockers: [{ code: 'backup_in_progress', deadline_at: expiresAt }],
        },
      },
    }));
    assert.ok(info.line.includes(`by ${localUntil}`), info.line);
    assert.ok(!info.line.includes(expiresAt), `the raw ISO must not reach the phone gate line: ${info.line}`);
    // Shares the path, so its backup window is local too.
    const backup = api.describePhoneOutcome(409, {
      ok: false,
      error: 'backup_in_progress',
      backup: { started_at: '2026-12-03T20:00:00Z', deadline_at: '2026-12-03T21:00:00Z' },
    });
    const localDeadline = new Date(Date.parse('2026-12-03T21:00:00Z')).toLocaleTimeString();
    assert.ok(backup.body.includes(localDeadline), backup.body);
    assert.ok(!backup.body.includes('2026-12-03T21:00:00Z'), backup.body);
  });

  test('the backup outcome on the phone offers the confirmed "Restart anyway" button', () => {
    const { api } = mountPhone();
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: {} } });
    const html = api.renderRestartNotice(ctxOf({}), { status: 'outcome', outcome }, true, null);
    assert.match(html, /id="restart-anyway-btn"/);
    assert.match(html, /Restart anyway/);
  });

  test('a 200 arms a bounded wait; when it fires the notice names the no-reconnect outcome', () => {
    const { api, context, timers } = mountPhone();
    const state = { restart: { status: 'restarting' }, restartGate: null };
    const ctx = ctxOf(state);
    api.holdPhoneRestartWait(ctx);
    assert.equal(timers.pending.size, 1, 'the wait is armed');
    [...timers.pending.values()][0]();
    assert.equal(state.restart.status, 'outcome');
    assert.equal(state.restart.outcome.case, 'ctm:not_back');
    assert.equal(context._phoneRestartWaitTimer, null);
  });

  test('the wait is a no-op once the notice already moved on (never a stale overwrite)', () => {
    const { api, timers } = mountPhone();
    const state = { restart: { status: 'restarting' }, restartGate: null };
    api.holdPhoneRestartWait(ctxOf(state));
    state.restart = { status: 'idle' };
    [...timers.pending.values()][0]();
    assert.equal(state.restart.status, 'idle', 'a later state is never clobbered');
  });

  test('a reconnect resolves "Restarting" through the gate receipt', () => {
    const { api } = mountPhone();
    const state = { restart: { status: 'restarting', bootIdAtPress: 'A' }, restartGate: null };
    const outcome = api.resolvePhoneRestartState(state, { boot: { boot_id: 'B' }, last_restart: { verdict: 'failed', error_code: 'ready_timeout', boot_sha: 'd'.repeat(40) } });
    assert.equal(outcome.case, 'ctm:failed_after_restart');
    assert.equal(state.restart.status, 'outcome');
    assert.equal(api.resolvePhoneRestartState({ restart: { status: 'idle' } }, {}), null, 'a settled notice is left alone');
  });

  // The phone NEVER resolves against the pre-press gate. A gate whose boot_id is the
  // one recorded at press time is not fresh, so the notice keeps waiting (a truthy marker, not null, so
  // app.js does not clear it).
  test('a pre-press gate (same boot_id) does not resolve the phone notice', () => {
    const { api } = mountPhone();
    const state = { restart: { status: 'restarting', restartId: 'r-p', bootIdAtPress: 'A' } };
    const held = api.resolvePhoneRestartState(state, { boot: { boot_id: 'A' }, last_restart: { restart_id: 'other', verdict: 'inhibited' } });
    assert.deepEqual(held, { pending: true }, 'a stale-boot gate leaves the restart pending');
    assert.equal(state.restart.status, 'restarting', 'the notice is not cleared');
  });

  // While a press is pending, the phone's render pass asks /api/services/status
  // for THAT press's receipt (restart_id) and resolves the notice against the fresh gate it gets back.
  test('a pending press makes the phone fetch its own gate and resolve the notice', async () => {
    const calls = { paths: [], toasts: [], renders: 0 };
    const gate = { boot: { boot_id: 'B', build: 'e'.repeat(9) }, last_restart: { restart_id: 'r-p', verdict: 'restarted', boot_sha: 'e'.repeat(40) } };
    const api = async (path) => { calls.paths.push(path); return { restart_gate: gate }; };
    const state = { restart: { status: 'restarting', restartId: 'r-p', bootIdAtPress: 'A' }, restartGate: null };
    const { api: phone } = mountPhone();
    const ctx = ctxOf(state, { api, toast: (m) => calls.toasts.push(m), renderMore: () => { calls.renders += 1; } });
    phone.ensureRestartGate(ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.paths, ['/api/services/status?restart_id=r-p'], 'the fresh read names THIS press');
    assert.deepEqual(calls.toasts, ['Restarted: CTM restarted on eeeeeeeeeeee.'], 'the fresh gate resolves it');
    assert.equal(state.restart.status, 'idle', 'success leaves no persistent notice');
    // One read per press: the settled state neither re-fetches nor re-renders in a loop.
    phone.ensureRestartGate(ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.paths.length, 1, 'no second fetch for the same press');
  });

  // A gate that came back with the SAME boot cannot resolve the press; the phone
  // keeps waiting (no toast, notice intact) — the false "Restarted on <old sha>" stays impossible.
  test('a same-boot gate fetched for the press does not resolve it', async () => {
    const calls = { paths: [], toasts: [] };
    const gate = { boot: { boot_id: 'A', build: 'e'.repeat(9) }, last_restart: { restart_id: 'other', verdict: 'inhibited' } };
    const api = async (path) => { calls.paths.push(path); return { restart_gate: gate }; };
    const state = { restart: { status: 'restarting', restartId: 'r-p', bootIdAtPress: 'A' }, restartGate: null };
    const { api: phone } = mountPhone();
    const ctx = ctxOf(state, { api, toast: (m) => calls.toasts.push(m), renderMore: () => {} });
    phone.ensureRestartGate(ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.paths, ['/api/services/status?restart_id=r-p']);
    assert.deepEqual(calls.toasts, [], 'nothing is announced from an unchanged boot');
    assert.equal(state.restart.status, 'restarting', 'the notice keeps waiting');
  });

  // The phone's copy of the lead's fix — a press made while the gate was UNKNOWN
  // (bootIdAtPress null) can never be resolved by a boot_id alone; only the reconnect path proves
  // freshness. Without this, the OLD process's next poll would read as a "new" boot and toast falsely.
  test('a phone press with no press-time boot waits for the reconnect, not a boot_id', () => {
    const { api } = mountPhone();
    const state = { restart: { status: 'restarting', restartId: 'r-p', bootIdAtPress: null } };
    const freshGate = { boot: { boot_id: 'B', build: 'e'.repeat(9) }, last_restart: { restart_id: 'r-p', verdict: 'restarted', boot_sha: 'e'.repeat(40) } };
    const held = api.resolvePhoneRestartState(state, freshGate);
    assert.deepEqual(held, { pending: true }, 'a bare boot_id cannot prove freshness');
    assert.equal(state.restart.status, 'restarting', 'the notice keeps waiting');
    // The reconnect path (fromReconnect true) is the ONE proof; only then does the fresh gate resolve it.
    assert.deepEqual(api.resolvePhoneRestartState(state, null, true), { pending: true });
    assert.equal(state.restart.awaitingFresh, true);
    const res = api.resolvePhoneRestartState(state, freshGate);
    assert.match(res.announce, /^Restarted: CTM restarted on eeeeeeeeeeee\.$/);
  });

  test('the gate\'s backup waiver is what "Restart anyway" sends, and a NO sends nothing', async () => {
    const calls = { confirm: [], paths: [] };
    let answer = true;
    const { api } = mountPhone({ window: { confirm: (msg) => { calls.confirm.push(msg); return answer; } } });
    const state = { restartGate: DOOR_GATE, restart: { status: 'idle' }, auth: { scopes: ['admin'] } };
    const ctx = ctxOf(state, { api: async (requestPath) => { calls.paths.push(requestPath); return { ok: true }; } });
    await api.requestRestartAnyway(ctx);
    assert.equal(calls.confirm.length, 1, 'the override always asks first');
    assert.match(calls.confirm[0], /backup/, 'the question names the real waiter, not sessions');
    assert.deepEqual(calls.paths, ['/api/restart/ctm?abandon_backup=true'], 'a YES sends the one waiver the gate named');
    answer = false;
    calls.paths.length = 0;
    await api.requestRestartAnyway(ctx);
    assert.equal(calls.confirm.length, 2, 'the NO path still asked');
    assert.deepEqual(calls.paths, [], 'a NO sends nothing');
  });

  // A SUCCESSFUL restart is announced as the phone's own toast
  // (app.js owns it) and is NOT turned into a persistent More-card notice; the boot is recorded so a
  // reload never repeats it. Every other outcome keeps the existing notice.
  test('RULING: a restarted receipt returns an announcement, records the boot, and leaves no notice', () => {
    const { api, store } = mountPhone();
    const state = { restart: { status: 'restarting', bootIdAtPress: 'A' } };
    const res = api.resolvePhoneRestartState(state, { boot: { boot_id: 'B' }, last_restart: { verdict: 'restarted', boot_sha: 'e'.repeat(40) } });
    assert.deepEqual(res, { announce: 'Restarted: CTM restarted on eeeeeeeeeeee.' }, 'app.js gets a sentence to toast');
    assert.equal(state.restart.status, 'idle', 'the More card keeps no outcome notice');
    assert.equal(store['ctm.restartOutcomeDismissed'], `restarted:${'e'.repeat(12)}`, 'the boot is recorded');
  });

  test('RULING: the same boot a second time is not announced again', () => {
    const store = {};
    const { api } = mountPhone({ store });
    const gate = { boot: { boot_id: 'B' }, last_restart: { verdict: 'restarted', boot_sha: 'e'.repeat(40) } };
    const first = api.resolvePhoneRestartState({ restart: { status: 'restarting', bootIdAtPress: 'A' } }, gate);
    assert.ok(first && first.announce, 'the first boot is announced');
    const second = api.resolvePhoneRestartState({ restart: { status: 'restarting', bootIdAtPress: 'A' } }, gate);
    assert.equal(second, null, 'an already-recorded boot is silent');
  });

  test('RULING: a rolled_back receipt still sets the outcome and renders the error notice', () => {
    const { api } = mountPhone();
    const state = { restart: { status: 'restarting', bootIdAtPress: 'A' } };
    const outcome = api.resolvePhoneRestartState(state, { boot: { boot_id: 'B' }, last_restart: { verdict: 'rolled_back', boot_sha: 'd'.repeat(40) } });
    assert.equal(state.restart.status, 'outcome');
    assert.equal(state.restart.outcome, outcome);
    const html = api.renderRestartNotice(ctxOf(state), state.restart, true, null);
    assert.match(html, /class="restart-notice error"/);
    assert.match(html, /role="alert"/);
    assert.match(html, /Restart rolled back/);
  });

  test('RULING failure path: a storage that refuses to read or write still announces once, without a notice', () => {
    const hostile = new Proxy({}, {
      get() { throw new Error('private mode'); },
      has() { throw new Error('private mode'); },
      set() { throw new Error('private mode'); },
    });
    const { api } = mountPhone({ localStorage: hostile });
    const state = { restart: { status: 'restarting', bootIdAtPress: 'A' } };
    const res = api.resolvePhoneRestartState(state, { boot: { boot_id: 'B' }, last_restart: { verdict: 'restarted', boot_sha: 'e'.repeat(40) } });
    assert.deepEqual(res, { announce: 'Restarted: CTM restarted on eeeeeeeeeeee.' }, 'an unwritable store never swallows the announcement');
    assert.equal(state.restart.status, 'idle', 'and it still leaves no persistent notice');
  });

  test('RULING wiring pin: more.js publishes the raw resolve result and app.js toasts the announcement', () => {
    const more = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
    // The socket's reconnect path resolves through the held gate but leafs `fromReconnect`
    // true, so a not-fresh read clears the fetched mark and the next render reads a fresh gate.
    assert.match(more, /window\.CTMPhoneRestart = \{ resolve: \(state\) => resolvePhoneRestartState\(state, state && state\.restartGate, true\) \}/);
    assert.match(app, /toast\(phoneRestart\.announce\)/);
  });
});
// ---------------------------------------------------------------------------
// Parity: ONE policy, TWO shells. For the same outcome case the desktop banner text and the
// phone notice carry the same words — the desktop renders `${title}: ${body}`, the phone renders the
// same title and body inside its persistent notice. Measured through the live renderers of both.
// ---------------------------------------------------------------------------
describe('parity: one policy, two shells (desktop banner vs phone notice)', () => {
  const MORE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
  const POLICY = require('../public/js/restart-banner-policy');

  before(() => { globalThis.RestartBannerPolicy = POLICY; });
  after(() => { delete globalThis.RestartBannerPolicy; });

  function phoneNotice() {
    const src = `${functionSource(MORE, 'ctxValue')}\n${functionSource(MORE, 'renderRestartNotice')}`;
    return new Function('context', `with (context) { ${src}\n return renderRestartNotice; }`)({});
  }

  const CASES = {
    'requester required': { service: 'ctm', status: 409, body: { error: 'restart_requester_required' } },
    'sessions blocked': { service: 'ctm', status: 409, body: { error: 'Blocked: 2 sessions', active_sessions: 2, blocking_sessions: [{ label: 'fix-lane' }] } },
    'backup_in_progress': { service: 'ctm', status: 409, body: { error: 'backup_in_progress', backup: {} } },
    'declared-work hold (ctm)': { service: 'ctm', status: 409, body: { error: 'restart_inhibited', build_change: true, inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 }, expires_at: '2026-11-29T21:30:00Z' }] } },
    'declared-work hold (memda)': { service: 'memda', status: 409, body: { error: 'restart_inhibited', inhibitors: [{ id: 'inh_w', reason: 'nightly soak', holder: { pid: 999 } }] } },
    'unknown code': { service: 'ctm', status: 418, body: { error: 'teapot' } },
    'no answer': { service: 'ctm', error: new Error('Failed to fetch') },
    'rolled back': { service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'rolled_back', boot_sha: 'd'.repeat(40) } },
    'ctm_restart_required': { service: 'memda', status: 409, body: { code: 'ctm_restart_required', next: 'Restart CTM first.' } },
    'partial restart-all': { service: 'all', memda: { ok: true }, status: 500, body: {} },
  };

  test('each case reads identically on the desktop banner and the phone notice', () => {
    const esc = (v) => String(v == null ? '' : v);
    const notice = phoneNotice();
    for (const [label, input] of Object.entries(CASES)) {
      const outcome = POLICY.describeRestartOutcome(input);
      const { context, els } = desktopHarness({ appRuntime: { latest: null }, restartBanner: { ctm: {} } });
      context.holdRestartOutcome(outcome);
      const desktopText = els['restart-banner-msg'].textContent;
      assert.equal(desktopText, `${outcome.title}: ${outcome.body}`, `desktop text for ${label}`);
      const html = notice({ esc }, { status: 'outcome', outcome }, true, null);
      assert.ok(html.includes(esc(outcome.title)) && html.includes(esc(outcome.body)), `phone notice for ${label}`);
      assert.equal(els['restart-banner'].classes.has('active'), true, `desktop surface visible for ${label}`);
    }
  });

  test('the backup gate wait line is the same sentence in both shells', () => {
    const esc = (v) => String(v == null ? '' : v);
    const notice = phoneNotice();
    const gate = { ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] } };
    const { api } = (() => {
      const src = `${functionSource(MORE, 'ctxValue')}\n${functionSource(MORE, 'restartGateInfo')}`;
      return { api: new Function('context', `with (context) { ${src}\n return { restartGateInfo }; }`)({}) };
    })();
    const info = api.restartGateInfo({ state: { restartGate: gate } });
    const { context, els } = desktopHarness({ appRuntime: { latest: null }, restartBanner: { ctm: {} } });
    context.setRestartGateFacts(gate);
    assert.equal(els['svc-ctm-restart-note'].textContent, info.line, 'desktop row line === phone wait line');
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart', 'both shells keep the plain control');
    const html = notice({ esc }, { status: 'idle' }, true, info);
    assert.ok(html.includes(info.line), 'the phone notice carries the same sentence');
  });

  test('the declared-work hold line and its ONE waiver are the same in both shells', () => {
    const esc = (v) => String(v == null ? '' : v);
    const notice = phoneNotice();
    const gate = { ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 }, expires_at: '2026-11-29T21:30:00Z' }] }] } };
    const phoneGate = new Function('context', `with (context) { ${functionSource(MORE, 'ctxValue')}\n${functionSource(MORE, 'restartGateInfo')}\n return { restartGateInfo }; }`)({}).restartGateInfo;
    const info = phoneGate({ state: { restartGate: gate } });
    const { context, els } = desktopHarness({ appRuntime: { latest: null }, restartBanner: { ctm: {} } });
    context.setRestartGateFacts(gate);
    assert.equal(els['svc-ctm-restart-note'].textContent, info.line, 'desktop row line === phone wait line');
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart', 'both shells keep the plain control');
    assert.equal(info.action.query, 'override_inhibitors=inh_a', 'one waiver, both shells');
    const html = notice({ esc }, { status: 'idle' }, true, info);
    assert.ok(html.includes(info.line), 'the phone notice carries the same sentence');
  });
});
// ---------------------------------------------------------------------------
// The MEMDA half. A refused Memda restart is held on the banner's
// outcome slot by the real svcAction, and Restart All reports the REAL Memda result — never a
// hardcoded "ok". Driven through the live handlers out of public/index.html.
// ---------------------------------------------------------------------------
describe('the Memda refusal lands on the banner (real handlers)', () => {
  const INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  function loadIndexFn(name, context, { async: isAsync = false } = {}) {
    const src = `${isAsync ? 'async ' : ''}${functionSource(INDEX, name)}`;
    return new Function('context', `with (context) { return (${src}); }`)(context);
  }

  function memdaContext(state, response) {
    const { context, els } = desktopHarness(state);
    Object.assign(context, {
      state,
      confirm: () => true,
      _restartAlreadyInFlight: () => false,
      _restartProgress: () => {},
      _restartQuery: () => '&clientId=cid',
      hideAppMenu: () => {},
      toast: () => {},
      pollServiceStatus: () => {},
      fetch: async () => response,
    });
    return { context, els };
  }

  test('a refused Memda restart changes the banner outcome slot, remedy included', async () => {
    const state = { token: 't', appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els } = memdaContext(state, {
      ok: false,
      status: 409,
      json: async () => ({ code: 'ctm_restart_required', next: 'Restart CTM first.' }),
    });
    await loadIndexFn('svcAction', context, { async: true })('memda', 'restart');
    assert.equal(state.restartBanner.outcome.case, 'memda:ctm_restart_required', 'the Memda restart-required row is held (never a toast only)');
    assert.equal(els['restart-banner'].classes.has('active'), true, 'the persistent surface changed');
    assert.match(els['restart-banner-msg'].textContent, /Restart CTM first\./, 'the body keeps the remedy the toast used to swallow');
  });

  test('a 503 native-deps failure is held with its own words', async () => {
    const state = { token: 't', appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els } = memdaContext(state, {
      ok: false,
      status: 503,
      json: async () => ({ error: 'memda_restart_failed', message: 'native deps missing' }),
    });
    await loadIndexFn('svcAction', context, { async: true })('memda', 'restart');
    assert.equal(state.restartBanner.outcome.case, 'memda:failed');
    assert.ok(els['restart-banner-msg'].textContent.length > 0, 'never silent');
  });

  test('Restart All reports the REAL Memda result (a held outcome is not "ok")', async () => {
    const calls = [];
    const state = {
      token: 't',
      appRuntime: { latest: null },
      restartBanner: { ctm: {}, outcome: { case: 'memda:ctm_restart_required', title: 'x', body: 'y', actions: [] } },
    };
    const context = {
      state,
      confirm: () => true,
      _restartAlreadyInFlight: () => false,
      _setRestartInFlight: () => {},
      hideAppMenu: () => {},
      svcAction: async () => ({}),
      _restartCtm: async (force, abandonBackup, holdCtx) => calls.push(holdCtx),
    };
    await loadIndexFn('restartAll', context, { async: true })();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].service, 'all');
    assert.equal(calls[0].memda.ok, false, 'a refused Memda is never reported as restarted');

    state.restartBanner.outcome = null;
    await loadIndexFn('restartAll', context, { async: true })();
    assert.equal(calls[1].memda.ok, true, 'and a clean step is reported as ok');
  });
});
// ---------------------------------------------------------------------------
// The rule: a good outcome reads as good news, not a warning -- just a notification that goes
// away in a few seconds. A SUCCESSFUL restart (`ctm:restarted`) is a
// transient success TOAST on both shells — never the warning banner / More-card notice — and its
// dismissal is persisted per boot (shared key `ctm.restartOutcomeDismissed`). Failure rows are
// unchanged. Driven through the real policy, desktop renderer and phone resolver.
// ---------------------------------------------------------------------------
describe('a successful restart is a success toast, not a warning banner', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const BOOT = 'c'.repeat(40);
  const restartedInput = (bootSha = BOOT) => ({ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted', boot_sha: bootSha } });

  before(() => { globalThis.RestartBannerPolicy = POLICY; });
  after(() => { delete globalThis.RestartBannerPolicy; });

  test('ctm:restarted is success-toned, dismissible, auto-hides at the policy constant, keyed per boot', () => {
    assert.equal(POLICY.RESTART_SUCCESS_AUTO_HIDE_MS, 3500, 'the repo success-toast default (02-toast.js)');
    const o = POLICY.describeRestartOutcome(restartedInput());
    assert.equal(o.case, 'ctm:restarted');
    assert.equal(o.tone, 'success');
    assert.deepEqual(o.actions, [{ id: 'dismiss', label: 'Dismiss' }]);
    assert.equal(o.autoHideMs, POLICY.RESTART_SUCCESS_AUTO_HIDE_MS);
    assert.equal(o.dismissKey, `restarted:${'c'.repeat(12)}`, 'keyed on the 12-char boot sha');
    assert.match(o.body, /CTM restarted on cccccccccccc\./);
  });

  test('a restarted outcome with no boot sha still carries a stable dismissKey', () => {
    const o = POLICY.describeRestartOutcome({ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted' } });
    assert.equal(o.dismissKey, 'restarted:unknown');
    assert.equal(o.tone, 'success');
  });

  test('failure rows are unchanged — no tone, no autoHideMs, no dismissKey, same actions', () => {
    const rows = {
      'ctm:rolled_back': [{ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'rolled_back', boot_sha: BOOT } }, ['dismiss']],
      'ctm:not_back': [{ service: 'ctm', phase: 'no_reconnect' }, ['reload']],
      'ctm:failed_after_restart': [{ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'failed', boot_sha: BOOT } }, ['retry']],
      'ctm:restarted_slow': [{ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'restarted', exit_cause: 'teardown-deadline', step: 's', boot_sha: BOOT } }, ['dismiss']],
    };
    for (const [key, [input, actions]] of Object.entries(rows)) {
      const o = POLICY.describeRestartOutcome(input);
      assert.equal(o.case, key);
      assert.equal(o.tone, undefined, `${key}: no tone`);
      assert.equal(o.autoHideMs, undefined, `${key}: no autoHideMs`);
      assert.equal(o.dismissKey, undefined, `${key}: no dismissKey`);
      assert.deepEqual(o.actions.map((a) => a.id), actions, `${key}: actions unchanged`);
      assert.equal(POLICY.restartOutcomeDismissed(o, 'restarted:anything'), false, `${key}: never suppressed by storage`);
    }
  });

  test('restartOutcomeDismissed: pure, key-based, and never true without a dismissKey', () => {
    assert.equal(POLICY.restartOutcomeDismissed({ dismissKey: 'restarted:abc' }, 'restarted:abc'), true);
    assert.equal(POLICY.restartOutcomeDismissed({ dismissKey: 'restarted:abc' }, 'restarted:def'), false, 'a different boot re-announces');
    assert.equal(POLICY.restartOutcomeDismissed({ dismissKey: '' }, ''), false, 'an empty key is never a dismissal');
    assert.equal(POLICY.restartOutcomeDismissed({}, 'restarted:abc'), false);
    assert.equal(POLICY.restartOutcomeDismissed(null, 'x'), false);
  });

  // --- desktop renderer ---------------------------------------------------------------------------
  test('desktop: holding a success outcome leaves the banner closed, toasts once, and records the boot', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls, backing } = desktopHarness(state, { store: {} });
    context.holdRestartOutcome(POLICY.describeRestartOutcome(restartedInput()));
    assert.equal(state.restartBanner.outcome, null, 'a success never takes the banner slot');
    assert.equal(els['restart-banner'].classes.has('active'), false, 'the ⚠ banner stays closed');
    assert.equal(calls.toasts.length, 1, 'announced exactly once');
    assert.equal(calls.toasts[0].opts.type, 'success');
    assert.equal(calls.toasts[0].opts.duration, 3500, 'the policy constant');
    assert.equal(calls.toasts[0].opts.key, 'ctm-restarted');
    assert.equal(calls.toasts[0].opts.rateLimitMs, 0, 'the ruling pins rateLimitMs 0');
    assert.equal(calls.toasts[0].message, 'Restarted: CTM restarted on cccccccccccc.');
    assert.equal(backing['ctm.restartOutcomeDismissed'], `restarted:${'c'.repeat(12)}`, 'the boot is recorded at show time');
  });

  test('desktop: the SAME outcome again (a reload simulation) does not toast', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, calls } = desktopHarness(state, { store });
    const outcome = POLICY.describeRestartOutcome(restartedInput());
    context.holdRestartOutcome(outcome);
    // a reload starts from a fresh state object but the SAME localStorage
    const reloaded = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const second = desktopHarness(reloaded, { store });
    second.context.holdRestartOutcome(outcome);
    assert.equal(calls.toasts.length, 1, 'the same boot is announced once, across a reload');
    assert.equal(second.calls.toasts.length, 0, 'the reload tab stays silent');
  });

  test('desktop: a DIFFERENT boot toasts again', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, calls } = desktopHarness(state, { store });
    context.holdRestartOutcome(POLICY.describeRestartOutcome(restartedInput('d'.repeat(40))));
    context.holdRestartOutcome(POLICY.describeRestartOutcome(restartedInput('e'.repeat(40))));
    assert.equal(calls.toasts.length, 2, 'a new boot is announced');
    assert.equal(store['ctm.restartOutcomeDismissed'], `restarted:${'e'.repeat(12)}`, 'the newest boot is the recorded one');
  });

  test('desktop: the success announcement is skipped when the toast global is absent (guard)', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, backing } = desktopHarness(state, { store: {} });
    context.toast = undefined; // the guard `typeof toast === 'function'` must not throw
    context.holdRestartOutcome(POLICY.describeRestartOutcome(restartedInput()));
    assert.equal(els['restart-banner'].classes.has('active'), false);
    assert.equal(backing['ctm.restartOutcomeDismissed'], `restarted:${'c'.repeat(12)}`, 'the boot is still recorded');
  });

  test('desktop: a rolled_back outcome is still held on the banner with its Dismiss action', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktopHarness(state, { store: {} });
    const outcome = POLICY.describeRestartOutcome({ service: 'ctm', phase: 'after_reconnect', receipt: { verdict: 'rolled_back', boot_sha: 'd'.repeat(40) } });
    context.holdRestartOutcome(outcome);
    assert.equal(state.restartBanner.outcome, outcome, 'a failure keeps the persistent banner');
    assert.equal(els['restart-banner'].classes.has('active'), true);
    assert.equal(els['restart-banner-dismiss'].hidden, false, 'its Dismiss control shows');
    assert.equal(calls.toasts.length, 0, 'no success toast for a failure');
  });

  test('desktop failure path: a storage that refuses read and write never breaks the success announcement', () => {
    const hostile = new Proxy({}, {
      get() { throw new Error('private mode'); },
      has() { throw new Error('private mode'); },
      set() { throw new Error('private mode'); },
    });
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktopHarness(state, { store: hostile });
    context.holdRestartOutcome(POLICY.describeRestartOutcome(restartedInput()));
    assert.equal(els['restart-banner'].classes.has('active'), false, 'the banner still stays closed');
    assert.equal(calls.toasts.length, 1, 'the toast still shows when storage refuses');
    assert.equal(calls.toasts[0].opts.type, 'success');
  });

  test('desktop: dismissRestartBanner writes a held outcome\'s dismissKey (no-op when it has none)', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, backing } = desktopHarness(state, { store: {} });
    state.restartBanner.outcome = { title: 'X', body: 'Y', actions: [], dismissKey: 'restarted:zzz' };
    context.dismissRestartBanner();
    assert.equal(backing['ctm.restartOutcomeDismissed'], 'restarted:zzz');
    // a key-less outcome (every failure row) writes nothing
    delete backing['ctm.restartOutcomeDismissed'];
    state.restartBanner.outcome = { title: 'X', body: 'Y', actions: [] };
    context.dismissRestartBanner();
    assert.equal('ctm.restartOutcomeDismissed' in backing, false, 'a failure dismissal is not persisted');
  });

});

// ---------------------------------------------------------------------------
// (owner ruling): the
// pending "restart when idle" intent — its OWN two-row table and the pure `describeRestartIntent`.
// The policy is clock-free and storage-free, so the shells pass the formatters in.
// ---------------------------------------------------------------------------
describe('the pending restart intent', () => {
  const {
    describeRestartIntent, RESTART_INTENT_TEXTS, RESTART_INTENT_DISMISS_LS, RESTART_OUTCOME_TEXTS,
  } = require('../public/js/restart-banner-policy');
  const fmtDeadline = () => '21:30';
  const fmtDuration = () => '30 min';

  test('the ctm:sessions row offers BOTH exits — force kept verbatim, when-idle added', () => {
    assert.deepEqual(RESTART_OUTCOME_TEXTS['ctm:sessions'].actions.map((a) => a.id), ['force', 'when-idle']);
    assert.equal(RESTART_OUTCOME_TEXTS['ctm:sessions'].actions.find((a) => a.id === 'force').label, 'Force restart…');
    assert.equal(RESTART_OUTCOME_TEXTS['ctm:sessions'].actions.find((a) => a.id === 'when-idle').label, 'Restart when idle');
  });

  test('waiting with blockers names the count and the labels, and offers NO force', () => {
    const o = describeRestartIntent({
      id: 'i1', scope: 'all', state: 'waiting',
      last_blockers: [{ id: 'b1', label: 'fix-lane' }, { id: 'b2', label: 'soak' }],
    }, { formatDeadline: fmtDeadline, formatDuration: fmtDuration });
    assert.equal(o.case, 'ctm:intent');
    assert.equal(o.kind, 'waiting');
    assert.equal(o.title, 'Restart when idle');
    assert.equal(o.text, 'Restart waiting for 2 sessions to finish: fix-lane, soak');
    assert.deepEqual(o.actions.map((a) => a.id), ['cancel', 'restart-now']);
    assert.equal(o.actions.some((a) => a.id === 'force'), false, 'a deadline is a notice, never a cut');
    assert.equal(o.scope, 'all');
  });

  test('one blocker reads singular "session"', () => {
    const o = describeRestartIntent({ id: 'i1', scope: 'ctm', state: 'waiting', last_blockers: [{ id: 'b1', label: 'fix-lane' }] }, { formatDeadline: fmtDeadline });
    assert.equal(o.text, 'Restart waiting for 1 session to finish: fix-lane');
  });

  test('(unlisted): the count is ALL blockers (5), only the first 3 labels are named, id is the fallback', () => {
    const o = describeRestartIntent({
      id: 'i1', state: 'waiting',
      last_blockers: [{ label: 'a' }, { id: 'b' }, { label: 'c' }, { label: 'd' }, { label: 'e' }],
    }, { formatDeadline: fmtDeadline });
    assert.equal(o.text, 'Restart waiting for 5 sessions to finish: a, b, c', 'n is the full blocker count; at most three labels, the id used when no label');
  });

  test('(unlisted): rows without a label OR id do not inflate the count', () => {
    const o = describeRestartIntent({
      id: 'i1', state: 'waiting',
      last_blockers: [{ label: 'a' }, {}, null, { label: 'c' }],
    }, { formatDeadline: fmtDeadline });
    assert.equal(o.text, 'Restart waiting for 2 sessions to finish: a, c', 'blank rows are not sessions');
  });

  test('no blockers names the deadline from the caller\'s formatter (the policy owns no clock)', () => {
    const o = describeRestartIntent({ id: 'i1', scope: 'all', state: 'waiting', deadline_at: '2026-12-05T21:30:00Z' }, { formatDeadline: fmtDeadline });
    assert.equal(o.text, 'Restart waiting until 21:30');
  });

  test('(unlisted): a missing deadline and a missing formatter still read, never "undefined"', () => {
    assert.equal(describeRestartIntent({ id: 'i1', state: 'waiting' }, {}).text, 'Restart waiting until the deadline');
    assert.equal(describeRestartIntent({ id: 'i1', state: 'waiting' }, { formatDeadline: () => '' }).text, 'Restart waiting until the deadline');
  });

  test('expired names the span that passed, with restart-now + dismiss', () => {
    const o = describeRestartIntent({ id: 'i9', scope: 'ctm', state: 'expired' }, { formatDuration: fmtDuration });
    assert.equal(o.case, 'ctm:intent_expired');
    assert.equal(o.kind, 'expired');
    assert.equal(o.title, 'Restart still waiting');
    assert.equal(o.text, 'Restart still waiting after 30 min');
    assert.deepEqual(o.actions.map((a) => a.id), ['restart-now', 'dismiss']);
    assert.equal(o.dismissKey, 'i9');
    assert.equal(o.actions.some((a) => a.id === 'force'), false);
  });

  test('(unlisted): an expired intent with no duration formatter drops the span, never a wrong one', () => {
    assert.equal(describeRestartIntent({ id: 'i9', state: 'expired' }, {}).text, 'Restart still waiting');
    assert.equal(describeRestartIntent({ id: 'i9', state: 'expired' }, { formatDuration: () => '' }).text, 'Restart still waiting');
  });

  test('a dismissed expired intent is silent; a different id re-shows', () => {
    const intent = { id: 'i9', state: 'expired' };
    assert.equal(describeRestartIntent(intent, { dismissedIntentId: 'i9', formatDuration: fmtDuration }), null, 'the same id stays dismissed');
    assert.ok(describeRestartIntent(intent, { dismissedIntentId: 'i8', formatDuration: fmtDuration }), 'another id never hides this one');
    assert.ok(describeRestartIntent({ ...intent, id: 'i10' }, { dismissedIntentId: 'i9', formatDuration: fmtDuration }), 'new evidence re-shows the line');
  });

  test('an id-less expired intent is never suppressed by a dismissal key', () => {
    assert.ok(describeRestartIntent({ state: 'expired' }, { dismissedIntentId: '', formatDuration: fmtDuration }), 'no id -> no dismissal can match');
  });

  test('every non-waiting/expired state draws nothing, and a non-object is refused (never thrown on)', () => {
    for (const state of ['restarting', 'done', 'cancelled', 'failed', 'unknown', '']) {
      assert.equal(describeRestartIntent({ id: 'i1', state }, { formatDuration: fmtDuration }), null, `${state} draws nothing`);
    }
    assert.equal(describeRestartIntent(null, {}), null);
    assert.equal(describeRestartIntent(undefined, {}), null);
    assert.equal(describeRestartIntent('nope', {}), null);
  });

  test('the intent rows are a separate table and the dismissal key is the policy\'s own', () => {
    assert.equal(RESTART_INTENT_DISMISS_LS, 'ctm.restartIntentDismissed');
    assert.deepEqual(Object.keys(RESTART_INTENT_TEXTS).sort(), ['ctm:intent', 'ctm:intent_expired']);
    assert.equal(RESTART_INTENT_TEXTS['ctm:intent'].actions.some((a) => a.id === 'force'), false, 'on the waiting row');
    assert.equal(RESTART_INTENT_TEXTS['ctm:intent_expired'].actions.some((a) => a.id === 'force'), false, 'on the expired row');
  });
});
