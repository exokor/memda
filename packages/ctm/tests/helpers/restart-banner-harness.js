'use strict';
// Shared desktop restart-banner harness (moved verbatim out of tests/restart-banner-outcomes.test.js so
// that file and tests/restart-banner-truth.test.js measure the SAME live functions).
// Not a test file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// Brace-matching helper used by the "writer facts" and "single-owner gate" sections below
// (also copied by tests/terminal-restore-visible-view-policy-facts.test.js) -- hoisted to
// module scope so both sections can extract real function bodies out of the live source.
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  // Match the parameter list's parens first (not just the first '{') -- a default
  // parameter object literal like `function f(options = {}) {` would otherwise make the
  // naive "first '{' after start" landmark the param default, not the function body.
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
// The banner's held-outcome slot, confirmed override + renderer live in js/app/restart-banner.js
// (non-frozen), evaluated out of the live source so the words and the request are measured on
// production code.
const BANNER_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'app', 'restart-banner.js'), 'utf8');
// Desktop harness shared by the acceptance block and the parity test: the REAL functions out
// of public/js/app/restart-banner.js, a minimal DOM, a fake timer queue and a stubbed localStorage,
// so the criteria are measured on production code (the "silence meta-test" included).
const BANNER = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'app', 'restart-banner.js'), 'utf8');
// The injected bodies read module-level `const`s that are not functions; pull their literal values
// out of the live source so the test can never drift from the shipped numbers/keys.
function bannerConst(source, name) {
  const match = new RegExp(`const\\s+${name}\\s*=\\s*([^;\\n]+);`).exec(source);
  assert.ok(match, `const ${name} must exist`);
  return new Function(`return (${match[1]});`)();
}
function bannerEl(id) {
  const classes = new Set();
  return {
    id, dataset: {}, hidden: false, textContent: '', title: '', attrs: {}, classes,
    setAttribute(n, v) { this.attrs[n] = v; },
    contains() { return false; },
    classList: { toggle(n, on) { if (on) classes.add(n); else classes.delete(n); } },
  };
}
const BANNER_IDS = ['restart-banner', 'restart-banner-msg', 'restart-banner-restart-group', 'restart-banner-reload',
  'restart-banner-resume', 'restart-banner-dismiss', 'restart-banner-restart-anyway',
  'restart-banner-when-idle', 'restart-banner-intent-cancel', 'restart-banner-intent-restart-now', 'restart-banner-intent-dismiss',
  'svc-ctm-restart-note', 'svc-ctm-restart', 'svc-restart-all'];
function desktopHarness(state, { store = null } = {}) {
  const POLICY = require('../../public/js/restart-banner-policy');
  const els = Object.create(null);
  for (const id of BANNER_IDS) els[id] = bannerEl(id);
  const calls = { renderCalls: 0, inFlight: [], timers: new Map(), nextTimer: 1, toasts: [], fetch: [], restartAll: [], svcAction: [] };
  const backing = store || {};
  const context = {
    state,
    RESTART_BANNER_DISMISS_LS: 'ctm.restartBannerDismissed',
    PENDING_RESTART_LS: bannerConst(BANNER, 'PENDING_RESTART_LS'),
    PENDING_RESTART_MAX_MS: bannerConst(BANNER, 'PENDING_RESTART_MAX_MS'),
    RESTART_INTENT_DEFAULT_DEADLINE_MS: bannerConst(BANNER, 'RESTART_INTENT_DEFAULT_DEADLINE_MS'),
    document: { getElementById: (id) => els[id] || null },
    window: { RestartBannerPolicy: POLICY },
    // A successful restart is announced through the desktop toast. Capture
    // the call so the harness can assert the type/duration/key the ruling names.
    toast: (message, opts) => { calls.toasts.push({ message, opts }); },
    closeRestartBannerMenu: () => {},
    localStorage: {
      getItem: (k) => (k in backing ? backing[k] : null),
      setItem: (k, v) => { backing[k] = String(v); },
      removeItem: (k) => { delete backing[k]; },
    },
    Date,
    _restartInFlight: false,
    _restartReconnectTimer: null,
    _setRestartInFlight(on) { calls.inFlight.push(on); this._restartInFlight = !!on; },
    setTimeout(fn) { const id = calls.nextTimer++; calls.timers.set(id, fn); return id; },
    clearTimeout(id) { calls.timers.delete(id); },
    renderRestartBanner() { calls.renderCalls += 1; },
    // The intent requests are captured, never sent -- the harness has no network. A test
    // reads `calls.fetch` (url + options) to measure exactly which door the press hit.
    fetch: (url, options) => {
      calls.fetch.push({ url: String(url), options: options || {} });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, intent: null }) });
    },
    _restartQuery: () => '&clientId=cid',
    restartAll: (...args) => { calls.restartAll.push(args); },
    svcAction: (...args) => { calls.svcAction.push(args); },
  };
  for (const name of ['_restartBannerActionIds', 'restartGateInfo', 'renderRestartGateLine',
    'renderRestartBanner', 'restartCtmAnyway', 'holdRestartOutcome', 'holdRestartAnswer', 'holdRestartAnswerToast', 'holdRestartUnknown',
    'noteRestartAccepted', '_pendingRestart', '_clearPendingRestart', '_pendingRestartStatusQuery', 'resolvePendingRestart',
    'setRestartGateFacts', 'resolveRestartAfterReconnect', 'dismissRestartBanner',
    'restartOutcomeDismissStoreKey', '_readRestartOutcomeDismissed', '_writeRestartOutcomeDismissed', '_announceRestartSuccess',
    'restartIntentDismissStoreKey', '_readRestartIntentDismissed', '_writeRestartIntentDismissed', 'restartIntentDuration', 'restartIntentInfo',
    'restartWhenIdle', 'cancelRestartIntent', 'restartIntentNow', 'dismissRestartIntent']) {
    context[name] = new Function('context', 'with (context) { return (' + functionSource(BANNER, name) + '); }')(context);
  }
  return { context, els, calls, backing };
}
module.exports = { functionSource, BANNER_SOURCE, BANNER, bannerConst, bannerEl, BANNER_IDS, desktopHarness };
