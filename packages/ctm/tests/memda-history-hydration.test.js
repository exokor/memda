'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DEFAULT_MEMDA_HISTORY_RETRY_MS,
  shouldCatchUpMemdaHistoryWindow,
  isMemdaLikeSession,
  isRenderableMemdaHistoryWindow,
  shouldAutoStartDeferredRestore,
  shouldRequestMemdaHistory,
  catchUpKind,
} = require('../lib/memda-history-hydration');

test('active v2 history waits for catch-up only when source lag is proven', () => {
  const active = { sourceAuthority: 'v2', messages: [{ role: 'user', content: 'prompt' }] };

  assert.equal(shouldCatchUpMemdaHistoryWindow(active, {
    fresh: false,
    state: 'rows_behind_cursor',
    lagBytes: 512,
  }), true, 'a renderable but lagging generation must not be finalized as complete');
  assert.equal(shouldCatchUpMemdaHistoryWindow(active, {
    fresh: true,
    state: 'fresh',
    lagBytes: 0,
  }), false);
  assert.equal(shouldCatchUpMemdaHistoryWindow(active, {
    fresh: false,
    state: 'registry_unseeded',
    lagBytes: 0,
  }), false, 'missing cursor evidence alone must not manufacture lag');
});

test('partial v2 history always remains in catch-up lifecycle', () => {
  assert.equal(shouldCatchUpMemdaHistoryWindow({
    sourceAuthority: 'v2-partial',
    messages: [{ role: 'user', content: 'partial prompt' }],
  }, {
    fresh: false,
    state: 'registry_unseeded',
    lagBytes: 0,
  }), true);
});

test('Memda deferred sessions are not auto-started by terminal snapshot prewarm', () => {
  const deferredMemda = {
    id: 'memda-session-001',
    _restoreDeferred: true,
    _restoreTask: { type: 'memda', chat_session_id: 'memda-session-001' },
  };

  assert.equal(isMemdaLikeSession(deferredMemda), true);
  assert.equal(shouldAutoStartDeferredRestore(deferredMemda, { autoStartRestore: true }, 'snapshot'), false);
  assert.equal(shouldAutoStartDeferredRestore(deferredMemda, { autoStartRestore: true }, 'reflow'), false);
  assert.equal(shouldAutoStartDeferredRestore(deferredMemda, { autoStartRestore: true }, 'attach'), true);
});

test('terminal deferred sessions keep snapshot auto-start behavior', () => {
  const deferredTerminal = {
    id: 'terminal-session-001',
    _restoreDeferred: true,
    _restoreTask: { type: 'pty' },
  };

  assert.equal(isMemdaLikeSession(deferredTerminal), false);
  assert.equal(shouldAutoStartDeferredRestore(deferredTerminal, { autoStartRestore: true }, 'snapshot'), true);
  assert.equal(shouldAutoStartDeferredRestore(deferredTerminal, { autoStartRestore: false }, 'snapshot'), false);
});

test('Memda history hydration retries requested-but-not-loaded state', () => {
  const now = 10_000;

  assert.equal(shouldRequestMemdaHistory({
    hasRenderableMessages: false,
    requested: false,
    loaded: false,
  }, { now }), true);

  assert.equal(shouldRequestMemdaHistory({
    hasRenderableMessages: false,
    requested: true,
    loaded: false,
    requestedAt: now - DEFAULT_MEMDA_HISTORY_RETRY_MS + 1,
  }, { now }), false);

  assert.equal(shouldRequestMemdaHistory({
    hasRenderableMessages: false,
    requested: true,
    loaded: false,
    requestedAt: now - DEFAULT_MEMDA_HISTORY_RETRY_MS,
  }, { now }), true);

  assert.equal(shouldRequestMemdaHistory({
    hasRenderableMessages: true,
    requested: true,
    loaded: false,
    requestedAt: now - 60_000,
  }, { now }), false);
});

test('durable Memda rows remain renderable when branch projection admission fails', () => {
  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [{ role: 'user', content: 'durable prompt' }],
    total: 1,
    projection: {
      valid: false,
      status: 'invalid',
      error: 'dangling_display_parent',
    },
  }), true);

  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [],
    total: 0,
    projection: { valid: false, status: 'missing' },
  }), true, 'a genuinely empty durable session is renderable');

  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [],
    total: 12,
    projection: { valid: false, status: 'invalid' },
  }), false, 'a non-empty store with an empty page is a reader failure');

  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [],
    total: 12,
    cursorStale: true,
    error: 'cursor_stale',
  }), true, 'cursor invalidation must reach the client recovery path');
  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [],
    total: 12,
    mode: 'append',
  }), true, 'an empty forward delta is a successful no-op');
  assert.equal(isRenderableMemdaHistoryWindow({
    messages: [],
    total: 12,
    watermarkStale: true,
    error: 'watermark_stale',
  }), true, 'watermark invalidation must reach the authoritative replace fallback');
  assert.equal(isRenderableMemdaHistoryWindow(null), false);
});

// A zero-row or expired window is never a catch-up, no matter what lag is
// measured against it -- it is either a control response (cursorStale/cursor_expired) or
// nothing to render. RED at base: these all returned 'lag'.
test("catchUpKind returns 'none' for a zero-row, cursorStale, or expired v2 window even with lag", () => {
  const lag = { state: 'rows_behind_cursor', lagBytes: 4096 };

  assert.equal(catchUpKind({
    sourceAuthority: 'v2', messages: [], projection: { valid: true },
  }, lag), 'none', 'zero-row v2 window');

  assert.equal(catchUpKind({
    sourceAuthority: 'v2', cursorStale: true, messages: [{ role: 'user', content: 'x' }],
  }, lag), 'none', 'cursorStale window with messages present');

  assert.equal(catchUpKind({
    sourceAuthority: 'v2', error: 'cursor_expired', messages: [],
  }, lag), 'none', 'expired window');

  // Regression pin: a renderable, non-expired, lagging v2 window with >=1 message still
  // classifies 'lag' -- the clause must not swallow the real catch-up case.
  assert.equal(catchUpKind({
    sourceAuthority: 'v2', messages: [{ role: 'user', content: 'still here' }], projection: { valid: true },
  }, lag), 'lag', 'regression pin: a real lagging window with messages is still lag');
});
