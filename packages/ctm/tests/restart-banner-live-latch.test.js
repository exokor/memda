'use strict';
// @test-inputs: ../public/js/app/restart-banner.js ../public/js/restart-banner-policy.js

// `state.restartBanner.ctm.backendRestartRequired` is a sticky HISTORICAL latch — its writers never
// downgrade it, so a tab kept demanding a CTM backend restart after the backend had already
// restarted, until a manual page reload. The renderer now hands the policy the RUNNING backend's own
// most recent answer (state.appRuntime.latest.backendRestartRequired, refreshed on every hello and on
// the initial /api/app/version load) and the policy lets that live answer decide.
//
// The renderer facts below are evaluated out of the live source (same technique as
// tests/restart-banner.test.js's "writer facts" section), so this pins production behavior and not a
// copy of it: with the fix reverted, the first renderer case paints an ACTIVE banner and fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe } = test;
const { decideRestartBanner, restartBannerFingerprint } = require('../public/js/restart-banner-policy');

const BANNER_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'restart-banner.js'), 'utf8');

// Brace-matching extractor (copy of tests/restart-banner.test.js's helper — parameter list first, so a
// default-parameter object literal cannot be mistaken for the body).
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    else if (source[index] === ')' && --paramsDepth === 0) { paramsClose = index; break; }
  }
  assert.ok(paramsClose >= 0, `${name} parameter list must be terminated`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

/** Minimal element stand-in for renderRestartBanner's six getElementById targets. */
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
    'restart-banner-reload', 'restart-banner-resume', 'restart-banner-dismiss']) {
    els[id] = elementStub(id);
  }
  const context = {
    state,
    RESTART_BANNER_DISMISS_LS: 'ctm.restartBannerDismissed',
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { getElementById: (id) => els[id] || null },
    window: { RestartBannerPolicy: { decideRestartBanner } },
    closeRestartBannerMenu: () => {},
    renderRestartGateLine: () => {}, // the services-row gate line is not under test here
  };
  // The renderer's action-list helper comes from the same shipped source, not a stub.
  // The separate `refusalOutcome` helper was removed with the validated-boot guard's
  // refusal copy — the banner now reads a held `outcome` off the state, so there is nothing to inject.
  const evalIn = (name) => new Function('context', 'with (context) { return (' + functionSource(BANNER_SOURCE, name) + '); }')(context);
  context._restartBannerActionIds = evalIn('_restartBannerActionIds');
  return { render: evalIn('renderRestartBanner'), els };
}

function stateWith(latch, latest, over = {}) {
  return {
    appRuntime: { loaded: { buildId: 'aaaaaaaaa' }, latest, reloadRequired: false, reloadAutoAdopt: true, reloadReason: '', reloadRequiredAt: 0 },
    restartBanner: {
      memda: null,
      hostDead: null,
      // The backend-restart prompt shows only for a restart the gate accepts. This file is about
      // the latch vs the live frame, so these cases run under an ALLOWING gate (restart-banner.test.js owns
      // the refused/unknown-gate cases).
      gate: { ctm: { allowed: true, blockers: [] }, memda: { allowed: true, blockers: [] }, last_restart: null },
      ctm: {
        reloadRequired: false,
        backendRestartRequired: latch,
        protocolIncompatible: false,
        loadedBuildId: '1a2b3c4d5',
        latestBuildId: '5d6e7f8a9',
        ...over,
      },
    },
  };
}

// The backend-restart segment is offered only for a restart the gate accepts. This file is about
// the latch vs the live frame, so its policy cases run under an ALLOWING gate.
const ALLOWED_GATE = { ctm: { allowed: true, blockers: [] }, memda: { allowed: true, blockers: [] }, last_restart: null };
const decideWithGate = (facts) => decideRestartBanner({ gate: ALLOWED_GATE, ...facts });

describe('policy: the running backend\'s live answer decides the backend-restart segment', () => {
  const baseCtm = {
    reloadRequired: false,
    backendRestartRequired: true,
    protocolIncompatible: false,
    loadedBuildId: '1a2b3c4d5',
    latestBuildId: '5d6e7f8a9',
  };

  test('a stale latch (true) is dropped once the running backend says false', () => {
    const d = decideWithGate({
      memda: null,
      ctm: { ...baseCtm, liveBackendRestartRequired: false },
      dismissedFingerprint: null,
    });
    assert.equal(d.visible, false);
    assert.equal(d.text, '');
    assert.deepEqual(d.segments, []);
    assert.deepEqual(d.actions, []);
    assert.equal(d.fingerprint, '');
  });

  test('a stale latch with a pending reload falls back to the reload segment, never the backend one', () => {
    const d = decideWithGate({
      memda: null,
      ctm: { ...baseCtm, reloadRequired: true, liveBackendRestartRequired: false },
      dismissedFingerprint: null,
    });
    assert.equal(d.text, 'New CTM interface installed — reload to use it');
    assert.equal(d.fingerprint, 'reload:1a2b3c4>5d6e7f8');
    assert.equal(d.fingerprint.includes('backend:'), false);
  });

  test('the banner is kept while a restart really is needed (live true, latch false)', () => {
    const d = decideWithGate({
      memda: null,
      ctm: { ...baseCtm, backendRestartRequired: false, liveBackendRestartRequired: true },
      dismissedFingerprint: null,
    });
    assert.equal(d.visible, true);
    assert.equal(d.text, 'CTM backend restart required');
    assert.deepEqual(d.actions, ['restart']);
    assert.equal(d.fingerprint, 'backend:1a2b3c4>5d6e7f8');
    assert.equal(d.dismissible, true);
  });

  test('an unknown live answer keeps the latch deciding (the previous behavior, no facts shape changed)', () => {
    for (const live of [undefined, null]) {
      const shown = decideWithGate({ memda: null, ctm: { ...baseCtm, liveBackendRestartRequired: live }, dismissedFingerprint: null });
      assert.equal(shown.visible, true, `live=${live} must fall back to the latch`);
      assert.equal(shown.text, 'CTM backend restart required');
      const hidden = decideWithGate({ memda: null, ctm: { ...baseCtm, backendRestartRequired: false, liveBackendRestartRequired: live }, dismissedFingerprint: null });
      assert.equal(hidden.visible, false, `live=${live} must not invent a fact the latch never had`);
    }
  });

  test('dropping the segment drops its fingerprint key, so a dismissal cannot pin a cleared banner', () => {
    const live = { memda: null, ctm: { ...baseCtm, liveBackendRestartRequired: false }, dismissedFingerprint: null };
    assert.equal(restartBannerFingerprint(live), '');
    // the same facts with the latch still the only source keep today's key
    const latched = { gate: ALLOWED_GATE, memda: null, ctm: { ...baseCtm }, dismissedFingerprint: null };
    assert.equal(restartBannerFingerprint(latched), 'backend:1a2b3c4>5d6e7f8');
  });

  test('a live true composes with the other facts (order and actions unchanged)', () => {
    const d = decideWithGate({
      memda: null,
      ctm: { ...baseCtm, protocolIncompatible: true, liveBackendRestartRequired: true },
      hostDead: { hostId: 'pool-41001', at: 1700000000000, sessionCount: 2, remaining: 2 },
      dismissedFingerprint: null,
    });
    assert.equal(
      d.text,
      'CTM backend restart required · Terminal protocol mismatch — reload required · 2 sessions lost with their host. Resume 2 sessions'
    );
    assert.deepEqual(d.actions, ['reload', 'resume']);
    assert.equal(d.blocking, true);
  });
});

describe('renderer: renderRestartBanner reconciles the sticky latch with the live frame', () => {
  test('a restarted backend (live false) hides the banner the latch still asks for', () => {
    const state = stateWith(true, { buildId: '5d6e7f8a9', backendRestartRequired: false });
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner'].classes.has('active'), false, 'the banner must not be active after a successful restart');
    assert.equal(els['restart-banner-msg'].textContent, '');
    assert.equal(els['restart-banner'].dataset.fingerprint, '');
    assert.equal(els['restart-banner-restart-group'].hidden, true, 'the restart group must be hidden');
  });

  test('a live true keeps the banner (a restart really is needed)', () => {
    const state = stateWith(true, { buildId: '5d6e7f8a9', backendRestartRequired: true });
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner'].classes.has('active'), true);
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
    assert.equal(els['restart-banner'].dataset.fingerprint, 'backend:1a2b3c4>5d6e7f8');
    assert.equal(els['restart-banner-restart-group'].hidden, false);
  });

  test('a page that never heard a frame keeps the latch-only behavior', () => {
    const state = stateWith(true, null);
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner'].classes.has('active'), true, 'unknown live answer must not clear the latch');
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
  });

  test('an unnormalized frame without the boolean field is treated as unknown, not as false', () => {
    const state = stateWith(true, { buildId: '5d6e7f8a9' });
    const { render, els } = harness(state);
    render();
    assert.equal(els['restart-banner'].classes.has('active'), true);
    assert.equal(els['restart-banner-msg'].textContent, 'CTM backend restart required');
  });
});
