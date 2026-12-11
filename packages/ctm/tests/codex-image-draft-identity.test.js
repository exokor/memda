'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSource(name) {
  const marker = `function ${name}(`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist in public/index.html`);
  const bodyStart = html.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = bodyStart; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadDraftIdentityFunctions() {
  const context = {
    _clientAgentTypeForSession: () => 'codex',
    _terminalInputDraftState: (session) => session._terminalInputDraft,
    _ctmPromptDraftText: (value) => String(value || ''),
    _scheduleCodexSubmittedPromptRowReconcile: () => {},
    _ctmCodexNativeClearPendingCompletion: () => {},
    clearTimeout: () => {},
  };
  vm.runInNewContext(
    [
      functionSource('_terminalInputDraftRegisterImageAttachment'),
      functionSource('_terminalInputDraftSubmittedDisplayText'),
      functionSource('_clearCodexNativeComposerState'),
      'this.register = _terminalInputDraftRegisterImageAttachment;',
      'this.display = _terminalInputDraftSubmittedDisplayText;',
      'this.clearComposer = _clearCodexNativeComposerState;',
    ].join('\n'),
    context
  );
  return context;
}

test('Codex submitted display replaces only CTM-registered image transports', () => {
  const { register, display } = loadDraftIdentityFunctions();
  const state = { text: '' };

  register(state, '/tmp/terminal-paste-test-1.png', '[Image #1]');
  state.text += '/tmp/terminal-paste-test-1.png Fast submit';

  assert.equal(display(state), '[Image #1] Fast submit');
  assert.equal(display({ text: '/tmp/terminal-paste-test-1.png Fast submit' }), '/tmp/terminal-paste-test-1.png Fast submit');
});

test('Codex submitted display preserves image order and shell-quoted paths', () => {
  const { register, display } = loadDraftIdentityFunctions();
  const state = { text: 'compare ' };

  register(state, "'/tmp/first image.png'", '[Image #1]');
  state.text += "'/tmp/first image.png' and ";
  register(state, '/tmp/second.png', '[Image #2]');
  state.text += '/tmp/second.png';

  assert.equal(display(state), 'compare [Image #1] and [Image #2]');
});

test('Codex submit stores canonical display identity and clears draft attachments', () => {
  const { register, clearComposer } = loadDraftIdentityFunctions();
  const session = { _id: 'codex-test', _terminalInputDraft: { text: '' } };

  register(session._terminalInputDraft, '/tmp/terminal-paste-test-1.png', '[Image #1]');
  session._terminalInputDraft.text = '/tmp/terminal-paste-test-1.png Fast submit';
  clearComposer(session, 'forward-input-ended-composer');

  assert.equal(session._codexNativeComposerSubmittedDraft, '[Image #1] Fast submit');
  assert.equal(session._terminalInputDraft.text, '');
  assert.equal(session._terminalInputDraft.imageAttachments.length, 0);
});
