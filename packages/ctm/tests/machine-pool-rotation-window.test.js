'use strict';

// @test-inputs: ../lib/machine-pool.js ../lib/pool-easy-flag.js ../lib/auth-context.js ../lib/api/machine-pool.js ../lib/machine-registry.js ../lib/machine-registry-rotation.js ../lib/pool-status.js ../lib/auth-rules.js ../bin/ctm-pool.js ../lib/auth-rules/ ../lib/machine-registry/ ../lib/api/machine-pool/
//
// The rotation window that WAITS FOR MEMBERS.
//
// Dropped the previous secret after a flat ten minutes, so a laptop that was asleep when the
// operator removed a machine woke up holding a secret nobody accepted and had to be re-paired by hand.
// Makes the window ACKNOWLEDGEMENT-driven — every member present at the rotation is a waiter
// until it proves it holds the new secret — capped at ROTATION_MAX_WINDOW_MS (seven days), and gives
// the returning member its own way back in (GET /api/pool/rotation).
//
//   Remove C while B is asleep for six hours; B comes back and catches up on its own.
//   Every waiter acks -> the previous secret is refused IMMEDIATELY (the window closes early).
//   Seven days -> the wait is over: rotation_window_expired, and the members are named.
//          flag OFF -> today's ten minutes, with no ack bookkeeping at all.
//
// Everything runs on an injected clock and an injected store: no wall-clock read, no real data dir, no
// real socket, and no credential-shaped literal (every fake secret is built at runtime).

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createMachinePool, getMachinePool, TOKEN_PREFIX, ROTATION_GRACE_MS, ROTATION_MAX_WINDOW_MS,
} = require('../lib/machine-pool');
const { resolveAuthContext } = require('../lib/auth-context');
const { getHttpAuthRule, listHttpAuthRules } = require('../lib/auth-rules');
const { buildPoolStatus } = require('../lib/pool-status');
const machinePoolApi = require('../lib/api/machine-pool');
const registry = require('../lib/machine-registry');
// The REAL member-side rotation catch-up (lib/machine-registry-rotation.js) — the exact function
// a member's ambient registry sweep runs when it notices the rotator's generation moved past its own.
const createRotationAccess = require('../lib/machine-registry-rotation');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const T0 = 1_700_000_000_000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
/** poolEasyEnabled() injected ON, without touching process.env (the flag is per-test). */
const OPEN = () => true;
/** …and OFF: today's ten-minute grace, the flag-off contract. */
const OFF = () => false;

/** A pool secret built AT RUNTIME — never a credential-shaped literal in this file. */
function fakeToken(fill, poolId = 'abcdefghijkl') {
  return `${TOKEN_PREFIX}${poolId}.${Buffer.alloc(32, fill).toString('base64url')}`;
}

/** The in-memory store lib/machine-pool.js is handed (no real data dir, mode 0600 is the default's job). */
function memoryStore() {
  const files = new Map();
  return {
    files,
    readFile: async (p) => {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(p);
    },
    writeFileAtomic: async (p, data) => { files.set(p, String(data)); },
  };
}

/** One machine's pool: its own store, its own clock, the flag injected per test. */
function machine(id, clock, easy) {
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => clock.t, poolEasyEnabled: easy });
  return { id, store, pool, url: `http://${id}.test:3556` };
}

/**
 * The two-machine world the case needs: A mints the pool and holds B and C as members; B and C adopt it.
 * `pool.json` is the store's single file — read it to assert what was PERSISTED, not just in memory.
 */
async function world({ easy = OPEN, clock = { t: T0 } } = {}) {
  const a = machine('box-a', clock, easy);
  const b = machine('box-b', clock, easy);
  const c = machine('box-c', clock, easy);
  await a.pool.ensurePool();
  await a.pool.setMembers([b.id, c.id]);
  await b.pool.adopt({ token: a.pool.token(), members: [a.id, c.id] });
  await c.pool.adopt({ token: a.pool.token(), members: [a.id, b.id] });
  const poolFile = () => [...a.store.files.keys()][0];
  const persisted = () => JSON.parse(a.store.files.get(poolFile()));
  return { a, b, c, clock, poolFile, persisted };
}

/** The real `POST /api/machines/<id>/remove` sequence (lib/api/machines.js:419-436) on the pool core. */
async function removeMember(host, targetId) {
  const oldBearer = host.pool.token();
  await host.pool.removeMember(targetId);
  await host.pool.bumpRoster(host.id);
  const newToken = await host.pool.rotate();
  return { oldBearer, newToken };
}

/** A response recorder matching lib/api/machine-pool.js `_send`'s default path. */
function recorder() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(text) { this.body = JSON.parse(text); },
  };
}

/** A peer request as lib/auth-context.js sees it: loopback socket, peer id header, bearer. */
function peerRequest(token, peerId, url = '/api/pool/rotation') {
  return {
    method: 'GET',
    url,
    headers: {
      host: '127.0.0.1:3456',
      authorization: `Bearer ${token}`,
      'x-ctm-sync-peer': peerId,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

/** `GET /api/pool/rotation` through its real handler, with the principal the auth wall would resolve. */
async function callRotationGet(pool, token, { peer = true } = {}) {
  machinePoolApi.configure({ pool });
  const res = recorder();
  const scopes = peer ? new Set(['sync', 'peer-control']) : new Set(['read', 'admin']);
  const req = { method: 'GET', url: '/api/pool/rotation', headers: { authorization: `Bearer ${token}` }, ctmAuth: { scopes } };
  await machinePoolApi.handleRotationGet(req, res);
  return res;
}

// ------------------------------------------------------------------------------------------------
// The sleeping member comes back
// ------------------------------------------------------------------------------------------------

test('a rotation waits for the member that was asleep, and the window is seven days', async () => {
  const { a, b, c, clock } = await world();
  const before_ = a.pool.token();

  const removal = await removeMember(a, c.id);
  assert.equal(removal.oldBearer, before_, 'the rotation is authenticated with the OLD secret');
  assert.notEqual(a.pool.token(), before_, 'remove rotated the secret');

  // The wait is on the members PRESENT at the rotation — B — and on nobody else. C was removed before
  // the rotation, so C is not waited for: what keeps C out is the window ending, not C acking.
  assert.deepEqual(a.pool.rotationState().waiting, [b.id], 'B is the waiter');
  assert.equal(a.pool.rotationState().of, 1);
  assert.equal(a.pool.rotationState().converged, 0);
  assert.equal(a.pool.previousValidUntil(), clock.t + ROTATION_MAX_WINDOW_MS, 'the cap is seven days');
  const onDisk = JSON.parse(a.store.files.get([...a.store.files.keys()][0]));
  assert.equal(onDisk.previous.token, before_, 'the revoked secret is the recorded previous one');
  assert.equal(onDisk.previousValidUntil, clock.t + ROTATION_MAX_WINDOW_MS);
  assert.equal(onDisk.secretGeneration, 1);
  assert.deepEqual(onDisk.ackedGeneration, { [b.id]: 0 }, 'the waiter list is PERSISTED, not just in memory');

  // …six hours later — far past the ten minutes — B's old secret still authenticates, which is the
  // whole point: B was never locked out for being asleep.
  clock.t += SIX_HOURS_MS;
  assert.ok(SIX_HOURS_MS > ROTATION_GRACE_MS, 'the simulated sleep is longer than the old grace');
  assert.equal(a.pool.verify(before_), true, "A still honours B's (previous) secret after six hours");
  assert.equal(a.pool.isCurrent(before_), false, 'but never for a pool mutation');

  // B comes back and asks for the current secret — it can only do that BECAUSE it holds the previous
  // one. The window is the proof.
  const answer = await callRotationGet(a.pool, before_);
  assert.equal(answer.status, 200, `GET /api/pool/rotation: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body.token, a.pool.token(), 'the CURRENT secret comes back');
  assert.equal(answer.body.generation, 1);

  // B adopts it through the pool module — the one writer of the pool file — and is healthy again.
  await b.pool.pullRotation({ token: answer.body.token, generation: answer.body.generation });
  assert.equal(b.pool.token(), a.pool.token(), 'B is back on the current secret');
  assert.equal(b.pool.secretGeneration(), a.pool.secretGeneration());
  assert.equal(b.pool.previousValidUntil(), 0, 'the puller holds no previous secret of its own');
  assert.equal(a.pool.verify(b.pool.token()), true, 'A accepts B');
  assert.equal(b.pool.verify(a.pool.token()), true, 'B accepts A');
});

test('sweep: the returning member catches up on its OWN registry sweep, with no re-pair', async () => {
  const { a, b, c, clock } = await world();
  const staleSecret = b.pool.token();
  await removeMember(a, c.id);

  // A is exactly what a member sees on the wire: the manifest probe, the roster read, and the rotation
  // route — and the rotation route answers ONLY a caller that presents A's previous secret (the handler's
  // own rule), so the fake cannot hand out anything the real box would not.
  const seen = [];
  const fetchImpl = async (url, options = {}) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, `${a.id}.test`, 'the member dials the machine row it holds');
    seen.push(pathname);
    const bearer = String((options.headers && options.headers.authorization) || '').replace(/^Bearer\s+/i, '');
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (pathname === '/api/sync/manifest') return json({ manifest: { instanceId: a.id } });
    if (pathname === '/api/pool/roster') {
      // The ROTATOR keeps accepting the previous secret — so the returning member does NOT see a
      // 401 here. It sees an ordinary answer carrying a generation it has never seen.
      assert.equal(a.pool.verify(bearer), true, 'A authenticates the returning member');
      return json({ ok: true, poolId: a.pool.poolId(), version: b.pool.rosterVersion(), members: [], generation: a.pool.secretGeneration() });
    }
    if (pathname === '/api/pool/rotation') {
      if (a.pool.isCurrent(bearer)) return json({ ok: false, error: 'nothing_to_do' }, 409);
      if (!a.pool.isPrevious(bearer)) return json({ ok: false, error: 'rotation_window_expired' }, 403);
      return json({ ok: true, token: a.pool.token(), generation: a.pool.secretGeneration() });
    }
    if (pathname === '/api/host/stats') return json({ latest: { at: clock.t, cpu: 0.5 } });
    return json({}, 404);
  };
  const db = {
    listMachineRows: () => [{ instanceId: a.id, displayName: 'A', url: a.url, urls: [a.url], enabled: 1, health: 'unknown', lastSeenAt: T0 }],
    upsertMachineRow: async () => 1,
    recordMachineProbe: async () => 1,
    replaceRosterMachines: async () => ({ removed: 0, inserted: 0 }),
  };

  clock.t += SIX_HOURS_MS; // B was off for six hours — the whole window would have expired under the old ten-minute grace
  await registry.probeMachinesOnce({ fetchImpl, timeoutMs: 500 }, {
    db,
    now: () => clock.t,
    machinePool: b.pool,
    peerHeadersFor: () => ({ authorization: `Bearer ${b.pool.token()}`, 'x-ctm-sync-peer': b.id }),
  });

  assert.ok(seen.includes('/api/pool/rotation'), `the sweep asked for the rotation: ${seen.join(', ')}`);
  assert.equal(b.pool.token(), a.pool.token(), 'B adopted the current secret without a re-pair');
  assert.equal(b.pool.verify(a.pool.token()), true, 'B is healthy again');
  assert.equal(b.pool.verify(staleSecret), false, 'and it dropped the revoked one it woke up holding');
  assert.equal(a.pool.rotationState().waiting.length, 1, 'A still holds the window open: B never acked');
});

// ------------------------------------------------------------------------------------------------
// The PRODUCTION sweep (the one that always passes a selector) runs the rotation catch-up
// ------------------------------------------------------------------------------------------------

/**
 * The wire fake the sweep uses, lifted so the catch-up tests can reuse it: A answers a manifest, a
 * roster carrying A's rotation generation, and `/api/pool/rotation` under the handler's own rule
 * (current -> 409 nothing_to_do, previous -> the new token, anything else -> 403 expired).
 */
function rotationWire({ a, b, clock, seen = [] }) {
  return async (url, options = {}) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, `${a.id}.test`, 'the member dials the machine row it holds');
    seen.push(pathname);
    const bearer = String((options.headers && options.headers.authorization) || '').replace(/^Bearer\s+/i, '');
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (pathname === '/api/sync/manifest') return json({ manifest: { instanceId: a.id } });
    if (pathname === '/api/pool/roster') {
      assert.equal(a.pool.verify(bearer), true, 'A authenticates the member on the roster read');
      return json({ ok: true, poolId: a.pool.poolId(), version: b.pool.rosterVersion(), members: [], generation: a.pool.secretGeneration() });
    }
    if (pathname === '/api/pool/rotation') {
      if (a.pool.isCurrent(bearer)) return json({ ok: false, error: 'nothing_to_do' }, 409);
      if (!a.pool.isPrevious(bearer)) return json({ ok: false, error: 'rotation_window_expired' }, 403);
      return json({ ok: true, token: a.pool.token(), generation: a.pool.secretGeneration() });
    }
    if (pathname === '/api/host/stats') return json({ latest: { at: clock.t, cpu: 0.5 } });
    return json({}, 404);
  };
}

/** The registry deps the production sweep passes: a SELECTOR (never the diagnostic `null`). */
function sweepDeps(a, b, clock) {
  return {
    db: {
      listMachineRows: () => [{ instanceId: a.id, displayName: 'A', url: a.url, urls: [a.url], enabled: 1, health: 'unknown', lastSeenAt: T0 }],
      upsertMachineRow: async () => 1,
      recordMachineProbe: async () => 1,
      replaceRosterMachines: async () => ({ removed: 0, inserted: 0 }),
    },
    now: () => clock.t,
    machinePool: b.pool,
    peerHeadersFor: () => ({ authorization: `Bearer ${b.pool.token()}`, 'x-ctm-sync-peer': b.id }),
    ambientTargetIds: [a.id],
    isAdmittedTarget: () => true,
  };
}

test('a member whose generation is behind catches up on the PRODUCTION sweep (a selector is passed)', async () => {
  const { a, b, c, clock } = await world();
  const staleSecret = b.pool.token();
  await removeMember(a, c.id);
  assert.deepEqual(a.pool.rotationState().waiting, [b.id], 'A waits for B');
  assert.equal(b.pool.secretGeneration(), 0, 'B slept through the rotation');

  const seen = [];
  clock.t += SIX_HOURS_MS;
  // Exactly what lib/hosted-sync-worker.js:809-825 passes — `ambientTargetIds` is NEVER omitted in
  // production, which is why the catch-up had to move out of the explicit-demand roster branch.
  await registry.probeMachinesOnce({ fetchImpl: rotationWire({ a, b, clock, seen }), timeoutMs: 500 }, sweepDeps(a, b, clock));

  assert.equal(seen.filter((p) => p === '/api/pool/rotation').length, 1, `the production sweep asked for the rotation ONCE: ${seen.join(', ')}`);
  assert.equal(b.pool.secretGeneration(), a.pool.secretGeneration(), 'B caught up to the current generation');
  assert.equal(b.pool.token(), a.pool.token(), 'B holds the current secret with no re-pair');
  assert.equal(b.pool.verify(staleSecret), false, 'and dropped the revoked one it woke up holding');

  // The other half: the catch-up is what lets the hub's window CLOSE EARLY. B's next call to A
  // carries the current secret, the resolver acks it (lib/auth-context.js), and the window is over.
  assert.equal(a.pool.noteAck(b.id), true, 'the returning member acks');
  assert.deepEqual(a.pool.rotationState().waiting, [], 'the hub waits for nobody');
  assert.equal(a.pool.previousValidUntil(), 0, 'the window closed early rather than running out');
  assert.equal(a.pool.verify(staleSecret), false, 'the revoked secret is refused at once');
});

test('a member already current is READ but never asks for a rotation (the leg stays cheap)', async () => {
  const { a, b, c, clock } = await world();
  await removeMember(a, c.id);
  await b.pool.pullRotation({ token: a.pool.token(), generation: a.pool.secretGeneration() });
  assert.equal(b.pool.secretGeneration(), a.pool.secretGeneration(), 'B is already converged');

  const seen = [];
  await registry.probeMachinesOnce({ fetchImpl: rotationWire({ a, b, clock, seen }), timeoutMs: 500 }, sweepDeps(a, b, clock));

  // Before the fix this sweep read NEITHER url: the whole roster leg was gated on `scopedIds === null`.
  assert.ok(seen.includes('/api/pool/roster'), `the production sweep still reads the roster: ${seen.join(', ')}`);
  assert.equal(seen.filter((p) => p === '/api/pool/rotation').length, 0, 'a converged member costs no rotation dial');
});

// ------------------------------------------------------------------------------------------------
// Every waiter acked -> the window closes early
// ------------------------------------------------------------------------------------------------

test('the last ack closes the window immediately — the previous secret stops working', async () => {
  const { a, b, c, clock } = await world();
  const before_ = a.pool.token();
  await removeMember(a, c.id);
  assert.deepEqual(a.pool.rotationState().waiting, [b.id]);

  // B proves it holds the CURRENT secret (its next call does this in production; here we state it).
  assert.equal(a.pool.noteAck(b.id), true, 'the ack is a state change');
  assert.equal(a.pool.noteAck(b.id), false, 'a repeat ack in a closed window is not');
  assert.equal(a.pool.verify(before_), false, 'the revoked secret is refused at once, not in ten minutes');
  assert.equal(a.pool.previousValidUntil(), 0, 'no window left open');
  assert.deepEqual(a.pool.rotationState().waiting, []);
  assert.equal(a.pool.rotationState().converged, 1);
  assert.equal(a.pool.rotationState().of, 1);
  const onDisk = JSON.parse(a.store.files.get([...a.store.files.keys()][0]));
  assert.equal(onDisk.previous, null, 'the early close is PERSISTED');
  assert.equal(onDisk.previousValidUntil, 0);

  // A machine that joined AFTER the rotation is not a waiter and cannot hold the window open.
  clock.t += 1000;
  await a.pool.addMember('box-late');
  assert.deepEqual(a.pool.rotationState().waiting, [], 'a late joiner is not waited for');
  assert.equal(a.pool.rotationState().of, 1, 'and it is not counted as one of the waiters');
});

test('auth path: the inbound resolver acks the CURRENT secret and only the current one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rot-auth-'));
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    const current = fakeToken('c');
    const previous = fakeToken('p');
    // This one test drives the REAL singleton (lib/auth-context.js resolves the pool itself, with no
    // seam to inject one), so its window is anchored to the real clock rather than the fake one above.
    const until = Date.now() + ROTATION_MAX_WINDOW_MS;
    const file = path.join(dir, 'machine-pool.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      token: current,
      previous: { token: previous, until },
      previousValidUntil: until,
      secretGeneration: 1,
      ackedGeneration: { 'box-b': 0 },
      roster: { revision: 3, updatedAt: T0, by: 'box-a' },
      members: ['box-b'],
    }, null, 2), { mode: 0o600 });
    const pool = getMachinePool();
    await pool.load();
    assert.equal(pool.token(), current, 'the singleton loaded the file');
    assert.deepEqual(pool.rotationState().waiting, ['box-b']);

    const auth = (req) => resolveAuthContext(req, new URL('http://127.0.0.1:3456/api/pool/roster'), {
      config: {},
      env: {},
      getAuthToken: (r, url) => /^bearer\s+(\S+)/i.exec(String(r.headers.authorization || ''))?.[1]
        || url.searchParams.get('token') || null,
      isLocalhost: isLoopbackRequest,
    });

    // The grace secret authenticates — and must NOT count as an acknowledgement: a machine removed from
    // the pool still holds it, and its calls are exactly what the window is closing out.
    const grace = auth(peerRequest(previous, 'box-b'));
    assert.equal(grace.authenticated, true, 'the previous secret still authenticates inside the window');
    assert.deepEqual(pool.rotationState().waiting, ['box-b'], 'the grace caller did not ack');

    // The current secret does: box-b has proved it holds the new one, so the window closes.
    const now = auth(peerRequest(current, 'box-b'));
    assert.equal(now.authenticated, true);
    assert.deepEqual(pool.rotationState().waiting, [], 'the current secret acks');
    assert.equal(pool.rotationState().converged, 1);
    assert.equal(pool.verify(previous), false, 'the window closed on the ack (through the real resolver)');
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------
// The wait runs out at seven days
// ------------------------------------------------------------------------------------------------

test('after the seven-day cap the rotation is reported expired, and the members are named', async () => {
  const { a, b, c, clock } = await world();
  const before_ = a.pool.token();
  await removeMember(a, c.id);

  clock.t += ROTATION_MAX_WINDOW_MS - 1;
  assert.equal(a.pool.verify(before_), true, 'one ms inside the cap the window is still open');
  assert.equal(a.pool.rotationState().expired, false);

  clock.t += 1;
  assert.equal(a.pool.verify(before_), false, 'at the cap the revoked secret is refused');
  assert.equal(a.pool.rotationState().expired, true);
  assert.equal(a.pool.rotationState().waiting.length, 1, 'the member is still named — this is the actionable part');

  const refused = await callRotationGet(a.pool, before_);
  assert.equal(refused.status, 403, `an expired window is not a rotation to hand out: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error, 'rotation_window_expired');

  const status = buildPoolStatus({
    pool: () => a.pool,
    env: {},
    trust: { default: 'ask', machines: {} },
    machines: [],
    dbMachineIds: [],
    selfInstanceId: () => a.id,
    selfName: () => 'A',
  });
  assert.deepEqual(status.secret, {
    generation: 1,
    previousValidUntil: new Date(T0 + ROTATION_MAX_WINDOW_MS).toISOString(),
    converged: 0,
    of: 1,
    waiting: [b.id],
  });
  assert.deepEqual(status.problems, ['rotation_window_expired'], 'the status says so, in the pinned vocabulary');
  assert.equal(JSON.stringify(status).includes(TOKEN_PREFIX), false, 'the secret never reaches the status body');
});

test('a rotation that is still inside its window reports rotation_waiting, not an expiry', async () => {
  const { a, c } = await world();
  await removeMember(a, c.id);
  const status = buildPoolStatus({
    pool: () => a.pool, env: {}, trust: { default: 'ask', machines: {} }, machines: [], dbMachineIds: [],
    selfInstanceId: () => a.id, selfName: () => 'A',
  });
  assert.deepEqual(status.problems, ['rotation_waiting']);
  assert.equal(status.secret.generation, 1);
  assert.equal(status.secret.converged, 0);
});

// ------------------------------------------------------------------------------------------------
// Flag off is today's behaviour, exactly
// ------------------------------------------------------------------------------------------------

test('flag OFF: the ten-minute grace is exactly today\'s, with no acknowledgement bookkeeping', async () => {
  const { a, b, c, clock } = await world({ easy: OFF });
  const before_ = a.pool.token();
  await removeMember(a, c.id);

  assert.equal(a.pool.previousValidUntil(), clock.t + ROTATION_GRACE_MS, 'the flag-off window, unchanged');
  const onDisk = JSON.parse(a.store.files.get([...a.store.files.keys()][0]));
  assert.equal(onDisk.previous.until, clock.t + ROTATION_GRACE_MS);
  assert.equal(onDisk.previousValidUntil, clock.t + ROTATION_GRACE_MS, 'no second, longer window');
  assert.deepEqual(onDisk.ackedGeneration, {}, 'no waiters are tracked at all');
  assert.deepEqual(a.pool.rotationState().waiting, []);

  clock.t += ROTATION_GRACE_MS - 1;
  assert.equal(a.pool.verify(before_), true, 'valid one ms before the grace ends');
  clock.t += 1;
  assert.equal(a.pool.verify(before_), false, 'and refused AT the deadline (verify tests now() < until)');
  assert.equal(a.pool.noteAck(b.id), false, 'flag off: an ack records nothing');
  assert.equal(a.pool.verify(a.pool.token()), true, 'the current secret is unaffected');
});

test('flag OFF: GET /api/pool/rotation still answers inside the flag-off window, and expires with it', async () => {
  const { a, c, clock } = await world({ easy: OFF });
  const before_ = a.pool.token();
  await removeMember(a, c.id);

  const inside = await callRotationGet(a.pool, before_);
  assert.equal(inside.status, 200, 'keeps the previous secret accepted, so the read answers');
  assert.equal(inside.body.token, a.pool.token());

  clock.t += ROTATION_GRACE_MS;
  const outside = await callRotationGet(a.pool, before_);
  assert.equal(outside.status, 403);
  assert.equal(outside.body.error, 'rotation_window_expired');
});

// ------------------------------------------------------------------------------------------------
// The route, its auth row and its refusals
// ------------------------------------------------------------------------------------------------

test('GET /api/pool/rotation: peer-only, not a mutation, and it names what it will not do', async () => {
  const { a, c } = await world();
  const before_ = a.pool.token();
  await removeMember(a, c.id);

  const nonPeer = await callRotationGet(a.pool, before_, { peer: false });
  assert.equal(nonPeer.status, 403, 'a non-peer principal is refused by the handler');
  assert.equal(nonPeer.body.error, 'peer_only');

  const current = await callRotationGet(a.pool, a.pool.token());
  assert.equal(current.status, 409, 'a caller already on the current secret has nothing to do');
  assert.equal(current.body.error, 'nothing_to_do');

  const stranger = await callRotationGet(a.pool, fakeToken('z', 'zzzzzzzzzzzz'));
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.error, 'rotation_window_expired');

  // The auth row: the peer bearer is admitted (peerControl) and the row is NOT a mutation, so no
  // step-up review is involved — tests/peer-control-auth.01.test.js pins the same fact the other way.
  const rotation = getHttpAuthRule('GET', '/api/pool/rotation');
  assert.ok(rotation, 'the row is registered');
  assert.equal(rotation.peerControl, true);
  assert.equal(rotation.mutation, false);
  assert.equal(rotation.stepUp, 'never');

  // rotate-start is the owner's verb: admin + step-up 'remote' + NOT peerControl (a member never
  // rotates the pool, it only receives a rotation).
  const start = getHttpAuthRule('POST', '/api/pool/rotate-start');
  assert.ok(start, 'the row is registered');
  assert.equal(start.scope, 'admin');
  assert.equal(start.mutation, true);
  assert.equal(start.stepUp, 'remote');
  assert.equal(!!start.peerControl, false, 'a member cannot start a rotation');
  assert.equal(listHttpAuthRules().filter((rule) => rule.peerControl && rule.path === '/api/pool/rotation').length, 1);
});

test('POST /api/pool/rotate-start refuses a peer principal, and rotates this machine when nobody is left', async () => {
  // A pool with NO other member: the degenerate case the wait must not turn into a seven-day stall.
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0, poolEasyEnabled: OPEN });
  await pool.ensurePool();
  machinePoolApi.configure({ pool, db: { listMachineRows: () => [] } });

  const peer = recorder();
  await machinePoolApi.handleRotateStart(
    { method: 'POST', url: '/api/pool/rotate-start', headers: {}, ctmAuth: { scopes: new Set(['sync', 'peer-control']) } },
    peer,
  );
  assert.equal(peer.status, 403, 'a machine credential cannot rotate the pool');
  assert.equal(peer.body.error, 'owner_only');

  const before_ = pool.token();
  const owner = recorder();
  await machinePoolApi.handleRotateStart(
    { method: 'POST', url: '/api/pool/rotate-start', headers: {}, ctmAuth: { scopes: new Set(['read', 'admin']) } },
    owner,
  );
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.deepEqual(owner.body.rotated, [], 'nobody to push to');
  assert.deepEqual(owner.body.unreachable, []);
  assert.equal(owner.body.generation, 1);
  assert.notEqual(pool.token(), before_, 'the secret really rotated');
  assert.equal(pool.rotationState().of, 0, 'no member was present at the rotation, so nobody waits');
  assert.equal(pool.previousValidUntil(), T0 + ROTATION_GRACE_MS, 'nobody to wait for: the flag-off window');
});

test('flag OFF: POST /api/pool/rotate-start is 404 pool_easy_disabled, and GET /api/pool/rotation stays reachable', async () => {
  // poolEasyEnabled() is read AT CALL TIME (lib/env-flags.js `boolFlag` → lib/pool-easy-flag.js), so
  // flipping the env var is exactly the lever the server sees. The injection above (`easy`) only shapes
  // the pool's own window; the ROUTE gate always reads the real flag — which is what this case is about.
  const store = memoryStore();
  const pool = createMachinePool({ ...store, now: () => T0, poolEasyEnabled: OPEN });
  await pool.ensurePool();
  const previous = pool.token();
  await pool.rotate(); // the previous secret is now inside its window, which is all GET needs
  machinePoolApi.configure({ pool, db: { listMachineRows: () => [] } });

  const owner = (res) => machinePoolApi.handleRotateStart(
    { method: 'POST', url: '/api/pool/rotate-start', headers: {}, ctmAuth: { scopes: new Set(['read', 'admin']) } },
    res,
  );
  const saved = process.env.CTM_POOL_EASY;
  try {
    process.env.CTM_POOL_EASY = '0';
    const off = recorder();
    await owner(off);
    assert.equal(off.status, 404, `flag off hides the new surface: ${JSON.stringify(off.body)}`);
    assert.equal(off.body.error, 'pool_easy_disabled');
    assert.equal(off.body.code, 'pool_easy_disabled');
    // GET /api/pool/rotation is NOT gated on purpose: it serves the flag-off window too, so a member that
    // missed the push must still be able to ask for the current secret on a flag-off machine.
    const reachable = await callRotationGet(pool, previous);
    assert.equal(reachable.status, 200, `the read route is not flag-gated: ${JSON.stringify(reachable.body)}`);
    assert.equal(reachable.body.token, pool.token());

    delete process.env.CTM_POOL_EASY;
    const on = recorder();
    await owner(on);
    assert.equal(on.status, 200, `flag on (the default): ${JSON.stringify(on.body)}`);
    assert.equal(on.body.ok, true);
  } finally {
    if (saved === undefined) delete process.env.CTM_POOL_EASY;
    else process.env.CTM_POOL_EASY = saved;
  }
});

// ════════════════════════════════════════════════════════════════════════════════════════════════
// The ROTATE-START push vs a member's own sweep — forced interleaving, no sleeps.
//
// `handleRotateStart` (lib/api/machine-pool.js) captures each member's credential BEFORE `pool.rotate()`
// (`oldHeaders`) and then pushes the NEW secret WITH that pre-rotation credential. A member whose ambient
// registry sweep has already pulled this rotation out-of-band — lib/machine-registry-rotation.js
// `pullRotationIfBehind` → `GET /api/pool/rotation` — holds the NEW secret as CURRENT, so its receiver
// refuses the push `403 pool_secret_stale` (lib/api/machine-pool.js `_refuseStaleSecret`) although it
// has fully converged (it holds exactly the token the push carries in its body). The window is the gap
// between A's `pool.rotate()` and A's push being HANDLED, so it only opens under load — this case opens it
// deterministically. (The remove path has the same shape, fixed the same way.)
//
// The interleaving runs through REAL seams and NO sleeps: the rotator is the REAL process singleton
// (`_peerHeadersFor` reads it, so `oldHeaders` really carries the pre-rotation secret), A's outbound
// dials run through the injected `fetchImpl`, and the instant A's rotate push arrives the double runs the
// REAL `pullRotationIfBehind` for B (B genuinely adopts A's new secret) before deciding with
// `pool.isCurrent(bearer)` — the very predicate `_refuseStaleSecret` reads.
test('a member that already pulled the rotation is reported rotated, not unreachable (rotate-start)', async () => {
  const A_URL = 'http://wp214-a.test:3556';
  const B_URL = 'http://wp214-b.test:3556';
  const B_ID = 'wp214-B';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp214-'));
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    // The REAL singleton is the rotator: `_peerHeadersFor` reads it (no seam), so `oldHeaders` carries
    // the genuine pre-rotation secret. The pool file is what `load()` reads — the ONE pool, exactly as a
    // hub's own pool is the one `buildPeerControlHeaders` reads for every member dial.
    const oldToken = fakeToken('q');
    const writePoolFile = () => fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
      version: 1,
      token: oldToken,
      previous: null,
      secretGeneration: 0,
      members: [B_ID],
      roster: { revision: 1, updatedAt: T0, by: 'wp214-A' },
    }, null, 2), { mode: 0o600 });
    const rotator = getMachinePool();

    // The REAL member-side catch-up, dialled through the same fetchImpl the rotator uses.
    const rotation = createRotationAccess({
      getJsonBox: async (url, pathname, { fetchImpl, peerHeaders } = {}) => {
        const res = await fetchImpl(`${url}${pathname}`, { method: 'GET', headers: peerHeaders || {} });
        return { ok: res.ok, status: res.status, body: await res.json() };
      },
    });
    // B is the member: its own pool, its own store, on the SAME pre-rotation secret the hub holds.
    const member = createMachinePool({ ...memoryStore(), now: () => 1, poolEasyEnabled: OPEN });

    const runStart = async (receiver) => {
      writePoolFile();
      await rotator.load();
      await member.adopt({ token: oldToken, members: ['wp214-A'] });
      assert.equal(rotator.token(), oldToken, 'the rotator starts on the pre-rotation secret');
      const dials = [];
      const fetchImpl = async (url, init = {}) => {
        const { pathname } = new URL(url);
        const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
        if (pathname === '/api/pool/rotation') {
          // The rotator's own GET /api/pool/rotation: the current secret + its generation.
          return json({ ok: true, token: rotator.token(), generation: rotator.secretGeneration() });
        }
        if (pathname !== '/api/pool/rotate') return json({}, 404);
        dials.push(`POST ${pathname}`);
        if (receiver === 'converged') {
          // B's sweep pulls A's rotation FIRST, through the REAL catch-up path — B now holds the NEW secret.
          await rotation.pullRotationIfBehind(A_URL, { pool: member, fetchImpl, generation: rotator.secretGeneration() });
        }
        if (receiver === 'down') return { ok: false, status: 0, json: async () => ({}) };
        if (receiver === 'peer_only') return json({ ok: false, error: 'peer_only' }, 403);
        // The real receiver decision: a mutation route admits only the CURRENT secret.
        const header = String((init.headers && (init.headers.authorization || init.headers.Authorization)) || '');
        const bearer = (/^Bearer\s+(\S+)$/i.exec(header.trim()) || [])[1] || '';
        const current = !!bearer && member.isCurrent(bearer);
        return json(current ? { ok: true } : { ok: false, error: 'pool_secret_stale' }, current ? 200 : 403);
      };
      machinePoolApi.configure({
        pool: rotator,
        db: { listMachineRows: () => [{ instanceId: B_ID, url: B_URL, urls: [B_URL] }] },
        fetchImpl,
        sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
      });
      const res = {};
      await machinePoolApi.handleRotateStart(
        { method: 'POST', url: '/api/pool/rotate-start', headers: {}, ctmAuth: { scopes: new Set(['read', 'admin']) } },
        res,
      );
      return { res, dials };
    };

    try {
      // (1) THE FORCED INTERLEAVING. B pulled A's rotation out-of-band; the push presents the OLD
      //     credential. The fix re-dials ONCE with the new secret, so B is `rotated`, not `unreachable`.
      const converged = await runStart('converged');
      assert.equal(converged.res.status, 200, JSON.stringify(converged.res.body));
      assert.deepEqual(converged.res.body, {
        ok: true, rotated: [B_ID], unreachable: [], generation: 1,
      }, 'a member that already converged must be reported rotated, never unreachable');
      assert.equal(rotator.token(), member.token(), 'A and B really converged on the new secret');
      assert.notEqual(rotator.token(), oldToken, 'the secret really rotated');
      assert.deepEqual(converged.dials, ['POST /api/pool/rotate', 'POST /api/pool/rotate'],
        'exactly one push and exactly one re-dial after the 403 — no fan-out');

      // (2) A genuinely DOWN member answers no status at all: no re-dial is fabricated, it stays unreachable.
      const down = await runStart('down');
      assert.deepEqual(down.res.body.rotated, [], 'nothing answered, so nothing is claimed rotated');
      assert.deepEqual(down.res.body.unreachable, [B_ID], 'a transport fault is unreachable');
      assert.deepEqual(down.dials, ['POST /api/pool/rotate'],
        'a zero-status dial is not re-dialled — the re-dial is scoped to 403 pool_secret_stale');

      // (3) A 403 that is NOT `pool_secret_stale` (here a non-peer refusal) is not mistaken for convergence.
      const refused = await runStart('peer_only');
      assert.deepEqual(refused.res.body.unreachable, [B_ID], 'a non-stale 403 stays unreachable');
      assert.deepEqual(refused.dials, ['POST /api/pool/rotate'], 'and is not re-dialled');
    } finally {
      machinePoolApi.configure({ pool: null });
    }
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------

beforeEach(() => {
  registry._resetMachineRegistryStateForTests();
});

before(() => {
  // A pool-less process: the singleton the auth path reads is loaded only by the tests that own it.
  machinePoolApi.configure({ pool: null });
});

after(() => {
  machinePoolApi.configure({ pool: null });
});

// ---------------------------------------------------------------------------------------------
// Body binding on the roster push
// ---------------------------------------------------------------------------------------------
//
// The auth wall runs BEFORE the body is read, so it can only compare the DECLARED `content-digest` to
// the signature. A PROVEN caller's bytes must therefore be bound at the reader: `handleRosterPost`
// reads through `lib/peer-identity.js readJsonBodyBoundToProof`, which refuses 401 `peer_digest_mismatch`
// on any difference — BEFORE the owner-side write. This case signs an honest push, alters the bytes, and
// proves the refusal plus the unchanged roster, then proves the honest push still applies.

test('a proven roster push whose body was altered after signing is 401 peer_digest_mismatch, and the pool is untouched', async () => {
  const { Readable } = require('node:stream');
  const { loadMemberIdentity, signRequest } = require('../lib/peer-sign');
  const { a } = await world();

  const identityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mp-digest-'));
  try {
    const identity = loadMemberIdentity({ dataDir: identityDir });
    assert.ok(identity && identity.memberKey, 'fixture: the coordinator has a member key');

    const honest = JSON.stringify({ version: { revision: 5, updatedAt: T0, by: 'box-a' }, members: [{ instanceId: 'box-a', urls: [a.url] }] });
    const headers = signRequest(
      { method: 'POST', path: '/api/pool/roster', body: honest, keyid: 'box-a', now: T0, nonce: 'rv2-1' },
      { dataDir: identityDir },
    );
    // The bytes were ALTERED after signing: a member the signature never covered is smuggled in.
    const altered = JSON.stringify({
      version: { revision: 5, updatedAt: T0, by: 'box-a' },
      members: [{ instanceId: 'box-a', urls: [a.url] }, { instanceId: 'evil', urls: ['http://evil.test:3556'] }],
    });

    let replaced = 0;
    machinePoolApi.configure({
      pool: a.pool,
      db: {
        replaceRosterMachines: async () => { replaced += 1; return { removed: 0, inserted: 0 }; },
        listMachineRows: () => [],
      },
    });
    const provenAuth = {
      authenticated: true, proven: true, provenInstanceId: 'box-a', peerInstanceId: 'box-a',
      scopes: new Set(['sync', 'peer-control']),
    };
    const post = async (raw) => {
      const req = Readable.from([Buffer.from(raw)]);
      req.method = 'POST';
      req.url = '/api/pool/roster';
      req.headers = { authorization: `Bearer ${a.pool.token()}`, ...headers };
      req.ctmAuth = provenAuth;
      const res = recorder();
      await machinePoolApi.handleRosterPost(req, res);
      return res;
    };

    const before = { version: a.pool.rosterVersion(), members: [...a.pool.members()].sort() };

    const refused = await post(altered);
    assert.equal(refused.status, 401, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'peer_digest_mismatch', JSON.stringify(refused.body));
    assert.equal(replaced, 0, 'no owner-side write ran for a mismatched body');
    assert.deepEqual(a.pool.rosterVersion(), before.version, 'the roster version is unchanged');
    assert.deepEqual([...a.pool.members()].sort(), before.members, 'the membership set is unchanged');

    // Positive control: the HONEST bytes the signature covered still apply — the binding adds no refusal.
    const applied = await post(honest);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.applied, true, JSON.stringify(applied.body));
    assert.equal(replaced, 1, 'the honest push reached the one owner-side write');
  } finally {
    machinePoolApi.configure({ pool: null });
    fs.rmSync(identityDir, { recursive: true, force: true });
  }
});
