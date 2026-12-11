'use strict';

// @test-inputs: ../public/js/core/owner-asks-cards.js ../lib/owner-asks.js

// The PHONE half of the EM-ask conversion. An EM's converted AskUserQuestion carries the dialog's own
// option labels on the ask ITEM (lib/owner-asks.js#questionAsks, fed by the owner-question summary the
// guard opened), and the reply row offers ONE button per option — a tap sends that label into the session
// through the SAME queue-send the typed Reply uses. No new CSS class: the buttons reuse `.owner-ask-action`
// / `.owner-ask-actions`, already styled for the choice-kind answers.
//
// Split out of tests/phone-owner-asks.test.js for the 1500-line cap. Tier: unit — pure renders and the
// module's own click dispatcher over a hand-written button double (no port, no process, no browser).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const BOX = 'instance-box-0002';


// =============================================================================================
// An EM's converted AskUserQuestion carries the dialog's own option labels on the ask ITEM
// (lib/owner-asks.js#questionAsks), and the phone's reply row offers ONE button per option — a tap sends
// that label into the session through the SAME queue-send the typed Reply uses. No new CSS class is
// introduced (the buttons reuse `.owner-ask-action`, already styled for the choice-kind answers).
// =============================================================================================

const cards = require('../public/js/core/owner-asks-cards.js');
const ownerAsks = require('../lib/owner-asks.js');

// A question item now carries the full context as
// `detail` (the store's own question_text, ≤ 1000) and a `howToAnswer` hint — '' for a row without an
// `ask`, because the headline already IS the answer form then.
const ASK_OPTIONS_ZERO = {
  id: 'question:oq_0000000000000001', kind: 'question', machine: BOX, machineName: 'box-beta',
  sessionId: 'sess-1', sessionLabel: 'lane 1', title: 'which branch?', detail: 'which branch?',
  howToAnswer: '',
  createdAt: 1, expiresAt: null, actions: ['reply', 'open'], ref: { questionId: 'oq_0000000000000001' },
  // Every question item carries the identity pair's evidence key
  // ('' when the row has none), so the card can be dismissed by (ask id, evidenceKey).
  evidenceKey: '',
};

test('a question item carries `options` only when the row does — an options-free item is unchanged', () => {
  const { items } = ownerAsks.questionAsks({
    sessions: [{ id: 'sess-1', label: 'lane 1' }],
    ownerQuestions: { openSummary: () => ([
      { id: 'oq_0000000000000001', question: 'which branch?', options: ['main', 'dev'], asked_at_ms: 1 },
      { id: 'oq_0000000000000002', question: 'and now?', asked_at_ms: 2 },
    ]) },
    machine: BOX, machineName: 'box-beta',
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], Object.assign({}, ASK_OPTIONS_ZERO, { options: ['main', 'dev'] }));
  const free = items[1];
  assert.equal(Object.prototype.hasOwnProperty.call(free, 'options'), false, 'no options key at all');
  assert.deepEqual(Object.keys(free).sort(), Object.keys(ASK_OPTIONS_ZERO).sort());
  assert.deepEqual(free, Object.assign({}, ASK_OPTIONS_ZERO, { id: 'question:oq_0000000000000002', title: 'and now?', detail: 'and now?', createdAt: 2, ref: { questionId: 'oq_0000000000000002' } }));
});

test('an empty option list on the row is treated as no options (never an empty button row)', () => {
  const { items } = ownerAsks.questionAsks({
    sessions: [{ id: 'sess-1', label: 'lane 1' }],
    ownerQuestions: { openSummary: () => ([{ id: 'oq_0000000000000003', question: 'q?', options: [], asked_at_ms: 3 }]) },
    machine: BOX, machineName: 'box-beta',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(items[0], 'options'), false);
});

test('one ESCAPED reply button per option, in the dialog order; no options leaves the row byte-identical', () => {
  const ask = Object.assign({}, ASK_OPTIONS_ZERO, { options: ['<img src=x>', 'dev'] });
  const html = cards.ownerAskReplyHtml(ask, 'live');
  assert.match(html, /<div class="owner-ask-actions" data-owner-ask-reply-options="1">/);
  assert.match(html, /data-owner-ask-reply-option="&lt;img src=x&gt;" data-owner-ask-reply-send="instance-box-0002\/question:oq_0000000000000001"/);
  assert.match(html, /data-owner-ask-reply-option="dev" data-owner-ask-reply-send="instance-box-0002\/question:oq_0000000000000001"/);
  assert.equal(html.includes('<img src=x>'), false, 'the label is escaped, never raw markup');
  assert.ok(html.indexOf('&lt;img src=x&gt;') < html.indexOf('>dev<'), 'the dialog order is kept');
  const empty = Object.assign({}, ask, { options: [] });
  const base = cards.ownerAskReplyHtml(Object.assign({}, ask, { options: undefined }), 'live');
  assert.equal(cards.ownerAskReplyHtml(empty, 'live'), base, 'empty === absent');
  assert.equal(base.includes('data-owner-ask-reply-option'), false, 'no options → no option button at all');
  assert.equal(base.includes('data-owner-ask-reply-options'), false, 'no options → no option row at all');
});

test('tapping an option sends that LABEL through the same queue-send the Reply button uses', async () => {
  const sent = [];
  const ask = Object.assign({}, ASK_OPTIONS_ZERO, { options: ['main', 'dev'] });
  const ctrl = cards.ownerAskReplyController({
    getAsk: (key) => (key === 'instance-box-0002/question:oq_0000000000000001' ? ask : null),
    render: () => {}, notifyOutcome: () => {},
    queueSend: async (request) => { sent.push(request); return { delivered: true }; },
  });
  const attrs = { 'data-owner-ask-reply-send': 'instance-box-0002/question:oq_0000000000000001', 'data-owner-ask-reply-option': 'dev', 'aria-disabled': null };
  const button = { getAttribute: (name) => (name in attrs ? attrs[name] : null), closest: (sel) => (sel === '[data-owner-ask-reply-send]' ? button : null) };
  assert.equal(ctrl.handleClick({ target: { closest: (sel) => (sel === '[data-owner-ask-reply-send]' ? button : null) } }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, 'exactly one post');
  assert.equal(sent[0].text, 'dev', 'the option label is the answer');
  assert.equal(sent[0].sessionId, 'sess-1');
});

test('while a send is in flight the option buttons and Send go aria-disabled, and a second tap posts nothing', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const ask = Object.assign({}, ASK_OPTIONS_ZERO, { options: ['main', 'dev'] });
  let html = '';
  const ctrl = cards.ownerAskReplyController({
    getAsk: () => ask,
    render: () => { html = cards.ownerAskReplyHtml(ask, 'live', null, { replyState: (key) => ctrl.rowState(key) }); },
    notifyOutcome: () => {},
    queueSend: async (request) => { sent.push(request); await gate; return { delivered: true }; },
  });
  const attrs = { 'data-owner-ask-reply-send': 'instance-box-0002/question:oq_0000000000000001', 'data-owner-ask-reply-option': 'dev', 'aria-disabled': null };
  const button = { getAttribute: (name) => (name in attrs ? attrs[name] : null) };
  const click = () => ctrl.handleClick({ target: { closest: (sel) => (sel === '[data-owner-ask-reply-send]' ? button : null) } });
  assert.equal(click(), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, 'one post');
  assert.match(html, /data-owner-ask-reply-option="main" data-owner-ask-reply-send="instance-box-0002\/question:oq_0000000000000001" aria-disabled="true"/);
  assert.match(html, /data-owner-ask-reply-option="dev" data-owner-ask-reply-send="instance-box-0002\/question:oq_0000000000000001" aria-disabled="true"/);
  assert.match(html, /class="owner-ask-action" data-owner-ask-reply-send="instance-box-0002\/question:oq_0000000000000001" aria-disabled="true">Send to lane 1<\/button>/);
  assert.equal(click(), true, 'the second tap is handled (never a silent no-op)');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, 'an in-flight row never posts twice');
  release({ delivered: true });
  await new Promise((resolve) => setImmediate(resolve));
});

// =============================================================================================
// In the CARD the option buttons move
// OUT of the reply row and sit directly under the ask — title → options → Details → field → Send.
// =============================================================================================

const countOf = (html, needle) => String(html).split(needle).length - 1;
const DEP_HTML = { kindLabel: () => 'Question', age: () => '1 min' };
// ownerAskItemHtml(ask, reach, esc, options, deps) takes the escaper as its 3rd positional argument.
const escHtml = (value) => String(value === undefined || value === null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('through the card, the option buttons sit under the ask and the reply row omits them', () => {
  const ask = Object.assign({}, ASK_OPTIONS_ZERO, { options: ['main', 'dev'], howToAnswer: 'Say main or dev' });
  const html = cards.ownerAskItemHtml(ask, 'live', escHtml, {}, DEP_HTML);
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('class="owner-ask-title"') < at('data-owner-ask-reply-options="1"'), 'the options come after the ask');
  assert.ok(at('data-owner-ask-reply-options="1"') < at('data-owner-ask-context="1"'), 'and before Details');
  assert.ok(at('data-owner-ask-context="1"') < at('data-owner-ask-reply-input='), 'Details, then the field');
  assert.equal(countOf(html, 'data-owner-ask-reply-options="1"'), 1, 'exactly one option row — never a second copy in the reply row');
  assert.equal(countOf(html, 'data-owner-ask-reply-option="main"'), 1);
  assert.match(html, />Send to lane 1</, 'Send still names the session');
  assert.doesNotMatch(html, /data-owner-ask-reply-hint="1"/, 'options win over the hint — never both');
});

test('without options the card shows the how_to_answer HINT between the ask and Details', () => {
  const ask = Object.assign({}, ASK_OPTIONS_ZERO, { howToAnswer: 'Say main or dev' });
  const html = cards.ownerAskItemHtml(ask, 'live', escHtml, {}, DEP_HTML);
  const at = (needle) => html.indexOf(needle);
  assert.match(html, /<div class="owner-ask-hint" data-owner-ask-hint="1">Say main or dev<\/div>/);
  assert.equal(countOf(html, 'data-owner-ask-reply-options="1"'), 0, 'no options: no button row');
  assert.ok(at('class="owner-ask-title"') < at('data-owner-ask-hint="1"'), 'the hint comes after the ask');
  assert.ok(at('data-owner-ask-hint="1"') < at('data-owner-ask-context="1"'), 'and before Details');
});
