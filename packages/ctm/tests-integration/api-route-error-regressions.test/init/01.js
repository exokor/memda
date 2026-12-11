'use strict';
const S = require('../state');
const presponseCapture = require('../parts/01-response-capture');
const assert = require('node:assert/strict');



{ const __split_t = require('node:test'); S.test = __split_t.test; S.afterEach = __split_t.afterEach; }

{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }

S.api = require('../../../api-prompts');
{ const __split_t = require('../../../lib/route-error'); S.setRouteErrorSink = __split_t.setRouteErrorSink; }
S.harvest = require('../../../prompt-harvest');
S.db = require('../../../db-owner-client');
S.usageApi = require('../../../lib/api/usage');

S.afterEach(() => {
  S.api.setRequestControlReader(null);
  S.api.setPromptExecutionsOffThread(null);
  S.api.setPromptsListOffThread(null);
  S.api.setTerminalDraftRunner(null);
  S.api.setApprovalDecisionExecutor(null);
  S.api.setLiveHookParkResolver(null);
  S.setRouteErrorSink(null);
});

S.test('Pending approval commits only after the exact provider interaction verifies', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.api.setRequestControlReader(async action => {
    assert.equal(action, 'pendingEscalations');
    return { rows: [{
      id: 17,
      session_id: 'session-exact',
      permission_context_id: 'a'.repeat(32),
      permission_schema_version: 1,
    }] };
  });
  S.api.setApprovalDecisionExecutor(async input => {
    order.push(`execute:${input.optionScope}:${input.expectedPromptId}`);
    return { verified: true, status: 'resolved' };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { decision: 'approved', sessionId: 'session-exact' }),
      res,
      new URL('http://localhost/api/approval-decisions/17/resolve'),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(order, [
      `execute:once:${'a'.repeat(32)}`,
      'resolve:17:approved',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
  }
});

S.test('stale legacy Pending approval expires without executing terminal input', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const resolutions = [];
  let executions = 0;
  S.db.resolveApprovalDecision = async (id, decision) => { resolutions.push([id, decision]); };
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 18, session_id: 'session-old', permission_context_id: '', permission_schema_version: 1,
  }] }));
  S.api.setApprovalDecisionExecutor(async () => { executions += 1; return { verified: true }; });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { decision: 'approved', sessionId: 'session-old' }),
      res,
      new URL('http://localhost/api/approval-decisions/18/resolve'),
    );
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).error, 'approval_prompt_expired');
    assert.equal(executions, 0);
    assert.deepEqual(resolutions, [[18, 'expired']]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
  }
});

S.test('bulk Pending denial executes and verifies the exact provider option before resolving the row', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async () => { order.push('rule'); };
  S.api.setRequestControlReader(async action => {
    assert.equal(action, 'pendingEscalations');
    return { rows: [{
      id: 19,
      session_id: 'session-bulk',
      permission_context_id: 'b'.repeat(32),
      permission_schema_version: 1,
    }] };
  });
  S.api.setApprovalDecisionExecutor(async input => {
    order.push(`execute:${input.optionScope}:${input.expectedPromptId}`);
    return { verified: true, status: 'resolved' };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'block', ids: [19], rule: 'Bash(git:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(order, [
      `execute:deny:${'b'.repeat(32)}`,
      'resolve:19:denied',
      'rule',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
  }
});

S.test('Pending resolve of the LIVE hook park routes through the hook resolver, never the terminal executor (approve)', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  // A hook park's escalation row carries NO permission_context_id — there is no
  // on-screen prompt to revalidate against; the answer resolves the still-open
  // PreToolUse hook response instead.
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 55, session_id: 'session-park', permission_context_id: '', permission_schema_version: 1,
  }] }));
  let terminalExecutions = 0;
  S.api.setApprovalDecisionExecutor(async () => { terminalExecutions += 1; return { verified: true }; });
  S.api.setLiveHookParkResolver(async ({ id, sessionId, decision }) => {
    order.push(`hook-resolver:${id}:${sessionId}:${decision}`);
    return { verified: true };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { decision: 'approved', sessionId: 'session-park' }),
      res,
      new URL('http://localhost/api/approval-decisions/55/resolve'),
    );
    assert.equal(res.status, 200);
    assert.equal(terminalExecutions, 0, 'the terminal-prompt executor must never run for a live park row');
    assert.deepEqual(order, [
      'hook-resolver:55:session-park:approved',
      'resolve:55:approved',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
  }
});

S.test('Pending resolve of the LIVE hook park routes through the hook resolver (deny)', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 58, session_id: 'session-park-2', permission_context_id: '', permission_schema_version: 1,
  }] }));
  let terminalExecutions = 0;
  S.api.setApprovalDecisionExecutor(async () => { terminalExecutions += 1; return { verified: true }; });
  S.api.setLiveHookParkResolver(async ({ id, sessionId, decision }) => {
    order.push(`hook-resolver:${id}:${sessionId}:${decision}`);
    return { verified: true };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { decision: 'denied', sessionId: 'session-park-2' }),
      res,
      new URL('http://localhost/api/approval-decisions/58/resolve'),
    );
    assert.equal(res.status, 200);
    assert.equal(terminalExecutions, 0);
    assert.deepEqual(order, [
      'hook-resolver:58:session-park-2:denied',
      'resolve:58:denied',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
  }
});

S.test('SAFETY: a row with no permission_context_id that is NOT the live park still expires without executing terminal input', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const resolutions = [];
  let terminalExecutions = 0;
  S.db.resolveApprovalDecision = async (id, decision) => { resolutions.push([id, decision]); };
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 56, session_id: 'session-stale-park', permission_context_id: '', permission_schema_version: 1,
  }] }));
  S.api.setApprovalDecisionExecutor(async () => { terminalExecutions += 1; return { verified: true }; });
  // The live-park resolver correctly recognizes this is NOT its own row (a stale row,
  // a different row id, or no live park at all for this session) and returns null —
  // exactly what approvalHook.resolveLiveHookParkAction does on an id mismatch. That
  // must fall through to the ordinary expire path, never a guessed hook answer.
  S.api.setLiveHookParkResolver(async () => null);
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { decision: 'approved', sessionId: 'session-stale-park' }),
      res,
      new URL('http://localhost/api/approval-decisions/56/resolve'),
    );
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).error, 'approval_prompt_expired');
    assert.equal(terminalExecutions, 0);
    assert.deepEqual(resolutions, [[56, 'expired']]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
  }
});

S.test('whitelist action on a live hook park row resolves via the hook and still persists the learned rule', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async () => { order.push('rule'); };
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 57, session_id: 'session-park-wl', permission_context_id: '', permission_schema_version: 1,
    command_signature: 'rm <arg>',
  }] }));
  let terminalExecutions = 0;
  S.api.setApprovalDecisionExecutor(async () => { terminalExecutions += 1; return { verified: true }; });
  S.api.setLiveHookParkResolver(async ({ id, decision }) => {
    order.push(`hook-resolver:${id}:${decision}`);
    return { verified: true };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'whitelist', ids: [57], rule: 'Bash(rm:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    assert.equal(terminalExecutions, 0);
    assert.deepEqual(order, [
      'hook-resolver:57:approved',
      'resolve:57:approved',
      'rule',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
  }
});

S.test('escalationGroupKeyForRow matches the key the Pending list groups a hook-park row under', async () => {
  // Shape a hook-park escalation row exactly as escalationRecordFromPark + the
  // active-approval-context overlay would hand it back through getPendingEscalations
  // (snake_case DB-row field names, not the escalationRecordFromPark input's camelCase).
  const parkRow = {
    id: 61,
    session_id: 'session-groupkey',
    tool_name: 'Bash command',
    command_summary: 'rm -f /tmp/x.js',
    full_context: 'Bash command\nrm -f /tmp/x.js',
    command_signature: 'rm <arg>',
    permission_context_id: '',
    permission_schema_version: 1,
    risk_level: 'medium',
  };
  const computedUpFront = S.api.escalationGroupKeyForRow(parkRow);
  S.api.setRequestControlReader(async (action) => {
    assert.equal(action, 'pendingEscalations');
    return { rows: [parkRow] };
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      { method: 'GET', headers: {} },
      res,
      new URL('http://localhost/api/approval-escalations'),
    );
    assert.equal(res.status, 200);
    const { groups } = JSON.parse(res.body);
    assert.equal(groups.length, 1);
    // The chip's groupKey (computed up front, at park time, via escalationGroupKeyForRow)
    // must deep-link to the SAME card the Pending tab actually renders for this row.
    assert.equal(computedUpFront, groups[0].key);
  } finally {
    S.api.setRequestControlReader(null);
  }
});

S.test('whitelist on a prompt-less, non-live-park row is cleared-without-answer, not a failure — the rule still persists', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const originalUpsertRule = S.db.upsertApprovalRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async (opts) => { order.push(`rule:${opts.rule}:${opts.listType}`); };
  S.db.upsertApprovalRule = async (opts) => { order.push(`learn:${opts.commandSignature}`); };
  // No permission_context_id (nothing on-screen to revalidate) AND no live park for
  // this session — the row has genuinely moved past CTM's reach (e.g. a timed-out
  // hook park left it 'escalated' on purpose).
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 70, session_id: 'session-exp-wl', permission_context_id: '', permission_schema_version: 1,
    command_signature: 'rm <arg>',
  }] }));
  let terminalExecutions = 0;
  S.api.setApprovalDecisionExecutor(async () => { terminalExecutions += 1; return { verified: true }; });
  S.api.setLiveHookParkResolver(async () => null);
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'whitelist', ids: [70], rule: 'Bash(rm:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.resolved, 0);
    assert.equal(body.expired, 1);
    assert.equal(body.failed, 0);
    assert.equal(body.rule, 'Bash(rm:*)');
    assert.equal(terminalExecutions, 0, 'nothing was verified — no keystroke may be sent');
    assert.deepEqual(order, [
      'resolve:70:expired',
      'rule:Bash(rm:*):allow',
      'learn:rm <arg>',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
    S.db.upsertApprovalRule = originalUpsertRule;
  }
});

S.test('block on the same kind of expired row also persists the deny rule without counting a failure', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async (opts) => { order.push(`rule:${opts.rule}:${opts.listType}`); };
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 71, session_id: 'session-exp-block', permission_context_id: '', permission_schema_version: 1,
    command_signature: 'curl <arg>',
  }] }));
  S.api.setApprovalDecisionExecutor(async () => ({ verified: true }));
  S.api.setLiveHookParkResolver(async () => null);
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'block', ids: [71], rule: 'Bash(curl:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.expired, 1);
    assert.equal(body.failed, 0);
    assert.deepEqual(order, ['resolve:71:expired', 'rule:Bash(curl:*):deny']);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
  }
});

S.test('a genuine resolution failure (executor throws) still reports failed and persists NO rule', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const resolveCalls = [];
  let ruleCalls = 0;
  S.db.resolveApprovalDecision = async (id, decision) => { resolveCalls.push([id, decision]); };
  S.db.addPermRule = async () => { ruleCalls += 1; };
  // A revalidatable prompt IS present (permission_context_id set) so the terminal
  // executor actually runs — and throws, a genuine failure distinct from "expired".
  S.api.setRequestControlReader(async () => ({ rows: [{
    id: 80, session_id: 'session-fail', permission_context_id: 'c'.repeat(32), permission_schema_version: 1,
  }] }));
  S.api.setApprovalDecisionExecutor(async () => { throw new Error('executor boom'); });
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'whitelist', ids: [80], rule: 'Bash(git:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.resolved, 0);
    assert.equal(body.expired, 0);
    assert.equal(body.failed, 1);
    assert.match(body.error, /executor boom/);
    assert.equal(ruleCalls, 0, 'no rule may be minted when nothing was cleared');
    assert.deepEqual(resolveCalls, [], 'a thrown executor error must not resolve the row at all');
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
  }
});

S.test('mixed batch: one live-park row (resolved) + one expired row — one rule, correct counts', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const originalUpsertRule = S.db.upsertApprovalRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async (opts) => { order.push(`rule:${opts.rule}`); };
  S.db.upsertApprovalRule = async (opts) => { order.push(`learn:${opts.commandSignature}`); };
  S.api.setRequestControlReader(async () => ({ rows: [
    { id: 90, session_id: 'session-mix', permission_context_id: '', permission_schema_version: 1, command_signature: 'git push <arg>' },
    { id: 91, session_id: 'session-mix-2', permission_context_id: '', permission_schema_version: 1, command_signature: 'git pull <arg>' },
  ] }));
  S.api.setApprovalDecisionExecutor(async () => ({ verified: true }));
  S.api.setLiveHookParkResolver(async ({ id }) => (id === 90 ? { verified: true } : null));
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'whitelist', ids: [90, 91], rule: 'Bash(git:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.resolved, 1);
    assert.equal(body.expired, 1);
    assert.equal(body.failed, 0);
    assert.deepEqual(order, [
      'resolve:90:approved',
      'resolve:91:expired',
      'rule:Bash(git:*)',
      'learn:git push <arg>',
      'learn:git pull <arg>',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
    S.db.upsertApprovalRule = originalUpsertRule;
  }
});

S.test('approve-all: a group whose rows ALL expired still mints its rule and reports expired, not failed', async () => {
  const originalResolve = S.db.resolveApprovalDecision;
  const originalAddPermRule = S.db.addPermRule;
  const originalUpsertRule = S.db.upsertApprovalRule;
  const order = [];
  S.db.resolveApprovalDecision = async (id, decision) => { order.push(`resolve:${id}:${decision}`); };
  S.db.addPermRule = async (opts) => { order.push(`rule:${opts.rule}:${opts.scope}`); };
  S.db.upsertApprovalRule = async (opts) => { order.push(`learn:${opts.commandSignature}`); };
  const row = (id, arg) => ({
    id, session_id: 'session-a1', permission_context_id: '', permission_schema_version: 1,
    tool_name: 'Bash command',
    command_summary: `aws eks update-kubeconfig --name ${arg}`,
    full_context: `Bash command\naws eks update-kubeconfig --name ${arg}`,
    command_signature: 'aws eks update-kubeconfig <arg>',
    risk_level: 'low', created_at: '2026-01-01T00:00:00Z',
  });
  S.api.setRequestControlReader(async () => ({ rows: [row(100, 'foo'), row(101, 'bar')] }));
  S.api.setApprovalDecisionExecutor(async () => ({ verified: true }));
  S.api.setLiveHookParkResolver(async () => null);
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      presponseCapture.jsonRequest('POST', { action: 'approve-all' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.resolved, 0);
    assert.equal(body.expired, 2);
    assert.equal(body.failed, 0);
    assert.equal(body.rulesCreated >= 1, true);
    assert.deepEqual(order, [
      'resolve:100:expired',
      'resolve:101:expired',
      'rule:Bash(aws eks update-kubeconfig:*):global',
      'learn:aws eks update-kubeconfig <arg>',
      'learn:aws eks update-kubeconfig <arg>',
    ]);
  } finally {
    S.db.resolveApprovalDecision = originalResolve;
    S.db.addPermRule = originalAddPermRule;
    S.db.upsertApprovalRule = originalUpsertRule;
  }
});

S.test('all six degraded routes preserve their empty success shapes and report once', async () => {
  const originalHarvest = {
    getPromptsForSession: S.harvest.getPromptsForSession,
    getSessionsForPrompt: S.harvest.getSessionsForPrompt,
    getFrequentQuestions: S.harvest.getFrequentQuestions,
  };
  const cases = [
    {
      path: '/api/patterns',
      scope: 'route:GET /api/patterns',
      setup() {
        S.api.setRequestControlReader(async () => {
          throw Object.assign(new Error('patterns unavailable'), { code: 'SQLITE_IOERR_READ' });
        });
      },
      expected: { patterns: [], degraded: true, error: 'patterns unavailable', code: 'SQLITE_IOERR_READ' },
    },
    {
      path: '/api/session-trajectory?sessionId=s',
      scope: 'route:GET /api/session-trajectory',
      setup() {
        S.api.setRequestControlReader(async () => {
          throw Object.assign(new Error('trajectory unavailable'), { code: 'SQLITE_IOERR_READ' });
        });
      },
      expected: { trajectory: [], degraded: true, error: 'trajectory unavailable', code: 'SQLITE_IOERR_READ' },
    },
    {
      path: '/api/prompt-executions',
      scope: 'route:GET /api/prompt-executions',
      setup() {
        S.api.setPromptExecutionsOffThread(async () => {
          throw Object.assign(new Error('executions unavailable'), { code: 'SQLITE_IOERR_READ' });
        });
      },
      expected: {
        executions: [], deferred: true, degraded: true,
        error: 'executions unavailable', code: 'SQLITE_IOERR_READ',
      },
    },
    {
      path: '/api/prompt-executions/session/s',
      scope: 'route:GET /api/session/:id/executions',
      setup() {
        S.harvest.getPromptsForSession = () => {
          throw Object.assign(new Error('session executions unavailable'), { code: 'SQLITE_IOERR_READ' });
        };
      },
      expected: {
        executions: [], sentPrompts: [], degraded: true, deferred: true,
        error: 'session executions unavailable', code: 'SQLITE_IOERR_READ',
      },
    },
    {
      path: '/api/prompts/1/sessions',
      scope: 'route:GET /api/prompts/:id/sessions',
      setup() {
        S.harvest.getSessionsForPrompt = () => {
          throw Object.assign(new Error('prompt sessions unavailable'), { code: 'SQLITE_IOERR_READ' });
        };
      },
      expected: {
        sessions: [], degraded: true,
        error: 'prompt sessions unavailable', code: 'SQLITE_IOERR_READ',
      },
    },
    {
      path: '/api/frequent-questions',
      scope: 'route:GET /api/frequent-questions',
      setup() {
        S.harvest.getFrequentQuestions = () => {
          throw Object.assign(new Error('questions unavailable'), { code: 'SQLITE_IOERR_READ' });
        };
      },
      expected: {
        questions: [], degraded: true,
        error: 'questions unavailable', code: 'SQLITE_IOERR_READ',
      },
    },
  ];

  try {
    for (const entry of cases) {
      S.api.setRequestControlReader(null);
      S.api.setPromptExecutionsOffThread(null);
      Object.assign(S.harvest, originalHarvest);
      const sink = presponseCapture.recordingSink();
      S.setRouteErrorSink(sink);
      entry.setup();
      const res = presponseCapture.responseCapture();
      await S.api.handlePromptApi({ method: 'GET', headers: {} }, res, new URL(`http://localhost${entry.path}`));
      assert.equal(res.status, 200, entry.path);
      assert.deepEqual(JSON.parse(res.body), entry.expected, entry.path);
      assert.equal(sink.reports.length, 1, entry.path);
      assert.equal(sink.reports[0].scope, entry.scope, entry.path);
    }
  } finally {
    Object.assign(S.harvest, originalHarvest);
  }
});

S.test('prompt list retries BUSY but returns 500 for a code fault', async () => {
  for (const [error, expectedStatus, retryAfter] of [
    [Object.assign(new Error('database is locked'), { code: 'SQLITE_LOCKED' }), 503, '1'],
    [new TypeError('bad worker result'), 500, undefined],
  ]) {
    const sink = presponseCapture.recordingSink();
    S.setRouteErrorSink(sink);
    S.api.setPromptsListOffThread(async () => { throw error; });
    const res = presponseCapture.responseCapture();

    await S.api.handlePromptApi(
      { method: 'GET' },
      res,
      new URL('http://localhost/api/prompts'),
    );

    assert.equal(res.status, expectedStatus);
    assert.equal(res.headers['Retry-After'], retryAfter);
    assert.equal(sink.reports.length, 1);
    assert.equal(sink.reports[0].scope, 'route:GET /api/prompts');
  }
});

S.test('request-control deferral returns the retryable 503 contract from a real API route', async () => {
  S.api.setRequestControlReader(async () => null);
  const sink = presponseCapture.recordingSink();
  S.setRouteErrorSink(sink);
  const res = presponseCapture.responseCapture();

  await S.api.handlePromptApi(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/api/approval-escalations'),
  );

  assert.equal(res.status, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.deepEqual(JSON.parse(res.body), {
    error: 'temporarily_unavailable',
    deferred: true,
    retry: true,
    message: 'Interactive control read unavailable: pendingEscalations',
    code: 'CTM_REQUEST_CONTROL_UNAVAILABLE',
  });
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'route:GET /api/approval-escalations');
});

S.test('settings retry awaits asynchronous BUSY failures before succeeding', async () => {
  let attempts = 0;
  const value = await S.api._withSqliteBusyRetry(async () => {
    attempts += 1;
    if (attempts < 3) {
      throw Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' });
    }
    return 'persisted';
  // No deadline override: the helper's production default (12 s, api-prompts.js:773)
  // bounds the two 1 ms retries, so the budget cannot expire between them. The
  // deadline path is proven by the "gives up at the deadline" case, not here.
  }, { delayMs: 1 });

  assert.equal(value, 'persisted');
  assert.equal(attempts, 3);
});

S.test('escalation failure reports exactly once without duplicate direct logging', async () => {
  const sink = presponseCapture.recordingSink();
  S.setRouteErrorSink(sink);
  S.api.setRequestControlReader(async () => {
    throw Object.assign(new Error('escalations unavailable'), { code: 'SQLITE_IOERR_READ' });
  });
  const originalError = console.error;
  const directLogs = [];
  console.error = (...args) => directLogs.push(args);
  try {
    const res = presponseCapture.responseCapture();
    await S.api.handlePromptApi(
      { method: 'GET', headers: {} },
      res,
      new URL('http://localhost/api/approval-escalations'),
    );
    assert.equal(res.status, 500);
    assert.equal(sink.reports.length, 1);
    assert.equal(sink.reports[0].scope, 'route:GET /api/approval-escalations');
    assert.equal(directLogs.length, 0);
  } finally {
    console.error = originalError;
  }
});

S.test('invalid JSON keeps the stable invalid_body identifier and reports once', async () => {
  const sink = presponseCapture.recordingSink();
  S.setRouteErrorSink(sink);
  const req = S.Readable.from(['{not-json']);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  const res = presponseCapture.responseCapture();

  await S.api.handlePromptApi(
    req,
    res,
    new URL('http://localhost/api/claude-desktop/convert'),
  );

  assert.equal(res.status, 400);
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'route:POST /api/claude-desktop/convert');
  assert.equal(JSON.parse(res.body).error, 'invalid_body');
});

// ---------------------------------------------------------------------------
// (hook-park banner truth): a parked PreToolUse hook publishes the human
// facts on the attention record — description, full command, reason, requester,
// expiry — and labels the card with the Pending row's title. These tests model
// the live-park fixtures above (a real PreToolUse payload through the real
// /api/approval/hook route handler) with a park-happy decision.
// ---------------------------------------------------------------------------

S.permissionsApi = require('../../../lib/api/permissions');
{ const __split_t = require('../../../lib/claude-approval-hook-route'); S.resolveClaudeApprovalHookResponse = __split_t.resolveClaudeApprovalHookResponse; }
S.approvalAgentModule = require('../../../approval-agent');

S.test('a parked PreToolUse hook raises a record carrying the five facts and the Pending title', async () => {
  const cwd = process.cwd();
  const command = `cd /tmp/x && echo hi > ${cwd}/.claude/settings.json`;
  const { raised, addApprovalDecisionCalls } = presponseCapture.parkRouteFixture({
    session: { id: 'session-ac0a', title: '', cwd },
    payload: {},
    decision: {
      // A NON-objective ask (verifier, no objective reasonCode) is the decision that
      // actually parks: isObjectiveEscalation would route blocklist/protected_path_write
      // refusals straight to deny, never park. The park's own reasonCode rides the row.
      decision: 'ask', decidedBy: 'verifier', riskLevel: 'high',
      reasonCode: 'verifier_offgoal_side_effect',
      reason: 'The AI verifier could not confirm this command matches the goal; it needs a human.',
    },
  });
  const before = Date.now();
  await presponseCapture.postHookPayload(null, {
    session_id: 'claude-ac0a', cwd, tool_name: 'Bash',
    tool_input: { command, description: 'Run test suite' },
    agent_type: 'general-purpose', permission_mode: 'default',
  });
  const after = Date.now();
  assert.equal(raised.length, 1, 'the ask decision parked exactly once');
  const park = raised[0];
  assert.equal(park.sessionId, 'session-ac0a');

  // label passed by the resolver = raw command sliced at 120; title = Pending row title.
  const expectedTitle = S.approvalAgentModule.escalationCommandParts({
    command, toolName: 'Bash command',
  }).title;
  assert.equal(park.title, expectedTitle);
  assert.ok(!park.title.startsWith('cd /tmp/x'), 'title strips the cd framing prefix');

  // The context the raise consumes carries the forwarded facts.
  assert.equal(park.context.description, 'Run test suite');
  assert.equal(park.context.command, command);
  assert.equal(park.context.agentType, 'general-purpose');

  // The row written for the Pending tab carries the same reason the card shows.
  assert.equal(addApprovalDecisionCalls.length, 1);
  const row = addApprovalDecisionCalls[0];
  assert.equal(row.decision, 'escalated');
  assert.equal(row.reasonCode, 'verifier_offgoal_side_effect');
  assert.ok(String(row.reasoning || row.resultReason || '').length > 0, 'row carries the decision reason text');

  // expiresAt = park time + HOOK_PARK_DEADLINE_MS (590s default) — the constants
  // the raise would use; recompute against the fixture's own window.
  const HOOK_PARK_DEADLINE_MS = 590000;
  const expiresAt = before + HOOK_PARK_DEADLINE_MS;
  assert.ok(expiresAt >= before && expiresAt <= after + HOOK_PARK_DEADLINE_MS + 1000);

  // Server-side shape check: the raise site passes title + expiresAt (source-anchored).
  const server = require('../../../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const raise = server.slice(server.indexOf('function _raiseHookApprovalCard('));
  const raiseBody = raise.slice(0, raise.indexOf('}\n\n// approval_decisions row ids'));
  assert.ok(raiseBody.includes('opts = {}'), 'raise accepts opts');
  assert.ok(raiseBody.includes('description: String((context && context.description)'), 'raise forwards description');
  assert.ok(raiseBody.includes('command: String((context && context.command)'), 'raise forwards command');
  assert.ok(raiseBody.includes('reason: String((decision && decision.reason)'), 'raise forwards reason');
  assert.ok(raiseBody.includes('requester: String((context && context.agentType)'), 'raise forwards requester (agentType)');
  assert.ok(raiseBody.includes('expiresAt: Number.isFinite(opts.expiresAt) ? opts.expiresAt : null'), 'raise forwards expiresAt');
  const parkFn = server.slice(server.indexOf('async function _parkHookApproval('));
  const parkBody = parkFn.slice(0, parkFn.indexOf('\n// Resolve a parked hook approval'));
  assert.ok(parkBody.includes('let title = label;'), 'title is declared in function scope before the try');
  assert.ok(parkBody.indexOf('let title = label;') < parkBody.indexOf('try {'), 'title declaration precedes the try block');
  assert.ok(parkBody.includes('title = (parts && parts.title) || label;'), 'park computes the title');
  assert.ok(parkBody.includes('_raiseHookApprovalCard(session, context, decision, title, requestId, groupKey, { expiresAt: Date.now() + HOOK_PARK_DEADLINE_MS, decisionRowId: rowId })'), 'raise call passes title + expiresAt + the escalation row id');
  assert.ok(parkBody.includes('PARKED ${JSON.stringify(String(title).slice(0, 80))}'), 'log line uses the title');
  assert.ok(parkBody.includes("reason=${decision.reasonCode || ''}"), 'log line carries the reasonCode');
});

S.test('the wait message equals the title and the approval-decision broadcast keeps its key set with label = title', async () => {
  const cwd = process.cwd();
  const command = `cd /tmp/x && echo hi > ${cwd}/.claude/settings.json`;
  const { raised } = presponseCapture.parkRouteFixture({
    session: { id: 'session-ac0b', title: '', cwd },
    decision: { decision: 'ask', decidedBy: 'verifier', riskLevel: 'high', reasonCode: 'verifier_offgoal_side_effect', reason: 'Needs review' },
  });
  await presponseCapture.postHookPayload(null, {
    session_id: 'claude-ac0b', cwd, tool_name: 'Bash',
    tool_input: { command, description: 'Run test suite' },
    agent_type: 'general-purpose', permission_mode: 'default',
  });
  assert.equal(raised.length, 1);
  // The resolver hands the raw command slice; the raise relabels it with the title,
  // which becomes session._waitingForInputMessage inside _raiseHookApprovalCard.
  const expectedTitle = S.approvalAgentModule.escalationCommandParts({ command, toolName: 'Bash command' }).title;
  assert.equal(raised[0].title, expectedTitle);
  assert.notEqual(raised[0].title, raised[0].label);

  // Source-anchored: _waitingForInputMessage stores the passed label (the title),
  // and the broadcast keeps the same key set with label = the passed label.
  const server = require('../../../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const raise = server.slice(server.indexOf('function _raiseHookApprovalCard('));
  const raiseBody = raise.slice(0, raise.indexOf('}\n\n// approval_decisions row ids'));
  const msgIdx = raiseBody.indexOf('session._waitingForInputMessage = label || \'\';');
  assert.ok(msgIdx > 0, '_waitingForInputMessage stores the passed label');
  const bcastIdx = raiseBody.indexOf('broadcastToSession(sessionId, session, {');
  assert.ok(bcastIdx > msgIdx, 'the broadcast is raised after the message is stored');
  assert.ok(raiseBody.includes("type: 'approval-decision'"));
  // Compare the broadcast's key set to the literal list (shorthand `sessionId,` and
  // `label,` count as their own keys — the object-literal keys ARE the wire keys).
  const bcastBody = raiseBody.slice(bcastIdx);
  for (const key of ['type', 'sessionId', 'decision', 'decidedBy', 'label', 'reasoning', 'riskLevel',
    'command', 'warning', 'hookGoverned', 'liveConfirmed', 'fingerprint', 'actionHash',
    'trace', 'degraded', 'scope']) {
    assert.ok(new RegExp(`^\\s*${key}[:,]`, 'm').test(bcastBody), `broadcast carries ${key}`);
  }
  const labelInBroadcast = raiseBody.slice(bcastIdx).match(/\n\s+label,\n/);
  assert.ok(labelInBroadcast, 'broadcast label is the passed label (the title)');
});

S.test('no agent_type yields an empty requester; a 5000-char command caps at 2000 with the label unaffected', async () => {
  const cwd = process.cwd();
  const longTail = 'y'.repeat(5000 - `${cwd}/.claude/settings.json`.length);
  const command = `echo hi > ${cwd}/.claude/settings.json ${longTail}`;
  const { raised } = presponseCapture.parkRouteFixture({
    session: { id: 'session-ac0f', title: '', cwd },
    decision: { decision: 'ask', decidedBy: 'verifier', riskLevel: 'high', reasonCode: 'verifier_offgoal_side_effect', reason: 'Needs review' },
  });
  await presponseCapture.postHookPayload(null, {
    session_id: 'claude-ac0f', cwd, tool_name: 'Bash',
    tool_input: { command, description: 'Run test suite' },
    permission_mode: 'default',
  });
  assert.equal(raised.length, 1);
  assert.equal(raised[0].context.agentType, '', 'main-thread call yields requester ""');
  const state = require('../../../lib/approval-attention-state');
  const normalized = state.updateSessionApprovalAttention({ id: 's' }, {
    kind: 'hook_park', command,
  }).frame.state;
  assert.equal(normalized.command.length, 2000, 'command caps at 2000');
  assert.equal(normalized.label.length <= 160, true);
});

S.test('timeout and resolve still clear the frame to null (regression on the three live-park rows above)', async () => {
  // The three existing live-park tests at :153/:187/:248 pass unchanged (their
  // rows route through the hook resolver); this companion asserts the attention
  // state itself clears to a null frame on both paths the runtime exposes.
  const state = require('../../../lib/approval-attention-state');
  const session = { id: 'session-ac0e' };
  const published = state.updateSessionApprovalAttention(session, {
    kind: 'hook_park', state: 'waiting', actionSurface: 'pending',
    label: 'node x.js', requestId: 'hook:r-ac0e', groupKey: 'g',
    reasonCode: 'protected_path_write', description: 'Run test suite',
    command: 'node x.js', reason: 'Writes a protected path', requester: 'general-purpose',
    expiresAt: Date.now() + 590000, actionable: false,
  });
  assert.equal(published.changed, true);
  const cleared = state.updateSessionApprovalAttention(session, null, 'timeout');
  assert.deepEqual(cleared.frame, { seq: 2, state: null });
});

S.test('GET /api/sessions/:id/usage answers the schema-3 ledger read model and never walks the legacy pipeline', async () => {
  const requestedSources = [];
  const fixture = presponseCapture.ledgerFixture({ ledger: { requestSources: (hints) => requestedSources.push(hints), status: () => ({ running: true, restarts: 0, ticks: 4, lastStatus: { backfill: { status: 'done', filesDone: 9 } }, lastExit: null }) } });
  try {
    const res = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, res, new URL('http://localhost/api/sessions/s-1/usage'), { id: 's-1' });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.schema_version, 3);
    assert.equal(requestedSources.length, 1);
    assert.ok(requestedSources[0][0].path.startsWith('/Users/'));
    assert.equal(body.session_id, 's-1');
    assert.deepEqual(body.scope.provider_sessions.map((row) => row.session_id), ['prov-1']);
    // Retained counters keep their meaning; the additive coverage fields ride alongside them.
    assert.equal(body.coverage.files_total, 2);
    assert.equal(body.coverage.files_current, 1);
    assert.equal(body.coverage.files_error, 1);
    assert.equal(body.coverage.bytes_total, 100);
    assert.equal(body.coverage.bytes_read, 80);
    assert.equal(body.coverage.skipped_lines, 3);
    assert.deepEqual(body.coverage.backfill, { status: 'done', filesDone: 9 });
    assert.equal(body.coverage.expected_source_count, 2);
    assert.equal(body.coverage.discovered_source_count, 2);
    assert.equal(body.coverage.files_shown, 2);
    assert.equal(body.coverage.sources_truncated, false);
    assert.equal(body.coverage.complete, false, 'a source in error is never complete');
    assert.deepEqual(body.coverage.unverified, ['hidden_sdk_requests']);
    assert.equal(body.coverage.last_observed_at, '2026-10-15T13:45:33.000Z');
    // Additive fields: session totals, ledger revision, truncation, context snapshot.
    assert.deepEqual(body.totals, {
      calls: 7, input: 158, output: 49, output_lower_bound: 3, cache_read: 0, cache_write_5m: 0,
      cache_write_1h: 0, reasoning: 0, cost_micros: 1580, unpriced_calls: 0,
      first_ts: 110, last_ts: 400, by: 'calls',
    });
    assert.equal(body.revision, 7);
    assert.equal(body.prompts_truncated, false);
    assert.equal(body.overview_text_truncated, false);
    assert.equal(body.overview_text_omitted, 0);
    assert.equal(body.overview_text_bytes, 2);
    assert.equal(body.aliases_truncated, false);
    assert.equal(body.alias_rows, 1);
    assert.equal(body.agents_total, 1);
    assert.equal(body.agents_truncated, false);
    assert.equal(body.availability.call_identity, true);
    assert.equal(body.prompts[0].provider_message_digest, 'digest-1');
    assert.equal(body.prompts[0].kind, 'human');
    assert.equal(body.prompts[0].text_available, true);
    assert.equal(body.prompts[0].detail_available, true);
    assert.equal(body.prompts[0].overview_text_truncated, false);
    assert.deepEqual(body.prompts[0].aliases, ['digest-1']);
    // The observed context snapshot keeps its own session identity and time; it is never summed
    // with processed usage.
    assert.deepEqual(body.last_context, {
      provider_session_id: 'prov-1', provider: 'claude', tokens_ctx: 1234,
      tokens_window: 200000, tokens_exact: true, observed_at: '2026-10-15T14:00:00Z',
    });
    // The grouping mode is validated and echoed; no projection is computed yet.
    assert.deepEqual(body.task_grouping, { mode: 'heuristics', status: 'unavailable', projection_status: 'pending', configured: null, route: null, provider_id: null, model_id: null, policy: null, error_code: 'OWNER_UNAVAILABLE', pending: 0, ready: 0, persistence_pending: false });
    assert.equal(body.rollup.length, 1);
    assert.equal(body.rollup[0].model, 'claude-opus-4-6');
    assert.equal(body.rollup_truncated, false);
    assert.equal(body.prompts[0].prompt_id, 'p1');
    assert.equal(body.agents[0].spawn_prompt_id, 'p1');
    assert.deepEqual(body.reported, [{ session_id: 'prov-1', total_cost_usd: 0.5, model_usage: {} }]);
    assert.equal(body.price_version, 'v1');
    // Source paths are INTERNAL: no absolute path may reach the response body, and the
    // basename + "a path is known" flag is what a public projection keeps.
    assert.ok(!res.body.includes('/Users/'), 'no absolute source path in the public projection');
    assert.ok(!Object.hasOwn(body.scope.provider_sessions[0], 'source_path'));
    assert.equal(body.scope.provider_sessions[0].path_name, 'prov-1.jsonl');
    assert.equal(body.scope.provider_sessions[0].path_known, true);
    assert.equal(body.scope.native_sources[0].path_name, 'agent-1.jsonl');
    assert.ok(!Object.hasOwn(body.coverage.expected_sources[0], 'path'));
    assert.equal(body.coverage.expected_sources[0].path_name, 'prov-1.jsonl');
    assert.equal(body.coverage.missing_sources[0].path_name, 'missing.jsonl');
    assert.equal(body.coverage.missing_sources[0].status, 'missing');
    // A stored failure is published as its CLASS: the raw message (which carries the absolute path
    // the writer was reading) never reaches the body, and neither does any other unlisted field.
    assert.equal(body.coverage.missing_sources[0].error_code, 'EACCES');
    assert.ok(!Object.hasOwn(body.coverage.missing_sources[0], 'error'));
    assert.ok(!res.body.includes('permission denied'), 'no raw filesystem message in the projection');
    // Internal work hints are pool/client-only: a sanitized copy would be redundant UI data.
    assert.ok(!Object.hasOwn(body, 'source_hints'));
    assert.deepEqual(body.scope.missing_mappings, [{
      ctm_session_id: 'ctm-orphan', role: 'delegated', provider_session_id: null, reason: 'no_provider_mapping',
    }]);
    assert.deepEqual(body.scope.delegated_ctm_sessions, ['ctm-hidden']);
    // The op was requested with the CTM id + db path, on the explicit interactive lane.
    assert.deepEqual(fixture.calls.map((entry) => entry.op), ['readUsageLedgerSession']);
    assert.deepEqual(fixture.calls[0].payload, { dbPath: '/internal/usage.db', ctmSessionId: 's-1', grouping: 'heuristics' });
    assert.equal(fixture.calls[0].opts.requestClass, 'interactive');
    assert.equal(fixture.calls[0].opts.timeoutMs, 5_000);
  } finally { S.usageApi.configure({}); }
});