'use strict';
// The per-prompt lead-work cost notice:
//
// Two layers, both here: the pure `noteLeadWork` state machine and the ingress
// wiring that puts the notice on the SAME PostToolUse response as the worker notices, for a lead only,
// recording one `lead-work-notice` census row.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const notices = require('../lib/session-create/worker-notices');
const leadWorkTracker = require('../lib/lead-work-tracker');
const ingressApi = require('../lib/api/ingress');
const { WORKER_CLASSES } = require('@memda/shared/lead-work-class');
const constants = require('@memda/shared/lead-work-constants.json');

// N from the census constant (N = H + 1, a measured number, never a literal here).
const N = notices.BREAK_EVEN_CALLS;

const PROMPT = 'p-1';

test.beforeEach(() => {
  notices._resetForTest();
  leadWorkTracker._resetForTest();
});

test('the constants agree: N is the census constant and the worker classes are the shared set', () => {
  assert.equal(N, constants.breakEvenCalls.claude);
  assert.ok(N >= 1);
  assert.ok(WORKER_CLASSES.has('read') && WORKER_CLASSES.has('edit') && WORKER_CLASSES.has('test') && WORKER_CLASSES.has('shell-other'));
  assert.ok(!WORKER_CLASSES.has('lead-doc'), 'a lead-doc edit is never counted');
  assert.ok(!WORKER_CLASSES.has('delegate'));
});

test('the call below the break-even produces no notice; the break-even call produces exactly one', () => {
  for (let i = 1; i < N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-a', { promptId: PROMPT, workClass: 'read' }), null, `call ${i} of ${N}`);
  }
  const nth = notices.noteLeadWork('lead-a', { promptId: PROMPT, workClass: 'read' });
  assert.ok(nth, `call ${N} fires`);
  assert.equal(nth.kind, 'lead-work');
  assert.equal(typeof nth.text, 'string');
  assert.match(nth.text, new RegExp(`^Lead work: ${N} worker-class calls \\(read\\) in this prompt\\.`));
});

test('3N fires the second notice and nothing fires after it', () => {
  for (let i = 1; i <= N; i += 1) notices.noteLeadWork('lead-b', { promptId: PROMPT, workClass: 'test' });
  for (let i = N + 1; i < 3 * N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-b', { promptId: PROMPT, workClass: 'test' }), null, `call ${i}`);
  }
  const second = notices.noteLeadWork('lead-b', { promptId: PROMPT, workClass: 'test' });
  assert.ok(second, `call ${3 * N} fires the second notice`);
  assert.match(second.text, new RegExp(`^Lead work: ${3 * N} worker-class calls \\(test\\) in this prompt\\.`));
  for (let i = 3 * N + 1; i <= 3 * N + 4; i += 1) {
    assert.equal(notices.noteLeadWork('lead-b', { promptId: PROMPT, workClass: 'test' }), null, `call ${i} after the second`);
  }
});

test('a delegate call in the prompt suppresses the notice', () => {
  for (let i = 1; i < N; i += 1) notices.noteLeadWork('lead-c', { promptId: PROMPT, workClass: 'read' });
  assert.equal(notices.noteLeadWork('lead-c', { promptId: PROMPT, workClass: 'delegate' }), null);
  for (let i = N; i <= 3 * N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-c', { promptId: PROMPT, workClass: 'read' }), null, `call ${i} after the delegation`);
  }
  // At the state level: the tracker's own delegation fact suppresses it just as `delegate` does.
  assert.equal(notices.noteLeadWork('lead-c2', { promptId: PROMPT, workClass: 'read', delegatedThisPrompt: true }), null);
  for (let i = 2; i <= 3 * N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-c2', { promptId: PROMPT, workClass: 'read', delegatedThisPrompt: true }), null, `call ${i}`);
  }
});

test('a new promptId resets the count (the N-1th call of the new prompt is silent, the Nth fires)', () => {
  for (let i = 1; i <= N; i += 1) notices.noteLeadWork('lead-d', { promptId: 'p-old', workClass: 'read' });
  for (let i = 1; i < N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-d', { promptId: 'p-new', workClass: 'read' }), null, `new prompt call ${i}`);
  }
  const fired = notices.noteLeadWork('lead-d', { promptId: 'p-new', workClass: 'read' });
  assert.ok(fired, 'the new prompt fires on its own Nth call');
  assert.equal(notices.leadWorkSnapshot('lead-d').workerCalls, N);
  assert.equal(notices.leadWorkSnapshot('lead-d').promptId, 'p-new');
});

test('lead-doc edits do not count and never fire', () => {
  for (let i = 1; i <= 3 * N; i += 1) {
    assert.equal(notices.noteLeadWork('lead-e', { promptId: PROMPT, workClass: 'lead-doc' }), null, `lead-doc ${i}`);
  }
  assert.equal(notices.leadWorkSnapshot('lead-e').workerCalls, 0);
  // A real worker call still counts afterwards: the lead-doc edits were not merely delayed.
  for (let i = 1; i < N; i += 1) assert.equal(notices.noteLeadWork('lead-e', { promptId: PROMPT, workClass: 'read' }), null);
  assert.ok(notices.noteLeadWork('lead-e', { promptId: PROMPT, workClass: 'read' }));
});

test('the notice text is one line and at most 400 characters', () => {
  for (let i = 1; i <= 3 * N; i += 1) {
    const fired = notices.noteLeadWork('lead-f', { promptId: PROMPT, workClass: 'shell-other' });
    if (!fired) continue;
    assert.ok(fired.text.length <= 400, `len=${fired.text.length}`);
    assert.ok(!fired.text.includes('\n'));
    assert.match(fired.text, /memda_delegate_implementation/);
  }
  // The longest class list the counter can name.
  for (const cls of ['edit', 'test', 'read', 'shell-other']) notices.noteLeadWork('lead-g', { promptId: PROMPT, workClass: cls });
  const all = notices.leadWorkSnapshot('lead-g');
  assert.deepEqual(all.classes, ['edit', 'test', 'read', 'shell-other']);
});

test('the state map is bounded (LRU): a cold lead is evicted, so it cannot grow without limit', () => {
  const max = notices.LEAD_WORK_MAX_PARENTS;
  for (let i = 0; i <= max; i += 1) notices.noteLeadWork(`parent-${i}`, { promptId: PROMPT, workClass: 'read' });
  assert.equal(notices.leadWorkSnapshot('parent-0').workerCalls, 0, 'the coldest parent was evicted');
  assert.equal(notices.leadWorkSnapshot(`parent-${max}`).workerCalls, 1, 'the newest parent is kept');
});

// ── the ingress wiring ────────────────────────────────────────────────────────────
//
// The hook is driven through its REAL entry point (handleClaudeHook) with a recorded EventEmitter
// response, exactly as tests/program-rulings.test.js does. `getWorkerSession` is the read that tells
// a worker session from a lead.

const WORKER_ID = 'sess-is-a-worker';

function hookDbModule() {
  return {
    getWorkerSession: (id) => (String(id) === WORKER_ID ? { ctm_session_id: WORKER_ID } : null),
    getSetting: (_key, def) => def,
    flushWal: () => {},
  };
}

function configureHookIngress(diagnostics) {
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule: hookDbModule(),
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {}, hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
    recordSessionDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }),
  });
}

function hookResponse() {
  const res = new EventEmitter();
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) { this.body = String(body || ''); this.emit('finish'); return this; };
  return res;
}

function sendHook(route, payload) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  const res = hookResponse();
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return res;
}

function postToolUseBody(ctmId, extra = {}) {
  return {
    ctm_id: ctmId, hook_event_name: 'PostToolUse', tool_name: 'Read', prompt_id: PROMPT,
    work_class: 'read', tool_input: { file_path: 'src/a.js' }, ...extra,
  };
}

function noticeTexts(res) {
  const body = res.body ? JSON.parse(res.body) : {};
  return Array.isArray(body.notices) ? body.notices.map((n) => n.text) : [];
}

test('the Nth PostToolUse response carries the notice and records one lead-work-notice row', () => {
  const diagnostics = [];
  configureHookIngress(diagnostics);
  let fired = null;
  for (let i = 1; i <= N; i += 1) {
    const res = sendHook('PostToolUse', postToolUseBody('lead-wire-1'));
    const texts = noticeTexts(res);
    if (i < N) assert.deepEqual(texts, [], `call ${i} carries no notice`);
    else fired = texts;
  }
  assert.equal(fired.length, 1, 'exactly one notice on the Nth call');
  assert.match(fired[0], new RegExp(`^Lead work: ${N} worker-class calls \\(read\\) in this prompt\\.`));
  assert.ok(fired[0].length <= 400);
  const rows = diagnostics.filter((d) => d.kind === 'lead-work-notice');
  assert.equal(rows.length, 1, 'exactly one census row');
  assert.deepEqual(rows[0], {
    id: 'lead-wire-1', kind: 'lead-work-notice', payload: { workerCalls: N, classes: ['read'], fired: 1 },
  });
  // The notice carries no receipt id: nothing is acknowledged by delivering it.
  assert.equal(JSON.parse(sendHook('PostToolUse', postToolUseBody('lead-wire-2')).body).notices, undefined);
});

test('a lead whose prompt already delegated gets no notice', () => {
  const diagnostics = [];
  configureHookIngress(diagnostics);
  const leadId = 'lead-wire-delegated';
  leadWorkTracker.noteDelegation(leadId);
  for (let i = 1; i <= 3 * N; i += 1) {
    assert.deepEqual(noticeTexts(sendHook('PostToolUse', postToolUseBody(leadId))), [], `call ${i} is silent`);
  }
  assert.deepEqual(diagnostics.filter((d) => d.kind === 'lead-work-notice'), []);
});

test('a sub-agent payload and a worker session never get a notice', () => {
  const diagnostics = [];
  configureHookIngress(diagnostics);
  for (let i = 1; i <= N + 1; i += 1) {
    assert.deepEqual(noticeTexts(sendHook('PostToolUse', postToolUseBody('lead-wire-sub', { agent_id: 'agent-1' }))), []);
  }
  for (let i = 1; i <= N + 1; i += 1) {
    assert.deepEqual(noticeTexts(sendHook('PostToolUse', postToolUseBody(WORKER_ID))), []);
  }
  assert.deepEqual(diagnostics.filter((d) => d.kind === 'lead-work-notice'), []);
});

test('a PostToolUse with no work_class field (an older wrapper) is untouched', () => {
  const diagnostics = [];
  configureHookIngress(diagnostics);
  for (let i = 1; i <= N + 2; i += 1) {
    const payload = postToolUseBody('lead-wire-old');
    delete payload.work_class;
    assert.deepEqual(noticeTexts(sendHook('PostToolUse', payload)), []);
  }
  assert.deepEqual(diagnostics.filter((d) => d.kind === 'lead-work-notice'), []);
});
