'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const html = readDashboardClientSource(path.join(__dirname, '..'));


function load(agentType) {
  const ctx = {
    pinnedSessionIds: [],
    state: { _desktopForkMap: {} },
    // `renderReviewActions` reads its label through sessionDisplayText and hands it the
    // render pass's "show titles" flag (`_siShowTitles`, a module-level `let` in public/index.html).
    _siShowTitles: true,
    sessionDisplayText: (s) => s.title || s.sessionId,
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
    escHtml: (value) => String(value == null ? '' : value),
    _clientNormalizeAgentType: () => agentType,
    _clientAgentCaps: () => ({ resume: agentType !== 'memda' }),
  };
  vm.runInNewContext(
    [extractFunctionSource(html, 'reviewActionButtonHtml', { kind: 'function' }).text, extractFunctionSource(html, 'renderReviewActions', { kind: 'function' }).text].join('\n')
      + '\nthis.render = renderReviewActions;',
    ctx,
  );
  return ctx;
}

const SESSION = {
  sessionId: 'memda-review-1',
  provisionalId: 'memda-review-1',
  chatSessionId: 'memda-chat-1',
  cwd: '/Users/example-tester/ws/project',
  projectEntry: 'tools',
  title: 'memda run',
  agent: 'memda',
};

test('memda review header offers a Resume button wired to the memda resume path', () => {
  const markup = load('memda').render(SESSION);
  assert.match(markup, /class="action-btn primary"/);
  assert.match(markup, />Resume</);
  assert.match(
    markup,
    /resumeMemdaSession\('memda-review-1','\/Users\/example-tester\/ws\/tools','memda run','memda-chat-1'\)/,
  );
});

test('memda review header does not offer the CLI-only resume affordances', () => {
  const markup = load('memda').render(SESSION);
  assert.doesNotMatch(markup, /Copy Command/);
  assert.doesNotMatch(markup, /Review Only/);
  assert.doesNotMatch(markup, /resumeSession\(/);
});

test('cli agents keep the resume + copy-command pair', () => {
  const markup = load('claude').render({ ...SESSION, agent: 'claude' });
  assert.match(markup, /resumeSession\('memda-review-1'/);
  assert.match(markup, /Copy Command/);
});

test('resumeMemdaSession reopens the same session id with resumeMemda set', () => {
  const sent = [];
  const activated = [];
  const ctx = {
    state: { sessions: new Map() },
    send: (message) => sent.push(message),
    activateTab: (id) => activated.push(id),
  };
  vm.runInNewContext(extractFunctionSource(html, 'resumeMemdaSession', { kind: 'function' }).text + '\nthis.resume = resumeMemdaSession;', ctx);

  ctx.resume('memda-review-1', '/Users/example-tester/ws/project', 'Resume: memda run', 'memda-chat-1');
  // The payload is built inside a vm realm, so its prototype is a different
  // Object.prototype and deepStrictEqual rejects it on identity alone.
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{
    type: 'create',
    id: 'memda-review-1',
    cmd: 'memda',
    args: [],
    cwd: '/Users/example-tester/ws/project',
    agentType: 'memda',
    resumeMemda: true,
    chatSessionId: 'memda-chat-1',
    label: 'memda run',
    _skipProjectConfig: true,
  }]);

  ctx.state.sessions.set('memda-review-1', {});
  ctx.resume('memda-review-1', '/Users/example-tester/ws/project', 'memda run', 'memda-chat-1');
  assert.equal(sent.length, 1);
  assert.deepEqual(activated, ['memda-review-1']);
});
