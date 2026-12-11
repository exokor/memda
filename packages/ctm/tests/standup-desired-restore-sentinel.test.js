'use strict';

// _desiredRestoreSessionId() must never
// return SESSIONS_OVERVIEW_TAB_ID — returning it made loadStandupDashboard's post-restart guard
// defer the Overview waiting to "restore" the page the user is already looking at, on every
// load, forever.
//
// _desiredRestoreSessionId lives inline in public/index.html (a monolithic browser script with
// no module boundary — no clean, low-risk extraction point for this one function), so rather than
// skip it, this test extracts the actual
// shipped function source by brace-balancing from `function _desiredRestoreSessionId(` and runs
// it for real in a small vm sandbox with the handful of globals it touches (document, state,
// _parseHashRoute, SESSIONS_OVERVIEW_TAB_ID) stubbed — so it exercises the real code path, not
// a reimplementation that could drift from it.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { extractFunctionSource } = require('./helpers/source-slice');

const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const SESSIONS_OVERVIEW_TAB_ID = '__sessions_overview__';


function makeSandboxState() {
  return {
    pendingHashSession: null,
    pendingHashType: null,
    _postRestart: false,
    _savedActiveSession: null,
  };
}

function runDesiredRestoreSessionId(state, opts = {}) {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const source = extractFunctionSource(html, '_desiredRestoreSessionId').text;
  const sandbox = {
    SESSIONS_OVERVIEW_TAB_ID,
    state,
    document: {
      querySelector: () => (opts.activeNav
        ? { dataset: { nav: opts.activeNav } }
        : null),
    },
    _parseHashRoute: () => ({ params: opts.routeSession ? { session: opts.routeSession } : {} }),
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`${source}\nthis.__result = _desiredRestoreSessionId();`, context);
  return sandbox.__result;
}

describe('_desiredRestoreSessionId sentinel guard', () => {
  before(() => {
    assert.ok(fs.existsSync(INDEX_HTML_PATH), 'public/index.html must exist');
  });

  it('never returns the Overview sentinel, even when _savedActiveSession IS the sentinel post-restart', () => {
    const state = makeSandboxState();
    state._postRestart = true;
    state._savedActiveSession = SESSIONS_OVERVIEW_TAB_ID;
    assert.equal(runDesiredRestoreSessionId(state), '');
  });

  it('still returns a real saved session id post-restart — the fix must not blank all restores', () => {
    const state = makeSandboxState();
    state._postRestart = true;
    state._savedActiveSession = 'real-session-123';
    assert.equal(runDesiredRestoreSessionId(state), 'real-session-123');
  });

  it('returns empty when not post-restart, regardless of the saved session', () => {
    const state = makeSandboxState();
    state._postRestart = false;
    state._savedActiveSession = 'real-session-123';
    assert.equal(runDesiredRestoreSessionId(state), '');
  });

  it('a hash-routed session id still wins over the saved sentinel (route branch is checked first)', () => {
    const state = makeSandboxState();
    state._postRestart = true;
    state._savedActiveSession = SESSIONS_OVERVIEW_TAB_ID;
    assert.equal(runDesiredRestoreSessionId(state, { routeSession: 'hash-session-1' }), 'hash-session-1');
  });

  it('returns empty outside the sessions nav even with a real saved session', () => {
    const state = makeSandboxState();
    state._postRestart = true;
    state._savedActiveSession = 'real-session-123';
    assert.equal(runDesiredRestoreSessionId(state, { activeNav: 'permissions' }), '');
  });
});
