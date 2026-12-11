'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const hook = require('../lib/approval-hook');

// Previously, permission-request mode silently narrowed PreToolUse to the bare string 'Bash'. That
// narrowing is now an EXPLICIT, independently-set flag (CTM_APPROVAL_PRETOOLUSE_MATCHER);
// with it unset, PreToolUse gets the SAME full matcher as PermissionRequest.
test('PermissionRequest mode installs the full matcher on PreToolUse by default', () => {
  const settings = JSON.parse(hook.buildClaudeHookSettings(4341, {
    token: 'session-token',
    permissionRequest: true,
  }));
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.equal(settings.hooks.PreToolUse[0].matcher, hook.DEFAULT_MATCHER);
  assert.equal(settings.hooks.PermissionRequest.length, 1);
  assert.equal(settings.hooks.PermissionRequest[0].matcher, hook.DEFAULT_MATCHER);
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    const native = settings.hooks[event][0].hooks[0];
    // 2026-11-30: the hook is a `type: 'command'` entry running the client, not a `type: 'http'`
    // entry. Claude treats ANY http-hook failure as non-blocking, so a CTM restart let the
    // command run anyway (`connect ECONNREFUSED 127.0.0.1:3456`). The wire assertions below are
    // the same contract as before, just carried on the command line the client parses.
    assert.equal(native.type, 'command');
    assert.equal(native.url, undefined, 'no transport url — the client owns the transport');
    assert.equal(native.headers, undefined, 'no headers — the bearer token rides the command line');
    assert.ok(native.command.includes(hook.APPROVAL_HOOK_CLIENT), 'the command runs the hook client');
    assert.ok(native.command.includes('--port 4341'), 'the client is told which CTM port to ask');
    assert.ok(native.command.includes("--path '/api/approval/hook'"), 'the client is told which path to post');
    assert.ok(native.command.includes("--token 'session-token'"), 'the session token rides the command line');
    assert.ok(native.command.includes('--timeout-ms 595000'), 'the long poll outlives the park deadline');
    assert.equal(native.timeout, 600, 'the hook budget outlives the park deadline');
  }
  // Both events carry the SAME hook entry — the matcher is the only thing pinned here.
  assert.deepEqual(settings.hooks.PreToolUse[0].hooks, settings.hooks.PermissionRequest[0].hooks);
});

test('an explicit CTM_APPROVAL_PRETOOLUSE_MATCHER can still narrow PreToolUse (opt-in, not implicit)', () => {
  const settings = JSON.parse(hook.buildClaudeHookSettings(4341, {
    token: 'session-token',
    permissionRequest: true,
    matcher: hook.pretoolUseMatcher({ CTM_APPROVAL_PRETOOLUSE_MATCHER: 'Bash' }),
  }));
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash');
  assert.equal(settings.hooks.PermissionRequest[0].matcher, 'Bash');
});

test('pretoolUseMatcher: unset / blank -> full DEFAULT_MATCHER', () => {
  assert.equal(hook.pretoolUseMatcher({}), hook.DEFAULT_MATCHER);
  assert.equal(hook.pretoolUseMatcher({ CTM_APPROVAL_PRETOOLUSE_MATCHER: '' }), hook.DEFAULT_MATCHER);
  assert.equal(hook.pretoolUseMatcher({ CTM_APPROVAL_PRETOOLUSE_MATCHER: '   ' }), hook.DEFAULT_MATCHER);
});

test('pretoolUseMatcher: explicit value overrides the default', () => {
  assert.equal(hook.pretoolUseMatcher({ CTM_APPROVAL_PRETOOLUSE_MATCHER: 'Bash|Edit' }), 'Bash|Edit');
});

test('resolve-launch-params passes the explicit matcher, not an implicit permission-request narrowing', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'create', 'resolve-launch-params.js'), 'utf8');
  assert.match(source, /matcher:\s*approvalHook\.pretoolUseMatcher\(process\.env\)/);
});

test('PermissionRequest output follows the official allow/deny union', () => {
  assert.deepEqual(hook.permissionRequestHookResponseBody(
    hook.mapDecisionToPermissionRequestOutput({ decision: 'allow' }),
  ), {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    },
  });
  assert.deepEqual(hook.permissionRequestHookResponseBody(
    hook.mapDecisionToPermissionRequestOutput({
      decision: 'ask', decidedBy: 'blocklist', reason: 'hard floor',
    }),
  ), {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'hard floor', interrupt: true },
    },
  });
});

test('native permission suggestions are echoed only when explicitly selected', () => {
  const suggestions = [{
    type: 'addRules', behavior: 'allow', destination: 'localSettings',
    rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
  }];
  const none = hook.mapDecisionToPermissionRequestOutput({ decision: 'allow' }, {
    permissionSuggestions: suggestions,
  });
  assert.equal(none.decision.updatedPermissions, undefined);

  const selected = hook.mapDecisionToPermissionRequestOutput({ decision: 'allow' }, {
    permissionSuggestions: suggestions,
    selectedSuggestionIndex: 0,
  });
  assert.deepEqual(selected.decision.updatedPermissions, suggestions);
});

test('safe PreToolUse floor emits no decision while a hard floor denies', () => {
  assert.deepEqual(hook.mapDecisionToPreToolFloorOutput({ decision: 'allow' }), {});
  assert.deepEqual(hook.mapDecisionToPreToolFloorOutput({
    decision: 'ask', decidedBy: 'blocklist', reason: 'blocked',
  }), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'blocked',
    },
  });
});

test('PermissionRequest payload preserves bounded native suggestions in live context', () => {
  const suggestions = Array.from({ length: 20 }, (_, index) => ({
    type: 'addRules', behavior: 'allow', destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: `fixture-${index}` }],
  }));
  const context = hook.contextFromHookPayload({
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    permission_suggestions: suggestions,
  });
  assert.equal(context.hookEventName, 'PermissionRequest');
  assert.equal(context.permissionSuggestions.length, 8);
  assert.equal(context.command, 'npm test');
});

test('PermissionRequest rollout is default off, explicit on, and wired through launch and route handling', () => {
  assert.equal(hook.permissionRequestEnabled({}), false);
  assert.equal(hook.permissionRequestEnabled({ CTM_APPROVAL_HOOK: 'permission-request' }), true);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'create', 'resolve-launch-params.js'), 'utf8');
  assert.match(source, /permissionRequest:\s*approvalHook\.permissionRequestEnabled\(process\.env\)/);
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /resolveClaudeApprovalHookResponse/);
  const route = fs.readFileSync(path.join(__dirname, '..', 'lib', 'claude-approval-hook-route.js'), 'utf8');
  assert.match(route, /context\.hookEventName === 'PermissionRequest'/);
  assert.match(route, /permissionRequestHookResponseBody/);
  assert.match(route, /mapDecisionToPreToolFloorOutput/);
});
