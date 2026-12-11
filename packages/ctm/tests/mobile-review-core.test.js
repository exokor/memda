// tests/mobile-review-core.test.js
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../public/js/mobile-review-core');

test('node import exposes the pure core only', () => {
  assert.equal(typeof core.diffFileToRows, 'function');
  assert.equal(typeof core.fileSwitcherItems, 'function');
  assert.equal(typeof core.commentAnchor, 'function');
  assert.equal(typeof core.verdictPrompt, 'function');
});

test('diffFileToRows flattens hunks into typed rows with a hunk header row', () => {
  const file = { path: 'a.js', hunks: [{
    oldStart: 10, oldLines: 2, newStart: 10, newLines: 3, header: 'fn()',
    lines: [
      { type: 'ctx', oldNum: 10, newNum: 10, content: 'const x = 1;' },
      { type: 'del', oldNum: 11, newNum: null, content: 'return x;' },
      { type: 'add', oldNum: null, newNum: 11, content: 'return x + 1;' },
    ],
  }] };
  const rows = core.diffFileToRows(file);
  assert.equal(rows[0].kind, 'hunk');
  assert.match(rows[0].text, /@@ -10,2 \+10,3 @@/);
  assert.deepEqual(rows.slice(1).map(r => r.kind), ['ctx', 'del', 'add']);
  assert.equal(rows[2].oldNum, 11);
  assert.equal(rows[3].newNum, 11);
  assert.equal(rows[3].text, 'return x + 1;');
});

test('diffFileToRows tolerates a binary/empty file', () => {
  assert.deepEqual(core.diffFileToRows({ path: 'x.png', isBinary: true, hunks: [] }), []);
  assert.deepEqual(core.diffFileToRows(null), []);
});

test('fileSwitcherItems summarizes per-file stats + comment counts', () => {
  const files = [
    { path: 'a.js', additions: 5, deletions: 2 },
    { path: 'b.png', additions: 0, deletions: 0, isBinary: true },
  ];
  const comments = [{ file_path: 'a.js', status: 'open' }, { file_path: 'a.js', status: 'open' }];
  const items = core.fileSwitcherItems(files, comments);
  assert.equal(items[0].comments, 2);
  assert.equal(items[0].additions, 5);
  assert.equal(items[1].binary, true);
  assert.equal(items[1].comments, 0);
});

test('commentAnchor builds the API comment payload (line-anchored)', () => {
  assert.deepEqual(core.commentAnchor({ file: 'a.js', line: 42, side: 'new' }),
    { file_path: 'a.js', line_start: 42, line_end: 42, side: 'new', anchor_kind: 'line' });
});

test('verdictPrompt leads with the verdict and includes the overall note', () => {
  const p = core.verdictPrompt({ verdict: 'request_changes', overall: 'fix the null check', commentCount: 3 });
  assert.match(p, /requested changes/i);
  assert.match(p, /fix the null check/);
  assert.match(p, /3/);
  const ok = core.verdictPrompt({ verdict: 'approve', overall: '', commentCount: 0 });
  assert.match(ok, /approve/i);
});

// — reconnect-policy.js (public/m UMD, loaded like a sibling shell module) —
// Pure policy for the phone WS reconnect ladder and the dev-tunnels edge
// 429 block window. The module is a browser UMD (window.CtmReconnectPolicy); load
// it in a vm context with a fake window so the browser path is exercised, not the
// node require() branch.
function loadReconnectPolicy() {
  const source = fs.readFileSync(path.join(__dirname, '../public/m/reconnect-policy.js'), 'utf8');
  const sandbox = { Math, Date, console };
  sandbox.window = sandbox; // a fake window: the UMD root
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: 'reconnect-policy.js' });
  return sandbox.window.CtmReconnectPolicy;
}

test('wsReconnectDelayMs grows as a capped exponential with full jitter', () => {
  const policy = loadReconnectPolicy();
  const pinnedMax = [0, 1, 2, 3, 4, 5, 6, 7].map(
    (attempt) => policy.wsReconnectDelayMs(attempt, 1000, 60_000, () => 1),
  );
  assert.deepEqual(pinnedMax, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  for (const attempt of [0, 1, 2, 3, 7, 20]) {
    assert.equal(policy.wsReconnectDelayMs(attempt, 1000, 60_000, () => 0), 250, 'a zero draw floors at 250 ms');
    const atCap = policy.wsReconnectDelayMs(attempt, 1000, 60_000, () => 1);
    assert.ok(atCap <= 60_000, `attempt ${attempt}: never above cap`);
    assert.ok(atCap >= 250, `attempt ${attempt}: never below floor`);
  }
});

test('negative or non-numeric attempts clamp to the first rung', () => {
  const policy = loadReconnectPolicy();
  assert.equal(policy.wsReconnectDelayMs(-3, 1000, 60_000, () => 1), 1000);
  assert.equal(policy.wsReconnectDelayMs(Number.NaN, 1000, 60_000, () => 1), 1000);
});

test('edgeBlockFromHeaders honours the observed dev-tunnels 429 headers', () => {
  const policy = loadReconnectPolicy();
  const nowMs = Date.parse('2026-10-12T05:03:40Z');
  const observed = new Map([
    ['x-ms-ratelimit-retry-after', '340458'],
    ['x-ms-ratelimit-reset', '1792121878'],
    ['x-ms-ratelimit-limit', '0'],
    ['ratelimit-remaining', 'HttpRequestRatePerPort:1499'],
  ]);
  const block = policy.edgeBlockFromHeaders((name) => observed.get(name) || null, nowMs);
  assert.equal(block.retry_after_ms, 340458000);
  assert.equal(block.blocked_until_ms, nowMs + 340458000);
  assert.equal(block.kind, 'account_quota');
});

test('Retry-After wins over x-ms-ratelimit-* and none defaults to 60 s', () => {
  const policy = loadReconnectPolicy();
  const nowMs = Date.parse('2026-10-12T05:03:40Z');
  const retryAfterWins = policy.edgeBlockFromHeaders((name) => {
    if (name === 'Retry-After') return '120';
    if (name === 'x-ms-ratelimit-retry-after') return '340458';
    if (name === 'x-ms-ratelimit-reset') return '1792121878';
    if (name === 'x-ms-ratelimit-limit') return '0';
    return null;
  }, nowMs);
  assert.equal(retryAfterWins.retry_after_ms, 120_000);
  assert.equal(retryAfterWins.blocked_until_ms, nowMs + 120_000);
  assert.equal(retryAfterWins.kind, 'account_quota');

  const none = policy.edgeBlockFromHeaders(() => null, nowMs);
  assert.equal(none.retry_after_ms, 60_000);
  assert.equal(none.blocked_until_ms, nowMs + 60_000);
  assert.equal(none.kind, 'unknown');
});

test('Retry-After HTTP-date and x-ms-ratelimit-reset epoch are both understood', () => {
  const policy = loadReconnectPolicy();
  const nowMs = Date.parse('2026-10-12T05:03:40Z');
  const httpDate = policy.edgeBlockFromHeaders(
    (name) => (name === 'Retry-After' ? 'Mon, 12 Oct 2026 05:10:40 GMT' : null),
    nowMs,
  );
  assert.equal(httpDate.retry_after_ms, 7 * 60_000);
  assert.equal(httpDate.blocked_until_ms, nowMs + 7 * 60_000);

  const resetOnly = policy.edgeBlockFromHeaders(
    (name) => (name === 'x-ms-ratelimit-reset' ? '1792121878' : null),
    nowMs,
  );
  assert.equal(resetOnly.blocked_until_ms, 1792121878000);
  assert.equal(resetOnly.retry_after_ms, 1792121878000 - nowMs);

  const resetInPast = policy.edgeBlockFromHeaders(
    (name) => (name === 'x-ms-ratelimit-reset' ? '1' : null),
    nowMs,
  );
  assert.equal(resetInPast.retry_after_ms, 60_000, 'a stale reset header falls through to the 60 s default');
});

test('garbage headers never produce a NaN or negative window', () => {
  const policy = loadReconnectPolicy();
  const nowMs = Date.parse('2026-10-12T05:03:40Z');
  const block = policy.edgeBlockFromHeaders((name) => {
    if (name === 'x-ms-ratelimit-retry-after') return 'soon';
    if (name === 'Retry-After') return 'maybe';
    return null;
  }, nowMs);
  assert.equal(block.retry_after_ms, 60_000);
  assert.ok(Number.isFinite(block.blocked_until_ms));
  assert.ok(block.blocked_until_ms >= nowMs);
});

test('review error copy: machine_unreachable names the box (either error shape), else the code table', () => {
  assert.equal(core.machineRefusalText({ code: 'machine_unreachable', body: { machineName: 'Box One' } }), 'Box One is unreachable. Retry when ready.');
  assert.equal(core.machineRefusalText({ body: { code: 'machine_unreachable' } }), 'The machine that owns this session is unreachable. Retry when ready.');
  assert.equal(core.machineRefusalText({ code: 'step_up_required' }), '');
  assert.equal(core.machineRefusalText(null), '');
  assert.equal(core.reviewErrorMessage({ code: 'machine_unreachable', machineName: 'Box Two' }), 'Box Two is unreachable. Retry when ready.');
  // The passkey step-up ceremony is gone (2026-12-01): `step_up_required` is no longer special-cased, so
  // the review path falls through to its generic line instead of offering a passkey prompt.
  assert.equal(core.reviewErrorMessage({ code: 'step_up_required' }), 'Failed to load review');
  assert.doesNotMatch(core.reviewErrorMessage({ code: 'step_up_required' }), /passkey/i);
  assert.equal(core.reviewErrorMessage({ code: 'loopback_only' }), 'This review action is only available on the computer running CTM.');
  assert.equal(core.reviewErrorMessage({ status: 401, message: 'x' }), 'Sign in again to review.');
  assert.equal(core.reviewErrorMessage({ message: 'boom' }), 'boom');
  assert.equal(core.reviewErrorMessage(undefined), 'Failed to load review');
  assert.equal(core.reviewErrorCode({ message: 'HTTP 500' }), 'HTTP 500');
  assert.equal(core.reviewErrorCode(null), '');
});

test('connection presentation preserves unblocked kinds, labels and authentication actions', () => {
  // The `secure` kind and its "Verified" label were retired 12-01 with the passkey step-up (app.js
  // liveConnectionKind() now returns only 'live' or 'offline'), so no case pins them here.
  const cases = [
    { kind: 'live', label: 'Live', requiresAuth: false },
    { kind: 'offline', label: 'Offline', requiresAuth: true },
    { kind: 'stale', label: 'Stale', requiresAuth: false },
    { kind: 'stale', text: 'Retrying', label: 'Retrying', requiresAuth: false },
    { kind: 'live', text: 'Sign in', label: 'Sign in', requiresAuth: true },
    { kind: 'stale', text: 'Locked', label: 'Locked', requiresAuth: true },
    { kind: 'live', text: 'Tunnel blocked', label: 'Tunnel blocked', requiresAuth: false },
    { kind: 'live', text: '', label: 'Live', requiresAuth: false },
  ];
  for (const policy of [require('../public/m/reconnect-policy'), loadReconnectPolicy()]) {
    for (const authenticated of [false, true]) {
      for (const entry of cases) {
        const input = Object.freeze({ kind: entry.kind, text: entry.text, authenticated, edgeBlocked: false });
        assert.deepEqual({ ...policy.connectionPresentation(input) }, {
          kind: entry.kind, label: entry.label, needsAuth: entry.requiresAuth && !authenticated,
        });
      }
    }
  }
});

test('active edge-block presentation wins over retries and success, then clears without retained state', () => {
  for (const policy of [require('../public/m/reconnect-policy'), loadReconnectPolicy()]) {
    for (const kind of ['live', 'secure', 'stale', 'offline']) {
      for (const [text, unverifiedLabel, verifiedLabel] of [
        ['Live', 'Tunnel blocked', 'Tunnel blocked'],
        ['Verified', 'Tunnel blocked', 'Tunnel blocked'],
        ['Retrying', 'Tunnel blocked', 'Tunnel blocked'],
        ['Sign in', 'Sign in', 'Tunnel blocked'],
        ['Locked', 'Locked', 'Tunnel blocked'],
      ]) {
        for (const authenticated of [false, true]) {
          const input = Object.freeze({ kind, text, authenticated, edgeBlocked: true });
          assert.deepEqual({ ...policy.connectionPresentation(input) }, {
            kind: 'offline', label: authenticated ? verifiedLabel : unverifiedLabel, needsAuth: !authenticated,
          });
        }
      }
    }
    assert.deepEqual({ ...policy.connectionPresentation({ kind: 'live', authenticated: true, edgeBlocked: false }) }, {
      kind: 'live', label: 'Live', needsAuth: false,
    });
  }
});

test('an absent verified identity keeps its explicit auth label while transport remains edge-blocked', () => {
  for (const policy of [require('../public/m/reconnect-policy'), loadReconnectPolicy()]) {
    for (const authenticated of [undefined, null]) {
      for (const text of ['Locked', 'Sign in']) {
        assert.deepEqual({ ...policy.connectionPresentation(Object.freeze({ kind: 'offline', text, authenticated, edgeBlocked: true })) }, {
          kind: 'offline', label: text, needsAuth: true,
        });
      }
    }
  }
});
