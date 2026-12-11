'use strict';

// Dismissal-authority slice tests.
//
// _dismissLoadingOverlay(s,{authority}) replaces {authoritative:true}; authority in
// 'activation-ready'|'degraded'|'user'|'reconcile'. Only 'reconcile' is vetoable by
// resumeState.dismissBlocked, and a veto is a no-op {vetoed:true} -- NEVER _showLoadingOverlay
// (The OLD behavior re-mounted the overlay here, racing whatever actually owns the cover
// surface now). A refactor that reintroduces the re-mount, or that makes a non-'reconcile'
// authority vetoable, must fail this file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource } = require('./helpers/source-slice.js');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

const constStart = html.indexOf('const DISMISS_AUTHORITIES = new Set(');
const constEnd = html.indexOf('\n', constStart);
assert.ok(constStart >= 0 && constEnd > constStart, 'DISMISS_AUTHORITIES const must remain discoverable');
const constSrc = html.slice(constStart, constEnd);

const authoritySrc = extractFunctionSource(html, '_loadingOverlayDismissAuthority').text;
const dismissSrc = extractFunctionSource(html, '_dismissLoadingOverlay').text;

// _dismissLoadingOverlay records _lastOverlayDismiss at every exit, and its
// 'not-restore-family' exit is defined by LIFECYCLE_COVER_FAMILY (the same table _clearSessionLifecycle
// consults), so both slices travel with the function under test.
const familyStart = html.indexOf('const LIFECYCLE_COVER_FAMILY = ');
const familyEnd = html.indexOf('\n', familyStart);
assert.ok(familyStart >= 0 && familyEnd > familyStart, 'LIFECYCLE_COVER_FAMILY const must remain discoverable');
const familySrc = html.slice(familyStart, familyEnd);

const recordSrc = extractFunctionSource(html, '_recordOverlayDismiss').text;
const clearLifecycleSrc = extractFunctionSource(html, '_clearSessionLifecycle').text;

function loadModule() {
  const factory = new Function(
    '_presentationStore', '_resumeClientSessionId', '_resumeStateForSession', '_clearSessionLifecycle',
    `${constSrc}
    ${familySrc}
    ${recordSrc}
    ${authoritySrc}
    ${dismissSrc}
    return {
      dismiss: _dismissLoadingOverlay,
      authorityOf: _loadingOverlayDismissAuthority,
      record: _recordOverlayDismiss,
    };`,
  );
  return factory;
}

// The REAL _clearSessionLifecycle, paired with a spy store, so a test can assert the actual
// updateSessionPresentation(id, {lifecycle:'active',detail:null}) write (or its absence).
function loadClearLifecycle() {
  return new Function(
    '_presentationStore', '_resumeClientSessionId',
    `${familySrc}
    ${clearLifecycleSrc}
    return _clearSessionLifecycle;`,
  );
}

function harness(overrides) {
  const cleared = [];
  const store = overrides.store
    || { getSessionState: () => ({ lifecycle: overrides.storeLifecycle || 'loading' }) };
  const factory = loadModule();
  return {
    cleared,
    ...factory(
      store,
      overrides.resumeClientSessionId || ((s) => s?.id || 's1'),
      overrides.resumeStateForSession || (() => overrides.resumeState || null),
      overrides.clearSessionLifecycle || ((s, family) => cleared.push(family)),
    ),
  };
}

test('_loadingOverlayDismissAuthority: {authority} passes through when a known value', () => {
  const { authorityOf } = harness({});
  assert.equal(authorityOf({ authority: 'activation-ready' }), 'activation-ready');
  assert.equal(authorityOf({ authority: 'degraded' }), 'degraded');
  assert.equal(authorityOf({ authority: 'user' }), 'user');
  assert.equal(authorityOf({ authority: 'reconcile' }), 'reconcile');
});

test('_loadingOverlayDismissAuthority: legacy {authoritative:true} maps to activation-ready; anything else defaults to reconcile', () => {
  const { authorityOf } = harness({});
  assert.equal(authorityOf({ authoritative: true }), 'activation-ready');
  assert.equal(authorityOf({}), 'reconcile');
  assert.equal(authorityOf(undefined), 'reconcile');
  assert.equal(authorityOf({ authority: 'not-a-real-authority' }), 'reconcile');
});

test('RED-GUARD: a "reconcile" dismiss over a dismissBlocked session is VETOED -- returns {vetoed:true}, never tears the cover down', () => {
  const { dismiss, cleared } = harness({ resumeState: { dismissBlocked: true }, storeLifecycle: 'loading' });
  const s = { id: 's1', container: { querySelector: () => null }, _loadingOverlayTimer: null };
  const result = dismiss(s, { authority: 'reconcile' });
  assert.deepEqual(result, { vetoed: true });
  assert.deepEqual(cleared, [], 'a vetoed dismiss must never clear the session lifecycle (no re-mount, no tear-down)');
});

test('a bare call (no opts) defaults to reconcile and is vetoable the same way', () => {
  const { dismiss, cleared } = harness({ resumeState: { dismissBlocked: true } });
  const s = { id: 's1', container: { querySelector: () => null } };
  assert.deepEqual(dismiss(s), { vetoed: true });
  assert.deepEqual(cleared, []);
});

test('activation-ready/degraded/user authorities bypass the veto entirely, even when dismissBlocked is true', () => {
  for (const authority of ['activation-ready', 'degraded', 'user']) {
    const { dismiss, cleared } = harness({ resumeState: { dismissBlocked: true }, storeLifecycle: 'active' });
    const s = { id: 's1', container: {}, _loadingOverlayTimer: null };
    const result = dismiss(s, { authority });
    assert.notDeepEqual(result, { vetoed: true }, `${authority} must not be vetoable`);
    assert.deepEqual(cleared, ['restore'], `${authority} must actually clear the cover`);
  }
});

test('a resume-blocked card in the arbiter is never erased by a dismiss unless clearResumeBlocked is set', () => {
  const { dismiss, cleared } = harness({ resumeState: null, storeLifecycle: 'resume-blocked' });
  const s = { id: 's1', container: {}, _loadingOverlayTimer: null };
  dismiss(s, { authority: 'activation-ready' });
  assert.deepEqual(cleared, [], 'resume-blocked card must not be cleared without clearResumeBlocked:true');
  dismiss(s, { authority: 'activation-ready', clearResumeBlocked: true });
  assert.deepEqual(cleared, ['restore']);
});

// ── every exit names itself in s._lastOverlayDismiss ──────────────
// A full-cover overlay can sit over a ready session while the durable "cover-over-content" row
// records only gates=[]. These five exits are the only ways out of
// _dismissLoadingOverlay; recording which one ran is the evidence this pin needs. Instrumentation
// only: no exit's return value or side effect may change.

function lastDismissOf(s) {
  return s._lastOverlayDismiss;
}

test('exit "vetoed-dismiss-blocked": a reconcile veto records the exit and still returns {vetoed:true}', () => {
  const { dismiss, cleared } = harness({ resumeState: { dismissBlocked: true }, storeLifecycle: 'loading' });
  const s = { id: 's1', container: { querySelector: () => null }, _loadingOverlayTimer: null };
  assert.deepEqual(dismiss(s, { authority: 'reconcile' }), { vetoed: true });
  assert.equal(lastDismissOf(s).exit, 'vetoed-dismiss-blocked');
  assert.equal(lastDismissOf(s).authority, 'reconcile');
  assert.equal(lastDismissOf(s).lifecycle, 'loading');
  assert.equal(typeof lastDismissOf(s).at, 'number');
  assert.deepEqual(cleared, [], 'a vetoed dismiss must never clear the session lifecycle (unchanged)');
});

test('exit "resume-blocked-held": the shared resume-blocked shell is held and the exit is recorded', () => {
  const { dismiss, cleared } = harness({ resumeState: null, storeLifecycle: 'resume-blocked' });
  const s = { id: 's1', container: {}, _loadingOverlayTimer: null };
  assert.equal(dismiss(s, { authority: 'activation-ready' }), undefined);
  assert.equal(lastDismissOf(s).exit, 'resume-blocked-held');
  assert.equal(lastDismissOf(s).authority, 'activation-ready');
  assert.equal(lastDismissOf(s).lifecycle, 'resume-blocked');
  assert.deepEqual(cleared, []);
});

test('exit "no-container": a dismiss with no container records the exit and touches no lifecycle', () => {
  const { dismiss, cleared } = harness({ resumeState: null, storeLifecycle: 'loading' });
  const s = { id: 's1', _loadingOverlayTimer: null };
  assert.equal(dismiss(s, { authority: 'activation-ready' }), undefined);
  assert.equal(lastDismissOf(s).exit, 'no-container');
  assert.equal(lastDismissOf(s).authority, 'activation-ready');
  assert.equal(lastDismissOf(s).lifecycle, 'loading');
  assert.deepEqual(cleared, []);
});

test('exit "not-restore-family": a park-family lifecycle records the exit and _clearSessionLifecycle is a no-op', () => {
  const updates = [];
  const store = {
    getSessionState: () => ({ lifecycle: 'parked' }),
    updateSessionPresentation: (id, patch) => updates.push({ id, patch }),
  };
  const resumeClientSessionId = (s) => s?.id || 's1';
  const clearLifecycle = loadClearLifecycle()(store, resumeClientSessionId);
  const { dismiss } = loadModule()(store, resumeClientSessionId, () => null, clearLifecycle);
  const s = { id: 's1', container: {}, _loadingOverlayTimer: null };
  assert.equal(dismiss(s, { authority: 'activation-ready' }), undefined);
  assert.equal(lastDismissOf(s).exit, 'not-restore-family');
  assert.equal(lastDismissOf(s).authority, 'activation-ready');
  assert.equal(lastDismissOf(s).lifecycle, 'parked');
  assert.deepEqual(updates, [], 'a park-family lifecycle is not the restore cover, so nothing is written');
});

test('exit "cleared": a restore-family lifecycle records the exit and clears via updateSessionPresentation', () => {
  const updates = [];
  const store = {
    getSessionState: () => ({ lifecycle: 'loading' }),
    updateSessionPresentation: (id, patch) => updates.push({ id, patch }),
  };
  const resumeClientSessionId = (s) => s?.id || 's1';
  const clearLifecycle = loadClearLifecycle()(store, resumeClientSessionId);
  const { dismiss } = loadModule()(store, resumeClientSessionId, () => null, clearLifecycle);
  const s = { id: 's1', container: {}, _loadingOverlayTimer: null };
  assert.equal(dismiss(s, { authority: 'activation-ready' }), undefined);
  assert.equal(lastDismissOf(s).exit, 'cleared');
  assert.equal(lastDismissOf(s).authority, 'activation-ready');
  assert.equal(lastDismissOf(s).lifecycle, 'loading');
  assert.deepEqual(updates, [{ id: 's1', patch: { lifecycle: 'active', detail: null } }],
    'the restored-precedence write is unchanged by the instrumentation');
});

test('_recordOverlayDismiss never throws on a falsy session (the vetoed branch still guards s)', () => {
  const { record } = harness({});
  assert.equal(record(null, 'reconcile', 'vetoed-dismiss-blocked'), undefined);
  assert.equal(record(undefined, 'reconcile', 'vetoed-dismiss-blocked'), undefined);
});
