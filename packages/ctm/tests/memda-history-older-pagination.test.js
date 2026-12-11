'use strict';

// Scroll-up (older-history) pagination must stay reachable:
//  1. releaseMemdaHistoryScrollGuard used to rely ONLY on a double
//     requestAnimationFrame; rAF is suspended in hidden/occluded pages, so a
//     session that rendered while the page was hidden kept
//     _suppressOlderHistoryScroll=true forever — the scroll handler,
//     requestOlderHistory, and fillMemdaHistoryViewport all gate on that flag,
//     so older pages could never load again (observed on a live session).
//  2. requestOlderHistory used to hard-return while ws.isGenerating — Memda
//     coding turns run for hours, so scroll-up was silently dead for the whole
//     live turn even though handleHistory's prepend branch filters live-turn
//     rows and is mid-turn safe.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

function functionBody(name, nextName) {
  const start = source.indexOf(`  function ${name}(`);
  const end = source.indexOf(`  function ${nextName}(`, start + 1);
  assert.notEqual(start, -1, `${name} must exist`);
  assert.notEqual(end, -1, `${nextName} must follow ${name}`);
  return source.slice(start, end);
}

// Instantiate the real guard/release pair in a sandbox where rAF NEVER fires
// (hidden page) and timers are collected for manual draining.
function buildGuardSandbox() {
  const guardSrc = functionBody('guardMemdaHistoryScrollDuringRender', 'releaseMemdaHistoryScrollGuard');
  const releaseSrc = functionBody('releaseMemdaHistoryScrollGuard', 'cancelFrame');
  // The release path now queues through a per-session two-frame slot helper.
  const queueSrc = functionBody('queueMemdaScrollGuardRelease', 'captureMemdaScrollAnchor');
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { timers.push({ fn, ms: Number(ms) || 0 }); return timers.length; };
  const fakeClearTimeout = (handle) => { if (timers[handle - 1]) timers[handle - 1].fn = null; };
  const nextFrame = () => 0; // hidden page: rAF callbacks never run
  const constants = (source.match(/var MEMDA_SCROLL_GUARD_[A-Z_]+ = \d+;/g) || []).join('\n');
  assert.match(constants, /RELEASE_FALLBACK_MS/, 'release fallback constant must exist');
  assert.match(constants, /MAX_HOLD_MS/, 'guard max-hold constant must exist');
  const factory = new Function(
    'nextFrame', 'setTimeout', 'clearTimeout',
    `${constants}\n${queueSrc}\n${guardSrc}\n${releaseSrc}\nreturn { guard: guardMemdaHistoryScrollDuringRender, release: releaseMemdaHistoryScrollGuard };`
  );
  const api = factory(nextFrame, fakeSetTimeout, fakeClearTimeout);
  const drainTimers = () => {
    for (let i = 0; i < timers.length; i += 1) {
      const t = timers[i];
      if (t && typeof t.fn === 'function') { const fn = t.fn; t.fn = null; fn(); }
    }
  };
  return { ...api, timers, drainTimers };
}

test('scroll guard releases without requestAnimationFrame (hidden page)', () => {
  const { guard, release, drainTimers } = buildGuardSandbox();
  const ws = {};
  guard(ws);
  assert.equal(ws._suppressOlderHistoryScroll, true);
  let after = 0;
  release(ws, () => { after += 1; });
  drainTimers();
  assert.equal(ws._suppressOlderHistoryScroll, false,
    'release must clear the guard via a timer fallback when rAF never fires');
  assert.equal(after, 1, 'afterRelease must run exactly once');
});

test('a guard with no matching release self-expires instead of sticking forever', () => {
  const { guard, drainTimers } = buildGuardSandbox();
  const ws = {};
  guard(ws); // leaked: no release call (early-returning render path)
  assert.equal(ws._suppressOlderHistoryScroll, true);
  drainTimers();
  assert.equal(ws._suppressOlderHistoryScroll, false,
    'guard must carry its own failsafe expiry');
});

test('a newer guard invalidates an older pending release (token semantics kept)', () => {
  const { guard, release, drainTimers, timers } = buildGuardSandbox();
  const ws = {};
  guard(ws);
  release(ws, () => {});
  const staleReleaseTimer = timers[timers.length - 1];
  guard(ws); // re-armed before the old release fired
  if (staleReleaseTimer && typeof staleReleaseTimer.fn === 'function') {
    const fn = staleReleaseTimer.fn; staleReleaseTimer.fn = null; fn();
  }
  assert.equal(ws._suppressOlderHistoryScroll, true,
    'a stale release must not clear a newer guard');
  drainTimers();
  assert.equal(ws._suppressOlderHistoryScroll, false,
    'the newer guard still self-expires');
});

// The 3 pure source-text checks that used to live here (requestOlderHistory's
// no-isGenerating-block + guard survival, the retired-ownership-mirror absence scan, and
// fillMemdaHistoryViewport's isGenerating defer) are pinned in lint/source-pins.json as
// b4-memda-request-older-history-no-generating-block, b4-memda-history-no-retired-ownership-mirrors,
// and b4-memda-viewport-autofill-defers-to-streaming.
