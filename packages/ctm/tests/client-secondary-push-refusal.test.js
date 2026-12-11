'use strict';

// a secondary-push snapshot is a reflowed projection composed for a viewer the server has told
// 'secondary'. A primary (or role-less) client that applies it anyway RIS-restores history-only
// bytes composed at a foreign grid and resets its own frame baseline -- the live incident this
// test guards against. The CLIENT must refuse a secondary-push it is not the audience for and
// ask for a keyframe instead, before any of the existing secondary-projection/restore machinery
// in `onSnapshot` runs.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');

const source = readDashboardClientSource(path.join(__dirname, '..'));
const spans = functionSpans(source);

function spanText(name) {
  const found = spans.find(s => s.name === name);
  assert.ok(found, `${name} must exist`);
  return found.text;
}

const onSnapshotSource = spanText('onSnapshot');

// A thrown-name-carrying Proxy: any free identifier NOT explicitly stubbed on `target` throws
// loudly with the identifier's own name, so a test that reaches code past the refusal block
// (which this test's stubs deliberately do not cover) fails with a clear "which identifier"
// signal instead of silently no-op'ing.
function catchAllContext(target) {
  return new Proxy(target, {
    has(t, key) {
      if (Reflect.has(t, key)) return true;
      // Let real JS globals (Number, String, Math, console, ...) fall through to the true
      // global scope untouched; only claim ownership of app-specific free identifiers so an
      // unstubbed one throws loudly instead of silently resolving to `undefined`.
      if (key in globalThis) return false;
      return true;
    },
    get(t, key) {
      if (key === Symbol.unscopables) return undefined;
      if (Reflect.has(t, key)) return Reflect.get(t, key);
      throw new Error(`unstubbed identifier reached past refusal block: ${String(key)}`);
    },
  });
}

function buildOnSnapshot(target) {
  const context = catchAllContext(target);
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) { return (${onSnapshotSource}); }`)(context);
}

function baseSession(viewerRole) {
  return { _viewerRole: viewerRole, term: {}, container: {} };
}

function baseMsg() {
  return {
    type: 'snapshot', id: 's1', data: 'x', restoreSource: 'secondary-push',
    ptyCols: 203, ptyRows: 47,
  };
}

test('the refusal event precedes the secondary-projection and restore machinery', () => {
  const refusalIndex = onSnapshotSource.indexOf("'client-secondary-push-refused'");
  assert.ok(refusalIndex >= 0, 'refusal event literal must exist in onSnapshot');
  const projectionIndex = onSnapshotSource.indexOf('secondaryProjectionSnapshot');
  assert.ok(projectionIndex >= 0, 'secondaryProjectionSnapshot must exist in onSnapshot');
  assert.ok(refusalIndex < projectionIndex,
    'refusal must be emitted before secondaryProjectionSnapshot is even computed');
  for (const marker of ['_restoreSnapshotDataImpl', '_applyTerminalSnapshotRestore', 'snapshotRestoreMode']) {
    const markerIndex = onSnapshotSource.indexOf(marker);
    if (markerIndex < 0) continue; // not every marker necessarily exists verbatim in this function
    assert.ok(refusalIndex < markerIndex, `refusal must precede first ${marker} reference`);
  }
});

test('a primary client refuses a secondary-push: one diag, one keyframe request, nothing else', () => {
  const sends = [];
  const keyframeRequests = [];
  const s = baseSession('primary');
  const target = {
    state: {
      sessions: new Map([['s1', s]]),
      ws: { readyState: 1, _ctmHelloReceived: true },
      _socketGeneration: 1,
    },
    _snapshotRestoreSource: () => 'secondary-push',
    _snapshotSourceIsFinalExit: () => false,
    // The route stamp above the refusal asks the shared predicate.
    window: { TerminalBootstrapClient: require('../public/js/terminal-bootstrap-client') },
    send: (payload) => { sends.push(payload); return true; },
    _requestStateSyncKeyframe: (id) => { keyframeRequests.push(id); return true; },
  };
  const onSnapshot = buildOnSnapshot(target);
  onSnapshot(baseMsg());

  assert.equal(sends.length, 1, 'send must be called exactly once');
  assert.equal(sends[0].type, 'client-diag');
  assert.equal(sends[0].event, 'client-secondary-push-refused');
  assert.equal(sends[0].id, 's1');
  assert.equal(sends[0].role, 'primary');
  assert.equal(sends[0].cols, 203);
  assert.equal(sends[0].rows, 47);
  assert.deepEqual(keyframeRequests, ['s1'], '_requestStateSyncKeyframe must be called exactly once, with the session id');
});

test('a role-less client (undefined viewer role) refuses the same way', () => {
  const sends = [];
  const keyframeRequests = [];
  const s = baseSession(undefined);
  const target = {
    state: {
      sessions: new Map([['s1', s]]),
      ws: { readyState: 1, _ctmHelloReceived: true },
      _socketGeneration: 1,
    },
    _snapshotRestoreSource: () => 'secondary-push',
    _snapshotSourceIsFinalExit: () => false,
    // The route stamp above the refusal asks the shared predicate.
    window: { TerminalBootstrapClient: require('../public/js/terminal-bootstrap-client') },
    send: (payload) => { sends.push(payload); return true; },
    _requestStateSyncKeyframe: (id) => { keyframeRequests.push(id); return true; },
  };
  const onSnapshot = buildOnSnapshot(target);
  onSnapshot(baseMsg());

  assert.equal(sends.length, 1);
  assert.equal(sends[0].event, 'client-secondary-push-refused');
  assert.equal(sends[0].role, 'primary', 'role-less client reports as primary in the diag payload');
  assert.deepEqual(keyframeRequests, ['s1']);
});

test('a real secondary is NOT refused: the refusal block is skipped', () => {
  const sends = [];
  const s = baseSession('secondary');
  const target = {
    state: {
      sessions: new Map([['s1', s]]),
      ws: { readyState: 1, _ctmHelloReceived: true },
      _socketGeneration: 1,
    },
    _snapshotRestoreSource: () => 'secondary-push',
    _snapshotSourceIsFinalExit: () => false,
    // The route stamp above the refusal asks the shared predicate.
    window: { TerminalBootstrapClient: require('../public/js/terminal-bootstrap-client') },
    send: (payload) => { sends.push(payload); return true; },
    _requestStateSyncKeyframe: () => true,
  };
  const onSnapshot = buildOnSnapshot(target);
  // The real secondary path continues into machinery this harness does not stub (by design,
  // so we can tell the refusal block was skipped rather than silently no-op'ing).
  assert.throws(() => onSnapshot(baseMsg()), /unstubbed identifier reached past refusal block/);
  assert.equal(sends.some(payload => payload.event === 'client-secondary-push-refused'), false,
    'a real secondary must never receive the refusal diag');
});

test('_snapshotSatisfiesStateSyncKeyframeRequest only treats secondary-push as satisfying for an actual secondary', () => {
  const fnSource = spanText('_snapshotSatisfiesStateSyncKeyframeRequest');
  let authoritativeCalls = 0;
  const target = {
    _snapshotIsAuthoritativeForStateSync: () => { authoritativeCalls += 1; return false; },
    _snapshotSourceIsFinalExit: () => false,
    // The route stamp above the refusal asks the shared predicate.
    window: { TerminalBootstrapClient: require('../public/js/terminal-bootstrap-client') },
  };
  const context = catchAllContext(target);
  // eslint-disable-next-line no-new-func
  const fn = new Function('context', `with (context) { return (${fnSource}); }`)(context);

  authoritativeCalls = 0;
  assert.equal(fn({ _viewerRole: 'primary' }, {}, 'secondary-push'), false,
    'primary + secondary-push must fall through to the authoritative check (and fail it)');
  assert.equal(authoritativeCalls, 1);

  authoritativeCalls = 0;
  assert.equal(fn({ _viewerRole: 'secondary' }, {}, 'secondary-push'), true,
    'secondary + secondary-push must satisfy the keyframe request without consulting authoritative');
  assert.equal(authoritativeCalls, 0);
});
