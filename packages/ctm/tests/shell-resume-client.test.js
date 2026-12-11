'use strict';
// @test-inputs: ../public/index.html ../public/js/core/session-commands.js ../public/js/terminal/runtime-21.js ../public/js/agent-command.js ../public/js/index/

// Client half
//
// A shell row (and a row whose provider does not normalize) resumes as a FRESH shell — the create
//        carries `id` + `args: []` and NO `cmd` key, so the OWNER's serverConfig.SHELL runs.
// A row with an unnormalizable provider but a linked agent session id keeps today's frame
// (`cmd: 'claude'`, `args: ['--resume', <agent id>]`) — the second bullet.
// renderReviewActions offers "Resume" (not the disabled "Review Only") for a shell row.
//
// The code under test is the SHIPPED client: resumeSession (public/js/core/session-commands.js),
// _clientResumeSpecFor (public/js/terminal/runtime-21.js) and the CLIENT_AGENT_CAPABILITIES /
// renderReviewActions inline block (public/index.html), composed the way public/index.html loads them.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const ROOT = path.join(__dirname, '..');
const CLIENT = readDashboardClientSource(ROOT);
const agentCommand = require('../public/js/agent-command.js');

// The real client capability table, verbatim (a function declaration is extractable by name; a `const`
// table is not, so it is lifted out of the composed source as text).
const CAPS_SOURCE = CLIENT.match(/const CLIENT_AGENT_CAPABILITIES = \{[\s\S]*?\n\};/)[0];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
// The frame is built inside the vm realm, so compare it structurally.
const plain = (value) => JSON.parse(JSON.stringify(value));
const fn = (name) => extractFunctionSource(CLIENT, name, { kind: 'function' }).text;

// ── resumeSession, with the page globals it reaches for ────────────────────────────────────────────
function loadResumeSession({ recent = null, agentIds = [], probes = [] } = {}) {
  const sent = [];
  const alerts = [];
  const context = {
    console,
    state: { sessions: new Map(), token: 'test-token' },
    send: (message) => sent.push(message),
    alert: (message) => alerts.push(message),
    _clientDetectAgentType: (cmd) => agentCommand.detectAgentType(cmd),
    _recentSessionForTabId: () => recent,
    _sessionAgentSessionIds: () => agentIds,
    _sessionProviderResumeId: () => '',
    _resolveResumeCwdBeforeCreate: async (cwd, agentType, label, resumeId) => {
      probes.push({ kind: 'hub', agentType, resumeId });
      return cwd;
    },
    _resolveMachineResumeCwdBeforeCreate: async (cwd, machine) => {
      probes.push({ kind: 'machine', machine });
      return cwd;
    },
  };
  vm.createContext(context);
  vm.runInContext([
    fn('_clientNormalizeAgentType'),
    CAPS_SOURCE,
    fn('_clientResumeSpecFor'),
    fn('resumeSession'),
  ].join('\n'), context, { filename: 'shell-resume-client/resumeSession' });
  return { context, sent, alerts, probes };
}

test('a shell row resumes as a fresh shell — id + args, no `cmd` key', async () => {
  const { context, sent, alerts } = loadResumeSession({ recent: { agent: 'shell' } });
  await context.resumeSession('shell-row-1', '/ws/project', 'Resume: shell row');
  assert.deepEqual(alerts, [], 'a shell must not hit the "does not support session resume" alert');
  assert.equal(sent.length, 1);
  const frame = sent[0];
  assert.equal(frame.type, 'create');
  assert.equal(frame.id, 'shell-row-1');
  assert.deepEqual(plain(frame.args), []);
  assert.equal(own(frame, 'cmd'), false, 'the shell create must not carry a cmd key');
  assert.equal(frame.cwd, '/ws/project');
  assert.equal(frame.label, 'shell row');
});

test('a row whose provider does not normalize is a shell too — never default-to-Claude', async () => {
  const { context, sent, alerts } = loadResumeSession({ recent: { agent: 'unknown' } });
  await context.resumeSession('unknown-row-1', '/ws/project', 'Resume: unknown row');
  assert.deepEqual(alerts, []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'unknown-row-1');
  assert.deepEqual(plain(sent[0].args), []);
  assert.equal(own(sent[0], 'cmd'), false, 'an unnormalizable provider with no agent id must NOT resume as claude');
});

test('a stamped (box) shell row keeps machine and still omits `cmd`', async () => {
  const probes = [];
  const { context, sent } = loadResumeSession({ recent: { agent: 'shell', machine: 'box-a' }, probes });
  await context.resumeSession('box-shell-1', '/ws/project', 'Resume: box shell');
  assert.deepEqual(probes, [{ kind: 'machine', machine: 'box-a' }], 'a stamped row probes its own box');
  assert.equal(sent[0].machine, 'box-a');
  assert.deepEqual(plain(sent[0].args), []);
  assert.equal(own(sent[0], 'cmd'), false);
});

test('an unnormalizable provider WITH a linked agent id keeps the claude resume frame', async () => {
  const { context, sent, alerts } = loadResumeSession({
    recent: { agent: 'unknown' },
    agentIds: ['claude-thread-9'],
  });
  await context.resumeSession('unknown-row-2', '/ws/project', 'Resume: unknown row');
  assert.deepEqual(alerts, []);
  assert.deepEqual(plain(sent[0]), {
    type: 'create',
    id: 'unknown-row-2',
    cmd: 'claude',
    args: ['--resume', 'claude-thread-9'],
    cwd: '/ws/project',
    label: 'unknown row',
  });
});

// ── renderReviewActions ───────────────────────────────────────────────────────────────────────────
function loadRenderActions({ spyCaps = false, agentIds = [] } = {}) {
  const seen = [];
  const context = {
    console,
    state: { sessions: new Map(), _desktopForkMap: {} },
    pinnedSessionIds: [],
    // `renderReviewActions` hands its label's "show titles" flag to sessionDisplayText from
    // the render pass (`_siShowTitles`), which is a module-level `let` in public/index.html.
    _siShowTitles: true,
    sessionDisplayText: (s) => s.title || s.sessionId,
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
    escHtml: (value) => String(value == null ? '' : value),
    _clientDetectAgentType: (cmd) => agentCommand.detectAgentType(cmd),
    _sessionAgentSessionIds: () => agentIds,
  };
  const sources = [fn('_clientNormalizeAgentType'), CAPS_SOURCE, fn('reviewActionButtonHtml'), fn('renderReviewActions')];
  if (spyCaps) context._clientAgentCaps = (agentType) => { seen.push(agentType); return { resume: true }; };
  else sources.push(fn('_clientAgentCaps'));
  vm.createContext(context);
  vm.runInContext(sources.join('\n'), context, { filename: 'shell-resume-client/renderReviewActions' });
  return { context, seen, render: (row) => context.renderReviewActions(row) };
}

const SHELL_ROW = { sessionId: 'shell-row-1', provisionalId: 'shell-row-1', cwd: '/ws/project', projectEntry: 'tools', title: 'shell row', agent: 'shell' };

test('a shell row offers "Resume", not the disabled "Review Only"', () => {
  const { render } = loadRenderActions();
  const markup = render(SHELL_ROW);
  assert.match(markup, />Resume</);
  assert.match(markup, /resumeSession\('shell-row-1'/);
  assert.doesNotMatch(markup, /Review Only/);
});

test('no normalizable agent resolves to shell, unless the row links an agent session', () => {
  const bare = loadRenderActions({ spyCaps: true });
  bare.render({ sessionId: 'row-1', cwd: '/ws/project', title: 'row', agent: 'unknown' });
  assert.deepEqual(bare.seen, ['shell']);

  const linked = loadRenderActions({ spyCaps: true, agentIds: ['claude-thread-9'] });
  linked.render({ sessionId: 'row-2', cwd: '/ws/project', title: 'row', agent: 'unknown' });
  assert.deepEqual(linked.seen, ['claude']);
});

test('parity: the client shell row mirrors the server capability row', () => {
  const { context } = loadRenderActions();
  const caps = context._clientAgentCaps('shell');
  assert.equal(caps.review, true, 'Review must be reachable for a shell (its surface is the terminal)');
  assert.equal(caps.historySurface, 'terminal');
  assert.equal(caps.resume, true);
});
