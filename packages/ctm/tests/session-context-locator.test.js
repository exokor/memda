'use strict';

// @test-inputs: ../lib/session-context-locator.js ../lib/env-flags.js

// unit coverage for the hub owner resolver. Every dep is stubbed and every clock is injected —
// no registry, no proxy, no port, no real 5 s sleep (a hanging member is a never-settling
// promise, never a timer).
//
// The peer-bearer auth split lives in tests/auth-rules.test.js and
// tests/peer-control-auth.test.js; the route-level local hit in
// tests-integration/ctm-session-context-api.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  poolEnabled,
  locateSessionOwner,
  readSessionContextAnywhere,
  searchSessionsAnywhere,
  fusePoolResults,
  otherMembers,
  liveMemberRows,
  SESSION_OWNER_FORWARD_TIMEOUT_MS,
  SESSION_PROBE_DEADLINE_MS,
  POOL_SEARCH_MEMBER_DEADLINE_MS,
} = require('../lib/session-context-locator');
const { DEFAULT_RRF_K } = require('../lib/session-search-fusion');

const SELF = { instanceId: 'ctm-self', displayName: 'self-host' };

function machine(instanceId, { health = 'reachable', enabled = true, displayName = `box-${instanceId}` } = {}) {
  return { instanceId, displayName, url: `http://${instanceId}.example:3456`, enabled, health };
}

/** A `forwardMachineHttp`-shaped success carrying `body` as JSON. */
function okBody(body) {
  return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(body) };
}

function contextBody(sessionId) {
  return { ok: true, source: 'ctm-api', sessions: [{ ctm_session_id: sessionId, title: 't' }], messages: [] };
}

function missBody() {
  return { ok: true, source: 'ctm-api', sessions: [], messages: [] };
}

/** Records every outbound request; `respond` decides the answer per machine instance id. */
function recorder(respond) {
  const requests = [];
  const forward = (request) => {
    requests.push(request);
    return Promise.resolve(respond(request.machine, request));
  };
  forward.requests = requests;
  return forward;
}

function deps(overrides = {}) {
  return {
    localIdentity: () => ({ ...SELF }),
    getMirrorSessionMachine: () => null,
    machineRows: () => [],
    readLocal: () => Promise.resolve(missBody()),
    now: () => Date.now(),
    ...overrides,
  };
}

function scopesOf(requests) {
  return requests.map((request) => new URLSearchParams(request.search).get('scope'));
}

test('poolEnabled is ON in source, OFF only for the documented tokens, and honours an injected env', () => {
  assert.equal(poolEnabled({}), true, 'unset ⇒ ON (default in source)');
  assert.equal(poolEnabled({ CTM_SESSION_CONTEXT_POOL: '' }), true);
  assert.equal(poolEnabled({ CTM_SESSION_CONTEXT_POOL: '1' }), true);
  assert.equal(poolEnabled({ CTM_SESSION_CONTEXT_POOL: '0' }), false);
  assert.equal(poolEnabled({ CTM_SESSION_CONTEXT_POOL: 'false' }), false);
  assert.equal(poolEnabled({ CTM_SESSION_CONTEXT_POOL: 'off' }), false);
  // The constants are the deadlines, exported for the route and its tests.
  assert.equal(SESSION_OWNER_FORWARD_TIMEOUT_MS, 10_000);
  assert.equal(SESSION_PROBE_DEADLINE_MS, 5_000);
  assert.equal(POOL_SEARCH_MEMBER_DEADLINE_MS, 5_000);
});

test('locateSessionOwner: self / directory owner / unknown, with the directory as the only source', () => {
  assert.deepEqual(locateSessionOwner('', {}), { owner: 'unknown' });
  assert.deepEqual(
    locateSessionOwner('s-1', { isLocalOwner: (id) => id === 's-1' }),
    { owner: 'self' },
  );
  const owner = { instanceId: 'box-a', displayName: 'Box A' };
  assert.deepEqual(
    locateSessionOwner('s-2', {
      isLocalOwner: () => false,
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-a', machineName: 'Box A', health: 'reachable' }),
      findMachine: () => owner,
    }),
    { owner: 'machine', machine: owner },
  );
  // A directory hit with no registry row still NAMES the owner (its forward then fails as
  // machine_unreachable rather than the read silently answering empty).
  const orphan = locateSessionOwner('s-3', {
    getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'unknown' }),
    findMachine: () => null,
  });
  assert.equal(orphan.owner, 'machine');
  assert.equal(orphan.machine.instanceId, 'box-b');
  assert.equal(orphan.machine.displayName, 'Box B');
  assert.deepEqual(locateSessionOwner('s-4', { getMirrorSessionMachine: () => null }), { owner: 'unknown' });
});

test('a local hit is today\'s body verbatim plus location.source:"local"', async () => {
  const localBody = contextBody('ctm-r');
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    deps({
      readLocal: () => Promise.resolve(localBody),
      machineRows: () => [machine('box-a')],
    }),
  );
  assert.deepEqual(result, {
    ...localBody,
    location: { machine_id: 'ctm-self', machine_name: 'self-host', source: 'local', stale: false },
  });
  assert.equal('searched' in result, false, 'a hit is not a miss envelope');
});

test('a directory hit forwards exactly ONE GET — scope=local — and returns the owner body', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-remote')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-remote', turn_limit: '5' } },
    deps({
      forward,
      getMirrorSessionMachine: (id) => (id === 'ctm-remote'
        ? { machineInstanceId: 'box-a', machineName: 'Box A', health: 'reachable' }
        : null),
      findMachine: () => machine('box-a'),
      machineRows: () => [machine('box-a')],
      readLocal: () => { throw new Error('a directory hit must not read locally'); },
    }),
  );
  assert.equal(forward.requests.length, 1, 'exactly one forwarded GET');
  const request = forward.requests[0];
  assert.equal(request.pathname, '/api/ctm/session-memory/context');
  assert.equal(request.method, 'GET');
  assert.equal(request.machine.instanceId, 'box-a');
  // No-recursion invariant: the forwarded read can never fan out again on the receiver.
  assert.equal(new URLSearchParams(request.search).get('scope'), 'local');
  assert.equal(new URLSearchParams(request.search).get('session_id'), 'ctm-remote');
  assert.equal(new URLSearchParams(request.search).get('turn_limit'), '5');
  assert.deepEqual(result, {
    ...contextBody('ctm-remote'),
    location: { machine_id: 'box-a', machine_name: 'box-box-a', source: 'owner', stale: false },
  });
});

test('a directory miss probes ALL dialable members in parallel; the first non-empty answer wins', async () => {
  const asked = [];
  const forward = recorder((box) => {
    asked.push(box.instanceId);
    if (box.instanceId === 'box-b') return okBody(contextBody('ctm-on-b'));
    if (box.instanceId === 'box-c') return new Promise(() => {}); // never answers
    return missBody();
  });
  // The probe deadline timer never fires here: the answer arriving at all proves the first hit
  // settles the probe without waiting on the member that never answers (causal, no wall clock).
  const timers = [];
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' } },
    deps({
      forward,
      machineRows: () => [machine('box-a'), machine('box-b'), machine('box-c')],
      setTimeoutFn: (fn, ms) => { timers.push(ms); return { unref() {} }; },
      clearTimeoutFn: () => {},
    }),
  );
  assert.deepEqual([...asked].sort(), ['box-a', 'box-b', 'box-c'], 'all three were asked');
  assert.equal(forward.requests.length, 3, 'one request per dialable member');
  assert.deepEqual(scopesOf(forward.requests), ['local', 'local', 'local']);
  assert.equal(result.sessions[0].ctm_session_id, 'ctm-on-b');
  assert.equal(result.location.machine_id, 'box-b');
  assert.equal(result.location.source, 'owner');
  assert.deepEqual(timers, [SESSION_PROBE_DEADLINE_MS], 'one probe deadline was armed, and it never had to fire');
});

test('a miss everywhere returns found:false with self + every member status', async () => {
  const forward = recorder((box) => {
    if (box.instanceId === 'box-b') return { ok: false, code: 'machine_unreachable', error: 'timeout' };
    if (box.instanceId === 'box-c') return { ok: true, status: 500, text: 'boom' };
    return okBody(missBody());
  });
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-nowhere' } },
    deps({
      forward,
      machineRows: () => [
        machine('box-a'),
        machine('box-b'),
        machine('box-c'),
        machine('box-off', { enabled: false }),
        machine('box-sick', { health: 'unhealthy' }),
        machine('ctm-self'),
      ],
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.found, false);
  assert.deepEqual(result.sessions, []);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.searched, [
    { machine_id: 'ctm-self', machine_name: 'self-host', status: 'miss' },
    { machine_id: 'box-a', machine_name: 'box-box-a', status: 'miss' },
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'unreachable' },
    { machine_id: 'box-c', machine_name: 'box-box-c', status: 'error' },
    // A skipped entry is never bare — it names WHY.
    { machine_id: 'box-off', machine_name: 'box-box-off', status: 'skipped', reason: 'disabled', detail: 'disabled' },
    { machine_id: 'box-sick', machine_name: 'box-box-sick', status: 'skipped', reason: 'never_seen', detail: 'never_seen' },
  ]);
  // Only the three dialable rows were actually asked.
  assert.equal(forward.requests.length, 3);
});

test('every skipped owner entry names WHY — identity_changed / never_seen / unreachable / disabled', async () => {
  const T = Date.UTC(2026, 0, 5, 12, 0, 0);
  // Four rows that can never be dialled, each for a DIFFERENT reason. The refusal vocabulary is
  // read from the row's own view (enabled / healthDetail / lastSeenAt / peer).
  const rows = [
    { instanceId: 'box-rotated', displayName: 'rotated', url: 'http://box-rotated:3456', enabled: true, health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: T, peer: { observedInstanceId: 'box-new', observedAt: T } },
    { instanceId: 'box-never', displayName: 'never', url: 'http://box-never:3456', enabled: true, health: 'unreachable', healthDetail: '', lastSeenAt: 0 },
    { instanceId: 'box-silent', displayName: 'silent', url: 'http://box-silent:3456', enabled: true, health: 'unreachable', healthDetail: 'machine_unreachable', lastSeenAt: T - 60_000 },
    { instanceId: 'box-off', displayName: 'off', url: 'http://box-off:3456', enabled: false, health: 'unknown' },
  ];
  const forward = recorder(() => okBody(missBody()));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-nowhere' } },
    deps({ forward, machineRows: () => rows }),
  );
  assert.equal(forward.requests.length, 0, 'a skipped row is never dialled');
  const entry = (id) => result.searched.find((e) => e.machine_id === id);

  // No skipped entry is ever bare.
  for (const row of result.searched.filter((e) => e.status === 'skipped')) {
    assert.ok(String(row.reason || '').length > 0, `${row.machine_id} is skipped with no reason`);
  }
  // The rotated peer names the id that answered AND when the change was seen.
  assert.deepEqual(entry('box-rotated'), {
    machine_id: 'box-rotated', machine_name: 'rotated', status: 'skipped',
    reason: 'identity_changed', detail: 'identity_changed: box-new',
    observed_instance_id: 'box-new', since: new Date(T).toISOString(),
  });
  assert.deepEqual(entry('box-never'), {
    machine_id: 'box-never', machine_name: 'never', status: 'skipped', reason: 'never_seen', detail: 'never_seen',
  });
  assert.deepEqual(entry('box-silent'), {
    machine_id: 'box-silent', machine_name: 'silent', status: 'skipped',
    reason: 'unreachable', detail: `unreachable since ${new Date(T - 60_000).toISOString()}`, since: new Date(T - 60_000).toISOString(),
  });
  assert.deepEqual(entry('box-off'), {
    machine_id: 'box-off', machine_name: 'off', status: 'skipped', reason: 'disabled', detail: 'disabled',
  });

  // A row with `healthDetail: 'superseded'` (the retire proof) names superseded, not unreachable.
  const superseded = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-nowhere' } },
    deps({
      forward: recorder(() => okBody(missBody())),
      machineRows: () => [{ instanceId: 'box-old', displayName: 'old', url: 'http://box-old:3456', enabled: true, health: 'unreachable', healthDetail: 'superseded' }],
    }),
  );
  assert.deepEqual(superseded.searched.find((e) => e.machine_id === 'box-old'), {
    machine_id: 'box-old', machine_name: 'old', status: 'skipped', reason: 'superseded', detail: 'superseded',
  });
});

test('with the flag OFF there is no forward and no probe — found:false + searched:[self]', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-on-b')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' }, env: { CTM_SESSION_CONTEXT_POOL: '0' } },
    deps({
      forward,
      getMirrorSessionMachine: () => { throw new Error('a disabled pool must not consult the directory'); },
      machineRows: () => [machine('box-b')],
    }),
  );
  assert.equal(forward.requests.length, 0);
  assert.deepEqual(result, {
    ok: true,
    found: false,
    sessions: [],
    messages: [],
    searched: [{ machine_id: 'ctm-self', machine_name: 'self-host', status: 'miss' }],
  });
});

test('scope=local never forwards, even with the pool ON and the directory naming an owner', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-on-b')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b', scope: 'local' } },
    deps({
      forward,
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
      machineRows: () => [machine('box-b')],
    }),
  );
  assert.equal(forward.requests.length, 0);
  assert.equal(result.found, false);
  assert.deepEqual(result.searched, [{ machine_id: 'ctm-self', machine_name: 'self-host', status: 'miss' }]);
});

test('a forward failure is NAMED (the machine + why), never a silent empty envelope', async () => {
  const unreachable = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' } },
    deps({
      forward: recorder(() => ({ ok: false, code: 'machine_unreachable', error: 'timeout' })),
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
      readLocal: () => { throw new Error('a directory hit must not read locally'); },
    }),
  );
  assert.deepEqual(unreachable.searched, [
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'unreachable' },
  ]);
  assert.equal(unreachable.found, false);

  const badJson = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' } },
    deps({
      forward: recorder(() => ({ ok: true, status: 200, text: '<html>not json</html>' })),
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
    }),
  );
  assert.deepEqual(badJson.searched, [
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'error' },
  ]);

  const non2xx = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' } },
    deps({
      forward: recorder(() => ({ ok: true, status: 503, text: JSON.stringify({ ok: false }) })),
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
    }),
  );
  assert.deepEqual(non2xx.searched, [
    { machine_id: 'box-b', machine_name: 'box-box-b', status: 'error' },
  ]);
});

test('scope=pool names the caller machine as skipped instead of forwarding back to it (excludeMachineId)', async () => {
  const forward = recorder(() => okBody(missBody()));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-x' }, excludeMachineId: 'box-b' },
    deps({
      forward,
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
      machineRows: () => [machine('box-b'), machine('box-c')],
    }),
  );
  assert.deepEqual(forward.requests.map((request) => request.machine.instanceId), ['box-c'],
    'the caller machine is never dialled back');
  assert.equal(result.found, false);
  // `searched` names self and the members THIS request considered; the caller's own machine is not
  // one of them (the caller already read locally — the bridge op adds its own `caller` entry).
  assert.deepEqual(result.searched, [
    { machine_id: 'ctm-self', machine_name: 'self-host', status: 'miss' },
    { machine_id: 'box-c', machine_name: 'box-box-c', status: 'miss' },
  ]);
});

test('multi-id requests keep today\'s LOCAL-ONLY behaviour, labelled with location', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-b')));
  const localBody = { ok: true, source: 'ctm-api', sessions: [{ ctm_session_id: 'ctm-a' }], messages: [] };
  const result = await readSessionContextAnywhere(
    { args: { session_ids: ['ctm-a', 'ctm-b'] } },
    deps({
      forward,
      readLocal: () => Promise.resolve(localBody),
      machineRows: () => [machine('box-b')],
      getMirrorSessionMachine: () => { throw new Error('a multi-id request never consults the directory'); },
    }),
  );
  assert.equal(forward.requests.length, 0, 'no fan-out for a set of ids');
  assert.deepEqual(result, {
    ...localBody,
    location: { machine_id: 'ctm-self', machine_name: 'self-host', source: 'local', stale: false },
  });
});

test('a deferred local read stays deferred (null), never a fabricated miss', async () => {
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    deps({ readLocal: () => Promise.resolve(null) }),
  );
  assert.equal(result, null);
});

test('no-recursion invariant: every outbound request — owner forward and probe — carries scope=local', async () => {
  // Directory hit.
  const hitForward = recorder(() => okBody(contextBody('ctm-on-b')));
  await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-b' } },
    deps({
      forward: hitForward,
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'reachable' }),
      findMachine: () => machine('box-b'),
    }),
  );
  // Directory miss -> probe.
  const probeForward = recorder(() => missBody());
  await readSessionContextAnywhere(
    { args: { session_id: 'ctm-nope' } },
    deps({ forward: probeForward, machineRows: () => [machine('box-a'), machine('box-b')] }),
  );
  const all = [...hitForward.requests, ...probeForward.requests];
  assert.ok(all.length >= 3, `expected outbound requests to assert on (got ${all.length})`);
  for (const request of all) {
    const params = new URLSearchParams(request.search);
    assert.equal(params.get('scope'), 'local', `${request.pathname}${request.search} must say scope=local`);
    assert.equal(params.get('scope') === 'pool', false);
    assert.equal(request.pathname, '/api/ctm/session-memory/context');
    assert.equal(request.method, 'GET');
  }
});

// =============================================================================================
// pool search — the RRF merge and the deadline-bounded fan-out. Every transport is a stub, the
// deadline timer is injected, and nothing here waits on a real clock (no `elapsed < N`).
// =============================================================================================

/** A local-search stub in today's `ctmSessionMemorySearch` result shape. */
function localSearch(rows) {
  return { ok: true, source: 'ctm-db', results: rows };
}

function row(sessionId, contentHash, extra = {}) {
  return { session_id: sessionId, content_hash: contentHash, message_index: 0, snippet: `s ${sessionId}`, ...extra };
}

/** An injected timer that records the callback instead of scheduling it (causal, no wall clock). */
function recordedTimer() {
  const armed = [];
  return {
    armed,
    setTimeoutFn: (fn, ms) => { armed.push({ fn, ms }); return { unref() {} }; },
    clearTimeoutFn: () => {},
  };
}

test('fusePoolResults is deterministic, adds duplicate scores, keeps the owner row, ranks in order', () => {
  const listA = { machine_id: 'box-a', machine_name: 'Box A', owner: true, rows: [row('s-1', 'h1'), row('s-2', 'h2')] };
  const listB = { machine_id: 'box-b', machine_name: 'Box B', owner: false, rows: [row('s-2', 'h2', { snippet: 'from B' }), row('s-3', 'h3')] };

  const fused = fusePoolResults([listA, listB], { limit: 10 });
  // s-2 was found by BOTH lists, so it accumulates both contributions and outranks s-1.
  assert.deepEqual(fused.map((r) => r.session_id), ['s-2', 's-1', 's-3']);
  assert.deepEqual(fused.map((r) => r.rank), [0, 1, 2], 'rank is the 0-based output position');
  // The owner's copy wins the duplicate (its snippet is kept), while every row is labelled.
  assert.equal(fused[0].snippet, 's s-2', 'the owner row wins the duplicate');
  assert.deepEqual(fused.map((r) => r.machine_id), ['box-a', 'box-a', 'box-b']);
  assert.deepEqual(fused.map((r) => r.machine_name), ['Box A', 'Box A', 'Box B']);
  assert.equal(DEFAULT_RRF_K, 60, 'k comes from the shared repo constant, never a second literal');

  // Same input, reordered lists ⇒ byte-identical output (no wall clock, no insertion-order leak).
  assert.deepEqual(fusePoolResults([listB, listA], { limit: 10 }), fused);
  assert.deepEqual(fusePoolResults([listA, listB], { limit: 10 }), fused);

  // `limit` slices the merged list, and a row's OWN machine attribution survives (a hub's answer
  // already names the machine each row came from — a row from box 2 stays tagged box 2).
  assert.deepEqual(fusePoolResults([listA, listB], { limit: 2 }).map((r) => r.session_id), ['s-2', 's-1']);
  const tagged = fusePoolResults([{ machine_id: 'hub', machine_name: 'Hub', owner: false, rows: [row('s-9', 'h9', { machine_id: 'box-b', machine_name: 'Box B' })] }]);
  assert.equal(tagged[0].machine_id, 'box-b');
  assert.equal(tagged[0].machine_name, 'Box B');
  // An honest empty answer is an empty list, never a throw.
  assert.deepEqual(fusePoolResults([], { limit: 5 }), []);
  assert.deepEqual(fusePoolResults(undefined, {}), []);
});

test('meta-test: the fan-out survives 5 hostile members — never throws, never waits for the straggler', async () => {
  const forward = recorder((box) => {
    if (box.instanceId === 'box-hang') return new Promise(() => {}); // never answers
    if (box.instanceId === 'box-500') return { ok: true, status: 500, text: 'boom' };
    if (box.instanceId === 'box-bad') return { ok: true, status: 200, text: '<html>not json</html>' };
    if (box.instanceId === 'box-big') {
      // MORE rows than the caller asked for: the member answered truthfully, its tail is just capped.
      return okBody({ ok: true, results: Array.from({ length: 10_000 }, (_, i) => row(`big-${i}`, `hb-${i}`)) });
    }
    return okBody({ ok: true, results: [row('ok-1', 'ho-1')] });
  });
  const timer = recordedTimer();
  const pending = searchSessionsAnywhere(
    { query: 'parser', limit: 3 },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([row('local-1', 'hl-1')])),
      machineRows: () => ['box-hang', 'box-500', 'box-bad', 'box-big', 'box-ok'].map((id) => machine(id)),
      ...timer,
    }),
  );
  // Let the four answering members land, then fire the ONE injected deadline: the straggler is a
  // status, never a wait.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(forward.requests.length, 5, 'exactly five member requests were issued');
  assert.equal(timer.armed.length, 1, 'one deadline for the whole fan-out');
  assert.equal(timer.armed[0].ms, POOL_SEARCH_MEMBER_DEADLINE_MS);
  timer.armed[0].fn();

  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.machines.map((m) => [m.machine_id, m.status]), [
    ['ctm-self', 'ok'],
    ['box-hang', 'timeout'],
    ['box-500', 'error'],
    ['box-bad', 'error'],
    ['box-big', 'ok'],
    ['box-ok', 'ok'],
  ]);
  assert.equal(result.machines[4].count, 3, 'the 10 000-row member is capped to the requested limit');
  assert.equal(result.machines[0].count, 1, 'the local leg is reported first, with its own row count');
  assert.ok(result.results.length <= 3, `fused rows stay within the limit (got ${result.results.length})`);
  assert.ok(result.results.some((r) => r.session_id === 'ok-1'), "the OK member's row survived");
  // No-recursion invariant: every outbound search says scope=local and asks for the query.
  for (const request of forward.requests) {
    const params = new URLSearchParams(request.search);
    assert.equal(request.pathname, '/api/ctm/session-memory/search');
    assert.equal(request.method, 'GET');
    assert.equal(params.get('scope'), 'local');
    assert.equal(params.get('q'), 'parser');
    assert.equal(params.get('limit'), '3');
  }
});

test('every member answering before the deadline settles the fan-out early (the timer never fires)', async () => {
  const forward = recorder((box) => okBody({ ok: true, results: box.instanceId === 'box-b' ? [row('on-b', 'hb')] : [] }));
  const timer = recordedTimer();
  const result = await searchSessionsAnywhere(
    { query: 'x', limit: 5 },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([])),
      machineRows: () => [machine('box-a'), machine('box-b')],
      ...timer,
    }),
  );
  assert.equal(forward.requests.length, 2);
  assert.equal(timer.armed.length, 1, 'the deadline was armed once...');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].session_id, 'on-b');
  assert.equal(result.results[0].machine_name, 'box-box-b', 'the answering machine is named on the row');
  assert.deepEqual(result.machines.map((m) => m.status), ['ok', 'ok', 'ok']);
});

test('a member that cannot be dialled is reported skipped, never dialled (mesh rule)', async () => {
  const forward = recorder(() => okBody({ ok: true, results: [] }));
  const result = await searchSessionsAnywhere(
    { query: 'x', excludeMachineId: 'box-evil' },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([])),
      machineRows: () => [
        machine('box-off', { enabled: false }),
        machine('box-sick', { health: 'unhealthy' }),
        machine('ctm-self'),
        machine('box-evil'), // the caller's own machine — excluded, never dialled back
      ],
      ...recordedTimer(),
    }),
  );
  assert.equal(forward.requests.length, 0);
  assert.deepEqual(result.machines.map((m) => [m.machine_id, m.status]), [
    ['ctm-self', 'ok'],
    ['box-off', 'skipped'],
    ['box-sick', 'skipped'],
  ]);
});

test('a skipped search entry names WHY too — the same reason vocabulary on the fan-out', async () => {
  const T = Date.UTC(2026, 0, 5, 12, 0, 0);
  const result = await searchSessionsAnywhere(
    { query: 'x' },
    deps({
      forward: recorder(() => okBody({ ok: true, results: [] })),
      searchLocal: () => Promise.resolve(localSearch([])),
      machineRows: () => [
        { instanceId: 'box-rotated', displayName: 'rotated', url: 'http://box-rotated:3456', enabled: true, health: 'unreachable', healthDetail: 'identity_changed', lastSeenAt: T, peer: { observedInstanceId: 'box-new', observedAt: T } },
        { instanceId: 'box-off', displayName: 'off', url: 'http://box-off:3456', enabled: false, health: 'unknown' },
        machine('ctm-self'),
      ],
      ...recordedTimer(),
    }),
  );
  assert.equal(result.machines[0].status, 'ok', 'self is always the first row');
  const skipped = result.machines.filter((m) => m.status === 'skipped');
  assert.equal(skipped.length, 2);
  for (const entry of skipped) assert.ok(String(entry.reason || '').length > 0, `${entry.machine_id} is skipped with no reason`);
  const rotated = result.machines.find((m) => m.machine_id === 'box-rotated');
  assert.equal(rotated.reason, 'identity_changed');
  assert.equal(rotated.observed_instance_id, 'box-new');
  assert.equal(result.machines.find((m) => m.machine_id === 'box-off').reason, 'disabled');
});

test('scope=local: no fan-out at all, and a deferred local search stays deferred (null)', async () => {
  const forward = recorder(() => okBody({ ok: true, results: [row('remote', 'hr')] }));
  const scoped = await searchSessionsAnywhere(
    { query: 'x', scope: 'local' },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([row('local-1', 'hl')])),
      machineRows: () => [machine('box-a')],
    }),
  );
  assert.equal(forward.requests.length, 0, 'scope=local never leaves this machine');
  assert.deepEqual(scoped.machines, [{ machine_id: 'ctm-self', machine_name: 'self-host', status: 'ok', count: 1 }]);
  assert.deepEqual(scoped.results.map((r) => [r.session_id, r.machine_id, r.rank]), [['local-1', 'ctm-self', 0]]);

  const off = await searchSessionsAnywhere(
    { query: 'x', env: { CTM_SESSION_CONTEXT_POOL: '0' } },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([])),
      machineRows: () => [machine('box-a')],
    }),
  );
  assert.equal(forward.requests.length, 0, 'a disabled pool never fans out');
  assert.deepEqual(off.machines.map((m) => m.status), ['ok']);

  // A deferred local read is `null` (the caller renders today's deferred envelope), never a
  // fabricated empty answer.
  const deferred = await searchSessionsAnywhere(
    { query: 'x' },
    deps({ searchLocal: () => Promise.resolve(null), machineRows: () => [machine('box-a')] }),
  );
  assert.equal(deferred, null);
});

test('"what does not change": a pool search keeps the local envelope fields and only fuses results', async () => {
  const local = {
    ok: true, op: 'search', query: 'needle', count: 1, db_path: '/x/task-manager.db', active_source: 'ctm-db',
    results: [{ session_id: 's-1', content_hash: 'h1', snippet: 'needle' }],
  };
  const result = await searchSessionsAnywhere(
    { query: 'needle', limit: 10, scope: 'local' },
    deps({ searchLocal: () => Promise.resolve(local) }),
  );
  assert.equal(result.op, 'search');
  assert.equal(result.query, 'needle');
  assert.equal(result.db_path, '/x/task-manager.db');
  assert.equal(result.active_source, 'ctm-db');
  assert.equal(result.count, result.results.length);
  assert.equal(result.results[0].session_id, 's-1');
  assert.ok(Array.isArray(result.machines) && result.machines.length === 1);
});

// =============================================================================================
// The replica is marked stale-if-error. A session whose items are replicated here (`replica_origin`, stamped by
// the shared reader packages/agent/memory/ctm-session-context.js) is a COPY: it is served only when its
// owner cannot be reached, and it says so.
// =============================================================================================

/** A local context body whose session the shared reader marked as a replica of `origin`. */
function replicaBody(sessionId, origin) {
  return {
    ok: true,
    source: 'ctm-api',
    sessions: [{ ctm_session_id: sessionId, title: 't', replica_origin: origin }],
    messages: [],
  };
}

function hubDeps(overrides = {}) {
  return deps({
    machineRows: () => [machine('hub-1')],
    findMachine: (id) => (id === 'hub-1' ? machine('hub-1') : null),
    getMirrorSessionMachine: () => null,
    ...overrides,
  });
}

test('a local REPLICA is not the owner hit — it is forwarded to the owner, whose body is returned', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-r')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r', turn_limit: '5' } },
    hubDeps({ forward, readLocal: () => Promise.resolve(replicaBody('ctm-r', 'hub-1')) }),
  );
  assert.equal(forward.requests.length, 1, 'exactly one forwarded GET — to the owner');
  const request = forward.requests[0];
  assert.equal(request.machine.instanceId, 'hub-1');
  assert.equal(request.pathname, '/api/ctm/session-memory/context');
  assert.equal(request.method, 'GET');
  // No-recursion invariant still holds on this leg.
  assert.equal(new URLSearchParams(request.search).get('scope'), 'local');
  assert.equal(new URLSearchParams(request.search).get('session_id'), 'ctm-r');
  assert.deepEqual(result, {
    ...contextBody('ctm-r'),
    location: { machine_id: 'hub-1', machine_name: 'box-hub-1', source: 'owner', stale: false },
  });
});

test('a directory that still claims this machine owns the session does not stop the forward', async () => {
  // The hole this closes: the ownership test sees the replicated `ctm_sessions` row and says
  // "self", so the forward has nothing to do. The replica marker, not the directory, decides.
  const forward = recorder(() => okBody(contextBody('ctm-r')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    hubDeps({
      forward,
      readLocal: () => Promise.resolve(replicaBody('ctm-r', 'hub-1')),
      isLocalOwner: () => true,
      getMirrorSessionMachine: () => { throw new Error('self-owned: the directory is not consulted'); },
    }),
  );
  assert.equal(forward.requests.length, 1);
  assert.equal(forward.requests[0].machine.instanceId, 'hub-1');
  assert.equal(result.location.source, 'owner');
  assert.equal(result.location.machine_id, 'hub-1');
});

test('the owner unreachable ⇒ the local replica is served, labelled stale, with the owner\'s status', async () => {
  const local = replicaBody('ctm-r', 'hub-1');
  const forward = recorder(() => ({ ok: false, code: 'machine_unreachable', error: 'timeout' }));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    hubDeps({ forward, readLocal: () => Promise.resolve(local) }),
  );
  assert.equal(forward.requests.length, 1, 'the owner was tried exactly once before the copy was served');
  assert.deepEqual(result.sessions, local.sessions, 'the caller gets this machine\'s copy');
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.location, {
    machine_id: 'ctm-self', machine_name: 'self-host', source: 'replica', stale: true, origin: 'hub-1',
  });
  assert.deepEqual(result.searched, [{ machine_id: 'hub-1', machine_name: 'box-hub-1', status: 'unreachable' }]);
});

test('no dialable owner at all ⇒ the replica is served, with the owner named skipped and nothing dialled', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-r')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    deps({
      forward,
      readLocal: () => Promise.resolve(replicaBody('ctm-r', 'hub-1')),
      // The origin machine has a registry row, but it is not dialable (mesh rule: enabled + reachable).
      machineRows: () => [machine('hub-1', { health: 'offline' })],
      findMachine: () => machine('hub-1', { health: 'offline' }),
    }),
  );
  assert.equal(forward.requests.length, 0, 'an undialable owner is never dialled');
  assert.equal(result.location.source, 'replica');
  assert.equal(result.location.stale, true);
  assert.equal(result.location.origin, 'hub-1');
  assert.deepEqual(result.searched, [{ machine_id: 'hub-1', machine_name: 'box-hub-1', status: 'skipped', reason: 'never_seen', detail: 'never_seen' }]);

  // An origin no machine knows at all: still named, still skipped, still the copy.
  const unknown = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    deps({
      forward,
      readLocal: () => Promise.resolve(replicaBody('ctm-r', 'hub-gone')),
      machineRows: () => [],
      findMachine: () => null,
    }),
  );
  assert.equal(unknown.location.origin, 'hub-gone');
  // The NAME is the label policy's — an id no row
  // answers to is "another machine"; the id itself stays in the machine-readable `machine_id` field
  // — and the skipped entry still carries the reason/detail pair.
  assert.deepEqual(unknown.searched, [{ machine_id: 'hub-gone', machine_name: 'another machine', status: 'skipped', reason: 'never_seen', detail: 'never_seen' }]);
  assert.equal(unknown.searched.every((entry) => !String(entry.machine_name).includes('ctm-')), true);
  assert.equal(unknown.searched.every((entry) => !String(entry.machine_name).includes('hub-gone')), true);
});

test('scope=local asks for this machine\'s copy on purpose — labelled a replica, never forwarded', async () => {
  const forward = recorder(() => okBody(contextBody('ctm-r')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r', scope: 'local' } },
    hubDeps({ forward, readLocal: () => Promise.resolve(replicaBody('ctm-r', 'hub-1')) }),
  );
  assert.equal(forward.requests.length, 0);
  assert.equal(result.sessions[0].replica_origin, 'hub-1');
  assert.deepEqual(result.location, {
    machine_id: 'ctm-self', machine_name: 'self-host', source: 'replica', stale: true, origin: 'hub-1',
  });
  assert.equal('searched' in result, false, 'no owner was sought, so none is named');
});

test('replica_origin \'\' is today\'s local hit, byte for byte (the pre-replication state)', async () => {
  const localBody = {
    ok: true,
    source: 'ctm-api',
    sessions: [{ ctm_session_id: 'ctm-r', title: 't', replica_origin: '' }],
    messages: [],
  };
  const forward = recorder(() => okBody(contextBody('ctm-r')));
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-r' } },
    hubDeps({ forward, readLocal: () => Promise.resolve(localBody) }),
  );
  assert.equal(forward.requests.length, 0);
  assert.deepEqual(result, {
    ...localBody,
    location: { machine_id: 'ctm-self', machine_name: 'self-host', source: 'local', stale: false },
  });
});

test('a replica row never beats a machine that holds the item itself — either arrival order', () => {
  const replicaRow = row('s-r', 'h1', { replica_origin: 'hub-1', snippet: 'replica copy' });
  const ownerRow = row('s-r', 'h1', { snippet: 'owner copy' });
  const local = { machine_id: 'ctm-self', machine_name: 'self-host', owner: true, rows: [replicaRow] };
  const member = { machine_id: 'hub-1', machine_name: 'Hub', owner: false, rows: [ownerRow] };

  const fused = fusePoolResults([local, member], { limit: 10 });
  assert.equal(fused.length, 1, 'the duplicate is one row');
  assert.equal(fused[0].snippet, 'owner copy', "the owner's copy wins");
  assert.equal(fused[0].machine_id, 'hub-1', 'and it keeps its own machine attribution');
  assert.equal('stale' in fused[0], false, 'an owner row is never labelled stale');
  assert.deepEqual(fusePoolResults([member, local], { limit: 10 }), fused, 'order-independent');

  // A replica row nobody else carried stays — carrying stale:true and its origin.
  const lone = fusePoolResults([local], { limit: 10 });
  assert.equal(lone.length, 1);
  assert.equal(lone[0].stale, true);
  assert.equal(lone[0].replica_origin, 'hub-1');
  assert.equal(lone[0].machine_id, 'ctm-self');
});

test('searchSessionsAnywhere keeps the owner\'s row for a key this machine holds as a replica', async () => {
  const forward = recorder(() => okBody({
    ok: true,
    results: [
      { session_id: 's-r', content_hash: 'h1', message_index: 0, snippet: 'owner copy' },
      { session_id: 's-only-replica', content_hash: 'h2', message_index: 0, snippet: 'other machine text' },
    ],
  }));
  const result = await searchSessionsAnywhere(
    { query: 'x', limit: 10 },
    deps({
      forward,
      searchLocal: () => Promise.resolve(localSearch([
        row('s-r', 'h1', { replica_origin: 'hub-1', snippet: 'replica copy' }),
        row('s-alone', 'h3', { replica_origin: 'hub-1', snippet: 'lone replica' }),
      ])),
      machineRows: () => [machine('hub-1')],
      findMachine: (id) => (id === 'hub-1' ? machine('hub-1') : null),
      ...recordedTimer(),
    }),
  );
  const bySession = new Map(result.results.map((r) => [r.session_id, r]));
  assert.equal(bySession.get('s-r').snippet, 'owner copy', "the owner's row won");
  assert.equal(bySession.get('s-r').machine_id, 'hub-1');
  assert.equal('stale' in bySession.get('s-r'), false);
  assert.equal(bySession.get('s-alone').stale, true, 'a lone replica row stays, labelled stale');
  assert.equal(bySession.get('s-alone').replica_origin, 'hub-1');
  assert.equal(bySession.get('s-only-replica').machine_id, 'hub-1', "the member's own row is untouched");
});

// ---------------------------------------------------------------------------------------------
// A session whose mirror
// names a retired machine id is found on the box now at the new id.
// ---------------------------------------------------------------------------------------------

const continuity = require('../lib/machine-identity-continuity');

/** Seed the durable `priorId -> successorId` proof into the module's synchronous mirror. */
async function seedAlias(priorId, successorId) {
  continuity._resetForTests();
  await continuity.refreshAliasMirror({
    db: { hubRoleStoreMutate: async (op) => (op === 'aliasList' ? { aliases: [{ priorId, successorId, provenAt: 1 }] } : {}) },
  });
}

test('a mirror that names a retired id is located on the successor box (locateSessionOwner)', async () => {
  await seedAlias('box-old', 'box-new');
  try {
    const located = locateSessionOwner('s-1', {
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-old', machineName: 'Box Old', health: 'reachable' }),
      findMachine: (id) => (id === 'box-new' ? machine('box-new') : null),
    });
    assert.equal(located.owner, 'machine');
    assert.equal(located.machine.instanceId, 'box-new', 'the locator asks for the machine under its current id');
  } finally {
    continuity._resetForTests();
  }
});

test('with no registry row the locator still names the machine\'s current id', async () => {
  await seedAlias('box-old', 'box-new');
  try {
    const located = locateSessionOwner('s-1', {
      getMirrorSessionMachine: () => ({ machineInstanceId: 'box-old', machineName: 'Box Old', health: 'reachable' }),
      findMachine: () => null,
    });
    assert.equal(located.owner, 'machine');
    assert.equal(located.machine.instanceId, 'box-new', 'the fallback names the canonical id, not the retired one');
  } finally {
    continuity._resetForTests();
  }
});

test('(no alias): a mirror id with no proof is used unchanged', () => {
  continuity._resetForTests();
  const owner = machine('box-a');
  const located = locateSessionOwner('s-2', {
    getMirrorSessionMachine: () => ({ machineInstanceId: 'box-a', machineName: 'Box A', health: 'reachable' }),
    findMachine: () => owner,
  });
  assert.equal(located.machine, owner);
  const orphan = locateSessionOwner('s-3', {
    getMirrorSessionMachine: () => ({ machineInstanceId: 'box-b', machineName: 'Box B', health: 'unknown' }),
    findMachine: () => null,
  });
  assert.equal(orphan.machine.instanceId, 'box-b');
});

// =============================================================================================
// Fan-out over LIVE hub links. A pool member
// that rotated its instance id has no registry row, but its CONTROL link is up — so `otherMembers`
// unions the registry rows with `liveMembers()`, a link-only member is dialled over the relay lane,
// and its entry is named `via:'hub_link'`.
//
// The two-CTM integration fixture (tests/helpers/remote-pair.js) cannot express this shape: there the
// HUB dials the BOX, so the reader (the hub) holds NO inbound `_connectedHubs()` entry — the rotated
// box's link is inbound to the BOX side, not to the hub doing the read. The units below drive the
// exact union + lane with faked deps instead.
// =============================================================================================

/** Records the requests each lane was handed, so the test can tell the relay leg from the HTTP one. */
function twoLaneRecorder({ http, relay }) {
  const requests = { http: [], relay: [] };
  const forward = (request) => { requests.http.push(request); return Promise.resolve(http(request.machine, request)); };
  const relayForward = (request) => { requests.relay.push(request); return Promise.resolve(relay(request.machine, request)); };
  forward.requests = requests.http;
  forward.relay = relayForward;
  return { forward, relayForward, requests };
}

test('liveMemberRows — a connected hub is trusted without pool membership; a roster-only non-member needs it', () => {
  const raw = [
    { instanceId: 'box-new', displayName: 'Box New' },                          // roster-only, IS a pool member
    { instanceId: 'hub-new', displayName: 'Hub New', connected: true },          // connected hub, NOT a pool member
    { instanceId: 'ctm-self', displayName: 'self' },                             // this machine
    { instanceId: 'box-known', displayName: 'known', connected: true },          // connected, but already a registry row
    { instanceId: 'box-foreign', displayName: 'foreign' },                       // roster-only, NOT a pool member
    { instanceId: 'hub-new', displayName: 'dup' },                               // duplicate link, first wins
    { instanceId: '', displayName: 'nameless' },
  ];
  const out = liveMemberRows(raw, {
    selfId: 'ctm-self',
    registryIds: new Set(['box-known', 'ctm-self']),
    isMember: (id) => id === 'box-new',
  });
  // A connected hub's OWN id is admitted by its peer-control link (no `isMember`); a roster-only id is
  // admitted only when the pool owns it. Self and registry-row dedupe are unchanged for both kinds.
  assert.deepEqual(out, [
    { instanceId: 'box-new', displayName: 'Box New', via: 'hub_link' },
    { instanceId: 'hub-new', displayName: 'Hub New', via: 'hub_link' },
  ]);
});

test('otherMembers unions registry rows with live members, never self, never a duplicate', () => {
  const rows = otherMembers(
    {
      localIdentity: () => ({ ...SELF }),
      machineRows: () => [machine('box-a'), machine('ctm-self')],
      liveMembers: () => [
        { instanceId: 'box-new', displayName: 'Box New', via: 'hub_link' },
        { instanceId: 'ctm-self', displayName: 'self', via: 'hub_link' },          // self is never a target
        { instanceId: 'box-a', displayName: 'A again', via: 'hub_link' },          // already a registry row
      ],
    },
    '',
  );
  assert.deepEqual(rows.map((r) => r.instanceId), ['box-a', 'box-new']);
  assert.equal(rows.find((r) => r.instanceId === 'box-new').via, 'hub_link');
  assert.equal(rows.find((r) => r.instanceId === 'box-new').health, 'reachable', 'a live link is dialable by construction');
});

test('(unit): a local miss reaches a link-only member over the relay and names it via:\'hub_link\'', async () => {
  const { forward, relayForward, requests } = twoLaneRecorder({
    http: () => okBody(missBody()),
    relay: (m) => okBody(contextBody('ctm-on-new')), // the rotated box answers
  });
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-on-new' } },
    deps({
      forward,
      relayForward,
      machineRows: () => [], // the coordinator's registry has NO row for the new id
      liveMembers: () => [{ instanceId: 'box-new', displayName: 'Box New', via: 'hub_link' }],
    }),
  );
  assert.equal(requests.relay.length, 1, 'the link-only member was dialled over the relay');
  assert.equal(requests.relay[0].machine.instanceId, 'box-new');
  assert.equal(requests.http.length, 0, 'no HTTP leg was used for a link-only member');
  assert.equal(result.sessions[0].ctm_session_id, 'ctm-on-new');
  assert.equal(result.location.machine_id, 'box-new');
  assert.equal(result.location.source, 'owner');
});

test('(unit): a link-only member that misses is named via:\'hub_link\'; the stale row is skipped identity_changed', async () => {
  const T = Date.UTC(2026, 0, 5, 12, 0, 0);
  const staleRow = {
    instanceId: 'box-old', displayName: 'Box Old', url: 'http://box-old:3456', enabled: true, health: 'unreachable',
    healthDetail: 'identity_changed', lastSeenAt: T, peer: { observedInstanceId: 'box-new', observedAt: T },
  };
  const { forward, relayForward } = twoLaneRecorder({
    http: () => okBody(missBody()),
    relay: () => okBody(missBody()),
  });
  const result = await readSessionContextAnywhere(
    { args: { session_id: 'ctm-nowhere' } },
    deps({
      forward,
      relayForward,
      machineRows: () => [staleRow],
      liveMembers: () => [{ instanceId: 'box-new', displayName: 'Box New', via: 'hub_link' }],
    }),
  );
  assert.equal(result.found, false);
  const entry = (id) => result.searched.find((e) => e.machine_id === id);
  assert.deepEqual(entry('box-new'), { machine_id: 'box-new', machine_name: 'Box New', status: 'miss', via: 'hub_link' });
  assert.equal(entry('box-old').status, 'skipped');
  assert.equal(entry('box-old').reason, 'identity_changed');
  assert.equal(entry('box-old').observed_instance_id, 'box-new');
});

test('without a liveMembers dep every existing fan-out is unchanged (fleet-session-lists passes none)', async () => {
  // `fleet-session-lists.js` calls `otherMembers({ localIdentity, machineRows }, '')` — no liveMembers.
  const rows = otherMembers({ localIdentity: () => ({ ...SELF }), machineRows: () => [machine('box-a')] }, '');
  assert.deepEqual(rows.map((r) => r.instanceId), ['box-a']);
  assert.equal('via' in rows[0], false);
});

test('search: a link-only member is dialled over the relay and carried with via:\'hub_link\'', async () => {
  const forward = recorder(() => okBody({ ok: true, results: [] }));
  const relayRequests = [];
  const relayForward = (request) => {
    relayRequests.push(request);
    return Promise.resolve(okBody({ ok: true, results: [row('on-new', 'hn')] }));
  };
  const result = await searchSessionsAnywhere(
    { query: 'x', limit: 5 },
    deps({
      forward,
      relayForward,
      searchLocal: () => Promise.resolve(localSearch([])),
      machineRows: () => [],
      liveMembers: () => [{ instanceId: 'box-new', displayName: 'Box New', via: 'hub_link' }],
      ...recordedTimer(),
    }),
  );
  assert.equal(relayRequests.length, 1);
  assert.equal(relayRequests[0].machine.instanceId, 'box-new');
  assert.equal(forward.requests.length, 0, 'a link-only member never uses the HTTP leg');
  const rowNew = result.machines.find((m) => m.machine_id === 'box-new');
  assert.equal(rowNew.status, 'ok');
  assert.equal(rowNew.via, 'hub_link');
  assert.equal(result.results.find((r) => r.session_id === 'on-new').machine_id, 'box-new');
});

// =================================================================================================
// `session.context` / `session.search` are registered
// MACHINE-SCOPED in lib/hub-bridge-ops.js `registerSessionOps`, so the fan-out's caller-less
// frame (this module's `forward` -> lib/remote-machine-proxy.js) is admitted; `session.read` keeps
// its caller-session proof. Moved here from tests/hub-bridge-ops.test.js so that file stays at the
// 1500-line cap — the same assertion, against the real lib/hub-bridge-ops.js registration.
// =================================================================================================

const hbHubBridge = require('../lib/hub-bridge');
const { registerSessionOps: hbRegisterSessionOps } = require('../lib/hub-bridge-ops');

const HB_LOCAL_ID = '11111111-2222-3333-4444-555555555555';
const HB_BOX_A = 'box-instance-a';
const HB_HUB_MACHINE = { instanceId: 'hub-instance-1', displayName: 'Box Alpha' };
const HB_THREE_MESSAGES = [
  { role: 'user', at: '2026-04-30T11:00:00.000Z', text: 'Fix the parser regression.' },
  { role: 'assistant', at: '2026-04-30T11:01:00.000Z', text: 'The Parser bug came from stale rows.' },
  { role: 'user', at: '2026-04-30T11:02:00.000Z', text: 'Add a regression test.' },
];

/** The shape packages/agent/memory/ctm-session-context.js `getCtmSessionContext({format:'messages'})` returns. */
function hbContextFor(id, messages) {
  return {
    ok: true,
    source: 'ctm-db',
    session_id: id,
    sessions: [{
      session_id: id,
      ctm_session_id: id,
      title: 'Parser bug repair',
      provider: 'codex',
      cwd: '/repo',
    }],
    messages: messages.map((message, index) => ({
      role: message.role,
      timestamp: message.at,
      content: message.text,
      message_index: index,
      content_hash: `hash-${index}`,
      metadata: { model: 'gpt' },
    })),
    count: messages.length,
  };
}

/** The deps every session op takes: the injected reader, NO registry and NO transport. */
function hbSessionDeps(overrides = {}) {
  return {
    readSessionContext: async (args) => hbContextFor(args.session_id, HB_THREE_MESSAGES),
    searchSessions: async ({ query }) => ({
      ok: true,
      source: 'ctm-db',
      results: [{
        session_id: 'hub-local', content_hash: 'hub-hash', message_index: 0, snippet: `hub knows ${query}`,
      }],
    }),
    getMirrorSessionMachine: () => null,
    machineRows: () => [],
    localIdentity: () => HB_HUB_MACHINE,
    ...overrides,
  };
}

test('session.context/search are MACHINE-SCOPED — a caller-less frame from a known box machine is admitted; an un-scoped op is still refused', async () => {
  // The fan-out (lib/session-context-locator.js `forward` -> lib/remote-machine-proxy.js) sends a
  // `session.context` frame with NO callerSessionId: it is a machine-level read the HTTP lane already
  // performs with no caller session. Lead decision: register the two READ ops machine-scoped
  // so that frame is admitted; the caller machine is taken from the link, never the body.
  hbHubBridge._resetForTests();
  hbHubBridge.configure({ getMirrorSessionMachine: () => null, now: () => 1 });
  hbRegisterSessionOps(hbHubBridge, hbSessionDeps());

  const sent = [];
  const call = (frame) => hbHubBridge.handleRequest({ machineInstanceId: HB_BOX_A }, frame, (body) => sent.push(body));

  // (1) session.context, caller-less, from a known box machine: admitted, and the hub's own session is
  // answered locally (the caller machine rides the frame as callCtx.machineInstanceId).
  await call({ type: 'hub-bridge-request', v: 1, rid: 'mc1', op: 'session.context', args: { ref: HB_LOCAL_ID } });
  assert.equal(sent[0].ok, true, JSON.stringify(sent[0]));
  assert.equal(sent[0].result.location.source, 'local');

  // (2) session.search is machine-scoped too.
  await call({ type: 'hub-bridge-request', v: 1, rid: 'mc2', op: 'session.search', args: { query: 'parser', limit: 5 } });
  assert.equal(sent[1].ok, true, JSON.stringify(sent[1]));

  // (3) session.read is deliberately NOT machine-scoped: the SAME caller-less frame is still refused —
  // the change widens nothing beyond the two read ops the fan-out needs.
  await call({ type: 'hub-bridge-request', v: 1, rid: 'mc3', op: 'session.read', args: { ref: HB_LOCAL_ID } });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'caller_session_not_on_machine');

  // (4) a machine-scoped op on a link that names NO machine is refused: machine-scoped means "identity
  // comes from the link", and a machine-less link identifies nobody.
  const sentNoMachine = [];
  await hbHubBridge.handleRequest(
    { machineInstanceId: '' },
    { type: 'hub-bridge-request', v: 1, rid: 'mc4', op: 'session.context', args: { ref: HB_LOCAL_ID } },
    (body) => sentNoMachine.push(body),
  );
  assert.equal(sentNoMachine[0].ok, false);
  assert.equal(sentNoMachine[0].error.code, 'bad_request');

  hbHubBridge._resetForTests();
});
