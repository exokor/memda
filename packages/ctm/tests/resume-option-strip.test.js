'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));


function element(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    children: [],
    dataset: {},
    textContent: '',
    disabled: false,
    parentNode: null,
    attributes: {},
    listeners: {},
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    remove() {
      if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    click() { this.listeners.click?.({ preventDefault() {}, stopPropagation() {} }); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const wanted = selector.replace(/^\./, '').split(/[:\[]/)[0];
      const matches = [];
      const walk = (node) => node.children.forEach((child) => {
        if (String(child.className).split(/\s+/).includes(wanted)) matches.push(child);
        walk(child);
      });
      walk(this);
      return matches;
    },
  };
  return el;
}

function load(initialState) {
  let rs = initialState;
  const choices = [];
  const container = element();
  const session = { id: 's1', container };
  const context = {
    window: {},
    localStorage: { getItem: () => null },
    document: { createElement: element },
    _resumeStateForSession: () => rs,
    _resumeClientSessionId: () => 's1',
    _submitResumePromptChoice: (_session, option, identity) => choices.push({ option, identity }),
  };
  vm.runInNewContext(
    [extractFunctionSource(html, '_resumeOptionStripEnabled', { kind: 'function' }).text, extractFunctionSource(html, '_renderResumeOptionStrip', { kind: 'function' }).text].join('\n')
      + '\nthis.render = _renderResumeOptionStrip;',
    context,
  );
  return { context, session, container, choices, setState: (value) => { rs = value; } };
}

function promptState(options) {
  return {
    generation: 7,
    state: 'awaiting_user',
    promptInputEnabled: true,
    structuredPrompt: true,
    prompt: {
      promptKey: '7:2:abc',
      fingerprint: 'abc',
      title: 'Choose how to continue',
      options,
    },
  };
}

test('legacy modal dialog is deleted and the docked strip renderer is present', () => {
  assert.equal(html.includes('resume-handoff-dialog'), false);
  assert.equal(html.includes('function _renderResumeOptionStrip('), true);
});

test('strip renders label-only buttons and sends the clicked render identity', () => {
  const state = promptState([
    { value: '1', label: 'Resume summary' },
    { value: '2', label: 'Resume full session' },
  ]);
  const fixture = load(state);
  assert.equal(fixture.context.render(fixture.session), true);
  const strip = fixture.container.querySelector('.resume-option-strip');
  assert.equal(strip.attributes.role, 'toolbar');
  assert.equal(strip.attributes['aria-label'], 'Choose how to continue');
  const buttons = fixture.container.querySelectorAll('.resume-option-chip');
  assert.deepEqual(buttons.map((button) => button.textContent), ['Resume summary', 'Resume full session']);
  buttons[1].click();
  assert.equal(fixture.choices[0].identity.promptKey, '7:2:abc');
  assert.equal(fixture.choices[0].identity.generation, 7);
});

test('option-only projection changes re-render and cleared prompts remove the strip', () => {
  const fixture = load(promptState([{ value: '1', label: 'First' }]));
  fixture.context.render(fixture.session);
  fixture.setState(promptState([{ value: '2', label: 'Second' }]));
  fixture.context.render(fixture.session);
  assert.equal(fixture.container.querySelector('.resume-option-chip').textContent, 'Second');
  fixture.setState({ state: 'streaming', promptInputEnabled: false, structuredPrompt: false, prompt: null });
  assert.equal(fixture.context.render(fixture.session), false);
  assert.equal(fixture.container.querySelector('.resume-option-strip'), null);
});

test('non-structural prompts never render a strip', () => {
  const fixture = load({
    state: 'awaiting_user', promptInputEnabled: true, structuredPrompt: false,
    prompt: { title: 'Input required', options: [] },
  });
  assert.equal(fixture.context.render(fixture.session), false);
  assert.equal(fixture.container.children.length, 0);
});

test('a pending choice re-enables after eight seconds and reports one bounded timeout', () => {
  const sent = [];
  const toasts = [];
  let pendingTimer = null;
  let pendingDelay = 0;
  const rs = promptState([{ value: '1', label: 'Resume summary' }]);
  const session = { id: 's1' };
  const context = {
    RESUME_SELECT_PENDING_MS: 8000,
    crypto: { randomUUID: () => 'request-1' },
    _resumeStateForSession: () => rs,
    _resumeClientSessionId: () => 's1',
    _renderResumeOptionStrip() {},
    send: (message) => { sent.push(message); return true; },
    toast: (...args) => toasts.push(args),
    setTimeout: (fn, delay) => { pendingTimer = fn; pendingDelay = delay; return 17; },
    clearTimeout() {},
  };
  vm.runInNewContext(
    extractFunctionSource(html, '_clearResumePromptPending', { kind: 'function' }).text + '\n' + extractFunctionSource(html, '_submitResumePromptChoice', { kind: 'function' }).text
      + '\nthis.submit = _submitResumePromptChoice;',
    context,
  );
  assert.equal(context.submit(session, rs.prompt.options[0], {
    generation: 7, promptKey: '7:2:abc', fingerprint: 'abc',
  }), true);
  assert.equal(session._resumePromptRequestPending, true);
  assert.equal(pendingDelay, 8000);
  assert.equal(sent[0].requestId, 'request-1');
  pendingTimer();
  assert.equal(session._resumePromptRequestPending, false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /did not confirm/i);
});

test('prompt results mutate state only for the matching in-flight request', () => {
  const session = {
    id: 's1',
    _resumePromptRequestId: 'current',
    _resumePromptRequestPending: true,
  };
  const context = {
    state: { sessions: new Map([['s1', session]]) },
    Date: { now: () => 123 },
    _resumeStateForSession: () => ({ prompt: { promptKey: 'pk', fingerprint: 'fp' } }),
    _renderResumeOptionStrip() {},
    _clearResumePromptPending(s) { s._resumePromptRequestPending = false; },
    toast() {},
  };
  vm.runInNewContext(
    extractFunctionSource(html, 'onResumePromptResult', { kind: 'function' }).text
      + '\nthis.result = onResumePromptResult;',
    context,
  );
  context.result({ id: 's1', ok: true });
  context.result({ id: 's1', requestId: 'stale', ok: true });
  assert.equal(session._resumePromptRequestPending, true);
  assert.equal(session._resumePromptLastResult, undefined);
  context.result({ id: 's1', requestId: 'current', ok: true });
  assert.equal(session._resumePromptRequestPending, false);
  assert.equal(session._resumePromptLastResult.requestId, 'current');
  assert.equal(session._resumePromptRequestId, '');
  context.result({ id: 's1', requestId: 'current', ok: false, error: 'stale_prompt' });
  assert.equal(session._resumePromptLastResult.ok, true);
});
