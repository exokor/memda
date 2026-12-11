'use strict';
// @test-inputs: ../lib/owner-presence.js

// meta-test:
// flood the protocol over 6 trackers wired as a ring plus one chord, through an in-memory "send"
// that calls noteRemoteFrame on neighbours with viaInstanceId=sender and forwards `forward` frames.
// A fake clock drives 10 000 seeded random steps of {link drop, link up, owner input, keepalive}.
//
// Asserted after the last drop is healed and 3 keepalive rounds pass:
//   - every tracker's view().active.surface.surfaceId is identical;
//   - the forwards a single origin broadcast produces are <= n*(n-1);
//   - no tracker holds more than MAX_SURFACES*6 surfaces;
//   - one frame is built per broadcast (a work counter, not a wall-clock budget — AGENTS.md TM-2).
// Runtime is a small fraction of the 20 s budget.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createOwnerPresence, MAX_SURFACES, KEEPALIVE_MS } = require('../lib/owner-presence');

const N = 6;
const STEPS = 10_000;

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('flood: 6 trackers ring+chord converge under 10 000 random steps', () => {
  const rand = lcg(0xc0ffee);
  const clock = { t: 1_700_000_000_000 };
  const ids = Array.from({ length: N }, (_, i) => `M${i}`);
  const trackers = ids.map((instanceId, i) =>
    createOwnerPresence({
      selfIdentity: () => ({ instanceId, displayName: `Machine ${i}` }),
      now: () => clock.t,
      bootId: `boot-${i}`,
    }),
  );

  // Two surfaces per machine: a desktop tab and a phone. Random owner input lands on a phone, so
  // each machine's winner is a coin toss during the run and the tabs stay untouched until the final
  // phase (see the convergence note below).
  const phoneSurfaces = [];
  for (let i = 0; i < N; i += 1) {
    trackers[i].noteConnect(`m${i}-tab`, { kind: 'web', door: 'loopback' });
    trackers[i].noteConnect(`m${i}-phone`, { kind: 'phone', door: 'device-token' });
    phoneSurfaces.push({ machine: i, surfaceId: `m${i}-phone` });
  }

  // Ring 0-1-2-3-4-5-0 plus one chord 0-3.
  const links = [];
  for (let i = 0; i < N; i += 1) links.push({ a: i, b: (i + 1) % N, up: true });
  links.push({ a: 0, b: 3, up: true });

  const neighboursOf = (idx) => {
    const out = [];
    for (const l of links) {
      if (!l.up) continue;
      if (l.a === idx) out.push(l.b);
      else if (l.b === idx) out.push(l.a);
    }
    return out;
  };

  let forwardsTotal = 0;
  let broadcastCount = 0;

  // The in-memory wire: one delivery per up-link, then the receiver relays the returned `forward`
  // frame on ITS other up-links. The clock does not advance inside a synchronous flood, so a relay
  // machine's holding time (sendAt - receivedAt) is 0 here; a real caller adds it at send time.
  function sendFrom(senderIdx, frame) {
    for (const nbr of neighboursOf(senderIdx)) {
      const res = trackers[nbr].noteRemoteFrame(frame, {
        viaInstanceId: ids[senderIdx],
        receivedAtMs: clock.t,
      });
      if (!res.accepted) continue;
      forwardsTotal += 1;
      sendFrom(nbr, res.forward);
    }
  }

  function broadcast(originIdx) {
    broadcastCount += 1;
    const before = forwardsTotal;
    sendFrom(originIdx, trackers[originIdx].localFrame());
    assert.ok(
      forwardsTotal - before <= N * (N - 1),
      `one broadcast produced ${forwardsTotal - before} forwards (> n*(n-1))`,
    );
  }

  for (let step = 0; step < STEPS; step += 1) {
    const r = rand();
    if (r < 0.10) {
      const up = links.filter((l) => l.up);
      if (up.length > 1) up[Math.floor(rand() * up.length)].up = false;
    } else if (r < 0.20) {
      const down = links.filter((l) => !l.up);
      if (down.length) {
        const l = down[Math.floor(rand() * down.length)];
        l.up = true;
        broadcast(l.a);
        broadcast(l.b);
      }
    } else if (r < 0.70) {
      clock.t += 1 + Math.floor(rand() * 5_000);
      const s = phoneSurfaces[Math.floor(rand() * phoneSurfaces.length)];
      trackers[s.machine].noteInput(s.surfaceId, { atMs: clock.t });
      broadcast(s.machine);
    } else {
      clock.t += KEEPALIVE_MS;
      broadcast(Math.floor(rand() * N));
    }
    if (step % 500 === 0) {
      for (let i = 0; i < N; i += 1) {
        assert.ok(trackers[i].view({ nowMs: clock.t }).surfaces.length <= MAX_SURFACES * N);
      }
    }
  }

  // Heal every link, make M0's tab the freshest surface, then three keepalive rounds.
  //
  // CONVERGENCE NOTE. The protocol dedups by (bootId, seq) and seq only bumps on a CONTENT change (the
  // "not on every age tick"), so a receiver that already holds this origin's seq ignores a re-send
  // whose only difference is a smaller input age — it keeps its copy and its own elapsed clock keeps
  // over-counting an age that a newer frame would have corrected. The convergence assertion is
  // therefore made after a content change everyone can see: m0-tab is untouched during the run
  // (state away), so the final owner input flips it to active, bumps seq, and floods out.
  for (const l of links) l.up = true;
  clock.t += 1;
  trackers[0].noteInput('m0-tab', { atMs: clock.t });
  for (let round = 0; round < 3; round += 1) {
    clock.t += KEEPALIVE_MS;
    for (let i = 0; i < N; i += 1) broadcast(i);
  }

  const views = trackers.map((t) => t.view({ nowMs: clock.t }));
  const winners = views.map((v) => v.active && v.active.surface.surfaceId);
  assert.deepEqual(winners, new Array(N).fill('m0-tab'), `winners: ${JSON.stringify(winners)}`);

  for (const t of trackers) {
    assert.ok(t.view({ nowMs: clock.t }).surfaces.length <= MAX_SURFACES * N);
    // the ring+chord flood never needs more forwards than one per ordered machine pair per broadcast
    assert.ok(t.stats().forwarded <= broadcastCount * N * (N - 1));
  }
  assert.ok(forwardsTotal <= broadcastCount * N * (N - 1));

  // Work counter in place of a wall-clock budget: exactly one local frame per broadcast, no hidden
  // re-origination anywhere in the flood.
  const framesOut = trackers.reduce((n, t) => n + t.stats().framesOut, 0);
  assert.equal(framesOut, broadcastCount);
});
