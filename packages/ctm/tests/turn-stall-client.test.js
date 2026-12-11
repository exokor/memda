'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function functionSlice(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const paramsStart = source.indexOf('(', start);
  let parens = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < source.length; i += 1) {
    if (source[i] === '(') parens += 1;
    else if (source[i] === ')' && --parens === 0) { paramsEnd = i; break; }
  }
  const open = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function load(names, context = {}) {
  const sandbox = { ...context };
  vm.runInNewContext(
    `${names.map(functionSlice).join('\n')}\nthis.api = { ${names.join(',')} };`,
    sandbox,
  );
  return sandbox.api;
}

test('interrupt helper emits only the control verb', () => {
  const frames = [];
  const toasts = [];
  const { _interruptStalledSession } = load(['_interruptStalledSession'], {
    send: (frame) => { frames.push(frame); return true; },
    toast: (message, options) => toasts.push({ message, options }),
  });
  const session = { id: 'stalled-1' };
  assert.equal(_interruptStalledSession(session), true);
  assert.equal(JSON.stringify(frames), JSON.stringify([{ type: 'interrupt-session', id: 'stalled-1' }]));
  assert.equal(session._stallInterruptAndSend, undefined);
  assert.equal(toasts[0].message, 'Interrupt sent');
});

test('ordinary draft presence is deduplicated without resume-held metadata', () => {
  const frames = [];
  const session = { id: 'session-1' };
  const { _sendLifecycleDraftPresence } = load(['_sendLifecycleDraftPresence'], {
    state: { sessions: new Map([['session-1', session]]) },
    send: (frame) => frames.push(frame),
    clearTimeout: () => {},
    setTimeout,
  });

  _sendLifecycleDraftPresence('session-1', true, { immediate: true });
  _sendLifecycleDraftPresence('session-1', true, { immediate: true });

  assert.equal(frames.length, 1);
  assert.equal(JSON.stringify(frames[0]), JSON.stringify({
    type: 'lifecycle-draft', id: 'session-1', present: true,
  }));
});

// _applyStalledBadge is deleted; the Stalled label is part of the one renderer
// (SessionPhase.renderFromRow) and keys on the server's stalled verdict only.
test('Stalled label comes only from the server stalled verdict', () => {
  const { renderFromRow } = require('../public/js/session-phase');
  const now = Date.now();
  const stalled = renderFromRow({ status: 'waiting_input', statusReason: 'stalled:no-agent-evidence', stalled: true, verdictAt: now }, now);
  assert.equal(JSON.stringify({ cls: stalled.cls, label: stalled.label, stalled: stalled.stalled }),
    JSON.stringify({ cls: 'waiting', label: 'Stalled', stalled: true }));
  const approval = renderFromRow({ status: 'waiting_input', statusReason: 'waiting:approval', verdictAt: now }, now);
  assert.equal(JSON.stringify({ cls: approval.cls, label: approval.label, stalled: approval.stalled }),
    JSON.stringify({ cls: 'waiting', label: 'Needs You', stalled: false }));
});
