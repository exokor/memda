'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('../lib/approval-hook');

describe('buildClaudeHookSettings', () => {
  test('produces a valid PreToolUse command-hook settings JSON pointing at the client', () => {
    const json = h.buildClaudeHookSettings(3456);
    const s = JSON.parse(json);
    const group = s.hooks.PreToolUse[0];
    assert.equal(typeof group.matcher, 'string');
    const hook = group.hooks[0];
    assert.equal(hook.type, 'command');
    assert.equal(hook.url, undefined, 'no http url on the command shape');
    assert.ok(hook.command.includes(h.APPROVAL_HOOK_CLIENT), 'runs the client by absolute path');
    assert.ok(hook.command.includes('--port 3456'), 'port rides argv');
    assert.equal(hook.timeout, 600);
  });

  test('quotes a repo path containing spaces and apostrophes safely', () => {
    const quoted = h.shQuote("/tmp/a b/it's/here.js");
    assert.equal(quoted, `'/tmp/a b/it'\\''s/here.js'`);
  });

  test('the command never carries the CTM port as a URL and never prints the token on stdout', () => {
    const s = JSON.parse(h.buildClaudeHookSettings(3456, { token: 'tok-secret' }));
    const command = s.hooks.PreToolUse[0].hooks[0].command;
    // The token IS on the command line (it already rides the claude argv via --settings); it must
    // never be a separate http header and must never be written to stdout by the client.
    assert.ok(!('headers' in s.hooks.PreToolUse[0].hooks[0]), 'command hooks have no headers field');
    assert.ok(command.includes("--token 'tok-secret'"));
  });

  test('honors matcher / timeout / path overrides', () => {
    // timeoutSec must exceed PARK_DEADLINE_MS (590s) or buildClaudeHookSettings
    // throws — 700s here (was 30s) so this override test exercises a valid value.
    const s = JSON.parse(h.buildClaudeHookSettings(4500, { matcher: 'Bash', timeoutSec: 700, path: '/x' }));
    const hook = s.hooks.PreToolUse[0].hooks[0];
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Bash');
    assert.equal(hook.timeout, 700);
    assert.ok(hook.command.includes('--port 4500'));
    assert.ok(hook.command.includes("--path '/x'"));
  });

  test("the client's own HTTP timeout stays under the hook timeout (relationship)", () => {
    const s = JSON.parse(h.buildClaudeHookSettings(4500, { timeoutSec: 700 }));
    const command = s.hooks.PreToolUse[0].hooks[0].command;
    const ms = Number(/--timeout-ms (\d+)/.exec(command)[1]);
    assert.ok(ms < 700 * 1000, `client timeout ${ms}ms must stay under the 700s hook timeout`);
  });

  test('rejects an invalid port', () => {
    assert.throws(() => h.buildClaudeHookSettings(0));
    assert.throws(() => h.buildClaudeHookSettings('nope'));
  });

  test('carries the per-session bearer token through --token when given', () => {
    const s = JSON.parse(h.buildClaudeHookSettings(3456, { token: 'abc123' }));
    assert.ok(s.hooks.PreToolUse[0].hooks[0].command.includes("--token 'abc123'"));
  });

  test('omits --token when no token is given', () => {
    const s = JSON.parse(h.buildClaudeHookSettings(3456));
    assert.equal(s.hooks.PreToolUse[0].hooks[0].command.includes('--token'), false);
  });

  test('isSourceApprovalHookSettings recognises the command shape and keeps the legacy http shape', () => {
    const current = h.buildClaudeHookSettings(3456, { token: 'tt' });
    assert.equal(h.isSourceApprovalHookSettings(current, 'tt'), true);
    assert.equal(h.isSourceApprovalHookSettings(current, 'other'), false);
    assert.equal(h.isSourceApprovalHookSettings(current, ''), false);
    const legacy = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{
      type: 'http', url: 'http://127.0.0.1:3456/api/approval/hook',
      headers: { Authorization: 'Bearer tt' },
    }] }] } });
    assert.equal(h.isSourceApprovalHookSettings(legacy, 'tt'), true);
    assert.equal(h.isSourceApprovalHookSettings('not json', 'tt'), false);
  });

  test('no sandbox key by default (the sandbox is opt-in)', () => {
    const s = JSON.parse(h.buildClaudeHookSettings(3456));
    assert.equal(s.sandbox, undefined);
  });

  test('sandbox:true enables Claude\'s native bash sandbox', () => {
    const s = JSON.parse(h.buildClaudeHookSettings(3456, { sandbox: true }));
    assert.deepEqual(s.sandbox, { enabled: true });
  });

  test('sandbox object is passed through verbatim (custom config)', () => {
    const cfg = { enabled: true, filesystem: { allowWrite: ['/tmp/build'] } };
    const s = JSON.parse(h.buildClaudeHookSettings(3456, { sandbox: cfg }));
    assert.deepEqual(s.sandbox, cfg);
  });
});

describe('hookTokenOk', () => {
  test('no expected token -> always ok (backward-compatible)', () => {
    assert.equal(h.hookTokenOk('', 'anything'), true);
    assert.equal(h.hookTokenOk(null, undefined), true);
  });
  test('matching bearer token -> ok', () => {
    assert.equal(h.hookTokenOk('tok', 'Bearer tok'), true);
  });
  test('missing or wrong token -> rejected', () => {
    assert.equal(h.hookTokenOk('tok', ''), false);
    assert.equal(h.hookTokenOk('tok', 'Bearer nope'), false);
    assert.equal(h.hookTokenOk('tok', 'tok'), false); // missing "Bearer " prefix
    assert.equal(h.hookTokenOk('tok', undefined), false);
  });
});

describe('mapDecisionToHookOutput', () => {
  test('allow -> permissionDecision allow', () => {
    const o = h.mapDecisionToHookOutput({ decision: 'allow', reason: 'safe' });
    assert.equal(o._route, 'allow');
    assert.equal(o.permissionDecision, 'allow');
    assert.equal(o.permissionDecisionReason, 'safe');
  });

  test('blocklist ask -> permissionDecision deny (hard refuse)', () => {
    const o = h.mapDecisionToHookOutput({ decision: 'ask', decidedBy: 'blocklist', reason: 'rm -rf /' });
    assert.equal(o._route, 'deny');
    assert.equal(o.permissionDecision, 'deny');
  });

  test('non-blocklist ask -> permissionDecision ask (route to human)', () => {
    for (const decidedBy of ['verifier', 'user-deny', 'auto']) {
      const o = h.mapDecisionToHookOutput({ decision: 'ask', decidedBy, reason: 'review' });
      assert.equal(o._route, 'ask');
      assert.equal(o.permissionDecision, 'ask');
    }
  });

  test('fills a default reason when none given', () => {
    assert.match(h.mapDecisionToHookOutput({ decision: 'allow' }).permissionDecisionReason, /Auto-approved/);
    assert.match(h.mapDecisionToHookOutput({ decision: 'ask', decidedBy: 'blocklist' }).permissionDecisionReason, /[Bb]lock/);
  });
});

describe('hookResponseBody', () => {
  test('wraps output and strips the internal _route tag', () => {
    const body = h.hookResponseBody(h.mapDecisionToHookOutput({ decision: 'allow', reason: 'ok' }));
    assert.equal(body.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(body.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal('_route' in body.hookSpecificOutput, false);
  });
});

describe('createHookApprovalPark', () => {
  test('park() resolves to the human decision when resolve() is called', async () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    const p = park.park('s1', 'req1');
    assert.equal(park.has('s1'), true);
    assert.equal(park.size(), 1);
    park.resolve('s1', 'allow');
    assert.equal(await p, 'allow');
    assert.equal(park.has('s1'), false);
    assert.equal(park.size(), 0);
  });

  test('park() resolves to "ask" and fires onTimeout when the deadline elapses', async () => {
    let timedOut = null;
    // deterministic timer: invoke the callback synchronously
    const park = h.createHookApprovalPark({
      deadlineMs: 0,
      onTimeout: (sid, rid) => { timedOut = { sid, rid }; },
      setTimer: (fn) => { fn(); return { id: 1 }; },
      clearTimer: () => {},
    });
    const verdict = await park.park('s2', 'req2');
    assert.equal(verdict, 'ask');
    assert.deepEqual(timedOut, { sid: 's2', rid: 'req2' });
    assert.equal(park.has('s2'), false);
  });

  test('resolve() on an unknown session is a no-op returning null', () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    assert.equal(park.resolve('nope', 'allow'), null);
  });

  test('resolve() requires the expected request id when one is supplied', async () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    const pending = park.park('s-exact', 'req-current');
    assert.equal(park.resolve('s-exact', 'allow', 'req-stale'), null);
    assert.equal(park.has('s-exact'), true, 'a stale card cannot consume the current request');
    park.resolve('s-exact', 'deny', 'req-current');
    assert.equal(await pending, 'deny');
  });

  test('a second park() hands the prior request to "ask" (never double-park)', async () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    const first = park.park('s3', 'reqA');
    const second = park.park('s3', 'reqB'); // supersedes the first
    assert.equal(await first, 'ask');
    assert.equal(park.has('s3'), true);
    park.resolve('s3', 'deny');
    assert.equal(await second, 'deny');
  });

  test('deny resolves the parked promise to deny', async () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    const p = park.park('s4', 'req4');
    park.resolve('s4', 'deny');
    assert.equal(await p, 'deny');
  });

  test('the timeout for a superseded request does not clear the live one', async () => {
    // Capture timer callbacks so we can fire a STALE one after supersession.
    const timers = [];
    const park = h.createHookApprovalPark({
      deadlineMs: 0,
      onTimeout: () => {},
      setTimer: (fn) => { const t = { fn, id: timers.length }; timers.push(t); return t; },
      clearTimer: () => {},
    });
    const first = park.park('s5', 'reqOld');
    const second = park.park('s5', 'reqNew'); // supersedes; first already resolved 'ask'
    assert.equal(await first, 'ask');
    // Fire the STALE timer for reqOld — must NOT resolve/clear the live reqNew entry.
    timers[0].fn();
    assert.equal(park.has('s5'), true, 'live request survives a stale timer');
    park.resolve('s5', 'allow');
    assert.equal(await second, 'allow');
  });
});

describe('contextFromHookPayload', () => {
  test('Bash -> command string', () => {
    const c = h.contextFromHookPayload({ tool_name: 'Bash', tool_input: { command: 'grep -n "x" f' } });
    assert.equal(c.toolName, 'Bash command');
    assert.equal(c.command, 'grep -n "x" f');
    assert.equal(c.fullContext, 'grep -n "x" f');
  });

  test('Edit/Write/MultiEdit/Read -> file path; Grep -> pattern', () => {
    assert.equal(h.contextFromHookPayload({ tool_name: 'Edit', tool_input: { file_path: '/a/b.js' } }).command, '/a/b.js');
    assert.equal(h.contextFromHookPayload({ tool_name: 'Write', tool_input: { file_path: '/c.txt' } }).command, '/c.txt');
    // MultiEdit joins the map.
    assert.equal(h.contextFromHookPayload({ tool_name: 'MultiEdit', tool_input: { file_path: '/d/e.js' } }).command, '/d/e.js');
    assert.equal(h.contextFromHookPayload({ tool_name: 'MultiEdit', tool_input: { file_path: '/d/e.js' } }).toolName, 'MultiEdit');
    assert.equal(h.contextFromHookPayload({ tool_name: 'Grep', tool_input: { pattern: 'foo' } }).command, 'foo');
  });

  // an unmapped tool
  // must be FLAGGED so the caller can skip the kernel entirely, not just left
  // with an empty command that a decideApproval() cascade would still evaluate.
  test('unknown tool -> empty command, tool name preserved, unmapped:true', () => {
    const c = h.contextFromHookPayload({ tool_name: 'SomethingNew', tool_input: {} });
    assert.equal(c.toolName, 'SomethingNew');
    assert.equal(c.command, '');
    assert.equal(c.unmapped, true);
  });

  test('mapped/known tools are never flagged unmapped', () => {
    assert.equal(h.contextFromHookPayload({ tool_name: 'Bash', tool_input: { command: 'ls' } }).unmapped, false);
    assert.equal(h.contextFromHookPayload({ tool_name: 'Edit', tool_input: { file_path: '/a' } }).unmapped, false);
    assert.equal(h.contextFromHookPayload({ tool_name: 'mcp__docs__search', tool_input: {} }).unmapped, false);
    assert.equal(h.contextFromHookPayload({ tool_name: 'Artifact', tool_input: {} }).unmapped, false);
  });

  test('MCP tool -> tool name + serialized args as the command', () => {
    const c = h.contextFromHookPayload({
      tool_name: 'mcp__playwright__browser_navigate',
      tool_input: { url: 'http://example.test/login' },
    });
    assert.equal(c.toolName, 'mcp__playwright__browser_navigate');
    assert.match(c.command, /^mcp__playwright__browser_navigate /);
    assert.match(c.command, /example\.test/);
  });

  test('MCP tool with no args -> just the tool name', () => {
    const c = h.contextFromHookPayload({ tool_name: 'mcp__memda__brain_stats', tool_input: {} });
    assert.equal(c.command, 'mcp__memda__brain_stats');
  });

  test('plugin: tool is treated as MCP', () => {
    const c = h.contextFromHookPayload({ tool_name: 'plugin:playwright:navigate', tool_input: { url: 'x' } });
    assert.match(c.command, /plugin:playwright:navigate/);
  });

  test('Artifact -> command scoped to project cwd; file kept in files/fullContext', () => {
    const c = h.contextFromHookPayload({
      tool_name: 'Artifact',
      tool_input: { file_path: '/private/tmp/claude-501/x/scratchpad/org-chart.html' },
      cwd: '/Users/example/ws/team',
    });
    assert.equal(c.toolName, 'Artifact');
    // The durable trust key is the project dir, NOT the ephemeral scratchpad file,
    // so the suggested Artifact(<cwd>) rule and a future match key on the same value.
    assert.equal(c.command, '/Users/example/ws/team');
    assert.deepEqual(c.files, ['/private/tmp/claude-501/x/scratchpad/org-chart.html']);
    assert.equal(c.fullContext, '/private/tmp/claude-501/x/scratchpad/org-chart.html');
  });

  test('Artifact with no cwd -> falls back to the file path', () => {
    const c = h.contextFromHookPayload({ tool_name: 'Artifact', tool_input: { file_path: '/a/b.html' } });
    assert.equal(c.command, '/a/b.html');
  });
});

describe('DEFAULT_MATCHER', () => {
  test('covers MCP tools as well as the core file/shell tools', () => {
    assert.match(h.DEFAULT_MATCHER, /mcp__/);
    for (const t of ['Bash', 'Edit', 'Write', 'Read', 'Grep']) assert.match(h.DEFAULT_MATCHER, new RegExp(t));
    // the matcher is a usable regex that matches an MCP tool name
    assert.ok(new RegExp(h.DEFAULT_MATCHER).test('mcp__playwright__browser_click'));
    assert.ok(new RegExp(h.DEFAULT_MATCHER).test('Bash'));
  });
});

describe('escalationRecordFromPark (Pending-tab parity for hook parks)', () => {
  const parts = { title: 'rm -f /tmp/x.js', signature: 'rm <arg>' };
  const context = { toolName: 'Bash', command: 'rm -f /tmp/x.js', fullContext: 'Bash command\nrm -f /tmp/x.js', warning: 'w' };
  const decision = { decidedBy: 'blocklist', riskLevel: 'high', reason: 'Dangerous-command blocklist matched' };

  test('titles with the command, carries reason + signature, decision escalated', () => {
    const row = h.escalationRecordFromPark('sess-1', context, decision, 'rm -f /tmp/x.js', parts);
    assert.equal(row.decision, 'escalated');
    assert.equal(row.commandSummary, 'rm -f /tmp/x.js');     // command, not a reason label
    assert.equal(row.commandSignature, 'rm <arg>');
    assert.equal(row.decidedBy, 'blocklist');
    assert.equal(row.riskLevel, 'high');
    assert.match(row.reasoning, /blocklist matched/i);
    assert.equal(row.toolName, 'Bash');
  });

  test('falls back to the label and sane defaults when parts are missing', () => {
    const row = h.escalationRecordFromPark('sess-2', { command: 'foo' }, {}, 'foo --bar', null);
    assert.equal(row.commandSummary, 'foo --bar');
    assert.equal(row.decidedBy, 'hook');
    assert.equal(row.riskLevel, 'medium');
    assert.equal(row.commandSignature, '');
    assert.match(row.reasoning, /approval hook/i);
  });

  test('clamps fullContext to 2000 chars', () => {
    const big = 'x'.repeat(5000);
    const row = h.escalationRecordFromPark('s', { command: 'c', fullContext: big }, {}, 'c', { title: 'c' });
    assert.equal(row.fullContext.length, 2000);
  });
});

describe('createHookApprovalPark.pendingRequestId (Pending-tab live-park lookup)', () => {
  test('returns the live requestId for a parked session', () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    park.park('s6', 'req6');
    assert.equal(park.pendingRequestId('s6'), 'req6');
  });

  test('returns "" for a session with no live park', () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    assert.equal(park.pendingRequestId('nobody'), '');
  });

  test('reflects supersession and clears once resolved', async () => {
    const park = h.createHookApprovalPark({ deadlineMs: 100000 });
    park.park('s7', 'reqOld');
    park.park('s7', 'reqNew');
    assert.equal(park.pendingRequestId('s7'), 'reqNew');
    park.resolve('s7', 'allow');
    assert.equal(park.pendingRequestId('s7'), '');
  });
});

describe('resolveLiveHookParkAction (Pending-tab resolve → live hook park)', () => {
  test('approved on the live park row -> allow via hook:<requestId>', () => {
    const action = h.resolveLiveHookParkAction({
      rowId: 42, decision: 'approved', parkRowId: 42, parkRequestId: 'req-abc',
    });
    assert.deepEqual(action, { approvalId: 'hook:req-abc', decision: 'allow' });
  });

  test('denied on the live park row -> deny via hook:<requestId>', () => {
    const action = h.resolveLiveHookParkAction({
      rowId: 42, decision: 'denied', parkRowId: 42, parkRequestId: 'req-abc',
    });
    assert.deepEqual(action, { approvalId: 'hook:req-abc', decision: 'deny' });
  });

  test('null when there is no live park at all', () => {
    assert.equal(h.resolveLiveHookParkAction({
      rowId: 42, decision: 'approved', parkRowId: null, parkRequestId: '',
    }), null);
  });

  test('null when the row is NOT the live park\'s own row (a stale/different row) — SAFETY', () => {
    assert.equal(h.resolveLiveHookParkAction({
      rowId: 99, decision: 'approved', parkRowId: 42, parkRequestId: 'req-abc',
    }), null);
  });

  test('null for a decision the hook path does not understand (e.g. dismissed)', () => {
    assert.equal(h.resolveLiveHookParkAction({
      rowId: 42, decision: 'dismissed', parkRowId: 42, parkRequestId: 'req-abc',
    }), null);
  });
});

describe('PARK_DEADLINE_MS / buildClaudeHookSettings timeout guard', () => {
  test('PARK_DEADLINE_MS is 590000', () => {
    assert.equal(h.PARK_DEADLINE_MS, 590000);
  });

  test('createHookApprovalPark defaults its deadline to PARK_DEADLINE_MS', async () => {
    let sawTimeout = false;
    const park = h.createHookApprovalPark({
      onTimeout: () => { sawTimeout = true; },
      setTimer: (fn, ms) => { assert.equal(ms, h.PARK_DEADLINE_MS); return { fn }; },
      clearTimer: () => {},
    });
    park.park('s-default-deadline', 'req1');
    assert.equal(sawTimeout, false, 'timer armed but not fired synchronously');
  });

  test('a hook timeout at/under the park deadline throws', () => {
    assert.throws(
      () => h.buildClaudeHookSettings(4000, { timeoutSec: 500 }),
      /hook timeout must exceed the park deadline/,
    );
    assert.throws(() => h.buildClaudeHookSettings(4000, { timeoutSec: 590 }));
  });

  test('the default timeout (600s) passes', () => {
    assert.doesNotThrow(() => h.buildClaudeHookSettings(4000));
  });

  test('a timeout comfortably above the deadline passes', () => {
    assert.doesNotThrow(() => h.buildClaudeHookSettings(4000, { timeoutSec: 601 }));
  });
});

describe('isObjectiveEscalation (controller correction — single predicate)', () => {
  test('objective: blocklist, user-deny, permission-rules, policy, explicit deny, protected_path_write', () => {
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'blocklist' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'user-deny' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'permission-rules' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'policy' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'deny', decidedBy: 'auto' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'heuristic', reasonCode: 'protected_path_write' }), true);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'verifier', reasonCode: 'protected_path_write' }), true);
  });

  test('non-objective: verifier/heuristic asks with no protected_path_write reasonCode', () => {
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'verifier' }), false);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'heuristic' }), false);
    assert.equal(h.isObjectiveEscalation({ decision: 'ask', decidedBy: 'auto' }), false);
    assert.equal(h.isObjectiveEscalation({}), false);
  });
});

describe('escalationRouteForMode (mode table)', () => {
  const nonObjective = { decision: 'ask', decidedBy: 'verifier' };
  const MODES = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
  const EXPECTED = {
    default: 'park', plan: 'park', acceptEdits: 'pass', auto: 'pass', dontAsk: 'pass', bypassPermissions: 'allow',
  };

  test('6-mode table for a non-objective ask', () => {
    for (const mode of MODES) {
      assert.equal(h.escalationRouteForMode(mode, nonObjective), EXPECTED[mode], `mode=${mode}`);
    }
  });

  test('unknown/blank mode parks (fail-safe default)', () => {
    assert.equal(h.escalationRouteForMode('', nonObjective), 'park');
    assert.equal(h.escalationRouteForMode('something-unknown', nonObjective), 'park');
    assert.equal(h.escalationRouteForMode(undefined, nonObjective), 'park');
  });

  test('every mode parks an objective escalation, including protected_path_write (controller correction)', () => {
    const protectedWrite = { decision: 'ask', decidedBy: 'heuristic', reasonCode: 'protected_path_write' };
    for (const mode of MODES) {
      assert.equal(h.escalationRouteForMode(mode, { decision: 'ask', decidedBy: 'blocklist' }), 'park', `blocklist mode=${mode}`);
      assert.equal(h.escalationRouteForMode(mode, protectedWrite), 'park', `protected_path_write mode=${mode}`);
    }
  });
});

describe('source gate: CTM never emits the literal permissionDecision "defer"', () => {
  test('lib/approval-hook.js, lib/claude-approval-hook-route.js, lib/api/permissions.js never assign permissionDecision to "defer"', () => {
    const files = ['../lib/approval-hook.js', '../lib/claude-approval-hook-route.js', '../lib/api/permissions.js'];
    for (const rel of files) {
      const source = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.doesNotMatch(source, /permissionDecision:\s*['"]defer['"]/, `${rel} must never emit permissionDecision:'defer'`);
    }
  });
});

describe('hookEnabled (structured-first default)', () => {
  test('default ON when unset', () => {
    assert.equal(h.hookEnabled({}), true);
    assert.equal(h.hookEnabled(), true);
  });
  test('explicit truthy stays ON', () => {
    assert.equal(h.hookEnabled({ CTM_APPROVAL_HOOK: '1' }), true);
    assert.equal(h.hookEnabled({ CTM_APPROVAL_HOOK: 'on' }), true);
    assert.equal(h.hookEnabled({ CTM_APPROVAL_HOOK: 'anything' }), true);
  });
  test('opt-out values turn it OFF', () => {
    for (const v of ['0', 'false', 'off', 'no', 'FALSE', ' Off ']) {
      assert.equal(h.hookEnabled({ CTM_APPROVAL_HOOK: v }), false, `expected ${JSON.stringify(v)} → off`);
    }
  });
});

describe('protected-path surfacing (auto-approval .claude allowlist)', () => {
  test('rule-named reason passes through to permissionDecisionReason and stays an objective escalation', () => {
    const reason = 'Writes protected path ~/x/.claude/settings.json — Claude Code settings: permissions, hooks and env are loaded from here (rule claude-settings)';
    const d = { decision: 'ask', decidedBy: 'heuristic', reasonCode: 'protected_path_write', reason, protectedRule: 'claude-settings', protectedPath: '~/x/.claude/settings.json' };
    const o = h.mapDecisionToHookOutput(d);
    assert.equal(o.permissionDecision, 'ask');
    assert.equal(o.permissionDecisionReason, reason);
    assert.equal(h.isObjectiveEscalation(d), true);
  });
});
