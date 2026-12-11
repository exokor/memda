'use strict';
// @test-inputs: ../workers/session-host-process.js ../workers/session-host-pool-process.js

// Scroll-up fix: the session-host mirror feed must strip ESC[3J (erase saved /
// scrollback lines) for every agent EXCEPT Codex, so a resumed Claude session's redraw doesn't
// wipe the headless mirror's seeded scrollback (which is the ONLY scrollback source the client
// has under viewport-only state-sync). Mirrors the long-standing primary-process
// `shouldStripEraseScrollback` behavior that never reached the hosted feed path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The receipt stamp the coalescer now carries has to survive all the way into the
// mirror's typing-stage trace, so this file also drives the real headless-term-service (the same
// module tests/headless-term-service-typing-stages.test.js drives) -- see the tests below.
const svc = require('../lib/headless-term-service');

const {
  createHostedMirrorFeedCoalescer,
  sanitizeAndCoalesceHostedMirrorFeed,
  sanitizeHostedMirrorFeed,
  shouldStripEraseScrollbackForMirror,
} = require('../lib/mirror-feed-sanitize');

const ESC3J = '\x1b[3J';

test('strips ESC[3J for a Claude command (scrollback preserved in the mirror)', () => {
  const cmd = 'claude --resume abc';
  const data = `before${ESC3J}after`;
  assert.equal(shouldStripEraseScrollbackForMirror(cmd), true);
  assert.equal(sanitizeHostedMirrorFeed(data, cmd), 'beforeafter');
});

test('keeps ESC[3J for a Codex command (Codex pairs 2J+3J intentionally)', () => {
  const cmd = 'codex resume xyz';
  const data = `before${ESC3J}after`;
  assert.equal(shouldStripEraseScrollbackForMirror(cmd), false);
  assert.equal(sanitizeHostedMirrorFeed(data, cmd), data);
});

test('strips ESC[3J for a plain shell / unknown command (non-Codex default)', () => {
  for (const cmd of ['bash', 'zsh -l', '', null, undefined]) {
    const data = `x${ESC3J}y${ESC3J}z`;
    assert.equal(shouldStripEraseScrollbackForMirror(cmd), true, `cmd=${cmd}`);
    assert.equal(sanitizeHostedMirrorFeed(data, cmd), 'xyz', `cmd=${cmd}`);
  }
});

test('removes EVERY ESC[3J occurrence (global), leaving other CSI intact', () => {
  const cmd = 'claude';
  // Claude resume sequence: clear-viewport (2J) + home + erase-scrollback (3J), repeated.
  const data = `\x1b[2J\x1b[H${ESC3J}line1\r\n\x1b[2J${ESC3J}line2`;
  const out = sanitizeHostedMirrorFeed(data, cmd);
  assert.ok(!out.includes(ESC3J), 'no ESC[3J remains');
  assert.ok(out.includes('\x1b[2J'), 'ESC[2J (viewport clear) is preserved');
  assert.ok(out.includes('\x1b[H'), 'cursor-home preserved');
  assert.ok(out.includes('line1') && out.includes('line2'), 'content preserved');
});

test('keeps ESC[3J inside a complete synchronized full-clear frame', () => {
  const cmd = 'claude';
  const data = `before\x1b[?2026h\x1b[2J${ESC3J}\x1b[Hlatest\x1b[?2026lafter`;
  const out = sanitizeHostedMirrorFeed(data, cmd);
  assert.equal(out, data);
});

test('coalesces obsolete synchronized frames while preserving full-clear ESC[3J', () => {
  const partial = (label) => `\x1b[?2026h\x1b[1;1H${label}\x1b[?2026l`;
  const full = (label) => `\x1b[?2026h\x1b[2J${ESC3J}\x1b[H${label}\x1b[?2026l`;
  const out = sanitizeAndCoalesceHostedMirrorFeed(
    partial('STALE_A') + partial('STALE_B') + full('LATEST_READY'),
    'claude'
  );
  assert.ok(!out.includes('STALE_A'));
  assert.ok(!out.includes('STALE_B'));
  assert.ok(out.includes('LATEST_READY'));
  assert.ok(out.includes(ESC3J), 'full-clear synchronized frame keeps ESC[3J');
});

test('hosted mirror feed coalescer supersedes stale sync frames within a single delivered batch', () => {
  // Per-batch supersede still applies: when a burst of stale partial frames and a later
  // full-clear frame land in the SAME feed() call (e.g. one PTY read chunk), the stale
  // frames are dropped via coalesceSyncFrames before delivery.
  const partial = (label) => `\x1b[?2026h\x1b[1;1H${label}\x1b[?2026l`;
  const full = (label) => `\x1b[?2026h\x1b[2J${ESC3J}\x1b[H${label}\x1b[?2026l`;
  const delivered = [];
  const timers = [];
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'claude',
    deliver: (data) => delivered.push(data),
    setTimer: (fn) => { timers.push(fn); return fn; },
    clearTimer: () => {},
    now: () => 0,
  });

  coalescer.feed(partial('STALE_1') + partial('STALE_2') + full('LATEST_SPLIT_READY'));
  assert.equal(delivered.length, 1, 'a batch containing a complete frame is delivered immediately, no hold');
  assert.ok(!delivered[0].includes('STALE_1'));
  assert.ok(!delivered[0].includes('STALE_2'));
  assert.ok(delivered[0].includes('LATEST_SPLIT_READY'));
  assert.equal(timers.length, 0, 'no timer is needed when the trailing remainder is empty');
});

test('hosted mirror feed coalescer re-arms the safety timer only for a trailing incomplete sync fragment', () => {
  // Re-arming now applies exclusively to a TRAILING INCOMPLETE frame fragment, never to a
  // hold on already-complete frames.
  const delivered = [];
  const timers = [];
  let now = 0;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'claude',
    maxDelayMs: 1500,
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => {
      const timer = { ms, cleared: false };
      timer.fn = () => { if (!timer.cleared) fn(); };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    now: () => now,
  });

  // First half of a frame arrives with no closing SYNC_OFF yet.
  coalescer.feed('\x1b[?2026h\x1b[1;1HHALF_ONE_');
  assert.equal(delivered.length, 0);
  assert.equal(timers.length, 1, 'incomplete leading frame arms the safety timer');

  // More incomplete bytes arrive — the timer is re-armed (old one cleared), still bounded.
  now = 50;
  coalescer.feed('STILL_INCOMPLETE_');
  assert.equal(delivered.length, 0);
  assert.equal(timers.length, 2);
  assert.equal(timers[0].cleared, true, 'stale safety timer was replaced');

  // The frame finally closes, immediately followed by the start of a NEW incomplete frame.
  now = 80;
  coalescer.feed('HALF_TWO\x1b[?2026l\x1b[?2026hNEXT_START_');
  assert.equal(delivered.length, 1, 'the now-complete frame is delivered right away');
  assert.ok(delivered[0].includes('HALF_ONE_'));
  assert.ok(delivered[0].includes('HALF_TWO'));
  assert.ok(!delivered[0].includes('NEXT_START_'), 'the new incomplete fragment stays buffered');
  assert.equal(timers[1].cleared, true, 'prior incomplete-fragment timer cleared once that frame completed');
  assert.equal(timers.length, 3, 'a fresh safety timer is armed for the new trailing fragment');
  assert.equal(coalescer.hasPending(), true);
});

test('hosted mirror feed coalescer delivers a complete multi-frame chunk synchronously (no timer, no hold)', () => {
  // Latency regression (a): a single chunk containing 3 complete synchronized frames and no
  // full-clear must be delivered immediately on feed() — this is exactly the ~5s-batching bug
  // (holding on "no full-clear yet") that must no longer exist.
  const partial = (label) => `\x1b[?2026h\x1b[1;1H${label}\x1b[?2026l`;
  const delivered = [];
  const timers = [];
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'claude',
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => { const t = { ms }; timers.push(t); return t; },
    clearTimer: () => {},
    now: () => 0,
  });

  const chunk = partial('FRAME_1') + partial('FRAME_2') + partial('FRAME_3');
  const returned = coalescer.feed(chunk);
  assert.equal(returned, true, 'feed() reports synchronous delivery');
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].includes('FRAME_1'));
  assert.ok(delivered[0].includes('FRAME_2'));
  assert.ok(delivered[0].includes('FRAME_3'));
  assert.equal(timers.length, 0, 'no complete-frame delivery ever needs a timer');
});

test('hosted mirror feed coalescer delivers a steady stream of complete frames every tick, never batching to seconds', () => {
  // Latency regression (b): codex emits a complete synchronized frame roughly every 150ms.
  // The old bug delivered only ~2 batches over 8s (1000-5000ms holds); every complete frame
  // must now be delivered on the SAME tick it arrives.
  const partial = (label) => `\x1b[?2026h\x1b[1;1H${label}\x1b[?2026l`;
  const delivered = [];
  let now = 0;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'codex',
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => ({ ms }),
    clearTimer: () => {},
    now: () => now,
  });

  for (let i = 0; i < 20; i++) {
    now = i * 150;
    coalescer.feed(partial(`TICK_${i}`));
    assert.equal(delivered.length, i + 1, `frame ${i} delivered on its own tick, not batched`);
    assert.ok(delivered[i].includes(`TICK_${i}`));
  }
});

test('hosted mirror feed coalescer delivers a torn frame the instant its closing SYNC_OFF arrives, losing nothing', () => {
  // Latency regression (c): a frame split across two PTY reads (first half, then second half)
  // must deliver the complete prefix as soon as the closing SYNC_OFF is seen, with both halves
  // intact.
  const delivered = [];
  const timers = [];
  let now = 0;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'codex',
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => {
      const timer = { ms, cleared: false };
      timer.fn = () => { if (!timer.cleared) fn(); };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    now: () => now,
  });

  coalescer.feed('\x1b[?2026h\x1b[1;1HFIRST_HALF_');
  assert.equal(delivered.length, 0, 'nothing to deliver yet — no complete frame exists');
  assert.equal(timers.length, 1);

  now = 30;
  coalescer.feed('SECOND_HALF\x1b[?2026l');
  assert.equal(delivered.length, 1, 'delivered the instant the frame closed, no extra hold');
  assert.equal(delivered[0], '\x1b[?2026h\x1b[1;1HFIRST_HALF_SECOND_HALF\x1b[?2026l');
  assert.equal(timers[0].cleared, true, 'the now-unneeded safety timer was cleared');
  assert.equal(coalescer.hasPending(), false);
});

test('hosted mirror feed coalescer does not expose an incomplete sync frame to control-message flushes', () => {
  const delivered = [];
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'codex',
    deliver: (data) => delivered.push(data),
  });

  coalescer.feed('\x1b[?2026h\x1b[1;1HTORN_');
  assert.equal(coalescer.flush(), false, 'ordinary control traffic must preserve the DEC hold');
  assert.equal(delivered.length, 0);
  assert.equal(coalescer.hasPending(), true);

  coalescer.feed('FINAL\x1b[?2026l');
  assert.deepEqual(delivered, ['\x1b[?2026h\x1b[1;1HTORN_FINAL\x1b[?2026l']);

  coalescer.feed('\x1b[?2026hDESTROY_TAIL');
  assert.equal(coalescer.flush({ force: true }), true, 'destruction still drains a torn tail');
  assert.equal(delivered.at(-1), '\x1b[?2026hDESTROY_TAIL');

  const rollback = [];
  const legacy = createHostedMirrorFeedCoalescer({
    cmd: 'codex',
    protectIncompleteOnFlush: false,
    deliver: (data) => rollback.push(data),
  });
  legacy.feed('\x1b[?2026hLEGACY_TAIL');
  assert.equal(legacy.flush(), true);
  assert.deepEqual(rollback, ['\x1b[?2026hLEGACY_TAIL']);
});

test('hosted mirror feed coalescer flushes a never-completing frame by the safety timer, no later than maxDelayMs', () => {
  // Latency regression (d): a torn frame that never gets its closing SYNC_OFF must not stall
  // the mirror forever. The armed safety window is bounded by maxDelayMs from the first byte,
  // not just the raw 2000ms constant.
  const delivered = [];
  const timers = [];
  let now = 0;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'codex',
    maxDelayMs: 500,
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => {
      const timer = { ms, cleared: false };
      timer.fn = () => { if (!timer.cleared) fn(); };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    now: () => now,
  });

  coalescer.feed('\x1b[?2026h\x1b[1;1HNEVER_CLOSES_');
  assert.equal(delivered.length, 0);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms <= 500, 'safety timer is bounded by maxDelayMs, not left at the raw 2000ms constant');

  now = 500;
  timers[0].fn();
  assert.equal(delivered.length, 1, 'the safety timer flushed the torn frame instead of stalling forever');
  assert.equal(delivered[0], '\x1b[?2026h\x1b[1;1HNEVER_CLOSES_');
  assert.equal(coalescer.hasPending(), false);
});

test('hosted mirror feed coalescer batches non-synchronized cursor redraw bursts', () => {
  const delivered = [];
  const timers = [];
  let now = 0;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'claude',
    redrawDelayMs: 80,
    redrawMaxDelayMs: 300,
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => {
      const timer = { ms, cleared: false };
      timer.fn = () => { if (!timer.cleared) fn(); };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    now: () => now,
  });

  coalescer.feed('\x1b[8A\x1b[J');
  now = 40;
  coalescer.feed('FINAL_STICKY_BLOCK\r\n');
  assert.equal(delivered.length, 0, 'cursor-up/clear redraw is held for the following repaint bytes');
  assert.equal(timers.length, 2);
  assert.equal(timers[0].cleared, true);

  timers[1].fn();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0], '\x1b[8A\x1b[JFINAL_STICKY_BLOCK\r\n');
});

test('hosted mirror feed coalescer defaults keep interactive redraw latency frame-sized', () => {
  const delivered = [];
  const timers = [];
  let now = 1;
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: 'claude',
    deliver: (data) => delivered.push(data),
    setTimer: (fn, ms) => {
      const timer = { ms, cleared: false };
      timer.fn = () => { if (!timer.cleared) fn(); };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    now: () => now,
  });

  coalescer.feed('\x1b[2J\x1b[H');
  assert.equal(timers.at(-1).ms, 4);

  now = 4;
  coalescer.feed('PROMPT_READY\r\n');
  assert.equal(delivered.length, 0, 'redraw and repaint bytes are still batched together');
  assert.equal(timers.length, 2);
  assert.equal(timers[0].cleared, true);
  assert.equal(timers[1].ms, 4);

  timers[1].fn();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0], '\x1b[2J\x1b[HPROMPT_READY\r\n');
});

test('still strips ESC[3J inside non-full-clear synchronized frames', () => {
  const cmd = 'claude';
  const data = `before\x1b[?2026hpartial${ESC3J}frame\x1b[?2026lafter`;
  const out = sanitizeHostedMirrorFeed(data, cmd);
  assert.equal(out, 'before\x1b[?2026hpartialframe\x1b[?2026lafter');
});

test('is an identity no-op when there is no ESC[3J (fast path)', () => {
  const cmd = 'claude';
  const data = 'plain output with \x1b[2J and \x1b[1;1H but no erase-scrollback';
  assert.equal(sanitizeHostedMirrorFeed(data, cmd), data);
});

test('returns non-string input unchanged', () => {
  assert.equal(sanitizeHostedMirrorFeed(undefined, 'claude'), undefined);
  assert.equal(sanitizeHostedMirrorFeed(null, 'claude'), null);
});

// ---------------------------------------------------------------------------
// Mouse mode is now surface state read from the headless MIRROR's parsed modes, so the mirror must
// be fed the app's ?1000/?1002/?1003/?1006/?1015 ENABLES. The BROWSER must not be -- those enables
// would activate the client xterm's own mouse protocol and destroy text selection. One chunk,
// therefore, must produce two different strings.
//
// The ORDER of the two transforms is load-bearing, and getting it wrong changes the browser stream
// AND the persisted scrollback_log (the browser copy is what outputBuf/flushOutput writes).
// stripEraseScrollbackExceptSyncFullClear keeps an ESC[3J only when a DEC-2026 frame's content
// BEGINS with a full-screen clear, prefix-anchored. So for a chunk whose synchronized frame opens
// with a mouse DECSET in front of the clear, "sanitize then strip" and "strip then sanitize" differ:
// the former sees ESC[?1002h at the front (not a full clear -> 3J dropped), the latter sees ESC[2J
// (full clear -> 3J kept). The pre-change computation was strip-then-sanitize and must be preserved
// exactly.
const MOUSE_DECSET_FRAME = `\x1b[?2026h\x1b[?1002h\x1b[2J${ESC3J}redrawn\x1b[?2026l`;

test('splitMirrorAndBrowserChunks keeps the browser copy byte-identical to the pre-change strip-then-sanitize computation', () => {
  const { splitMirrorAndBrowserChunks, MOUSE_ENABLE_DECSET_RE } = require('../lib/mirror-feed-sanitize');
  const cmd = 'claude'; // non-Codex: ESC[3J is stripped unless the sync frame begins with a full clear
  const { mirror, browser } = splitMirrorAndBrowserChunks(MOUSE_DECSET_FRAME, cmd);

  // The exact pre-change expression, recomputed here so the test fails if the call order flips.
  const preChange = sanitizeHostedMirrorFeed(
    MOUSE_DECSET_FRAME.replace(/\x1b\[\?100[0236]h|\x1b\[\?1015h/g, ''),
    cmd,
  );
  assert.equal(browser, preChange, 'the browser (and persisted scrollback_log) stream must not shift');
  assert.ok(browser.includes(ESC3J),
    'the DECSET is stripped BEFORE sanitize, so this synchronized frame still begins with a full clear and keeps its 3J');
  assert.ok(!browser.includes('\x1b[?1002h'), 'the browser never sees a mouse-tracking enable');

  // And the wrong order is genuinely observably different -- this is what the fix prevents.
  const wrongOrder = sanitizeHostedMirrorFeed(MOUSE_DECSET_FRAME, cmd)
    .replace(/\x1b\[\?100[0236]h|\x1b\[\?1015h/g, '');
  assert.ok(!wrongOrder.includes(ESC3J), 'sanitize-first drops the 3J -- the regression this pins');
  assert.notEqual(browser, wrongOrder);

  // The mirror keeps the enables, sanitized from the RAW chunk -- which is EXACTLY what a hosted
  // pty's embedded mirror has always received (workers/session-host-process.js feeds raw bytes
  // through sanitizeAndCoalesceHostedMirrorFeed). So on this shape the legacy in-process mirror now
  // agrees with the hosted mirror instead of diverging from it: the prefix-anchored full-clear test
  // sees the DECSET, not the clear, and the 3J is stripped -- the scrollback-PRESERVING side of the
  // sanitizer's rule. That convergence is intended; the browser stream is what must not move.
  assert.ok(mirror.includes('\x1b[?1002h'), 'the mirror is the mouse-mode authority');
  assert.equal(mirror, sanitizeHostedMirrorFeed(MOUSE_DECSET_FRAME, cmd),
    'the legacy mirror feed is now byte-identical to the hosted mirror feed for the same chunk');
  assert.ok(!mirror.includes(ESC3J),
    'documented consequence: the mirror follows the hosted path here, keeping seeded scrollback');
  assert.ok(MOUSE_ENABLE_DECSET_RE instanceof RegExp);
});

test('splitMirrorAndBrowserChunks strips every enable the browser must not see, and passes non-CSI chunks through untouched', () => {
  const { splitMirrorAndBrowserChunks } = require('../lib/mirror-feed-sanitize');
  const enables = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1015h';
  const { mirror, browser } = splitMirrorAndBrowserChunks(`${enables}hello`, 'claude');
  assert.equal(browser, 'hello');
  assert.equal(mirror, `${enables}hello`);

  // Disables are NOT stripped (they never were) -- the browser must be able to leave a mode.
  const off = splitMirrorAndBrowserChunks('\x1b[?1000l\x1b[?1006l', 'claude');
  assert.equal(off.browser, '\x1b[?1000l\x1b[?1006l');

  // Fast path: no CSI at all means both feeds are the chunk itself, including non-string input.
  assert.deepEqual(splitMirrorAndBrowserChunks('plain text\r\n', 'claude'),
    { mirror: 'plain text\r\n', browser: 'plain text\r\n' });
  assert.deepEqual(splitMirrorAndBrowserChunks(null, 'claude'), { mirror: null, browser: null });
});

// The premise for the HOSTED path, pinned. A hosted pty feeds its embedded headless terminal
// through createHostedMirrorFeedCoalescer -> sanitizeAndCoalesceHostedMirrorFeed
// (workers/session-host-process.js). If either of those ever started stripping the mouse enables --
// as the primary's legacy feed silently did -- `frame.surface.mouse` would read 'none' forever for
// every hosted session and nothing else in the suite would notice.
test('the hosted mirror feed preserves the mouse-tracking enables end to end', () => {
  const chunk = '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1015htranscript\r\n';
  for (const cmd of ['claude', 'codex', '/bin/zsh', '']) {
    const sanitized = sanitizeAndCoalesceHostedMirrorFeed(chunk, cmd);
    for (const enable of ['\x1b[?1000h', '\x1b[?1002h', '\x1b[?1003h', '\x1b[?1006h', '\x1b[?1015h']) {
      assert.ok(String(sanitized).includes(enable), `${cmd || '(empty cmd)'} must keep ${JSON.stringify(enable)}`);
    }
    assert.ok(String(sanitized).includes('\x1b[?1049h'), 'and the alt-screen enable');
  }

  // Same through the coalescer the session host actually installs.
  const delivered = [];
  const coalescer = createHostedMirrorFeedCoalescer({
    cmd: () => 'claude',
    deliver: (data) => delivered.push(data),
    setTimer: () => 1,
    clearTimer: () => {},
  });
  coalescer.feed(chunk);
  coalescer.flush({ force: true });
  assert.equal(delivered.length, 1, 'the coalescer must deliver the batch');
  for (const enable of ['\x1b[?1000h', '\x1b[?1002h', '\x1b[?1003h', '\x1b[?1006h', '\x1b[?1015h']) {
    assert.ok(delivered[0].includes(enable), `coalescer must keep ${JSON.stringify(enable)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The coalescer's delivery time. The coalescer holds synchronized batches BY DESIGN
// by design, so the instant it hands a batch on is not the instant it received it. Every
// delivery now carries `receivedAt` = the batch's FIRST-byte time, and the held-hold delta is
// exactly what the field exists to expose: `host-pty-data -> worker-received` is the host leg, and
// `host-pty-data -> pty-output` is the whole transport + hold leg.
// ---------------------------------------------------------------------------------------------

// A coalescer on a hand-cranked clock, delivering into `delivered` as { data, meta }.
function makeCoalescer(delivered, clock, cmd = 'claude') {
  return createHostedMirrorFeedCoalescer({
    cmd: () => cmd,
    now: () => clock.value,
    setTimer: () => 1,
    clearTimer: () => {},
    deliver: (data, meta) => delivered.push({ data, meta }),
  });
}

test('the coalescer passes receivedAt = the buffer\'s FIRST byte time for held batches, now() on the immediate path', () => {
  const clock = { value: 1_000_000 };
  const delivered = [];
  const coalescer = makeCoalescer(delivered, clock);

  // (a) Immediate path: nothing in this chunk opens a synchronized frame or a cursor redraw, so
  // it is delivered on the spot and its receipt time IS the delivery time.
  assert.equal(coalescer.feed('plain text\r\n'), true);
  assert.equal(delivered.length, 1, 'no hold -> delivered in the same call');
  assert.deepEqual(delivered[0].meta, { receivedAt: 1_000_000 });

  // (b) Held batch, released by the closing SYNC_OFF. The first byte arrives at t=1_000_010; the
  // batch is only handed on 390 ms later, when the frame closes. receivedAt must report the
  // FIRST byte, not the drain.
  clock.value = 1_000_010;
  assert.equal(coalescer.feed('\x1b[?2026hframe body\r\n'), false, 'an open synchronized frame is held by design');
  assert.equal(delivered.length, 1, 'nothing delivered while the frame is open');
  clock.value = 1_000_400;
  assert.equal(coalescer.feed('\x1b[?2026l'), true, 'the closing SYNC_OFF releases the batch');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].meta.receivedAt, 1_000_010,
    'a held batch reports its first-byte time, not the drain time');
  assert.ok(delivered[1].data.includes('frame body'));

  // (c) Same for the prefix split: a complete synchronized frame arrives ahead of a NEW, still
  // open one. The prefix is delivered from the same buffer, so it carries the same first-byte
  // time, and `startedAt` keeps running for the trailing fragment.
  const clock2 = { value: 2_000_000 };
  const delivered2 = [];
  const coalescer2 = makeCoalescer(delivered2, clock2);
  assert.equal(coalescer2.feed('\x1b[?2026hone\x1b[?2026l\x1b[?2026htwo'), true);
  assert.equal(delivered2.length, 1, 'the complete leading frame ships now');
  assert.equal(delivered2[0].meta.receivedAt, 2_000_000);
  assert.ok(coalescer2.hasPending(), 'the incomplete trailing frame stays buffered');
  clock2.value = 2_000_250;
  assert.equal(coalescer2.flush({ force: true }), true, 'a forced drain releases the held remainder');
  assert.equal(delivered2[1].meta.receivedAt, 2_000_000,
    'the trailing fragment is still the same held batch -- same first-byte time');

  // (d) And the explicit force-drain of a held batch (lifecycle teardown / safety deadline).
  const clock3 = { value: 3_000_000 };
  const delivered3 = [];
  const coalescer3 = makeCoalescer(delivered3, clock3);
  assert.equal(coalescer3.feed('\x1b[?2026hheld forever'), false);
  clock3.value = 3_000_900;
  assert.equal(coalescer3.flush({ force: true }), true);
  assert.equal(delivered3[0].meta.receivedAt, 3_000_000);
});

test('host-pty-data is stamped for the SAME ids as worker-received, at the coalescer receipt time', async () => {
  const sessionId = 'ac4c-feed-ids';
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });
  const stagesFor = (stage) => messages.filter((m) => m && m.type === 'typing-stage'
    && m.sessionId === sessionId && m.stage === stage);

  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  // The keystroke that arms the one-shot worker-received stamp: ids ride
  // 'note-input' and are consumed by the FIRST non-seed feed after it.
  await svc.handleMessage({
    type: 'note-input', sessionId, inputSeq: 1, interactionIds: ['ac4c-int-1', 'ac4c-int-2'],
    echo: { interactionId: 'ac4c-int-1', char: 'a' },
  });

  // The delivery shape the host processes send: the coalescer's own meta, forwarded as
  // `hostReceivedAt` (workers/session-host-process.js & workers/session-host-pool-process.js).
  const clock = { value: 4_000_000 };
  const delivered = [];
  const coalescer = makeCoalescer(delivered, clock);
  assert.equal(coalescer.feed('\x1b[?2026hhello\r\n'), false, 'held: an open frame is not delivered yet');
  clock.value = 4_000_250;
  assert.equal(coalescer.feed('\x1b[?2026l'), true);
  for (const { data, meta } of delivered) {
    await svc.handleMessage({ type: 'feed', sessionId, data, hostReceivedAt: meta && meta.receivedAt });
  }

  const workerReceived = stagesFor('worker-received');
  const hostPtyData = stagesFor('host-pty-data');
  assert.equal(workerReceived.length, 1, 'exactly one worker-received stamp');
  assert.equal(hostPtyData.length, 1, 'exactly one host-pty-data stamp');
  assert.deepEqual(hostPtyData[0].interactionIds, workerReceived[0].interactionIds,
    'host-pty-data covers the same ids as the worker-received stamp it accompanies');
  assert.deepEqual(hostPtyData[0].interactionIds, ['ac4c-int-1', 'ac4c-int-2']);
  assert.equal(hostPtyData[0].at, 4_000_000,
    'the stage carries the host receipt time, not the worker parse time');

  // A feed whose sender predates the field (no hostReceivedAt) must stamp NO host-pty-data: the
  // stage is absent, never 0 ("not measured"). It also must not re-stamp worker-received --
  // that flag is one-shot per note-input.
  const beforeLateFeed = messages.length;
  await svc.handleMessage({
    type: 'note-input', sessionId, inputSeq: 2, interactionIds: ['ac4c-int-3'],
  });
  await svc.handleMessage({ type: 'feed', sessionId, data: 'later\r\n' });
  const late = messages.slice(beforeLateFeed).filter((m) => m && m.type === 'typing-stage'
    && m.sessionId === sessionId);
  assert.ok(late.some((m) => m.stage === 'worker-received'), 'worker-received still stamps');
  assert.ok(!late.some((m) => m.stage === 'host-pty-data'),
    'no hostReceivedAt -> no host-pty-data (absent, never 0)');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

// The two host processes are the only senders of the field, and this file cannot load them (each
// spawns a pty). Pin the forward instead: if either stopped passing `hostReceivedAt`, every
// hosted session would silently report a missing host leg and nothing else in the suite would
// fail. Mirrors tests/typing-interaction-wiring.test.js's source-extraction approach.
test('both host processes forward the coalescer receipt as hostReceivedAt on their feed op', () => {
  for (const file of ['session-host-process.js', 'session-host-pool-process.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'workers', file), 'utf8');
    assert.match(source, /deliver: \(data, meta\) =>/, `${file}: deliver callback must take (data, meta)`);
    assert.match(source, /hostReceivedAt: meta && meta\.receivedAt/,
      `${file}: must forward the coalescer's receivedAt as hostReceivedAt`);
    assert.match(source, /type: 'feed'[\s\S]{0,80}hostReceivedAt/,
      `${file}: the field must ride the feed op the mirror's typing stages are stamped from`);
  }
});
