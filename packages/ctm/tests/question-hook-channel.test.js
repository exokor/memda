'use strict';

// The structured AskUserQuestion channel — settings, park, tail `choice.form`, the answers body,
// validation and the three ways the park ends (phone, terminal-first, deadline).
//
// Acceptance criteria covered here.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const { buildTailExtras } = require('../lib/terminal-tail-payload');
const permissionsApi = require('../lib/api/permissions');
const ingressApi = require('../lib/api/ingress');
const { _answerRemoteQuestionBody } = require('../lib/api/remote-sessions/parts/02-functions');

const SESSION = 'claude-question-sess';

function askQuestions() {
  return [
    {
      question: 'Which topping?', header: 'Topping', multiSelect: true,
      options: [{ label: 'Cheese', description: 'melty' }, { label: 'Olives', description: '' }],
    },
    { question: 'Which size?', header: 'Size', multiSelect: false, options: [{ label: 'Small', description: '' }] },
  ];
}

function askPayload(overrides = {}) {
  return {
    session_id: SESSION,
    cwd: '/tmp',
    tool_name: 'AskUserQuestion',
    hook_event_name: 'PermissionRequest',
    tool_input: { questions: askQuestions() },
    permission_mode: 'default',
    ...overrides,
  };
}

/** A context as `contextFromHookPayload` would build it for the payload above. */
function askContext(payload = askPayload()) {
  return approvalHook.contextFromHookPayload(payload);
}

// Each test installs a fresh park into the lib singleton so no test leaks a live park into another.
// `releases` records every `onRelease` (the server wires it to a terminal-tail flush), so a test can
// assert that a release also flushed.
function installPark({ setTimer = (fn) => ({ fn, unref() {} }), clearTimer = () => {} } = {}) {
  let fire = null;
  const releases = [];
  const park = approvalHook.createHookApprovalPark({
    deadlineMs: approvalHook.PARK_DEADLINE_MS,
    onTimeout: () => {},
    setTimer: (fn, ms) => { fire = fn; return setTimer(fn, ms); },
    clearTimer,
  });
  approvalHook.installQuestionPark(park, { onRelease: (sessionId) => { releases.push(sessionId); } });
  approvalHook.clearQuestionForm(SESSION);
  return { park, fire: () => fire && fire(), releases };
}

/** Park a question for SESSION through the resolver; returns the awaiting promise (do not await
 *  before asserting on the live form — the park is set synchronously). */
function parkQuestion(payload = askPayload()) {
  return resolveClaudeApprovalHookResponse({
    context: askContext(payload), decision: {}, session: { id: SESSION }, payload,
    questionPark: (qs) => approvalHook.parkQuestion(SESSION, qs),
  });
}

describe('buildClaudeHookSettings wires the AskUserQuestion PermissionRequest entry', () => {
  test('default: a PermissionRequest entry scoped to AskUserQuestion, with the same command hook', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456));
    assert.ok(Array.isArray(s.hooks.PermissionRequest), 'PermissionRequest entry present by default');
    assert.equal(s.hooks.PermissionRequest.length, 1);
    assert.equal(s.hooks.PermissionRequest[0].matcher, 'AskUserQuestion');
    const hook = s.hooks.PermissionRequest[0].hooks[0];
    assert.equal(hook.type, 'command');
    assert.equal(hook.url, undefined, 'no transport url — the command client owns the transport');
    assert.ok(hook.command.includes(approvalHook.APPROVAL_HOOK_CLIENT), 'the command runs the hook client');
    assert.ok(hook.command.includes('--port 3456'), 'the client is told which CTM port to ask');
    // PreToolUse is untouched — one group, the full matcher.
    assert.equal(s.hooks.PreToolUse.length, 1);
    assert.equal(s.hooks.PreToolUse[0].matcher, approvalHook.DEFAULT_MATCHER);
  });

  test('the session token rides the AskUserQuestion entry command line', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { token: 'abc123' }));
    assert.equal(s.hooks.PermissionRequest[0].hooks[0].headers, undefined, 'no headers — the token rides the command line');
    assert.ok(s.hooks.PermissionRequest[0].hooks[0].command.includes("--token 'abc123'"));
  });

  test('questionHook:false (CTM_QUESTION_HOOK=0) omits the entry entirely', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { questionHook: false }));
    assert.equal(s.hooks.PermissionRequest, undefined);
    assert.ok(s.hooks.PreToolUse, 'the approval hook itself is unaffected');
  });

  test('permission-request mode does NOT duplicate the AskUserQuestion entry', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { permissionRequest: true }));
    // One PermissionRequest group, on the full matcher — never two (the full matcher already
    // covers AskUserQuestion).
    assert.equal(s.hooks.PermissionRequest.length, 1);
    assert.equal(s.hooks.PermissionRequest[0].matcher, approvalHook.DEFAULT_MATCHER);
    assert.notEqual(s.hooks.PermissionRequest[0].matcher, 'AskUserQuestion');
  });

  test('the hook timeout still exceeds the park deadline on the question entry', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456));
    assert.ok(s.hooks.PermissionRequest[0].hooks[0].timeout * 1000 > approvalHook.PARK_DEADLINE_MS);
  });

  // The SELF-CONTAINED
  // terminal-first release — PostToolUse / PostToolUseFailure scoped to the ask's own call, so the
  // CTM holding the park sees the ask return even when the machine's global hooks point elsewhere.
  test('default — PostToolUse + PostToolUseFailure entries scoped to AskUserQuestion', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456));
    for (const ev of ['PostToolUse', 'PostToolUseFailure']) {
      assert.ok(Array.isArray(s.hooks[ev]), `${ev} entry present by default`);
      assert.equal(s.hooks[ev].length, 1, ev);
      assert.equal(s.hooks[ev][0].matcher, 'AskUserQuestion', ev);
      const hook = s.hooks[ev][0].hooks[0];
      assert.equal(hook.type, 'command', ev);
      assert.equal(hook.url, undefined, ev);
      assert.ok(hook.command.includes(approvalHook.APPROVAL_HOOK_CLIENT), ev);
      assert.ok(hook.command.includes('--port 3456'), ev);
      // The hook's own timeout must still OUTLIVE the park deadline on the release entries too.
      assert.ok(hook.timeout * 1000 > approvalHook.PARK_DEADLINE_MS, `${ev} timeout outlives the park deadline`);
    }
  });

  test('the session token rides the PostToolUse entries command line', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { token: 'abc123' }));
    for (const ev of ['PostToolUse', 'PostToolUseFailure']) {
      assert.equal(s.hooks[ev][0].hooks[0].headers, undefined, ev);
      assert.ok(s.hooks[ev][0].hooks[0].command.includes("--token 'abc123'"), ev);
    }
  });

  test('permission-request mode also carries the PostToolUse entries', () => {
    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { permissionRequest: true }));
    // The existing PreToolUse/PermissionRequest pair never covers PostToolUse — the release entries
    // are added in this mode too.
    assert.equal(s.hooks.PostToolUse.length, 1);
    assert.equal(s.hooks.PostToolUse[0].matcher, 'AskUserQuestion');
    assert.equal(s.hooks.PostToolUseFailure.length, 1);
    assert.equal(s.hooks.PostToolUseFailure[0].matcher, 'AskUserQuestion');
  });

  test('questionHook:false omits all three question entries, in both modes', () => {
    // Positive control first: with the hook ON (the default) all three entries ARE present — so this
    // test cannot pass merely because the builder never carried them.
    const on = JSON.parse(approvalHook.buildClaudeHookSettings(3456));
    assert.equal(on.hooks.PermissionRequest[0].matcher, 'AskUserQuestion');
    assert.equal(on.hooks.PostToolUse[0].matcher, 'AskUserQuestion');
    assert.equal(on.hooks.PostToolUseFailure[0].matcher, 'AskUserQuestion');

    const s = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { questionHook: false }));
    assert.equal(s.hooks.PermissionRequest, undefined);
    assert.equal(s.hooks.PostToolUse, undefined);
    assert.equal(s.hooks.PostToolUseFailure, undefined);
    // permission-request mode keeps its full-matcher PermissionRequest gate (unrelated to the question
    // channel), but still carries no AskUserQuestion-scoped PostToolUse entries.
    const pr = JSON.parse(approvalHook.buildClaudeHookSettings(3456, { permissionRequest: true, questionHook: false }));
    assert.equal(pr.hooks.PostToolUse, undefined);
    assert.equal(pr.hooks.PostToolUseFailure, undefined);
    assert.equal(pr.hooks.PermissionRequest.length, 1);
    assert.equal(pr.hooks.PermissionRequest[0].matcher, approvalHook.DEFAULT_MATCHER);
  });

  test('questionHookEnabled: default ON, only the literal "0" turns it off', () => {
    assert.equal(approvalHook.questionHookEnabled({}), true);
    assert.equal(approvalHook.questionHookEnabled(), true);
    assert.equal(approvalHook.questionHookEnabled({ CTM_QUESTION_HOOK: '1' }), true);
    assert.equal(approvalHook.questionHookEnabled({ CTM_QUESTION_HOOK: '0' }), false);
    assert.equal(approvalHook.questionHookEnabled({ CTM_QUESTION_HOOK: ' 0 ' }), false);
  });
});

describe('questionContextFromHookPayload', () => {
  test('copies only question/header/multiSelect/options{label,description}', () => {
    const parsed = approvalHook.questionContextFromHookPayload(askPayload());
    assert.deepEqual(parsed, {
      questions: [
        {
          question: 'Which topping?', header: 'Topping', multiSelect: true,
          options: [{ label: 'Cheese', description: 'melty' }, { label: 'Olives', description: '' }],
        },
        { question: 'Which size?', header: 'Size', multiSelect: false, options: [{ label: 'Small', description: '' }] },
      ],
    });
  });

  test('null for a non-AskUserQuestion tool, or a 0 / 5 / non-array question set', () => {
    assert.equal(approvalHook.questionContextFromHookPayload({ tool_name: 'Bash', tool_input: {} }), null);
    assert.equal(approvalHook.questionContextFromHookPayload({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }), null);
    assert.equal(approvalHook.questionContextFromHookPayload({ tool_name: 'AskUserQuestion', tool_input: { questions: 'no' } }), null);
    assert.equal(approvalHook.questionContextFromHookPayload({
      tool_name: 'AskUserQuestion', tool_input: { questions: new Array(5).fill({ question: 'q' }) },
    }), null);
    assert.equal(approvalHook.questionContextFromHookPayload(null), null);
  });
});

describe('validateQuestionAnswers', () => {
  const questions = [
    { question: 'Which topping?', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Olives' }] },
    { question: 'Which size?', multiSelect: false, options: [{ label: 'Small' }] },
  ];

  test('a valid body (multi-select labels, single-select label, free text) normalises', () => {
    const ok = approvalHook.validateQuestionAnswers(questions, {
      'Which topping?': 'Cheese, Olives',
      'Which size?': 'Small',
    });
    assert.deepEqual(ok, { ok: true, answers: { 'Which topping?': 'Cheese, Olives', 'Which size?': 'Small' } });
    // multi-select: labels plus ONE free-text part.
    assert.equal(approvalHook.validateQuestionAnswers(questions, {
      'Which topping?': 'Cheese, My own topping', 'Which size?': 'Small',
    }).ok, true);
  });

  test('answers_incomplete: a missing question; answers_unknown_question: an extra key', () => {
    assert.equal(approvalHook.validateQuestionAnswers(questions, { 'Which topping?': 'Cheese' }).error, 'answers_incomplete');
    assert.equal(approvalHook.validateQuestionAnswers(questions, {
      'Which topping?': 'Cheese', 'Which size?': 'Small', 'Which extra?': 'x',
    }).error, 'answers_unknown_question');
  });

  test('answers_invalid: blank value, two free-text multi-select parts, non-object answers', () => {
    assert.equal(approvalHook.validateQuestionAnswers(questions, { 'Which topping?': '  ', 'Which size?': 'Small' }).error, 'answers_invalid');
    assert.equal(approvalHook.validateQuestionAnswers(questions, {
      'Which topping?': 'One, Two, Three', 'Which size?': 'Small',
    }).error, 'answers_invalid');
    assert.equal(approvalHook.validateQuestionAnswers(questions, null).error, 'answers_invalid');
    assert.equal(approvalHook.validateQuestionAnswers(questions, []).error, 'answers_invalid');
  });

  test('questionAnswerOutput is the exact allow body', () => {
    assert.deepEqual(approvalHook.questionAnswerOutput(questions, { 'Which size?': 'Small' }), {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { questions, answers: { 'Which size?': 'Small' } } },
      },
    });
  });
});

describe('a PermissionRequest AskUserQuestion parks and the tail carries choice.form', () => {
  let harness;
  beforeEach(() => { harness = installPark(); });

  test('the question parks, the tail ships the form verbatim, and the phone answer returns the allow body', async () => {
    const payload = askPayload();
    const questions = askQuestions();
    const started = Date.now();
    const pending = resolveClaudeApprovalHookResponse({
      context: askContext(payload),
      decision: { decision: 'ask', decidedBy: 'unmapped_tool' },
      session: { id: SESSION },
      payload,
      questionPark: (qs) => approvalHook.parkQuestion(SESSION, qs),
    });

    // The live form — what every tail frame now carries.
    const form = approvalHook.questionFormFor(SESSION);
    assert.ok(form, 'a live form is recorded');
    assert.match(form.requestId, /^hookquestion-\d+-[a-z0-9]+$/);
    assert.equal(form.expiresAt, form.requestId ? form.expiresAt : 0);
    assert.ok(form.expiresAt >= started);
    assert.deepEqual(form.questions, approvalHook.questionContextFromHookPayload(payload).questions);

    const choice = buildTailExtras({ text: '', rows: [], questionForm: form }).choice;
    assert.deepEqual(choice.form, form);
    assert.equal(choice.form.requestId, form.requestId);
    assert.equal(choice.form.expiresAt, form.expiresAt);
    assert.deepEqual(choice.form.questions, questions.map((q) => ({
      question: q.question, header: q.header, multiSelect: q.multiSelect,
      options: q.options.map((o) => ({ label: o.label, description: o.description })),
    })));

    // A parsed screen keeps the form alongside its menu fields.
    const menuChoice = buildTailExtras({ text: 'What do you want to do?\n 1. A\n 2. B', rows: [], questionForm: form }).choice;
    if (menuChoice) assert.deepEqual(menuChoice.form, form);

    // The phone answers.
    const res = await _answerRemoteQuestionBody({
      deps: fakeDeps(), sessionId: SESSION, session: { id: SESSION }, body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.deepEqual(res, { ok: true, delivered: true, answered: true });

    const out = await pending;
    assert.equal(out.route, 'allow');
    assert.deepEqual(out.responseBody, approvalHook.questionAnswerOutput(
      approvalHook.questionContextFromHookPayload(payload).questions,
      { 'Which topping?': 'Cheese', 'Which size?': 'Small' },
    ));
    // The form is gone once answered.
    assert.equal(approvalHook.questionFormFor(SESSION), null);
  });
});

describe('refusals keep the park live', () => {
  beforeEach(() => { installPark(); });

  test('each invalid shape is refused with its named error and the park stays live', async () => {
    const payload = askPayload();
    const pending = resolveClaudeApprovalHookResponse({
      context: askContext(payload), decision: {}, session: { id: SESSION }, payload,
      questionPark: (qs) => approvalHook.parkQuestion(SESSION, qs),
    });
    const form = approvalHook.questionFormFor(SESSION);
    const deps = fakeDeps();
    const cases = [
      [{ request_id: form.requestId, answers: { 'Which topping?': 'Cheese' } }, 'answers_incomplete'],
      [{ request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small', 'Extra?': 'x' } }, 'answers_unknown_question'],
      [{ request_id: form.requestId, answers: { 'Which topping?': '  ', 'Which size?': 'Small' } }, 'answers_invalid'],
      [{ request_id: 'not-the-one', answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, 'question_not_pending'],
    ];
    for (const [body, error] of cases) {
      const res = await _answerRemoteQuestionBody({ deps, sessionId: SESSION, session: { id: SESSION }, body, message: {} });
      assert.equal(res.ok, false, JSON.stringify(body));
      assert.equal(res.error, error, JSON.stringify(body));
      assert.ok(approvalHook.questionFormFor(SESSION), `park still live after ${error}`);
      assert.equal(approvalHook.pendingQuestionRequestId(SESSION), form.requestId);
    }
    // A later valid body still answers.
    const ok = await _answerRemoteQuestionBody({
      deps, sessionId: SESSION, session: { id: SESSION },
      body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.deepEqual(ok, { ok: true, delivered: true, answered: true });
    assert.equal((await pending).route, 'allow');
  });
});

describe('a terminal-first answer wins; a later body is question_not_pending', () => {
  beforeEach(() => { installPark(); });

  test('resolveQuestionPark(…, "pass") — the next-hook-event seam — yields {}', async () => {
    const payload = askPayload();
    const pending = resolveClaudeApprovalHookResponse({
      context: askContext(payload), decision: {}, session: { id: SESSION }, payload,
      questionPark: (qs) => approvalHook.parkQuestion(SESSION, qs),
    });
    const form = approvalHook.questionFormFor(SESSION);
    // The handler's terminal-first seam: a new hook event for the session releases the park.
    assert.ok(approvalHook.resolveQuestionPark(SESSION, 'pass'));
    const out = await pending;
    assert.equal(out.route, 'pass');
    assert.deepEqual(out.responseBody, {});
    assert.equal(approvalHook.questionFormFor(SESSION), null);

    const late = await _answerRemoteQuestionBody({
      deps: fakeDeps(), sessionId: SESSION, session: { id: SESSION },
      body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.equal(late.ok, false);
    assert.equal(late.error, 'question_not_pending');
  });
});

describe('the deadline resolves to {} (injected timer, no real sleep)', () => {
  test('firing the park timer resolves the awaiting hook to an empty body', async () => {
    const harness = installPark();
    const payload = askPayload();
    const pending = resolveClaudeApprovalHookResponse({
      context: askContext(payload), decision: {}, session: { id: SESSION }, payload,
      questionPark: (qs) => approvalHook.parkQuestion(SESSION, qs),
    });
    assert.ok(approvalHook.questionFormFor(SESSION));
    harness.fire(); // the injected timer — the deadline elapsed
    const out = await pending;
    assert.equal(out.route, 'pass');
    assert.deepEqual(out.responseBody, {});
  });
});

// --- the hook handler (lib/api/permissions.js#handleApprovalHook) with fakes ----------------------

function fakeDeps() {
  const calls = { decideApproval: 0 };
  return {
    calls,
    recordSessionDiagnostic: () => {},
    _recordRuntimeInputResultForSession: () => {},
    _recordRuntimeInputAcceptedForSession: () => {},
    _runtimeInputBaseForSession: () => ({}),
  };
}

function configureHook(overrides = {}) {
  permissionsApi.configure({
    now: () => Date.parse('2026-11-22T00:00:00.000Z'),
    findLiveSessionByAnyId: () => null,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: () => {},
    approvalAgent: {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium', reason: 'needs review',
      }),
    },
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
    ...overrides,
  });
}

async function runHook(payload) {
  const body = JSON.stringify(payload);
  const res = {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(body);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

/** A program-membership db stub: `role` is the session's program role, or null for a non-member. */
function memberDb(role) {
  const member = role ? { ctm_session_id: SESSION, program_id: 'prog-1', role } : null;
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return { get: (id) => (member && member.ctm_session_id === String(id) ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member } : undefined) };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => ({ id: 'prog-1', slug: 'p', title: 'P', em_ctm_session_id: 'em-1', charter_json: null, charter_version: 1, state: 'active', ended_at: null, created_at: null, updated_at: null }) };
      if (/FROM program_grants/.test(sql)) return { all: () => [] };
      return { get: () => undefined, all: () => [] };
    },
  };
  return { dbFor: (domain) => (domain === 'programs' ? handle : null), getDomainDb: () => handle, addApprovalDecision: async () => 1 };
}

describe('a program TL never parks (PermissionRequest AskUserQuestion → {})', () => {
  // A live park is installed and the form cleared first: if the guard wrongly parked, a fresh
  // form would appear and the assertion below would catch it.
  beforeEach(() => { installPark(); });

  test('the guard refuses the TL and the resolver returns {} with no park', async () => {
    let decided = 0;
    configureHook({
      dbModule: memberDb('tl'),
      approvalAgent: { decideApproval: async () => { decided += 1; return { decision: 'ask' }; } },
    });
    const res = await runHook(askPayload());
    assert.equal(res.status, 200);
    assert.equal(res.body, '{}');
    assert.equal(approvalHook.questionFormFor(SESSION), null, 'a TL question is never parked');
    assert.equal(decided, 0, 'the approval cascade never runs');
  });
});

describe('PreToolUse AskUserQuestion is still {} and never runs the cascade', () => {
  beforeEach(() => { installPark(); });

  test('PreToolUse AskUserQuestion → {} and decideApproval is not called', async () => {
    let decided = 0;
    configureHook({ approvalAgent: { decideApproval: async () => { decided += 1; return { decision: 'ask' }; } } });
    const res = await runHook(askPayload({ hook_event_name: 'PreToolUse' }));
    assert.equal(res.status, 200);
    assert.equal(res.body, '{}');
    assert.equal(approvalHook.questionFormFor(SESSION), null, 'PreToolUse never parks a question');
    assert.equal(decided, 0, 'the approval cascade is never invoked for AskUserQuestion');
  });

  test('a PermissionRequest AskUserQuestion for a session CTM cannot name → {}', async () => {
    configureHook({ findLiveSessionByAnyId: () => ({}) });
    const res = await runHook(askPayload({ session_id: '' }));
    assert.equal(res.body, '{}');
  });
});

// ---------------------------------------------------------------------------------------------
// The INGRESS route is the PRIMARY terminal-first release (it is the
// only route that ever sees PostToolUse / Stop / UserPromptSubmit); the approval-endpoint seam is
// a sub-agent-safe BACKSTOP.
//
// The release is driven through the REAL entry point (ingressApi.handleClaudeHook) with a recorded
// EventEmitter response and the REAL wrapper routes from lib/agent-presets.js — PostToolUse /
// PostToolUseFailure by name, `stop` for the Stop event and `start` for UserPromptSubmit — exactly
// as tests/lead-work-notice.test.js drives the same route. That is the point of matching the
// payload's `hook_event_name` (bin/claude-hook.js fills it from the provider) rather than the URL
// route, which is CTM's own spelling and differs per event.
// ---------------------------------------------------------------------------------------------

function configureIngress() {
  ingressApi.configure({
    isLocalhost: () => true,
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {}, hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
    recordSessionDiagnostic: () => {},
  });
}

function ingressResponse() {
  const res = new EventEmitter();
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) { this.body = String(body || ''); this.emit('finish'); return this; };
  return res;
}

/** POST one Claude hook payload to /hook/claude/<route> — the shape bin/claude-hook.js posts. */
function sendIngressHook(route, payload) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  const res = ingressResponse();
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return res;
}

describe('ingress releases the park on the primary signals', () => {
  let harness;
  beforeEach(() => { harness = installPark(); configureIngress(); });

  test('isQuestionReleaseEvent: only PostToolUse(-Failure) of AskUserQuestion and Stop/UserPromptSubmit', () => {
    for (const p of [
      { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'AskUserQuestion' },
      { hook_event_name: 'Stop' },
      { hook_event_name: 'UserPromptSubmit' },
    ]) assert.equal(approvalHook.isQuestionReleaseEvent(p), true, JSON.stringify(p));
    for (const p of [
      { hook_event_name: 'PostToolUse', tool_name: 'Bash' },
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Read' },
      { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' },
      { hook_event_name: 'StopFailure' },
      { hook_event_name: 'SessionStart' },
      {},
      null,
    ]) assert.equal(approvalHook.isQuestionReleaseEvent(p), false, JSON.stringify(p));
  });

  test('PostToolUse of AskUserQuestion releases the park to {} and clears the form (+ one flush)', async () => {
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    assert.ok(form, 'parked first');

    sendIngressHook('PostToolUse', {
      ctm_id: SESSION, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: {},
    });
    assert.equal(approvalHook.questionFormFor(SESSION), null, 'the form is cleared at once');
    assert.deepEqual(harness.releases, [SESSION], 'exactly one release flush');

    const out = await pending;
    assert.equal(out.route, 'pass');
    assert.deepEqual(out.responseBody, {});

    const late = await _answerRemoteQuestionBody({
      deps: fakeDeps(), sessionId: SESSION, session: { id: SESSION },
      body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.equal(late.error, 'question_not_pending');
  });

  test('PostToolUseFailure of AskUserQuestion releases too', async () => {
    const pending = parkQuestion();
    assert.ok(approvalHook.questionFormFor(SESSION));
    sendIngressHook('PostToolUseFailure', {
      ctm_id: SESSION, hook_event_name: 'PostToolUseFailure', tool_name: 'AskUserQuestion', tool_input: {},
    });
    assert.equal(approvalHook.questionFormFor(SESSION), null);
    assert.deepEqual(harness.releases, [SESSION]);
    assert.equal((await pending).route, 'pass');
  });

  test('Stop (route "stop") and UserPromptSubmit (route "start") both release', async () => {
    for (const [route, event] of [['stop', 'Stop'], ['start', 'UserPromptSubmit']]) {
      const h = installPark();
      const pending = parkQuestion();
      assert.ok(approvalHook.questionFormFor(SESSION), event);
      sendIngressHook(route, { ctm_id: SESSION, hook_event_name: event });
      assert.equal(approvalHook.questionFormFor(SESSION), null, event);
      assert.deepEqual(h.releases, [SESSION], event);
      assert.equal((await pending).route, 'pass', event);
    }
  });

  test('only the three named events release: another tool, StopFailure, a menu PreToolUse or no ctm_id do not', async () => {
    for (const [route, p] of [
      ['PostToolUse', { ctm_id: SESSION, hook_event_name: 'PostToolUse', tool_name: 'Bash' }],
      ['PostToolUseFailure', { ctm_id: SESSION, hook_event_name: 'PostToolUseFailure', tool_name: 'Read' }],
      ['menu', { ctm_id: SESSION, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }],
      ['stop', { ctm_id: SESSION, hook_event_name: 'StopFailure' }],
      ['start', { ctm_id: SESSION, hook_event_name: 'SessionStart' }],
      ['PostToolUse', { ctm_id: '', hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: {} }], // an unset session id (bin/claude-hook.js sends '')
      ['stop', { ctm_id: null, hook_event_name: 'Stop' }], // a malformed ctm_id releases nothing
    ]) {
      const h = installPark();
      const pending = parkQuestion();
      sendIngressHook(route, p);
      assert.ok(approvalHook.questionFormFor(SESSION), `form still shown for ${JSON.stringify(p)}`);
      assert.deepEqual(h.releases, [], JSON.stringify(p));
      approvalHook.resolveQuestionPark(SESSION, 'pass'); // settle: leak no pending promise
      await pending;
    }
  });

  test('a PostToolUse after a PHONE answer is a no-op', async () => {
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    const answered = await _answerRemoteQuestionBody({
      deps: fakeDeps(), sessionId: SESSION, session: { id: SESSION },
      body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.deepEqual(answered, { ok: true, delivered: true, answered: true });
    assert.equal((await pending).route, 'allow');
    assert.deepEqual(harness.releases, [SESSION], 'the phone answer flushed once');

    sendIngressHook('PostToolUse', {
      ctm_id: SESSION, hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: {},
    });
    assert.deepEqual(harness.releases, [SESSION], 'no second flush');
    assert.equal(approvalHook.questionFormFor(SESSION), null);
  });
});

describe('the approval-endpoint seam is a sub-agent-safe backstop', () => {
  beforeEach(() => { installPark(); });

  test('a MAIN-AGENT PreToolUse releases the park (backstop)', async () => {
    configureHook({ findLiveSessionByAnyId: () => ({ id: SESSION }) });
    const pending = parkQuestion();
    assert.ok(approvalHook.questionFormFor(SESSION));
    await runHook(askPayload({ hook_event_name: 'PreToolUse' }));
    assert.equal(approvalHook.questionFormFor(SESSION), null, 'main-agent backstop released the park');
    assert.equal((await pending).route, 'pass');
  });

  test("a SUB-AGENT PreToolUse does NOT release the main agent's pending question", async () => {
    configureHook({ findLiveSessionByAnyId: () => ({ id: SESSION }) });
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    assert.ok(form);
    for (const marker of [{ agent_id: 'sub-1' }, { agent_type: 'worker' }, { parent_session_id: 'parent-1' }]) {
      await runHook(askPayload({ hook_event_name: 'PreToolUse', ...marker }));
      assert.equal(approvalHook.questionFormFor(SESSION)?.requestId, form.requestId, JSON.stringify(marker));
      assert.equal(approvalHook.pendingQuestionRequestId(SESSION), form.requestId, JSON.stringify(marker));
    }
    approvalHook.resolveQuestionPark(SESSION, 'pass');
    assert.equal((await pending).route, 'pass');
  });
});

// ---------------------------------------------------------------------------------------------
// The SELF-CONTAINED release.
// `buildClaudeHookSettings` scopes PostToolUse / PostToolUseFailure to AskUserQuestion, so the CTM
// holding the park sees the ask's own return on ITS OWN /api/approval/hook — no dependence on the
// machine's global ~/.claude hooks (pinned to one port). A post-tool event is NOT a decision event:
// it releases the park (main agent only) and answers `{}`, never running the cascade.
// ---------------------------------------------------------------------------------------------

/** Configure the hook handler and record every approval-hook decision diagnostic, so a test can prove
 *  the cascade tail (which records one per decision) never ran. */
function configureHookWithDiagnostics(overrides = {}) {
  const diags = [];
  configureHook({ recordSessionDiagnostic: (id, kind) => { diags.push(kind); }, ...overrides });
  return diags;
}

describe('the approval endpoint releases on its own PostToolUse AskUserQuestion', () => {
  let harness;
  beforeEach(() => { harness = installPark(); });

  test('main-agent PostToolUse AskUserQuestion releases the park, flushes once, answers {} with no cascade', async () => {
    let decided = 0;
    const diags = configureHookWithDiagnostics({
      findLiveSessionByAnyId: () => ({ id: SESSION }),
      approvalAgent: { decideApproval: async () => { decided += 1; return { decision: 'ask' }; } },
    });
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    assert.ok(form, 'parked first');

    const res = await runHook(askPayload({ hook_event_name: 'PostToolUse' }));
    assert.equal(res.status, 200);
    assert.equal(res.body, '{}');
    assert.equal(decided, 0, 'the approval cascade (decideApproval) never runs for a PostToolUse');
    assert.deepEqual(diags, [], 'no approval-hook decision diagnostic for a PostToolUse');
    assert.equal(approvalHook.questionFormFor(SESSION), null, 'the form is cleared at once');
    assert.deepEqual(harness.releases, [SESSION], 'exactly one release flush');

    const out = await pending;
    assert.equal(out.route, 'pass');
    assert.deepEqual(out.responseBody, {});
  });

  test('PostToolUseFailure AskUserQuestion releases too', async () => {
    const diags = configureHookWithDiagnostics({ findLiveSessionByAnyId: () => ({ id: SESSION }) });
    const pending = parkQuestion();
    assert.ok(approvalHook.questionFormFor(SESSION));
    const res = await runHook(askPayload({ hook_event_name: 'PostToolUseFailure' }));
    assert.equal(res.body, '{}');
    assert.deepEqual(diags, [], 'no approval-hook decision diagnostic for a PostToolUseFailure');
    assert.equal(approvalHook.questionFormFor(SESSION), null);
    assert.deepEqual(harness.releases, [SESSION]);
    assert.equal((await pending).route, 'pass');
  });

  test('a SUB-AGENT PostToolUse AskUserQuestion does NOT release (and still answers {})', async () => {
    const diags = configureHookWithDiagnostics({ findLiveSessionByAnyId: () => ({ id: SESSION }) });
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    for (const marker of [{ agent_id: 'sub-1' }, { agent_type: 'worker' }, { parent_session_id: 'parent-1' }]) {
      const res = await runHook(askPayload({ hook_event_name: 'PostToolUse', ...marker }));
      assert.equal(res.body, '{}', JSON.stringify(marker));
      assert.equal(approvalHook.questionFormFor(SESSION)?.requestId, form.requestId, JSON.stringify(marker));
      assert.equal(approvalHook.pendingQuestionRequestId(SESSION), form.requestId, JSON.stringify(marker));
    }
    assert.deepEqual(diags, [], 'a sub-agent post-tool call runs no approval-hook diagnostic');
    assert.deepEqual(harness.releases, [], 'a sub-agent post-tool call flushes nothing');
    approvalHook.resolveQuestionPark(SESSION, 'pass');
    assert.equal((await pending).route, 'pass');
  });

  test('a PostToolUse for another tool does not release, and answers {} (no cascade)', async () => {
    let decided = 0;
    const diags = configureHookWithDiagnostics({
      findLiveSessionByAnyId: () => ({ id: SESSION }),
      approvalAgent: { decideApproval: async () => { decided += 1; return { decision: 'deny' }; } },
    });
    const pending = parkQuestion();
    const res = await runHook({
      session_id: SESSION, cwd: '/tmp', tool_name: 'Bash',
      hook_event_name: 'PostToolUse', tool_input: { command: 'ls' }, permission_mode: 'default',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body, '{}');
    assert.equal(decided, 0, 'no cascade for a PostToolUse of another tool either');
    assert.deepEqual(diags, []);
    assert.ok(approvalHook.questionFormFor(SESSION), 'the park stays live');
    assert.deepEqual(harness.releases, []);
    approvalHook.resolveQuestionPark(SESSION, 'pass');
    await pending;
  });

  test('a PostToolUse after a PHONE answer is a no-op (no second flush)', async () => {
    const diags = configureHookWithDiagnostics({ findLiveSessionByAnyId: () => ({ id: SESSION }) });
    const pending = parkQuestion();
    const form = approvalHook.questionFormFor(SESSION);
    const answered = await _answerRemoteQuestionBody({
      deps: fakeDeps(), sessionId: SESSION, session: { id: SESSION },
      body: { request_id: form.requestId, answers: { 'Which topping?': 'Cheese', 'Which size?': 'Small' } }, message: {},
    });
    assert.deepEqual(answered, { ok: true, delivered: true, answered: true });
    assert.equal((await pending).route, 'allow');
    assert.deepEqual(harness.releases, [SESSION], 'the phone answer flushed once');

    const res = await runHook(askPayload({ hook_event_name: 'PostToolUse' }));
    assert.equal(res.body, '{}');
    assert.deepEqual(diags, [], 'a post-answer PostToolUse runs no approval-hook diagnostic');
    assert.deepEqual(harness.releases, [SESSION], 'no second flush');
    assert.equal(approvalHook.questionFormFor(SESSION), null);
  });
});
