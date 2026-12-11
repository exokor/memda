'use strict';

// Source-scan
// wiring test (pattern: tests/wake-paint-capability.test.js) pinning that the two new
// client-diag beacons are actually shipped and wired
// from the right call sites, so a later refactor can't silently drop the emitter without
// breaking a test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const STREAM_VIEW_PATH = path.join(__dirname, '..', 'public', 'js', 'stream-view.js');
function readStreamView() {
  return fs.readFileSync(STREAM_VIEW_PATH, 'utf8');
}

test('conversation-blank beacon emitter exists and is armed from _primeConversationView', () => {
  const src = readStreamView();
  assert.match(
    src,
    /function _armConversationBlankBeacon\(sessionId, convView\)/,
    'expected _armConversationBlankBeacon() in stream-view.js',
  );
  assert.match(
    src,
    /_sendClientDiagBeacon\(sessionId, 'conversation-blank', \{/,
    'expected the conversation-blank client-diag beacon to be sent with event name ' +
    "'conversation-blank'",
  );
  const fnMatch = src.match(
    /async function _primeConversationView\(sessionId, convView, opts\)\s*\{[\s\S]*?\n}\n/,
  );
  assert.ok(fnMatch, 'expected to find _primeConversationView() in stream-view.js');
  assert.match(
    fnMatch[0],
    /_armConversationBlankBeacon\(sessionId, convView\);/,
    '_primeConversationView must arm the conversation-blank beacon when the Conv view opens',
  );
});

test('conversation-blank beacon is a single setTimeout per open, cleared on view switch', () => {
  const src = readStreamView();
  const armMatch = src.match(/function _armConversationBlankBeacon\(sessionId, convView\)\s*\{[\s\S]*?\n}\n/);
  assert.ok(armMatch, 'expected to find _armConversationBlankBeacon()');
  const setTimeoutCalls = armMatch[0].match(/setTimeout\(/g) || [];
  assert.equal(setTimeoutCalls.length, 1, 'expected exactly one setTimeout per arm — no recurring timer');
  assert.match(
    src,
    /if \(view !== 'conversation'\) _clearConversationBlankBeacon\(sessionId\);/,
    'setSessionView must clear the pending blank beacon when switching away from conversation',
  );
});

// Pin the
// client-side wiring so a later refactor can't silently drop the transient-retry law.

test('_applyConversationPage has a transient arm and gates the empty state on coverage.authoritative', () => {
  const src = readStreamView();
  const fnMatch = src.match(
    /async function _applyConversationPage\(sessionId, convView, page, token, options = \{\}\)\s*\{[\s\S]*?\n}\n/,
  );
  assert.ok(fnMatch, 'expected to find _applyConversationPage() in stream-view.js');
  const body = fnMatch[0];
  assert.match(
    body,
    /if \(page\?\.transient\) \{/,
    '_applyConversationPage must short-circuit on page.transient before any merge/render',
  );
  assert.match(
    body,
    /_armConversationTransientRetry\(sessionId, convView, delayMs\)/,
    '_applyConversationPage must arm the transient retry ladder for a degraded/pending page',
  );
  assert.match(
    body,
    /if \((?:events|windowTurnCount)(?:\.length)? === 0[^)]*&&[^)]*coverage(?:\??)\.authoritative/,
    'the "No transcript messages found" branch must gate on page.coverage.authoritative',
  );
});

test('setSessionView clears the transient retry timer when leaving the conversation view', () => {
  const src = readStreamView();
  assert.match(
    src,
    /if \(view !== 'conversation'\) _resetConversationTransientRetry\(sessionId\);/,
    'setSessionView must clear the pending transient retry when switching away from conversation',
  );
});

test('_conversationViewHasRenderableContent excludes the false-empty state like it excludes loading', () => {
  const src = readStreamView();
  const fnMatch = src.match(/function _conversationViewHasRenderableContent\(convView\)\s*\{[\s\S]*?\n}\n/);
  assert.ok(fnMatch, 'expected to find _conversationViewHasRenderableContent() in stream-view.js');
  assert.match(
    fnMatch[0],
    /if \(child\.dataset\?\.conversationState === 'empty'\) return false;/,
    'a rendered empty state must not count as renderable content, or it would latch out future primes',
  );
});
