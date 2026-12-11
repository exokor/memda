'use strict';

// An
// unmapped Claude tool returns a pass-through ("no decision / native prompt") body
// instead of a kernel run on command:''.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const approvalHook = require('../lib/approval-hook');

describe('resolveClaudeApprovalHookResponse — unmapped tool pass-through', () => {
  test('PreToolUse: unmapped context -> pass-through, no hookSpecificOutput, decision ignored', async () => {
    const context = approvalHook.contextFromHookPayload({ tool_name: 'FutureTool', tool_input: {} });
    assert.equal(context.unmapped, true);
    const result = await resolveClaudeApprovalHookResponse({
      context,
      // A poisoned decision object — if this were ever consulted, the assertions below
      // would fail; proves the branch short-circuits before touching `decision`.
      decision: { decision: 'ask', decidedBy: 'blocklist', reason: 'should never be read' },
      session: { id: 'sess-1' },
      payload: { tool_name: 'FutureTool' },
      park: async () => { throw new Error('park() must never be called for an unmapped tool'); },
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
  });

  test('PermissionRequest event: unmapped context -> pass-through too', async () => {
    const context = {
      ...approvalHook.contextFromHookPayload({ tool_name: 'FutureTool', tool_input: {} }),
      hookEventName: 'PermissionRequest',
    };
    const result = await resolveClaudeApprovalHookResponse({
      context,
      decision: { decision: 'allow' },
      session: { id: 'sess-1' },
      payload: { tool_name: 'FutureTool' },
      permissionRequestReview: false,
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
  });

  test('a mapped tool is unaffected (still runs the normal PreToolUse mapping)', async () => {
    const context = approvalHook.contextFromHookPayload({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.equal(context.unmapped, false);
    const result = await resolveClaudeApprovalHookResponse({
      context,
      decision: { decision: 'allow', reason: 'auto' },
      session: { id: 'sess-1' },
      payload: { tool_name: 'Bash' },
    });
    assert.equal(result.route, 'allow');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecision, 'allow');
  });
});

describe('resolveClaudeApprovalHookResponse — permission_mode honouring (PreToolUse only)', () => {
  function preToolUseContext(overrides = {}) {
    return {
      ...approvalHook.contextFromHookPayload({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
      ...overrides,
    };
  }

  test('auto + verifier-ask -> {} body, route pass, park() NOT called, reasonCode deferred_to_native_mode', async () => {
    let parkCalled = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: preToolUseContext({ permissionMode: 'auto' }),
      decision: { decision: 'ask', decidedBy: 'verifier', reason: 'needs review' },
      session: { id: 'sess-auto' },
      payload: { tool_name: 'Bash' },
      park: async () => { parkCalled = true; return 'ask'; },
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(result.parked, false);
    assert.equal(result.reasonCode, 'deferred_to_native_mode');
    assert.equal(parkCalled, false, 'park() must never be invoked when the mode defers');
  });

  for (const mode of ['acceptEdits', 'dontAsk']) {
    test(`variant: ${mode} + heuristic-ask -> also pass, no park`, async () => {
      let parkCalled = false;
      const result = await resolveClaudeApprovalHookResponse({
        context: preToolUseContext({ permissionMode: mode }),
        decision: { decision: 'ask', decidedBy: 'heuristic', reason: 'looks risky' },
        session: { id: 'sess-x' },
        payload: { tool_name: 'Bash' },
        park: async () => { parkCalled = true; return 'ask'; },
      });
      assert.equal(result.route, 'pass');
      assert.equal(result.reasonCode, 'deferred_to_native_mode');
      assert.equal(parkCalled, false);
    });
  }

  test('bypassPermissions + non-objective ask -> allow body, reasonCode bypass_mode_allow, no park', async () => {
    let parkCalled = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: preToolUseContext({ permissionMode: 'bypassPermissions' }),
      decision: { decision: 'ask', decidedBy: 'verifier', reason: 'needs review' },
      session: { id: 'sess-bypass' },
      payload: { tool_name: 'Bash' },
      park: async () => { parkCalled = true; return 'ask'; },
    });
    assert.equal(result.route, 'allow');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(result.reasonCode, 'bypass_mode_allow');
    assert.equal(parkCalled, false);
  });

  test('default mode + non-objective ask -> park() IS called', async () => {
    let parkCalled = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: preToolUseContext({ permissionMode: 'default' }),
      decision: { decision: 'ask', decidedBy: 'verifier', reason: 'needs review' },
      session: { id: 'sess-default' },
      payload: { tool_name: 'Bash' },
      park: async () => { parkCalled = true; return 'allow'; },
    });
    assert.equal(parkCalled, true);
    assert.equal(result.route, 'allow');
    assert.equal(result.parked, true);
  });

  test('blocklist deny is unaffected by permission_mode in all six modes', async () => {
    for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) {
      let parkCalled = false;
      const result = await resolveClaudeApprovalHookResponse({
        context: preToolUseContext({ permissionMode: mode }),
        decision: { decision: 'ask', decidedBy: 'blocklist', reason: 'dangerous' },
        session: { id: 'sess-deny' },
        payload: { tool_name: 'Bash' },
        park: async () => { parkCalled = true; return 'ask'; },
      });
      assert.equal(result.route, 'deny', `mode=${mode}`);
      assert.equal(result.responseBody.hookSpecificOutput.permissionDecision, 'deny', `mode=${mode}`);
      assert.equal(parkCalled, false, `mode=${mode}: deny never parks`);
    }
  });

  test('protected_path_write is never deferred/bypassed in any mode, including bypassPermissions', async () => {
    for (const mode of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) {
      let parkCalled = false;
      const result = await resolveClaudeApprovalHookResponse({
        context: preToolUseContext({ permissionMode: mode }),
        decision: {
          decision: 'ask', decidedBy: 'heuristic', reasonCode: 'protected_path_write',
          reason: 'Writes a protected path — needs review',
        },
        session: { id: 'sess-protected' },
        payload: { tool_name: 'Write' },
        park: async () => { parkCalled = true; return 'allow'; },
      });
      assert.equal(parkCalled, true, `mode=${mode}: protected_path_write must always park`);
      assert.equal(result.route, 'allow', `mode=${mode}`);
      assert.equal(result.parked, true, `mode=${mode}`);
    }
  });

  test('an always_ask permission-rules match still parks even in auto mode', async () => {
    let parkCalled = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: preToolUseContext({ permissionMode: 'auto' }),
      decision: { decision: 'ask', decidedBy: 'permission-rules', reason: 'Matched an always_ask rule' },
      session: { id: 'sess-rules' },
      payload: { tool_name: 'Bash' },
      park: async () => { parkCalled = true; return 'deny'; },
    });
    assert.equal(parkCalled, true, 'an ask rule still prompts, matching Claude\'s own semantics');
    assert.equal(result.route, 'deny');
    assert.equal(result.parked, true);
  });

  test('allow decisions are unaffected by permission_mode (no mode branch consulted)', async () => {
    const result = await resolveClaudeApprovalHookResponse({
      context: preToolUseContext({ permissionMode: 'default' }),
      decision: { decision: 'allow', reason: 'auto-approved' },
      session: { id: 'sess-allow' },
      payload: { tool_name: 'Bash' },
    });
    assert.equal(result.route, 'allow');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecisionReason, 'auto-approved');
  });
});

describe('resolveClaudeApprovalHookResponse — AskUserQuestion PermissionRequest channel', () => {
  const QUESTIONS = [{
    question: 'Which topping?', header: 'Topping', multiSelect: false,
    options: [{ label: 'Cheese', description: 'melty' }],
  }];
  // AskUserQuestion is deliberately UNMAPPED — the question channel sits ahead of that
  // short-circuit, so the context carries `unmapped: true` in every case below.
  const askContext = (eventName = 'PermissionRequest') => ({
    ...approvalHook.contextFromHookPayload({ tool_name: 'AskUserQuestion', tool_input: { questions: QUESTIONS } }),
    hookEventName: eventName,
  });
  const payload = { tool_name: 'AskUserQuestion', tool_input: { questions: QUESTIONS } };

  test('an answered park -> route allow with the updatedInput body, parked true', async () => {
    let handoff = null;
    const result = await resolveClaudeApprovalHookResponse({
      context: askContext(),
      decision: { decision: 'ask', decidedBy: 'unmapped_tool' }, // must never be consulted
      session: { id: 'sess-q' },
      payload,
      questionPark: async (questions) => { handoff = questions; return { answers: { 'Which topping?': 'Cheese' } }; },
    });
    assert.deepEqual(handoff, QUESTIONS, 'the parsed questions are handed to the park');
    assert.equal(result.route, 'allow');
    assert.equal(result.parked, true);
    assert.deepEqual(result.responseBody, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: { questions: QUESTIONS, answers: { 'Which topping?': 'Cheese' } },
        },
      },
    });
  });

  test("a terminal-first / deadline park ('pass' or 'ask') -> route pass, {} body, parked true", async () => {
    for (const resolution of ['pass', 'ask']) {
      const result = await resolveClaudeApprovalHookResponse({
        context: askContext(),
        decision: { decision: 'ask' },
        session: { id: 'sess-q' },
        payload,
        questionPark: async () => resolution,
      });
      assert.equal(result.route, 'pass', `resolution=${resolution}`);
      assert.deepEqual(result.responseBody, {}, `resolution=${resolution}`);
      assert.equal(result.parked, true, `resolution=${resolution}`);
    }
  });

  test('allow is NEVER emitted without answers (a truthy non-answer resolution passes)', async () => {
    for (const resolution of ['pass', 'ask', {}, null, undefined, 0]) {
      const result = await resolveClaudeApprovalHookResponse({
        context: askContext(), decision: {}, session: { id: 'sess-q' }, payload,
        questionPark: async () => resolution,
      });
      assert.notEqual(result.route, 'allow', `resolution=${JSON.stringify(resolution)}`);
      assert.deepEqual(result.responseBody, {});
    }
  });

  test('no questionPark (a TL / headless session) -> pass, {} body, parked false, never called', async () => {
    const result = await resolveClaudeApprovalHookResponse({
      context: askContext(),
      decision: { decision: 'ask' },
      session: { id: 'sess-tl' },
      payload,
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(result.parked, false);
  });

  test('a PreToolUse AskUserQuestion keeps the unmapped pass-through and never parks', async () => {
    let called = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: askContext('PreToolUse'),
      decision: { decision: 'ask' },
      session: { id: 'sess-pre' },
      payload,
      questionPark: async () => { called = true; return { answers: {} }; },
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(result.parked, false);
    assert.equal(called, false, 'PreToolUse AskUserQuestion must not reach the question park');
  });

  test('a PermissionRequest AskUserQuestion CTM cannot name (no session) -> pass, parked false', async () => {
    let called = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: askContext(),
      decision: {},
      session: null,
      payload,
      questionPark: async () => { called = true; return { answers: {} }; },
    });
    assert.equal(result.route, 'pass');
    assert.equal(result.parked, false);
    assert.equal(called, false);
  });

  test('a malformed question payload (not a 1..4 array) -> pass, parked false, never parked', async () => {
    let called = false;
    const result = await resolveClaudeApprovalHookResponse({
      context: askContext(),
      decision: {},
      session: { id: 'sess-q' },
      payload: { tool_name: 'AskUserQuestion', tool_input: { questions: [] } },
      questionPark: async () => { called = true; return { answers: {} }; },
    });
    assert.equal(result.route, 'pass');
    assert.equal(result.parked, false);
    assert.equal(called, false);
  });
});

describe('extracted permissions route wiring — the terminal-first seam lives in the handler', () => {
  test('handleApprovalHook releases a live question park when the terminal takes over', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'permissions.js'), 'utf8');
    assert.match(source, /approvalHook\.resolveQuestionPark\(/);
    assert.match(source, /approvalHook\.parkQuestion\(/);
  });
});

describe('extracted permissions route wiring', () => {
  test('the /api/approval/hook route skips decideApproval for an unmapped tool and logs once per tool name', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'permissions.js'), 'utf8');
    assert.match(source, /context\.unmapped/);
    assert.match(source, /_unmappedApprovalHookToolsLogged/);
    assert.match(source, /approvalHook\.UNMAPPED_TOOL_REASON_CODE/);
  });

  test('UNMAPPED_TOOL_REASON_CODE is a real, closed-enum reason code', () => {
    assert.equal(approvalHook.UNMAPPED_TOOL_REASON_CODE, 'provider_not_approved');
    const { isApprovalReason } = require('../lib/approval-reason-codes');
    assert.equal(isApprovalReason(approvalHook.UNMAPPED_TOOL_REASON_CODE), true);
  });
});
