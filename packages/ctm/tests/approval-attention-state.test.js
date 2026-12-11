'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');

let approvalUiProgram;
let selectorsProgram;
let coreUtilProgram;
test.before(async () => {
  [approvalUiProgram, selectorsProgram, coreUtilProgram] = await Promise.all([
    captureFrontendProgram('js/app/approvals-ui.js'),
    captureFrontendProgram('js/core/session-selectors.js'),
    captureFrontendProgram('js/core/01-util.js'),
  ]);
});

function runApprovalPrograms(context) {
  // The authored boot effect reads this exact key to restore the collapsed panel.
  const storageReads = [];
  context.localStorage = { getItem(key) { storageReads.push(key); return null; } };
  runFrontendProgram(coreUtilProgram, context);
  runFrontendProgram(selectorsProgram, context);
  runFrontendProgram(approvalUiProgram, context);
  assert.deepEqual(storageReads, ['ctm-sa-collapsed'], 'the complete program restores its stored panel state');
}

const {
  KINDS,
  applyApprovalAttentionFrame,
  approvalRespondCapabilities,
  buildDeliveryBlockedAttention,
  serializeApprovalAttention,
  updateSessionApprovalAttention,
} = require('../lib/approval-attention-state');

test('server projection is bounded and actionable only for exact verified recovery', () => {
  const session = { id: 'session-1' };
  const result = updateSessionApprovalAttention(session, {
    kind: 'recovered',
    state: 'verified',
    actionSurface: 'recovery',
    label: 'x'.repeat(500),
    requestId: 'approval-1',
    groupKey: 'g'.repeat(500),
    reasonCode: 'verified_pending',
    interactionId: 'interaction-1',
    actionable: true,
  });
  assert.equal(result.changed, true);
  assert.equal(result.frame.seq, 1);
  assert.equal(result.frame.state.label.length, 160);
  assert.equal(result.frame.state.groupKey.length, 200);
  assert.equal(result.frame.state.actionable, true);

  const hook = updateSessionApprovalAttention(session, {
    kind: 'hook_park', state: 'waiting', actionSurface: 'pending',
    label: 'Hook approval', requestId: 'hook:req-1', actionable: true,
  });
  assert.equal(hook.frame.state.actionable, false, 'session chrome never directly acts on hook parks');
});

test('identical semantic projection is memoized without sequence churn', () => {
  const session = { id: 'session-1' };
  const first = updateSessionApprovalAttention(session, {
    kind: 'pending_review', state: 'waiting', actionSurface: 'pending',
    label: 'Bash', groupKey: 'group-1',
  });
  const repeat = updateSessionApprovalAttention(session, {
    kind: 'pending_review', state: 'waiting', actionSurface: 'pending',
    label: 'Bash', groupKey: 'group-1',
  });
  assert.equal(first.changed, true);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.frame.seq, 1);
});

test('clear publishes one null sequence and repeated clear is stable', () => {
  const session = { id: 'session-1' };
  updateSessionApprovalAttention(session, {
    kind: 'pending_review', state: 'waiting', actionSurface: 'pending', label: 'Bash',
  });
  const cleared = updateSessionApprovalAttention(session, null);
  const repeated = updateSessionApprovalAttention(session, null);
  assert.deepEqual(cleared, { changed: true, frame: { seq: 2, state: null } });
  assert.deepEqual(repeated, { changed: false, frame: { seq: 2, state: null } });
  assert.deepEqual(serializeApprovalAttention(session), { seq: 2, state: null });
});

test('a new process sequence base makes restart hydration newer even with null state', () => {
  const restored = { id: 'session-1' };
  assert.deepEqual(serializeApprovalAttention(restored, 9000), { seq: 9000, state: null });
  const raised = updateSessionApprovalAttention(restored, {
    kind: 'recovered', state: 'verified', actionSurface: 'recovery',
    requestId: 'approval-1', actionable: true,
  }, 9000);
  assert.equal(raised.frame.seq, 9001);
  const cleared = updateSessionApprovalAttention(restored, null, 9000);
  assert.deepEqual(cleared.frame, { seq: 9002, state: null });
});

test('client application accepts only a strictly newer sequence', () => {
  let current = { seq: 4, state: { kind: 'pending_review', label: 'old' } };
  const stale = applyApprovalAttentionFrame(current, {
    seq: 3,
    state: { kind: 'recovered', state: 'verified', actionSurface: 'recovery', requestId: 'approval-old' },
  });
  assert.equal(stale.applied, false);
  assert.equal(stale.current, current);

  const newer = applyApprovalAttentionFrame(current, { seq: 5, state: null });
  assert.equal(newer.applied, true);
  assert.deepEqual(newer.current, { seq: 5, state: null });
  current = newer.current;

  const resurrection = applyApprovalAttentionFrame(current, {
    seq: 4,
    state: { kind: 'pending_review', state: 'waiting', actionSurface: 'pending', label: 'late' },
  });
  assert.equal(resurrection.applied, false);
  assert.deepEqual(resurrection.current, { seq: 5, state: null });
});

test('unknown enums and missing exact recovery id fail closed', () => {
  const session = { id: 'session-1' };
  const result = updateSessionApprovalAttention(session, {
    kind: 'surprise', state: 'magic', actionSurface: 'terminal', actionable: true,
  });
  assert.equal(result.frame.state.kind, 'pending_review');
  assert.equal(result.frame.state.state, 'waiting');
  assert.equal(result.frame.state.actionSurface, 'pending');
  assert.equal(result.frame.state.actionable, false);
});

test('server publishes, hydrates, and clears the projection from lifecycle owners', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'lib', 'approval-attention-runtime.js'), 'utf8');
  const approvals = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');
  const approvalUi = readFrontendSource('js/app/approvals-ui.js');
  assert.match(server, /createApprovalAttentionRuntime\([\s\S]{0,900}sequenceBase:[\s\S]{0,180}_serverStartedAt/);
  assert.match(server, /approvalAttention:\s*_approvalAttentionFrame\(s\.id\)/);
  assert.match(runtime, /type:\s*'approval-attention'/);
  assert.match(runtime, /function clearForRequest\([\s\S]{0,420}publish\(sessionId, null/);
  assert.match(server, /kind:\s*'hook_park'/);
  assert.match(runtime, /kind:\s*'recovered'/);
  assert.match(approvals, /publishApprovalAttention\(sessionId,\s*\{[\s\S]{0,220}kind:\s*'pending_review'/);
  const resolveStart = server.indexOf("const resolveMatch = url.pathname.match(/^\\/api\\/runtime\\/approvals");
  const resolveEnd = server.indexOf('\n  } catch (err)', resolveStart);
  assert.notEqual(resolveStart, -1);
  assert.notEqual(resolveEnd, -1);
  assert.match(server.slice(resolveStart, resolveEnd), /approvalResolveResultIsTerminal\(result\)[\s\S]{0,260}_clearApprovalAttentionForRequest/);
  const websocket = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'terminal-attach.js'), 'utf8');
  assert.match(websocket, /approvalResolveResultIsTerminal\(result\)[\s\S]{0,260}_clearApprovalAttentionForRequest/);
  assert.match(approvalUi, /current\?\.requestId[\s\S]{0,180}attention\.requestId[\s\S]{0,180}clearSessionApprovalAttention/);
});

test('recovered actionability waits for durable exact-id persistence', () => {
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'lib', 'approval-attention-runtime.js'), 'utf8');
  const start = runtime.indexOf('function persistRecoveredApproval(');
  const end = runtime.indexOf('\n  return Object.freeze(', start + 1);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = runtime.slice(start, end);
  assert.match(body, /approval_persistence_pending/);
  assert.match(body, /actionable:\s*false/);
  assert.match(body, /outcome\?\.record\s*\?/);
  const exactOwner = body.indexOf('current?.requestId');
  const durableRecord = body.indexOf('outcome?.record ?');
  const actionable = body.indexOf('actionable: true', durableRecord);
  assert.ok(exactOwner >= 0 && durableRecord > exactOwner && actionable > durableRecord);
});

// The delivery_blocked frame shape.
test('delivery_blocked is actionable with the closed action set, bounded and deduped', () => {
  const session = { id: 'session-db-1' };
  const result = updateSessionApprovalAttention(session, {
    kind: 'delivery_blocked',
    state: 'waiting',
    actionSurface: 'pending',
    reasonCode: 'host_contract_mismatch',
    label: 'Codex approval',
    requestId: 'approval-db-1',
    groupKey: 'g1',
    actionable: true,
    actions: ['approve_now', 'retry', 'pause_auto', 'bogus_action', 'approve_now'],
  });
  assert.equal(result.changed, true);
  assert.equal(result.frame.state.kind, 'delivery_blocked');
  assert.equal(result.frame.state.actionSurface, 'pending');
  assert.equal(result.frame.state.actionable, true);
  assert.ok(result.frame.state.actions.includes('approve_now'));
  assert.ok(result.frame.state.actions.includes('retry'));
  assert.ok(result.frame.state.actions.includes('pause_auto'));
  assert.ok(!result.frame.state.actions.includes('bogus_action'));
});

test('delivery_blocked without a requestId is never actionable', () => {
  const session = { id: 'session-db-2' };
  const result = updateSessionApprovalAttention(session, {
    kind: 'delivery_blocked',
    state: 'waiting',
    actionSurface: 'pending',
    reasonCode: 'host_contract_mismatch',
    label: 'Codex approval',
    requestId: '',
    actionable: true,
    actions: ['approve_now', 'retry', 'pause_auto'],
  });
  assert.equal(result.frame.state.actionable, false);
});

test('delivery warning builder disables a released attempt without changing its semantic warning', () => {
  assert.equal(typeof buildDeliveryBlockedAttention, 'function');
  const state = buildDeliveryBlockedAttention({
    reasonCode: 'approval_budget_exhausted', label: 'Approval needed',
    requestId: 'shadow:delivery:1', groupKey: 'provider-prompt-1', released: true,
    actions: ['approve_now', 'retry', 'pause_auto'],
  });
  assert.deepEqual(state, {
    kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
    reasonCode: 'approval_budget_exhausted', label: 'Approval needed', requestId: '',
    groupKey: 'provider-prompt-1', actionable: false, actions: [],
  });
  const normalized = updateSessionApprovalAttention({ id: 'released' }, state).frame.state;
  assert.deepEqual(normalized, { ...state, detail: '', interactionId: '', description: '', command: '', reason: '', requester: '', expiresAt: null, decisionRowId: null });
});

test('delivery warning builder keeps current pending request controls', () => {
  assert.equal(typeof buildDeliveryBlockedAttention, 'function');
  const state = buildDeliveryBlockedAttention({
    reasonCode: 'lease_or_writer_rejected', label: 'Approval needed',
    requestId: 'shadow:delivery:2', groupKey: 'provider-prompt-2', released: false,
    actions: ['approve_now', 'retry', 'pause_auto'],
  });
  assert.deepEqual(state, {
    kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
    reasonCode: 'lease_or_writer_rejected', label: 'Approval needed', requestId: 'shadow:delivery:2',
    groupKey: 'provider-prompt-2', actionable: true,
    actions: ['approve_now', 'retry', 'pause_auto'],
  });
  const normalized = updateSessionApprovalAttention({ id: 'pending' }, state).frame.state;
  assert.deepEqual(normalized, { ...state, detail: '', interactionId: '', description: '', command: '', reason: '', requester: '', expiresAt: null, decisionRowId: null });
});

test('delivery warning builder preserves a pending caller action subset without aliasing it', () => {
  const actions = ['retry'];
  const state = buildDeliveryBlockedAttention({
    reasonCode: 'approval_budget_exhausted', label: 'Approval needed',
    requestId: 'shadow:delivery:subset', groupKey: 'provider-prompt-subset',
    released: false, actions,
  });
  assert.deepEqual(state.actions, ['retry']);
  assert.notEqual(state.actions, actions);
  assert.deepEqual(
    updateSessionApprovalAttention({ id: 'pending-subset' }, state).frame.state.actions,
    ['retry'],
  );
});

test('delivery warning builder preserves the auto-paused resume action for a pending request', () => {
  assert.equal(typeof buildDeliveryBlockedAttention, 'function');
  const state = buildDeliveryBlockedAttention({
    reasonCode: 'auto_paused', label: 'Approval needed',
    requestId: 'shadow:delivery:3', groupKey: 'provider-prompt-3', released: false,
    actions: ['approve_now', 'resume_auto'],
  });
  assert.deepEqual(state, {
    kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
    reasonCode: 'auto_paused', label: 'Approval needed', requestId: 'shadow:delivery:3',
    groupKey: 'provider-prompt-3', actionable: true,
    actions: ['approve_now', 'resume_auto'],
  });
  const normalized = updateSessionApprovalAttention({ id: 'auto-paused' }, state).frame.state;
  assert.deepEqual(normalized, { ...state, detail: '', interactionId: '', description: '', command: '', reason: '', requester: '', expiresAt: null, decisionRowId: null });
});

test('pending_review carries only its capability-specific re-evaluate action without becoming generic actionable', () => {
  const session = {};
  const result = updateSessionApprovalAttention(session, {
    kind: 'pending_review', state: 'waiting', requestId: 'shadow:review:1',
    actions: ['reevaluate', 'approve_now'], actionable: true,
    detail: 'Legacy raw-text match; this is review evidence, not execution proof.',
  });
  assert.deepEqual(result.frame.state.actions, ['reevaluate']);
  assert.equal(result.frame.state.actionable, false);
  assert.match(result.frame.state.detail, /not execution proof/);
});

// The recheck-tick "no approval on screen" branch must clear a
// live delivery_blocked chip within that same tick.
test('server clears delivery_blocked attention on the same recheck tick the prompt disappears', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf("if (!msg.rawDetected) {");
  const end = server.indexOf('\n    }', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  assert.match(server.slice(start, end), /_clearDeliveryBlockedAttention\(msg\.sessionId/);
});

// The intervention chip renders delivery_blocked with the exact
// copy + button set + clear-on-terminal-state guard from the spec.
test('client chip renders delivery_blocked copy, three actions, and clears on terminal states', () => {
  const approvalUi = readFrontendSource('js/app/approvals-ui.js');
  assert.match(approvalUi, /Auto-approve could not deliver: \$\{text\}/);
  assert.match(approvalUi, /approve_now: 'Approve now'/);
  assert.match(approvalUi, /retry: 'Retry'/);
  assert.match(approvalUi, /pause_auto: 'Pause auto-approve'/);
  assert.match(approvalUi, /\['resolved', 'expired', 'superseded'\]\.includes\(String\(attention\.state/);
  assert.match(approvalUi, /postApprovalDeliveryAction/);
  assert.match(approvalUi, /'\/api\/approvals\/' \+ encodeURIComponent\(approvalId\) \+ '\/action'/);
});

function makeInertElement(tagName) {
  const element = {
    tagName: String(tagName).toUpperCase(),
    children: [],
    className: '',
    dataset: {},
    style: {},
    attributes: {},
    listeners: {},
    disabled: false,
    textContent: '',
    parentNode: null,
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...children) { children.forEach(child => this.appendChild(child)); },
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.children) {
          if ((selector === 'button' && child.tagName === 'BUTTON')
              || (selector.startsWith('.') && child.className.split(/\s+/).includes(selector.slice(1)))) {
            found.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return found;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  return element;
}

function loadDeliveryBlockedRenderer(attention) {
  const toolbar = makeInertElement('div');
  toolbar.className = 'session-toolbar';
  const postCalls = [];
  const state = { sessions: new Map([['session-1', { container: { querySelector: () => toolbar }, _approvalAttention: attention }]]) };
  const context = {
    Array,
    Object,
    String,
    window: { CSS: { escape: value => value } },
    CSS: { escape: value => value },
    document: {
      createElement: makeInertElement,
      createTextNode: text => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
      querySelector: () => null,
    },
    state,
    postApprovalDeliveryAction(sessionId, requestId, action) {
      postCalls.push({ sessionId, requestId, action });
      return Promise.resolve({ ok: false, error: 'not_sent' });
    },
    clearSessionApprovalAttention() {},
    toast() {},
  };
  const postAction = context.postApprovalDeliveryAction;
  const clearAttention = context.clearSessionApprovalAttention;
  runApprovalPrograms(context);
  context.postApprovalDeliveryAction = postAction;
  context.clearSessionApprovalAttention = clearAttention;
  context.render = context.renderSessionInterventionChip;
  const rendered = context.render('session-1');
  const chip = toolbar.querySelector('.session-intervention-chip');
  return { chip, postCalls, rendered };
}

function deliveryButtons(chip) {
  return chip ? chip.querySelectorAll('button') : [];
}

test('actual released delivery warning retains its status but renders no invented controls or POSTs', () => {
  const released = updateSessionApprovalAttention({ id: 'released-render' }, buildDeliveryBlockedAttention({
    reasonCode: 'approval_budget_exhausted', label: 'Approval needed', requestId: 'shadow:released',
    groupKey: 'provider-prompt-released', released: true, actions: ['approve_now', 'retry', 'pause_auto'],
  })).frame.state;
  const { chip, postCalls, rendered } = loadDeliveryBlockedRenderer(released);
  assert.equal(rendered, true);
  const status = chip.querySelector('.session-intervention-status');
  assert.equal(status.attributes.role, 'status');
  assert.equal(status.attributes['aria-live'], 'polite');
  assert.equal(status.attributes['aria-atomic'], 'true');
  assert.match(status.textContent, /could not confirm the prompt within the delivery budget/);
  assert.deepEqual(deliveryButtons(chip), []);
  assert.deepEqual(postCalls, []);
});

test('delivery controls fail closed for malformed, unknown, non-actionable, and missing-id notices', () => {
  const base = { kind: 'delivery_blocked', state: 'waiting', reasonCode: 'auto_paused', requestId: 'approval-1', actionable: true };
  const cases = [
    { name: 'explicit empty list', attention: { ...base, actions: [] } },
    { name: 'null list', attention: { ...base, actions: null } },
    { name: 'string list', attention: { ...base, actions: 'retry' } },
    { name: 'object list', attention: { ...base, actions: {} } },
    { name: 'unknown and inherited label keys', attention: { ...base, actions: ['bogus', 'toString'] } },
    { name: 'non-string action elements', attention: { ...base, actions: [undefined, null, {}, ['retry']] } },
    { name: 'false actionable', attention: { ...base, actionable: false, actions: ['retry'] } },
    { name: 'truthy nonboolean actionable', attention: { ...base, actionable: 'true', actions: ['retry'] } },
    { name: 'missing request id', attention: { ...base, requestId: '', actions: ['retry'] } },
    { name: 'absent actions field without exact actionability', attention: { ...base, actionable: false } },
    { name: 'absent actions field without an id', attention: { ...base, requestId: '' } },
  ];
  for (const { name, attention } of cases) {
    const { chip, postCalls, rendered } = loadDeliveryBlockedRenderer(attention);
    assert.equal(rendered, true, name);
    assert.deepEqual(deliveryButtons(chip), [], name);
    assert.deepEqual(postCalls, [], name);
  }
});

test('delivery controls preserve pending allowed subsets, callbacks, and absent-only legacy actions', async () => {
  const pending = loadDeliveryBlockedRenderer({
    kind: 'delivery_blocked', state: 'waiting', reasonCode: 'auto_paused', requestId: 'approval-pending',
    actionable: true, actions: ['retry', 'resume_auto'],
  });
  assert.equal(pending.rendered, true);
  const pendingButtons = deliveryButtons(pending.chip);
  assert.deepEqual(pendingButtons.map(button => button.textContent), ['Retry', 'Resume auto-approve']);
  assert.deepEqual(pendingButtons.map(button => button.dataset.action), ['retry', 'resume_auto']);
  assert.equal(pendingButtons[0].disabled, false);
  const click = pendingButtons[0].listeners.click();
  assert.equal(pendingButtons[0].disabled, true, 'click disables controls while its POST is pending');
  await click;
  assert.deepEqual(pending.postCalls, [{ sessionId: 'session-1', requestId: 'approval-pending', action: 'retry' }]);

  const mixed = loadDeliveryBlockedRenderer({
    kind: 'delivery_blocked', state: 'waiting', reasonCode: 'auto_paused', requestId: 'approval-mixed',
    actionable: true, actions: ['bogus', 'retry', 'toString'],
  });
  assert.equal(mixed.rendered, true);
  assert.deepEqual(deliveryButtons(mixed.chip).map(button => button.dataset.action), ['retry']);

  const legacyAttention = { kind: 'delivery_blocked', state: 'waiting', reasonCode: 'auto_paused', requestId: 'approval-legacy', actionable: true };
  const legacy = loadDeliveryBlockedRenderer(legacyAttention);
  assert.equal(legacy.rendered, true);
  assert.deepEqual(deliveryButtons(legacy.chip).map(button => button.dataset.action), ['approve_now', 'retry', 'pause_auto']);

  for (const terminalState of ['resolved', 'expired', 'superseded']) {
    const { chip, rendered } = loadDeliveryBlockedRenderer({ ...legacyAttention, state: terminalState });
    assert.equal(rendered, false, terminalState);
    assert.equal(chip, null, terminalState);
  }
});

// (hook-park banner truth): the five human-facing facts ride the normalized
// state through the closed key set; unknown input keys are still dropped.
const KNOWN_ATTENTION_KEYS = [
  'kind', 'state', 'actionSurface', 'label', 'requestId', 'groupKey', 'reasonCode',
  'detail', 'interactionId', 'actions', 'actionable',
  'description', 'command', 'reason', 'requester', 'expiresAt', 'decisionRowId',
];

test('normalize keeps exactly the 17 known keys and bounds the five new fields', () => {
  const input = {
    kind: 'hook_park', state: 'waiting', actionSurface: 'pending',
    label: 'Bash command', requestId: 'hook:r1', groupKey: 'g1', reasonCode: 'protected_path_write',
    description: 'd'.repeat(5000),
    command: 'c'.repeat(5000),
    reason: 'r'.repeat(5000),
    requester: 'q'.repeat(5000),
    expiresAt: 12.9,
    actionable: true, // hook_park still forces false
  };
  for (let i = 0; i < 40; i++) input[`junk_${i}`] = `junk-${i}`;
  const session = { id: 'session-ac0d' };
  const { frame } = updateSessionApprovalAttention(session, input);
  const state = frame.state;
  assert.deepEqual(Object.keys(state).sort(), [...KNOWN_ATTENTION_KEYS].sort());
  assert.equal(state.description.length, 200);
  assert.equal(state.command.length, 2000);
  assert.equal(state.reason.length, 200);
  assert.equal(state.requester.length, 80);
  assert.equal(state.expiresAt, 12, '12.9 floors to 12');
  assert.equal(state.actionable, false, 'hook_park forces actionable:false');

  const badType = updateSessionApprovalAttention({ id: 'session-ac0d-2' }, {
    kind: 'hook_park', description: 'x', command: 'y', reason: 'z', requester: 'w', expiresAt: '12',
  }).frame.state;
  assert.equal(badType.expiresAt, null, "expiresAt:'12' string is not a finite number -> null");
  assert.equal(badType.description, 'x');

  const zero = updateSessionApprovalAttention({ id: 'session-ac0d-3' }, {
    kind: 'hook_park', expiresAt: 0,
  }).frame.state;
  assert.equal(zero.expiresAt, null, 'expiresAt 0 is not in the future -> null');
});

// meta-test: repeated publish churn with oversized junk never leaks a key,
// never rewinds the sequence, and a final clear leaves a null frame.
test('500 bounded publishes + 50 clears keep the key set closed and the seq increasing', () => {
  const session = { id: 'session-ac0g' };
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const text = (n) => 'x'.repeat(1 + Math.floor(rnd() * n));
  let lastSeq = 0;
  const heapBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < 500; i++) {
    const input = {
      kind: i % 3 === 0 ? 'hook_park' : 'pending_review',
      state: 'waiting', actionSurface: 'pending',
      label: text(10000), requestId: 'hook:r', groupKey: text(10000), reasonCode: 'protected_path_write',
      detail: text(10000), interactionId: text(10000),
      description: text(10000), command: text(10000), reason: text(10000), requester: text(10000),
      expiresAt: rnd() * 2e12,
      actionable: false,
    };
    for (let j = 0; j < 40; j++) input[`junk_${j}`] = text(1000);
    const { frame } = updateSessionApprovalAttention(session, input);
    if (i % 10 === 9) {
      const cleared = updateSessionApprovalAttention(session, null);
      assert.ok(cleared.frame.seq > lastSeq, `clear at i=${i} advanced the seq`);
      lastSeq = cleared.frame.seq;
      assert.equal(cleared.frame.state, null);
    } else {
      assert.ok(frame.seq > lastSeq, `publish at i=${i} advanced the seq`);
      lastSeq = frame.seq;
      const st = frame.state;
      assert.deepEqual(Object.keys(st).sort(), [...KNOWN_ATTENTION_KEYS].sort(), `state keys at i=${i}`);
      assert.ok(st.label.length <= 160 && st.command.length <= 2000 && st.description.length <= 200
        && st.reason.length <= 200 && st.requester.length <= 80, `caps at i=${i}`);
      assert.ok(st.expiresAt === null || (Number.isFinite(st.expiresAt) && Number.isInteger(st.expiresAt)), `expiresAt at i=${i}`);
    }
  }
  const final = updateSessionApprovalAttention(session, null);
  assert.equal(final.frame.state, null, 'final clear leaves a null frame');
  assert.equal(final.changed, false, 'the loop\'s own last-iteration clear already produced the null frame (repeat clear is a stable no-op)');
  assert.equal(final.frame.seq, lastSeq, 'a repeat clear does not churn the sequence');
  console.log(`[heap] heapUsed delta after 500 publishes + 50 clears: ${process.memoryUsage().heapUsed - heapBefore} bytes`);
});

// (desktop parity): the chip and the Pending card read the same hook-park
// facts the phone already renders (description / requester / expiresAt).
function loadHookParkChipRenderer(attention) {
  const toolbar = makeInertElement('div');
  toolbar.className = 'session-toolbar';
  const state = { sessions: new Map([['session-1', { container: { querySelector: () => toolbar }, _approvalAttention: attention }]]) };
  const context = {
    Array, Object, String,
    window: { CSS: { escape: value => value } },
    CSS: { escape: value => value },
    document: {
      createElement: makeInertElement,
      createTextNode: text => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
      querySelector: () => null,
    },
    state,
    postApprovalDeliveryAction() { return Promise.resolve({ ok: false }); },
    clearSessionApprovalAttention() {},
    toast() {},
  };
  const postAction = context.postApprovalDeliveryAction;
  const clearAttention = context.clearSessionApprovalAttention;
  runApprovalPrograms(context);
  context.postApprovalDeliveryAction = postAction;
  context.clearSessionApprovalAttention = clearAttention;
  context.render = context.renderSessionInterventionChip;
  const rendered = context.render('session-1');
  const chip = toolbar.querySelector('.session-intervention-chip');
  return { chip, rendered };
}

test('hook_park chip shows the description and exactly one Review action', () => {
  const baseFrame = {
    kind: 'hook_park', state: 'waiting', actionSurface: 'pending', label: 'node x.js',
    requestId: 'hook:r1', groupKey: 'g1', reasonCode: 'protected_path_write',
    description: 'Run the approval test suite', command: 'cd a; node x.js',
    reason: 'Writes a protected path — needs review', requester: 'general-purpose',
    expiresAt: Date.now() + 300000, actionable: false,
  };
  const { chip, rendered } = loadHookParkChipRenderer(baseFrame);
  assert.equal(rendered, true);
  const status = chip.querySelector('.session-intervention-status');
  assert.equal(status.textContent, 'Needs review: Run the approval test suite');

  const { chip: noDescriptionChip } = loadHookParkChipRenderer({
    ...baseFrame, description: '',
  });
  assert.equal(
    noDescriptionChip.querySelector('.session-intervention-status').textContent,
    'Needs review: node x.js',
  );

  // Exactly one action button, and it is Review — never Approve/Deny on the chip.
  const buttons = chip.querySelectorAll('button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Review');
});

function loadEscGroupCardContext() {
  const context = {};
  runApprovalPrograms(context);
  // Preserve the existing Pending-card collaborator isolation after full initialization.
  Object.assign(context, {
    escIsBlocklistGroup() { return false; },
    escSuggestException() { return ''; },
    arTimeAgo() { return 'just now'; },
    escUpdateMatchPreview() {},
    escResolve() {},
    toggleArCard() {},
  });
  return context;
}

function loadEscGroupCardRenderer() {
  return loadEscGroupCardContext().escGroupCard;
}

// Seeds the real program's globals only after its complete initialization.
function loadLiveHookParkLookup(sessions, attentionForSession) {
  const context = loadEscGroupCardContext();
  context.state = { sessions };
  context._approvalAttentionForSession = attentionForSession;
  return context._liveHookParkFrameForGroup;
}

const GROUP_CARD = {
  key: 'g1', title: 'node x.js', riskLevel: 'high', count: 1, sessionCount: 1,
  lastSeen: new Date('2026-10-08T00:00:00Z').toISOString(), sampleCommand: 'cd a; node x.js',
  reasoning: 'Writes a protected path — needs review', suggestedRule: 'Bash(node:*)', ids: [1],
};
const FRAME_CARD = {
  state: {
    kind: 'hook_park', state: 'waiting', actionSurface: 'pending', label: 'node x.js',
    requestId: 'hook:r1', groupKey: 'g1', reasonCode: 'protected_path_write',
    description: 'Run the approval test suite', command: 'cd a; node x.js',
    reason: 'Writes a protected path — needs review', requester: 'general-purpose',
    expiresAt: Date.now() + 300000, actionable: false, decisionRowId: 1,
  },
};

test('the Pending card adds Asked by / Expires in rows for the live group only', () => {
  const escGroupCard = loadEscGroupCardRenderer();

  const withFrame = escGroupCard(GROUP_CARD, FRAME_CARD);
  const askedByAt = withFrame.indexOf('Asked by');
  const whyAt = withFrame.indexOf('Why escalated');
  assert.ok(whyAt > 0, 'Why escalated row present with a frame');
  assert.ok(askedByAt > whyAt, 'Asked by row is after the Why escalated row');
  assert.ok(withFrame.includes('the general-purpose agent'), 'Asked by carries the requester token');
  const expiresAt = withFrame.indexOf('Expires in');
  assert.ok(expiresAt > askedByAt, 'Expires in row is after the Asked by row');
  assert.match(withFrame.slice(expiresAt), /[45] min, then Claude asks in the terminal/);

  // No frame → no new rows and byte-identical output for the same input.
  const noFrame = escGroupCard(GROUP_CARD, null);
  assert.equal(noFrame.includes('Asked by'), false);
  assert.equal(noFrame.includes('Expires in'), false);
  const otherGroup = escGroupCard(GROUP_CARD, {
    state: { ...FRAME_CARD.state, decisionRowId: 2 },
  });
  assert.equal(otherGroup.includes('Asked by'), false);
  assert.equal(otherGroup.includes('Expires in'), false);
  assert.equal(noFrame, otherGroup, 'null frame and same-group-key/different-request frame render byte-identical HTML');
});

// Two sessions parked on same-GROUP-KEY commands must not be confused —
// the desktop live-park lookup matches the group's escalation ROW id, not the key.
test('the desktop live-park lookup matches by escalation row id, not group key', () => {
  const parks = new Map([
    ['session-a', { _approvalAttention: { kind: 'hook_park', groupKey: '>', decisionRowId: 11, requester: 'alpha' } }],
    ['session-b', { _approvalAttention: { kind: 'hook_park', groupKey: '>', decisionRowId: 12, requester: 'beta' } }],
  ]);
  const lookup = loadLiveHookParkLookup(
    parks,
    (s) => s._approvalAttention,
  );

  const hit = lookup({ key: '>', ids: [12] });
  assert.ok(hit && hit.state, 'the group carrying row 12 finds a frame');
  assert.equal(hit.state.requester, 'beta', 'row 12 is session-b, not the first same-key session');

  assert.equal(lookup({ key: '>', ids: [99] }), null, 'an unknown row id finds no frame');
  assert.equal(lookup(null), null, 'a null group finds no frame');
  assert.equal(lookup({ key: '>' }), null, 'a group without ids finds no frame');
});

// The row id rides the same normalize path as expiresAt: kept when a positive
// safe integer, null for anything else (0, negatives, junk, missing).
test('normalize keeps a positive-safe-integer decisionRowId and nulls everything else', () => {
  const base = { kind: 'hook_park', state: 'waiting', actionSurface: 'pending', label: 'x', requestId: 'hook:r' };
  const kept = updateSessionApprovalAttention({ id: 'session-2e-kept' }, { ...base, decisionRowId: 7 }).frame.state;
  assert.equal(kept.decisionRowId, 7, 'decisionRowId 7 is kept');

  for (const bad of [0, -1, 'x', null, 2.5]) {
    const input = bad === null ? { ...base, decisionRowId: null } : { ...base, decisionRowId: bad };
    const state = updateSessionApprovalAttention({ id: 'session-2e-' + String(bad) }, input).frame.state;
    assert.equal(state.decisionRowId, null, `decisionRowId ${JSON.stringify(bad)} normalizes to null`);
  }
  const missing = updateSessionApprovalAttention({ id: 'session-2e-missing' }, base).frame.state;
  assert.equal(missing.decisionRowId, null, 'a missing decisionRowId normalizes to null');
});

// The capability table covers every member of the exported KINDS set.
test('approvalRespondCapabilities answers {approve, deny} booleans for every KIND', () => {
  const full = {
    state: 'waiting', requestId: 'req-1', actionable: true, decisionRowId: 7,
  };
  const expected = {
    hook_park: { approve: true, deny: true },
    recovered: { approve: true, deny: true },
    pending_review: { approve: true, deny: true },
    delivery_blocked: { approve: true, deny: false },
  };
  assert.deepEqual([...KINDS].sort(), Object.keys(expected).sort(), 'the table names exactly the KINDS');
  for (const kind of KINDS) {
    const caps = approvalRespondCapabilities({ ...full, kind });
    assert.equal(typeof caps.approve, 'boolean', `${kind}.approve is boolean`);
    assert.equal(typeof caps.deny, 'boolean', `${kind}.deny is boolean`);
    assert.deepEqual(caps, expected[kind], `${kind} capabilities`);
  }
});

test('approvalRespondCapabilities is none for terminal states, empty requestId and unmet kind preconditions', () => {
  const none = { approve: false, deny: false };
  for (const kind of KINDS) {
    for (const state of ['resolved', 'expired', 'superseded']) {
      assert.deepEqual(approvalRespondCapabilities({ kind, state, requestId: 'r', actionable: true, decisionRowId: 7 }), none, `${kind}/${state}`);
    }
    for (const requestId of ['', '   ', undefined]) {
      assert.deepEqual(approvalRespondCapabilities({ kind, state: 'waiting', requestId, actionable: true, decisionRowId: 7 }), none, `${kind}/empty requestId`);
    }
  }
  assert.deepEqual(approvalRespondCapabilities(null), none);
  assert.deepEqual(approvalRespondCapabilities(undefined), none);
  assert.deepEqual(approvalRespondCapabilities({ kind: 'bogus', state: 'waiting', requestId: 'r' }), none);
  assert.deepEqual(approvalRespondCapabilities({ kind: 'recovered', state: 'verified', requestId: 'r', actionable: false }), none);
  assert.deepEqual(approvalRespondCapabilities({ kind: 'delivery_blocked', state: 'waiting', requestId: 'r', actionable: false }), none);
  for (const decisionRowId of [null, 0, -3, 2.5, '7', undefined]) {
    assert.deepEqual(approvalRespondCapabilities({ kind: 'pending_review', state: 'waiting', requestId: 'r', decisionRowId }), none, `pending_review decisionRowId=${String(decisionRowId)}`);
  }
});
