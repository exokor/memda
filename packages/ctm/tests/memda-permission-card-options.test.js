'use strict';

// The client approval card must render ONLY the options the
// permission_request event actually carries (e.g. a destructive ask sends
// approvalOptions: ['allow_once','deny'] — no "always" escalation), and fall
// back to the full four-action set when the field is absent/empty so
// unlisted asks and legacy events keep rendering unchanged.
//
// Full click-through/DOM rendering is covered by browser verification
// (memda-session.js public/ is a boot snapshot — this change is
// restart-gated on primary). This test exercises the pure option->button
// mapping (`_permissionCardActionsForTest`, exported for testing) directly,
// and is paired with the server-side end-to-end test in
// packages/agent/tests/coding-interactive-permission.test.js that asserts the
// `permission_request` event actually carries `approvalOptions` for a
// destructive ask.

const test = require('node:test');
const assert = require('node:assert/strict');

// memda-session.js is loaded as a browser global (window.MemdaSession IIFE),
// not a CommonJS module — it references `window`/`document` at load time
// (event listener wiring etc.), so provide a minimal shim before requiring it.
global.window = global.window || global;
if (!global.document) {
  global.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
    createElement: () => ({
      style: {}, classList: { add: () => {}, remove: () => {}, contains: () => false },
      setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {},
    }),
  };
}

// The file assigns to window.MemdaSession (browser global), not
// module.exports — pull it off the shimmed window after requiring it.
require('../public/js/memda-history-request-registry.js');
require('../public/js/memda-history-operation-controller.js');
require('../public/js/memda-session-runtime-helpers.js');
require('../public/js/memda-session.js');
const MemdaSession = global.window.MemdaSession;
const permissionCardActions = MemdaSession._permissionCardActionsForTest;
const permissionAckResolvedLabel = MemdaSession._permissionAckResolvedLabelForTest;
const permissionViewModel = MemdaSession._permissionViewModelForTest;

test('permissionCardActions exists for testing', () => {
  assert.equal(typeof permissionCardActions, 'function');
});

test('refused standing rule is rendered truthfully as an allow-once outcome', () => {
  assert.equal(permissionAckResolvedLabel({
    persistRefused: true,
    persistMessage: 'Ran once — cannot be saved as an always rule (persist_ban).',
  }), 'Ran once — cannot be saved as an always rule (persist_ban).');
  assert.equal(permissionAckResolvedLabel({ persistRefused: false }), '');
});

test('destructive ask (approvalOptions: allow_once/deny) renders only those two actions', () => {
  const actions = permissionCardActions({
    tool: 'run_shell',
    approvalOptions: ['allow_once', 'deny'],
  });
  assert.deepEqual(actions.map((a) => a.action), ['allow_once', 'deny']);
});

test('absent approvalOptions falls back to the full four-action set (no regression)', () => {
  const actions = permissionCardActions({ tool: 'run_shell' });
  assert.deepEqual(actions.map((a) => a.action), [
    'allow_once', 'allow_always_project', 'allow_always_user', 'deny',
  ]);
});

test('empty approvalOptions array falls back to the full four-action set', () => {
  const actions = permissionCardActions({ tool: 'run_shell', approvalOptions: [] });
  assert.deepEqual(actions.map((a) => a.action), [
    'allow_once', 'allow_always_project', 'allow_always_user', 'deny',
  ]);
});

test('schema-v2 empty or malformed approvalOptions fail closed with no actions', () => {
  assert.deepEqual(permissionCardActions({ schemaVersion: 2, approvalOptions: [] }), []);
  assert.deepEqual(permissionCardActions({ schemaVersion: 2, approvalOptions: ['not_a_real_option'] }), []);
});

test('permission view model owns actions, identity, revision, and state', () => {
  assert.deepEqual(permissionViewModel({
    schemaVersion: 2,
    permId: 'perm-1',
    approvalOptions: ['allow_once', 'deny'],
    reason: 'Inline generated source requires review',
    reasonCode: 'inline_generated_source',
    state: 'awaiting_user',
    stateRevision: 4,
    intent: {
      ctmViewSessionId: 'ctm-1', memdaSessionId: 'memda-1', providerTurnId: 'turn-1',
      runtimeTurnId: 'runtime-1', toolCallId: 'tool-1', intentHash: 'hash', revision: 1,
    },
  }), {
    schemaVersion: 2,
    requestId: 'perm-1',
    allowedActions: ['allow_once', 'deny'],
    reasonText: 'Inline generated source requires review',
    reasonCode: 'inline_generated_source',
    state: 'awaiting_user',
    stateRevision: 4,
    identities: {
      ctmViewSessionId: 'ctm-1', memdaSessionId: 'memda-1', providerTurnId: 'turn-1',
      runtimeTurnId: 'runtime-1', toolCallId: 'tool-1',
    },
    intent: {
      ctmViewSessionId: 'ctm-1', memdaSessionId: 'memda-1', providerTurnId: 'turn-1',
      runtimeTurnId: 'runtime-1', toolCallId: 'tool-1', intentHash: 'hash', revision: 1,
    },
  });
});

test('sandbox_retry pre-shaped {action,label} approvalOptions still render unchanged (mirrors existing behavior)', () => {
  const actions = permissionCardActions({
    tool: 'run_shell',
    sandboxDenial: { blocked_path: '/outside/cache/file' },
    approvalOptions: [
      { action: 'retry_unsandboxed', label: 'Retry unsandboxed (this once)' },
      { action: 'add_writable_root', label: 'Add cache to writable roots' },
    ],
  });
  assert.deepEqual(actions.map((a) => a.action), ['retry_unsandboxed', 'add_writable_root', 'deny']);
});

test('sandbox_retry with no approvalOptions still offers deny only (matches pre-change behavior)', () => {
  const actions = permissionCardActions({
    tool: 'run_shell',
    sandboxDenial: { blocked_path: '/outside/cache/file' },
  });
  assert.deepEqual(actions.map((a) => a.action), ['deny']);
});

test('unrecognized option-name strings fall back to the full four-action set', () => {
  const actions = permissionCardActions({ tool: 'run_shell', approvalOptions: ['not_a_real_option'] });
  assert.deepEqual(actions.map((a) => a.action), [
    'allow_once', 'allow_always_project', 'allow_always_user', 'deny',
  ]);
});
