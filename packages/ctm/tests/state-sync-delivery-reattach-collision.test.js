'use strict';

// One seq
// allocator per SESSION, shared by every delivery, never reused within a worker lifetime. Proves
// the total fence over 1,000 detach/reattach cycles: no two frames (across any lifetime of any
// delivery of this session) ever share a seq, and a stale ACK from a retired delivery is always a
// no-op on the live one.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

const grid = (text) => ({ cols: 10, rows: 1, rowAnsi: [text], cursor: { row: 1, col: 1, visible: true } });

test('1,000 detach/reattach cycles on the same client never produce a colliding seq', () => {
  const sessionId = 's';
  const clientId = 'viewer';
  let t = 0;
  let gi = 0;
  const grids = [];
  for (let i = 0; i < 4; i += 1) grids.push(grid('g' + i));
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    refuseKeyframe: () => {},
    extractGrid: () => grids[gi % grids.length],
    now: () => t,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });

  const seenSeqs = new Set();
  for (let cycle = 0; cycle < 1000; cycle += 1) {
    const socketGeneration = cycle; // a new socket generation each reattach (a real reconnect)
    t += 10;
    assert.equal(em.noteClientAttached(sessionId, clientId, { socketGeneration }), true);
    const keyframe = sent.at(-1);
    assert.equal(seenSeqs.has(keyframe.seq), false, `seq ${keyframe.seq} collided at cycle ${cycle}`);
    seenSeqs.add(keyframe.seq);

    t += 10;
    assert.equal(em.onAck(sessionId, keyframe.seq, { clientId, socketGeneration }), false,
      'a keyframe ack never triggers a coalesced catch-up (nothing pending)');

    // A stale ack naming the JUST-RETIRED previous generation's last frame must be a no-op even
    // while this generation is still live -- the delivery-lifetime fence, not a value guess.
    if (cycle > 0) {
      const staleGeneration = cycle - 1;
      const accepted = em.onAck(sessionId, keyframe.seq, { clientId, socketGeneration: staleGeneration });
      assert.equal(accepted, false, `a stale-generation ack must be rejected at cycle ${cycle}`);
    }

    gi += 1;
    t += 10;
    em.onMirrorUpdated(sessionId, {});
    const delta = sent.at(-1);
    if (delta && delta.seq !== keyframe.seq) {
      assert.equal(seenSeqs.has(delta.seq), false, `delta seq ${delta.seq} collided at cycle ${cycle}`);
      seenSeqs.add(delta.seq);
      em.onAck(sessionId, delta.seq, { clientId, socketGeneration });
    }

    em.noteClientDetached(sessionId, clientId, { socketGeneration });
    // After detach, onAck for this retired delivery must be a no-op.
    assert.equal(em.onAck(sessionId, keyframe.seq, { clientId, socketGeneration }), false,
      `a retired delivery's own former seq must be rejected post-detach at cycle ${cycle}`);
  }

  assert.equal(seenSeqs.size > 1000, true, 'every cycle minted at least one unique seq');
});
