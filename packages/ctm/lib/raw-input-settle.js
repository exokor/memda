'use strict';
// A bracketed image paste must never land inside Codex's paste-burst hold
// window: Codex holds the first fast ASCII char for flicker suppression and discards it,
// with no rescue, the moment a Paste event arrives (chat_composer.rs handle_paste ->
// clear_after_explicit_paste). The window is nominally 9 ms (a Draw tick), unbounded under
// host load; measured losses as low as ~21 ms. One constant, no flag.
const RAW_INPUT_PASTE_SETTLE_MS = 100;

const defaultDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  clock: Date,
};

// Waits until RAW_INPUT_PASTE_SETTLE_MS have elapsed since the session's last raw-input PTY
// write (session._lastRawInputPtyWriteAt): now stamped by server.js's _onHostInputAck on a 'written' ack, not
// by _writeInputWithEchoTracking's synchronous return) before a bracketed image paste may be
// written. Bounded: at most two waits (2x the constant)
// so continuous typing cannot starve delivery -- the single re-check covers a keystroke that
// landed during the first wait. No retry, no echo-compare: ordering, not detect-and-heal.
// Returns { rawInputGapMs, settleWaitMs } for the image-delivery-write diagnostic.
async function awaitRawInputSettle(session, now = Date.now(), deps = defaultDeps) {
  const sleep = deps.sleep || defaultDeps.sleep;
  const clock = deps.clock || defaultDeps.clock;
  const lastRawWriteAt = Number(session && session._lastRawInputPtyWriteAt);
  const rawInputGapMs = Number.isFinite(lastRawWriteAt) ? now - lastRawWriteAt : null;
  if (rawInputGapMs === null || rawInputGapMs >= RAW_INPUT_PASTE_SETTLE_MS) {
    return { rawInputGapMs, settleWaitMs: 0 };
  }
  let settleWaitMs = RAW_INPUT_PASTE_SETTLE_MS - rawInputGapMs;
  await sleep(settleWaitMs);
  const recheckLastRawWriteAt = Number(session && session._lastRawInputPtyWriteAt);
  const recheckGapMs = Number.isFinite(recheckLastRawWriteAt) ? clock.now() - recheckLastRawWriteAt : null;
  if (recheckGapMs !== null && recheckGapMs < RAW_INPUT_PASTE_SETTLE_MS) {
    const secondWaitMs = RAW_INPUT_PASTE_SETTLE_MS - recheckGapMs;
    await sleep(secondWaitMs);
    settleWaitMs += secondWaitMs;
  }
  return { rawInputGapMs, settleWaitMs };
}

module.exports = { RAW_INPUT_PASTE_SETTLE_MS, awaitRawInputSettle };
