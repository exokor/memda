'use strict';
// @test-inputs: ../lib/owner-presence.js

// Unit tests for the pure owner-presence primitive. Everything is injected — the clock is a mutable
// object the test advances, so every window boundary is driven ±1 ms with no waiting.
//
// State table; compareSurfaces total order; every noteRemoteFrame rejection
// reason; clock-free views, seq stability, truncation, sweep, persistRows throttle;
// restore() — the persisted rows a restart reads back.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createOwnerPresence,
  surfaceState,
  compareSurfaces,
  ACTIVE_MS,
  AWAY_MS,
  GRACE_MS,
  RETAIN_MS,
  KEEPALIVE_MS,
  STALE_MS,
  PERSIST_MS,
  MAX_HOPS,
  INPUT_BUCKET_MS,
  MAX_SURFACES,
  STATES,
  SURFACE_KINDS,
  DOORS,
  CONFIDENCE,
} = require('../lib/owner-presence');

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function makeClock(t0 = 1_000_000) {
  return { t: t0 };
}

function makeTracker(clock, { instanceId = 'M-self', displayName = 'laptop-a', bootId = 'boot-1' } = {}) {
  return createOwnerPresence({
    selfIdentity: () => ({ instanceId, displayName }),
    now: () => clock.t,
    bootId,
  });
}

/** A well-formed frame; override any field to build a specific case. */
function frame(over = {}) {
  const base = {
    type: 'owner-presence',
    v: 1,
    origin: { instanceId: 'A', displayName: 'Machine A' },
    bootId: 'b1',
    seq: 1,
    sentAgeMs: 0,
    heldMs: 0,
    hops: ['A'],
    lastOwnerInputAgeMs: 1000,
    surfaces: [
      {
        surfaceId: 's1',
        kind: 'web',
        door: 'loopback',
        viewMachine: null,
        connected: true,
        visible: true,
        inputAgeMs: 1000,
        disconnectedAgeMs: null,
      },
    ],
    truncated: false,
  };
  const merged = { ...base, ...over };
  if (over.origin) merged.origin = over.origin;
  if (over.surfaces) merged.surfaces = over.surfaces;
  if (over.hops) merged.hops = over.hops;
  return merged;
}

function wireSurface(over = {}) {
  return {
    surfaceId: 's1',
    kind: 'web',
    door: 'loopback',
    viewMachine: null,
    connected: true,
    visible: true,
    inputAgeMs: 1000,
    disconnectedAgeMs: null,
    ...over,
  };
}

// ---------------------------------------------------------------------------------------------
// The state table, at each boundary ±1 ms
// ---------------------------------------------------------------------------------------------

test('exported constants and vocabularies match the documented set', () => {
  assert.equal(ACTIVE_MS, 5 * 60 * 1000);
  assert.equal(AWAY_MS, 10 * 60 * 1000);
  assert.equal(GRACE_MS, 30 * 1000);
  assert.equal(RETAIN_MS, 20 * 60 * 1000);
  assert.equal(KEEPALIVE_MS, 30 * 1000);
  assert.equal(STALE_MS, 3 * KEEPALIVE_MS);
  assert.equal(PERSIST_MS, 60 * 1000);
  assert.equal(MAX_HOPS, 3);
  assert.equal(MAX_SURFACES, 16);
  assert.deepEqual(STATES, ['active', 'idle', 'away', 'gone']);
  assert.deepEqual(SURFACE_KINDS, ['web', 'phone', 'tablet']);
  assert.deepEqual(DOORS, ['loopback', 'owner-session', 'device-token']);
  assert.deepEqual(CONFIDENCE, ['local', 'fresh', 'stale']);
});

test('ACTIVE_MS boundary: <= 5 min is active, +1 ms is idle', () => {
  const at = (inputAgeMs) =>
    surfaceState({ connected: true, visible: true, inputAgeMs, disconnectedAgeMs: null });
  assert.equal(at(ACTIVE_MS - 1), 'active');
  assert.equal(at(ACTIVE_MS), 'active');
  assert.equal(at(ACTIVE_MS + 1), 'idle');
});

test('AWAY_MS boundary: <= 10 min is idle, +1 ms is away', () => {
  const at = (inputAgeMs) =>
    surfaceState({ connected: true, visible: true, inputAgeMs, disconnectedAgeMs: null });
  assert.equal(at(AWAY_MS - 1), 'idle');
  assert.equal(at(AWAY_MS), 'idle');
  assert.equal(at(AWAY_MS + 1), 'away');
});

test('GRACE_MS boundary: > 30 s disconnected is gone, == is not', () => {
  const at = (disconnectedAgeMs) =>
    surfaceState({ connected: false, visible: true, inputAgeMs: 0, disconnectedAgeMs });
  assert.equal(at(GRACE_MS - 1), 'active');
  assert.equal(at(GRACE_MS), 'active');
  assert.equal(at(GRACE_MS + 1), 'gone');
  // visibility is irrelevant once gone
  assert.equal(
    surfaceState({ connected: false, visible: false, inputAgeMs: null, disconnectedAgeMs: GRACE_MS + 1 }),
    'gone',
  );
});

test('visible === false is away regardless of input recency', () => {
  assert.equal(surfaceState({ connected: true, visible: false, inputAgeMs: 0 }), 'away');
  assert.equal(surfaceState({ connected: true, visible: false, inputAgeMs: ACTIVE_MS }), 'away');
  // visible null (unknown) falls through to the input windows
  assert.equal(surfaceState({ connected: true, visible: null, inputAgeMs: 0 }), 'active');
});

test('null/absent input is +Infinity: away unless gone', () => {
  assert.equal(surfaceState({ connected: true, visible: true, inputAgeMs: null }), 'away');
  assert.equal(surfaceState({ connected: true, visible: true, inputAgeMs: undefined }), 'away');
  assert.equal(surfaceState({ connected: false, visible: true, inputAgeMs: null, disconnectedAgeMs: 0 }), 'away');
  assert.equal(
    surfaceState({ connected: false, visible: true, inputAgeMs: null, disconnectedAgeMs: GRACE_MS + 1 }),
    'gone',
  );
});

test('phone kind: visible is taken as equal to connected', () => {
  // connected phone, visible unknown/null -> still active (visibility = connected = true)
  assert.equal(surfaceState({ connected: true, visible: null, inputAgeMs: 0, kind: 'phone' }), 'active');
  assert.equal(surfaceState({ connected: true, visible: false, inputAgeMs: 0, kind: 'phone' }), 'active');
  // a disconnected phone is away within grace even if visible is claimed true
  assert.equal(
    surfaceState({ connected: false, visible: true, inputAgeMs: 0, disconnectedAgeMs: 0, kind: 'phone' }),
    'away',
  );
  assert.equal(
    surfaceState({ connected: false, visible: true, inputAgeMs: 0, disconnectedAgeMs: GRACE_MS + 1, kind: 'phone' }),
    'gone',
  );
});

// ---------------------------------------------------------------------------------------------
// compareSurfaces is a total order over 500 seeded-random surfaces
// ---------------------------------------------------------------------------------------------

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('compareSurfaces: antisymmetry + transitivity over 500 seeded-random surfaces', () => {
  const rand = lcg(0x5eed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const ages = [null, 0, 1, ACTIVE_MS, ACTIVE_MS + 1, AWAY_MS, AWAY_MS + 1, 1 << 30];
  const surfaces = [];
  for (let i = 0; i < 500; i += 1) {
    surfaces.push({
      state: pick(STATES),
      inputAgeMs: pick(ages),
      confidence: pick(CONFIDENCE),
      surfaceId: `surf-${String(i).padStart(4, '0')}`,
    });
  }

  // antisymmetry (===, so a 0 vs -0 pair still counts as antisymmetric)
  for (const a of surfaces) {
    for (const b of surfaces) {
      const ab = Math.sign(compareSurfaces(a, b));
      const ba = Math.sign(compareSurfaces(b, a));
      assert.ok(ab === -ba, `antisymmetry ${a.surfaceId}/${b.surfaceId}`);
    }
  }

  // reflexivity
  for (const a of surfaces) assert.equal(compareSurfaces(a, a), 0);

  // transitivity on 4000 sampled triples
  for (let i = 0; i < 4000; i += 1) {
    const a = pick(surfaces);
    const b = pick(surfaces);
    const c = pick(surfaces);
    if (compareSurfaces(a, b) <= 0 && compareSurfaces(b, c) <= 0) {
      assert.ok(compareSurfaces(a, c) <= 0, `transitivity ${a.surfaceId}/${b.surfaceId}/${c.surfaceId}`);
    }
  }

  // sorting yields a consistent total order
  const sorted = surfaces.slice().sort(compareSurfaces);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(compareSurfaces(sorted[i - 1], sorted[i]) <= 0);
  }
});

test('compareSurfaces: precedence is state, then age, then confidence, then surfaceId', () => {
  const base = { state: 'active', inputAgeMs: 10, confidence: 'fresh', surfaceId: 'b' };
  // state dominates
  assert.ok(compareSurfaces(base, { ...base, state: 'idle', inputAgeMs: 0, confidence: 'local' }) < 0);
  // then smaller input age
  assert.ok(compareSurfaces(base, { ...base, inputAgeMs: 11 }) < 0);
  assert.ok(compareSurfaces(base, { ...base, inputAgeMs: 9 }) > 0);
  // then confidence local > fresh > stale
  assert.ok(compareSurfaces(base, { ...base, confidence: 'stale' }) < 0);
  assert.ok(compareSurfaces({ ...base, confidence: 'local' }, base) < 0);
  // then surfaceId lexicographic ascending
  assert.ok(compareSurfaces(base, { ...base, surfaceId: 'c' }) < 0);
  assert.ok(compareSurfaces(base, { ...base, surfaceId: 'a' }) > 0);
  // null input age ranks as +Infinity (worst within the same state)
  assert.ok(compareSurfaces(base, { ...base, inputAgeMs: null }) < 0);
});

test('compareSurfaces accepts a view() row (id nested under surface)', () => {
  const row = (surfaceId, state, inputAgeMs, confidence) => ({
    machine: { instanceId: 'M', displayName: 'M' },
    surface: { surfaceId, kind: 'web', door: 'loopback', viewMachine: null },
    state,
    inputAgeMs,
    confidence,
    heardAgeMs: 0,
  });
  const a = row('b', 'active', 10, 'local');
  const b = row('a', 'active', 10, 'local');
  assert.ok(compareSurfaces(b, a) < 0, 'smaller surfaceId outranks on a full tie');
  assert.ok(compareSurfaces(a, row('b', 'idle', 0, 'local')) < 0, 'state still dominates');
});

// ---------------------------------------------------------------------------------------------
// noteRemoteFrame — every rejection reason, plus the last-hop === via check
// ---------------------------------------------------------------------------------------------

test('malformed: structural validation rejects and counts', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const cases = [
    frame({ v: 2 }),
    frame({ type: 'nope' }),
    frame({ origin: { instanceId: '', displayName: 'x' } }),
    frame({ origin: { instanceId: 'x'.repeat(201), displayName: 'x' } }),
    frame({ bootId: '' }),
    frame({ seq: -1 }),
    frame({ sentAgeMs: -1 }),
    frame({ heldMs: Number.NaN }),
    frame({ hops: ['A', 5] }), // non-string hop
    frame({ hops: [] }),
    frame({ hops: ['B'] }), // hops[0] !== origin.instanceId
    frame({ surfaces: [wireSurface({ kind: 'desktop' })] }),
    frame({ surfaces: [wireSurface({ door: 'ssh' })] }),
    frame({ surfaces: [wireSurface({ inputAgeMs: -5 })] }),
    frame({ surfaces: [wireSurface({ disconnectedAgeMs: Number.POSITIVE_INFINITY })] }),
    frame({ surfaces: Array.from({ length: MAX_SURFACES + 1 }, (_, i) => wireSurface({ surfaceId: `s${i}` })) }),
  ];
  for (const bad of cases) {
    const r = t.noteRemoteFrame(bad, { viaInstanceId: bad.hops.length ? bad.hops[bad.hops.length - 1] : 'A' });
    assert.equal(r.accepted, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(r.reason, 'malformed');
    assert.equal(r.forward, null);
  }
  assert.equal(t.stats().malformed, cases.length);
  assert.equal(t.stats().framesIn, cases.length);
});

test('malformed: an age above 7 days is clamped, not rejected', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const r = t.noteRemoteFrame(
    frame({ surfaces: [wireSurface({ inputAgeMs: sevenDays + 999999 })], lastOwnerInputAgeMs: sevenDays * 10 }),
    { viaInstanceId: 'A' },
  );
  assert.equal(r.accepted, true);
  assert.equal(r.forward.surfaces[0].inputAgeMs, sevenDays);
  assert.equal(r.forward.lastOwnerInputAgeMs, sevenDays);
});

test('self: a frame whose origin is this machine is rejected', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const r = t.noteRemoteFrame(frame({ origin: { instanceId: 'S', displayName: 'me' }, hops: ['S'] }), {
    viaInstanceId: 'S',
  });
  assert.deepEqual(r, { accepted: false, reason: 'self', forward: null });
  assert.equal(t.view().surfaces.length, 0);
});

test('loop: this machine already in hops is rejected', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const r = t.noteRemoteFrame(frame({ hops: ['A', 'S'] }), { viaInstanceId: 'S' });
  assert.equal(r.reason, 'loop');
  assert.equal(t.stats().droppedLoop, 1);
});

test('hops: hops.length >= MAX_HOPS is rejected', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const r = t.noteRemoteFrame(frame({ hops: ['A', 'B', 'C'] }), { viaInstanceId: 'C' });
  assert.equal(r.reason, 'hops');
  assert.equal(t.stats().droppedHops, 1);
});

test('last hop must equal the delivering peer (viaInstanceId)', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const r = t.noteRemoteFrame(frame({ hops: ['A', 'B'] }), { viaInstanceId: 'Q' });
  assert.equal(r.reason, 'malformed');
  assert.equal(t.stats().malformed, 1);
});

test('older: same bootId needs a strictly higher seq', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const first = t.noteRemoteFrame(frame({ seq: 5 }), { viaInstanceId: 'A' });
  assert.equal(first.accepted, true);
  assert.equal(first.reason, 'newer');
  assert.equal(t.noteRemoteFrame(frame({ seq: 5 }), { viaInstanceId: 'A' }).reason, 'older');
  assert.equal(t.noteRemoteFrame(frame({ seq: 4 }), { viaInstanceId: 'A' }).reason, 'older');
  assert.equal(t.noteRemoteFrame(frame({ seq: 6 }), { viaInstanceId: 'A' }).accepted, true);
  assert.equal(t.stats().droppedOlder, 2);
});

test('older: a different bootId loses to a smaller sentAgeMs + heldMs at receipt', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const ok = t.noteRemoteFrame(frame({ bootId: 'b1', seq: 1, sentAgeMs: 0, heldMs: 0 }), { viaInstanceId: 'A' });
  assert.equal(ok.accepted, true);

  // 5 s later the stored frame's effective sent age is 5000; an incoming 5000 (or more) is not newer
  clock.t += 5000;
  assert.equal(t.noteRemoteFrame(frame({ bootId: 'b2', seq: 1, sentAgeMs: 5000 }), { viaInstanceId: 'A' }).reason, 'older');
  // even with a much higher seq: a new boot is not ordered by seq
  assert.equal(t.noteRemoteFrame(frame({ bootId: 'b2', seq: 99, sentAgeMs: 7000 }), { viaInstanceId: 'A' }).reason, 'older');
  // a genuinely fresher frame from the new boot wins
  const win = t.noteRemoteFrame(frame({ bootId: 'b2', seq: 99, sentAgeMs: 1000 }), { viaInstanceId: 'A' });
  assert.equal(win.accepted, true);
});

test('accepted: forward appends self to hops and keeps the wire ages', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  const r = t.noteRemoteFrame(frame({ hops: ['A'], heldMs: 400 }), { viaInstanceId: 'A' });
  assert.equal(r.accepted, true);
  assert.deepEqual(r.forward.hops, ['A', 'S']);
  assert.equal(r.forward.heldMs, 400);
  assert.equal(r.forward.sentAgeMs, 0);
  assert.equal(r.forward.origin.instanceId, 'A');
  assert.equal(t.stats().forwarded, 1);
  // a frame from S itself is not stored
  assert.equal(t.stats().framesIn, 1);
});

test('noteLinkDown deletes nothing; staleness is age-based', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteRemoteFrame(frame(), { viaInstanceId: 'A' });
  t.noteLinkDown('A');
  assert.equal(t.view().surfaces.length, 1);
  assert.equal(t.view().surfaces[0].confidence, 'fresh');
  clock.t += STALE_MS + 1;
  const v = t.view();
  assert.equal(v.surfaces.length, 1, 'stale origin is kept, never deleted');
  assert.equal(v.surfaces[0].confidence, 'stale');
  assert.equal(v.machines.find((m) => m.instanceId === 'A').confidence, 'stale');
});

// ---------------------------------------------------------------------------------------------
// clock-free views, seq stability, truncation, sweep, persistRows throttle
// ---------------------------------------------------------------------------------------------

test('clock-free: a receiver whose clock is +1 h ahead sees identical states and confidences', () => {
  const clockA = makeClock(1_000_000);
  const clockB = makeClock(1_000_000 + 3_600_000);
  const a = makeTracker(clockA, { instanceId: 'M-A' });
  const b = makeTracker(clockB, { instanceId: 'M-B' });
  const f = frame({
    origin: { instanceId: 'A', displayName: 'A machine' },
    surfaces: [wireSurface({ inputAgeMs: 8000 })],
  });
  a.noteRemoteFrame(f, { viaInstanceId: 'A' });
  b.noteRemoteFrame(f, { viaInstanceId: 'A' });
  const shape = (v) =>
    v.surfaces.map((r) => [r.surface.surfaceId, r.state, r.inputAgeMs, r.confidence, r.heardAgeMs]);
  assert.deepEqual(shape(a.view({ nowMs: clockA.t })), shape(b.view({ nowMs: clockB.t })));
  assert.deepEqual(shape(a.view({ nowMs: clockA.t })), [['s1', 'active', 8000, 'fresh', 0]]);

  // advancing each receiver's own clock by the same amount keeps them identical
  assert.deepEqual(
    shape(a.view({ nowMs: clockA.t + 30_000 })),
    shape(b.view({ nowMs: clockB.t + 30_000 })),
  );

  // a stale-by-elapsed query agrees too
  assert.deepEqual(
    shape(a.view({ nowMs: clockA.t + STALE_MS + 1 })),
    shape(b.view({ nowMs: clockB.t + STALE_MS + 1 })),
  );
  assert.equal(a.view({ nowMs: clockA.t + STALE_MS + 1 }).surfaces[0].confidence, 'stale');
});

test('every localFrame is a new seq; localChangeKey ignores bare age ticks', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t });
  const k1 = t.localChangeKey();
  assert.equal(t.localFrame().seq, 1);
  assert.equal(t.localFrame().seq, 2, 'a keepalive is a new version so fresher ages are accepted remotely');
  clock.t += 1000; // still inside ACTIVE_MS and the same 15 s input bucket
  assert.equal(t.localChangeKey(), k1, 'a bare age tick is not a change');
  clock.t += INPUT_BUCKET_MS;
  t.noteInput('tab1', { atMs: clock.t });
  assert.notEqual(t.localChangeKey(), k1, 'input in a new 15 s bucket is a change');
  const k2 = t.localChangeKey();
  t.noteVisibility('tab1', false);
  assert.notEqual(t.localChangeKey(), k2, 'visibility is a change');
  assert.equal(t.stats().framesOut, 2);
});

test('a still-active owner keeps a fresh remote age through keepalives', () => {
  const clock = makeClock();
  const origin = makeTracker(clock, { instanceId: 'A' });
  const recv = makeTracker(clock, { instanceId: 'B' });
  origin.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  origin.noteInput('tab1', { atMs: clock.t });
  assert.equal(recv.noteRemoteFrame(origin.localFrame(), { viaInstanceId: 'A' }).accepted, true);
  clock.t += 60000;
  origin.noteInput('tab1', { atMs: clock.t }); // owner keeps typing; state stays active
  assert.equal(recv.noteRemoteFrame(origin.localFrame(), { viaInstanceId: 'A' }).accepted, true);
  const row = recv.view().surfaces.find((r) => r.surface.surfaceId === 'tab1');
  assert.equal(row.inputAgeMs, 0, 'the keepalive refreshed the remote input age');
});

test('localFrame is truncated to MAX_SURFACES by rank', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  for (let i = 0; i < MAX_SURFACES + 4; i += 1) {
    t.noteConnect(`s${String(i).padStart(2, '0')}`, { kind: 'web', door: 'loopback' });
    t.noteInput(`s${String(i).padStart(2, '0')}`, { atMs: clock.t - i });
  }
  const f = t.localFrame();
  assert.equal(f.surfaces.length, MAX_SURFACES);
  assert.equal(f.truncated, true);
  // the kept surfaces are the freshest ones (smallest input age)
  assert.equal(f.surfaces[0].surfaceId, 's00');
  assert.equal(f.surfaces[0].inputAgeMs, 0);
});

test('sweep drops local gone surfaces and remote surfaces past RETAIN_MS', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t });
  t.noteDisconnect('tab1');
  t.noteRemoteFrame(
    frame({
      surfaces: [wireSurface({ surfaceId: 'dead', connected: false, disconnectedAgeMs: 0 })],
    }),
    { viaInstanceId: 'A' },
  );

  clock.t += GRACE_MS + 1;
  assert.deepEqual(t.sweep({ nowMs: clock.t }), { dropped: 0 }, 'inside RETAIN_MS nothing is dropped');

  clock.t += RETAIN_MS;
  const res = t.sweep({ nowMs: clock.t });
  assert.equal(res.dropped, 2, 'the gone local surface and the remote dead surface are dropped');
  assert.equal(t.view().surfaces.length, 0);
});

test('sweep keeps the machine-level lastOwnerInputAgeMs', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t });
  t.noteDisconnect('tab1');
  clock.t += RETAIN_MS + GRACE_MS + 1;
  t.sweep({ nowMs: clock.t });
  assert.equal(t.view().surfaces.length, 0);
  assert.equal(t.view().machines[0].lastOwnerInputAgeMs, RETAIN_MS + GRACE_MS + 1);
  assert.equal(t.localFrame().lastOwnerInputAgeMs, RETAIN_MS + GRACE_MS + 1);
});

test('reconnecting inside GRACE_MS hands visibility back to unknown, so the surface reads active, not away', () => {
  // The fix:
  // noteDisconnect forces `visible = false`, so a reconnect must clear it — `vis === false` outranks
  // the input age in surfaceState, and a stale false would pin a reconnected owner to 'away' even
  // while they type.
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'M-self' });
  const stateAt = (atMs) => t.view({ nowMs: atMs }).surfaces
    .find((r) => r.surface.surfaceId === 'tab1').state;

  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t });
  assert.equal(stateAt(clock.t), 'active');

  clock.t += 5_000;
  t.noteDisconnect('tab1');
  assert.equal(stateAt(clock.t), 'away', 'a closed owner socket is away while it is disconnected');

  clock.t += 5_000; // 10 s after the input, 5 s after the close — well inside GRACE_MS
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  assert.equal(stateAt(clock.t), 'active', 'the reconnected surface resumes instead of staying away');
  assert.equal(t.view({ nowMs: clock.t }).surfaces.length, 1, 'the reconnect keeps exactly one row');
  assert.equal(t.localFrame().surfaces[0].visible, null,
    'visibility is unknown again, not the false noteDisconnect forced');
});

test('persistRows throttles: 100 inputs within 60 s produce one surface row', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  for (let i = 0; i < 100; i += 1) t.noteInput('tab1', { atMs: clock.t + i * 100 });

  const first = t.persistRows({ nowMs: clock.t + 10_000 });
  assert.equal(first.surfaces.length, 1);
  assert.equal(first.surfaces[0].surfaceId, 'tab1');
  assert.equal(first.surfaces[0].lastInputAtMs, clock.t + 9900);

  assert.equal(t.persistRows({ nowMs: clock.t + 20_000 }).surfaces.length, 0, 'inside PERSIST_MS');
  assert.equal(t.persistRows({ nowMs: clock.t + 10_000 + PERSIST_MS - 1 }).surfaces.length, 0);
  assert.equal(t.persistRows({ nowMs: clock.t + 10_000 + PERSIST_MS }).surfaces.length, 1, 'at PERSIST_MS');
});

test('persistRows always writes a surface that turned gone, then stops', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t });
  assert.equal(t.persistRows({ nowMs: clock.t }).surfaces.length, 1);

  t.noteDisconnect('tab1');
  clock.t += GRACE_MS + 1;
  assert.equal(t.persistRows({ nowMs: clock.t }).surfaces.length, 1, 'gone forces a write');
  assert.equal(t.persistRows({ nowMs: clock.t + 1 }).surfaces.length, 0, 'written once');
});

test('persistRows throttles origin rows too', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'S' });
  t.noteRemoteFrame(frame(), { viaInstanceId: 'A' });
  const first = t.persistRows({ nowMs: clock.t });
  assert.equal(first.origins.length, 1);
  assert.equal(first.origins[0].instanceId, 'A');
  assert.equal(JSON.parse(first.origins[0].frameJson).type, 'owner-presence');
  assert.equal(t.persistRows({ nowMs: clock.t + 1000 }).origins.length, 0);
});

test('view(): shape, rank order, machine list and summary', () => {
  const clock = makeClock();
  const t = makeTracker(clock, { instanceId: 'M-self', displayName: 'laptop-a' });
  t.noteConnect('tab1', { kind: 'web', door: 'loopback' });
  t.noteInput('tab1', { atMs: clock.t - 8000 });
  t.noteRemoteFrame(
    frame({
      origin: { instanceId: 'B', displayName: 'desk-b' },
      hops: ['B'],
      surfaces: [wireSurface({ surfaceId: 'phone-1', kind: 'phone', door: 'device-token', inputAgeMs: 600_000 })],
    }),
    { viaInstanceId: 'B' },
  );
  const v = t.view({ nowMs: clock.t });
  assert.equal(v.at, clock.t);
  assert.deepEqual(v.self, { instanceId: 'M-self', displayName: 'laptop-a' });
  assert.equal(v.active.surface.surfaceId, 'tab1');
  assert.equal(v.active.state, 'active');
  assert.equal(v.active.confidence, 'local');
  assert.equal(v.surfaces.length, 2);
  assert.equal(v.surfaces[1].surface.surfaceId, 'phone-1');
  assert.equal(v.surfaces[1].machine.displayName, 'desk-b');
  assert.deepEqual(Object.keys(v.surfaces[0]).sort(), [
    'confidence',
    'heardAgeMs',
    'inputAgeMs',
    'machine',
    'state',
    'surface',
  ]);
  const machines = v.machines.map((m) => m.instanceId).sort();
  assert.deepEqual(machines, ['B', 'M-self']);
  assert.equal(v.summary, 'Owner active on laptop-a (web, loopback) 8 s ago.');
  assert.ok(v.summary.length <= 200);
});

test('summarize names the machine from the label policy, never an instance id', () => {
  const clock = makeClock();
  // No local surface at all, so the ranked top is the REMOTE row and the summary also renders the
  // `via <link>` clause — both names come from the machine's own display name.
  const withName = makeTracker(clock, { instanceId: 'ctm-M-self-3456', displayName: 'laptop-a' });
  withName.noteRemoteFrame(
    frame({
      origin: { instanceId: 'ctm-desk-3456', displayName: 'desk-b' },
      hops: ['ctm-desk-3456'],
      surfaces: [wireSurface({ surfaceId: 'phone-1', kind: 'phone', door: 'device-token', inputAgeMs: 2000 })],
    }),
    { viaInstanceId: 'ctm-desk-3456' },
  );
  const named = withName.view({ nowMs: clock.t }).summary;
  assert.equal(named, 'Owner active on desk-b (phone, device-token) 2 s ago; heard 0 s ago via desk-b.');
  assert.equal(named.includes('ctm-'), false, 'no instance id in the summary');

  // A row that carries NO name (a bare registry row): `… displayName || instanceId` printed the id
  // before the change; the label policy answers the fixed word instead.
  const unnamed = makeTracker(clock, { instanceId: 'ctm-M-self-3456' });
  unnamed.noteRemoteFrame(
    frame({
      origin: { instanceId: 'ctm-desk-3456', displayName: '' },
      hops: ['ctm-desk-3456'],
      surfaces: [wireSurface({ surfaceId: 'phone-1', kind: 'phone', door: 'device-token', inputAgeMs: 2000 })],
    }),
    { viaInstanceId: 'ctm-desk-3456' },
  );
  const bare = unnamed.view({ nowMs: clock.t }).summary;
  assert.equal(bare.includes('ctm-'), false, 'a nameless row never falls back to its id');
  assert.equal(bare, 'Owner active on another machine (phone, device-token) 2 s ago; heard 0 s ago via another machine.');
});

test('view(): empty tracker answers "No owner surface known."', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const v = t.view();
  assert.equal(v.active, null);
  assert.deepEqual(v.surfaces, []);
  assert.equal(v.summary, 'No owner surface known.');
});

test('stats() names exactly the documented counters', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  assert.deepEqual(Object.keys(t.stats()).sort(), [
    'droppedHops',
    'droppedLoop',
    'droppedOlder',
    'forwarded',
    'framesIn',
    'framesOut',
    'malformed',
  ]);
});

// ---------------------------------------------------------------------------------------------
// restore(): the persisted rows a restart reads back
// ---------------------------------------------------------------------------------------------

test('restore(): a persisted surface renders away with its true age, never active and never fresh', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const T0 = clock.t;
  assert.deepEqual(
    t.restore({
      surfaces: [{
        surfaceId: 'tab-a', kind: 'web', door: 'loopback',
        machineInstanceId: 'M-self', machineDisplayName: 'laptop-a',
        state: 'active', lastInputAtMs: T0 - 120_000,
      }],
    }),
    { restored: 1 },
  );

  // The persisted state was ACTIVE — the restored row must not replay it.
  const row = t.view({ nowMs: T0 }).surfaces[0];
  assert.equal(row.surface.surfaceId, 'tab-a');
  assert.equal(row.state, 'away');
  assert.equal(row.confidence, 'stale');
  assert.equal(row.inputAgeMs, 120_000);
  assert.equal(row.machine.displayName, 'laptop-a');

  // Clock-free: the same rows read again 60 s later are 60 s older, with no write in between.
  assert.equal(t.view({ nowMs: T0 + 60_000 }).surfaces[0].inputAgeMs, 180_000);
});

test('restore(): a persisted gone row renders gone, and a live surface supersedes its restored row', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const T0 = clock.t;
  t.restore({
    surfaces: [{
      surfaceId: 'tab-b', kind: 'web', door: 'owner-session',
      machineInstanceId: 'M-self', machineDisplayName: 'laptop-a',
      state: 'gone', lastInputAtMs: T0 - 10 * 60_000,
    }],
  });
  assert.equal(t.view({ nowMs: T0 }).surfaces[0].state, 'gone');

  // The owner reconnects on the same surface id: the live row wins and no second row appears.
  t.noteConnect('tab-b', { kind: 'web', door: 'owner-session' });
  t.noteInput('tab-b');
  const rows = t.view({ nowMs: T0 }).surfaces.filter((r) => r.surface.surfaceId === 'tab-b');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'active');
  assert.equal(rows[0].confidence, 'local');
});

test('restore(): a remote origin summary keeps its own heard age, and malformed rows are skipped', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const T0 = clock.t;
  const result = t.restore({
    surfaces: [
      { surfaceId: '', kind: 'web' },
      null,
      {
        surfaceId: 'ok-1', kind: 'web', door: 'loopback',
        machineInstanceId: 'M-self', machineDisplayName: 'laptop-a',
        state: 'away', lastInputAtMs: T0 - 5_000,
      },
    ],
    origins: [
      {
        originInstanceId: 'B', surfaceId: 'p1', machineDisplayName: 'desk-b',
        kind: 'phone', door: 'device-token', state: 'away',
        lastInputAtMs: T0 - 600_000, lastHeardAtMs: T0 - 30_000,
      },
      { surfaceId: 'no-origin-instance' },
    ],
  });
  assert.equal(result.restored, 2, 'the two usable rows restore; the malformed ones never throw');

  const v = t.view({ nowMs: T0 });
  const origin = v.surfaces.find((r) => r.surface.surfaceId === 'p1');
  assert.equal(origin.machine.instanceId, 'B');
  assert.equal(origin.machine.displayName, 'desk-b');
  assert.equal(origin.state, 'away');
  assert.equal(origin.confidence, 'stale');
  assert.equal(origin.heardAgeMs, 30_000);
  assert.equal(origin.inputAgeMs, 600_000);
  assert.deepEqual(v.machines.map((m) => m.instanceId), ['M-self'],
    'restores the SURFACE rows only: `machines` stays the live view (a restored origin is not a heard machine)');
});

test('restore(): an empty or absent row set is a no-op, and a re-restore overwrites the same key', () => {
  const clock = makeClock();
  const t = makeTracker(clock);
  const T0 = clock.t;
  assert.deepEqual(t.restore(), { restored: 0 });
  assert.deepEqual(t.restore({}), { restored: 0 });
  assert.deepEqual(t.view({ nowMs: T0 }).surfaces, []);
  assert.equal(t.view({ nowMs: T0 }).summary, 'No owner surface known.');

  const row = (lastInputAtMs) => ({
    surfaces: [{
      surfaceId: 'tab-x', kind: 'web', door: 'loopback',
      machineInstanceId: 'M-self', machineDisplayName: 'laptop-a',
      state: 'away', lastInputAtMs,
    }],
  });
  assert.deepEqual(t.restore(row(T0 - 1_000)), { restored: 1 });
  assert.deepEqual(t.restore(row(T0 - 90_000)), { restored: 1 });
  assert.equal(t.view({ nowMs: T0 }).surfaces.length, 1, 'one row per surface id, never two');
  assert.equal(t.view({ nowMs: T0 }).surfaces[0].inputAgeMs, 90_000, 'the later restore wins');
});
