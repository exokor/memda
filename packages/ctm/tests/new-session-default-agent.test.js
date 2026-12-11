'use strict';

// @test-inputs: ../public/js/new-session-agent-availability.js ../public/js/new-session-agent-grid.js ../public/index.html

// WSL/Firefox first-run trial.
//
// On a box where none of the PATH-probed CLIs is installed, the New Session modal opened with
// `Claude Code` pre-selected — the modal's own `ns-agent` default — even though its card carried
// `not-detected`. The user's first Create then failed.
// That failure (`launch_cli_unavailable`) reached the browser console only: the modal had
// closed, and the pending-create toast still said "Starting …".
//
// The rules live in public/js/new-session-agent-availability.js (the grid's factory is at its
// own-lines budget, so the code moved out of public/js/new-session-agent-grid.js):
//   1. the DEFAULT selection skips not-detected / not-available cards — the first card the box
//      actually detected, else Shell Terminal — while a card the user picked deliberately is kept
//      and gets an inline reason naming the CLI before Create;
//   2. a create refusal for a missing / turned-off agent CLI renders a visible error naming the
//      agent, and public/index.html's websocket `error` case forwards those codes to it.
//
// The grid is loaded here too, because it is still the owner of the card table and of the host
// primitives the rules are composed with (it must keep working with nothing else loaded — see
// tests/new-session-agent-grid-remote-dsh.test.js and tests/agent-cli-cache-preference.test.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const ROOT = path.join(__dirname, '..');
const GRID_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-agent-grid.js'), 'utf8');
const AVAILABILITY_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-agent-availability.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

// ── a DOM stub just large enough for the grid's render + hint paths ──────────────────────────────
function makeNode(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    className: '',
    value: '',
    title: '',
    textContent: '',
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    onclick: null,
    style: { display: '', cssText: '', setProperty() {} },
    _html: '',
    classList: {
      toggle() {},
      add() {},
      remove() {},
      contains: () => false,
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    insertBefore(child, ref) {
      const index = ref ? this.children.indexOf(ref) : -1;
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      child.parentNode = this;
      return child;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    get nextSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children || [];
      const index = siblings.indexOf(this);
      return index >= 0 && index + 1 < siblings.length ? siblings[index + 1] : null;
    },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(value) {
      this._html = String(value);
      if (this._html === '') this.children = [];
    },
    enumerable: true,
    configurable: true,
  });
  return el;
}

// `withHint: false` models the SHIPPED page: public/index.html carries no #ns-agent-hint markup (it
// is at its file-size freeze), so the module has to build the element itself.
function findById(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function createDom(opts) {
  const options = opts || {};
  const document = {
    // A live lookup, not a snapshot of the ids that existed at creation time: the module ADDS the
    // element, so a one-shot map would never see it.
    getElementById: (id) => findById(document.body, String(id)),
    createElement: (tag) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    body: makeNode('body'),
  };
  const body = document.body;
  const grid = makeNode('div');
  grid.id = 'ns-agent-grid';
  const agentInput = makeNode('input');
  agentInput.id = 'ns-agent';
  agentInput.value = 'claude:';
  body.appendChild(grid);
  body.appendChild(agentInput);
  if (options.withHint !== false) {
    const hint = makeNode('div');
    hint.id = 'ns-agent-hint';
    body.appendChild(hint);
  }
  return {
    document, grid, agentInput,
    hint: () => findById(body, 'ns-agent-hint'),
  };
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
function agentsPayload(available) {
  const agents = {};
  for (const key of ['claude', 'codex', 'opencode', 'cursor-agent', 'gemini']) {
    agents[key] = available.includes(key)
      ? { available: true, path: '/usr/local/bin/' + key }
      : { available: false, path: null };
  }
  agents.dsh = { available: true, path: '/opt/dsh/bin/dsh' };
  return { ok: true, agents };
}

function loadGrid(opts) {
  const options = opts || {};
  const dom = createDom(options);
  const selected = [];
  const toasts = [];
  const context = {
    console,
    document: dom.document,
    providerIconSvg: (agent) => '<svg data-agent="' + agent + '"></svg>',
    toast: (message, toastOpts) => { toasts.push({ message: String(message), opts: toastOpts || {} }); },
    _selectAgentCard: (value) => { selected.push(String(value)); },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(AVAILABILITY_SOURCE, context, { filename: 'new-session-agent-availability.js' });
  vm.runInContext(GRID_SOURCE, context, { filename: 'new-session-agent-grid.js' });

  const cardFor = (id) => dom.grid.children.find((card) => card.dataset && card.dataset.value === id) || null;
  return {
    context, dom, selected, toasts, cardFor,
    availability: context.NewSessionAgentAvailability,
    setAgent: (value) => { dom.agentInput.value = value; },
    render: (agents) => context.NewSessionAgentGrid.render(agents),
    open: (agents) => {
      // open() reads /api/models/available-agents itself; this test owns only the render contract.
      context.fetch = () => Promise.resolve({ json: () => Promise.resolve(agents || agentsPayload(['claude'])) });
      return context.NewSessionAgentGrid.open();
    },
    lastSelected: () => selected[selected.length - 1],
  };
}

// ── The default selection skips not-detected / not-available cards ─────────────────────────
test('with Claude not detected and Codex present, the default selection is Codex', () => {
  const client = loadGrid();
  client.render(agentsPayload(['codex']));

  assert.equal(client.lastSelected(), 'codex:', 'the first DETECTED card is selected by default');
  assert.equal(client.dom.agentInput.value, 'codex:', 'the create payload reads the same value');
  const claudeCard = client.cardFor('claude:');
  assert.ok(claudeCard, 'the not-detected card is still SHOWN (never hidden)');
  assert.match(claudeCard.className, /not-detected/);
});

test('with no PATH-probed CLI detected, the default selection is Shell Terminal', () => {
  const client = loadGrid();
  client.render(agentsPayload([]));

  assert.equal(client.lastSelected(), 'shell:', 'Shell always exists on the box');
  assert.equal(client.dom.agentInput.value, 'shell:');
});

test('an unknown availability payload (read failed) leaves the modal default alone', () => {
  const client = loadGrid();
  client.render(null);
  assert.equal(client.lastSelected(), 'claude:', 'Unknown != Dead — the default is not moved on a failed read');
});

test('a detected Claude Code still wins the default (no regression)', () => {
  const client = loadGrid();
  client.render(agentsPayload(['claude', 'codex']));
  assert.equal(client.lastSelected(), 'claude:');
});

test('deliberately picking a not-detected card keeps it and shows an inline reason naming the CLI', () => {
  const client = loadGrid();
  client.render(agentsPayload(['codex']));

  const claudeCard = client.cardFor('claude:');
  claudeCard.onclick();

  assert.equal(client.dom.agentInput.value, 'claude:', 'the operator\'s own choice is not overridden');
  const hint = client.dom.hint();
  assert.match(hint.textContent, /Claude Code/, 'the hint names the card');
  assert.match(hint.textContent, /claude/, 'the hint names the CLI command');
  assert.match(hint.textContent, /not (detected|found|installed)/i, 'the hint says the CLI is missing');
  assert.notEqual(hint.style.display, 'none', 'the reason is visible before Create');
});

test('the inline reason disappears when a detected card is chosen', () => {
  const client = loadGrid();
  client.render(agentsPayload(['codex']));
  client.cardFor('claude:').onclick();
  client.cardFor('codex:').onclick();
  assert.equal(client.dom.hint().style.display, 'none');
  assert.equal(client.dom.hint().textContent, '');
});

test('the shipped page carries no #ns-agent-hint markup — the module builds it', () => {
  // index.html is at its file-size freeze: the element must not be part of the page's markup.
  assert.doesNotMatch(INDEX_HTML, /id="ns-agent-hint"/, 'no markup for the hint element in index.html');

  const client = loadGrid({ withHint: false });
  assert.equal(client.dom.hint(), null, 'the stub starts without the element');
  client.render(agentsPayload(['codex']));
  client.cardFor('claude:').onclick();

  const hint = client.dom.hint();
  assert.ok(hint, 'the module inserted the reason element next to #ns-agent');
  assert.equal(hint.getAttribute('role'), 'status', 'it is announced, not just painted');
  assert.equal(hint.parentNode, client.dom.agentInput.parentNode, 'it lives beside the hidden agent input');
  assert.match(hint.textContent, /Claude Code/);
});

test('an unreadable availability payload never invents a reason', () => {
  const client = loadGrid();
  client.render(null);
  client.cardFor('claude:').onclick();
  assert.equal(client.dom.hint().textContent, '', 'Unknown != Dead — no reason is claimed for an unread payload');
  assert.equal(client.dom.hint().style.display, 'none');
});

// ── A create refusal for a missing / turned-off agent CLI is visible and names the agent ───
test('launch_cli_unavailable renders a visible error naming the agent', () => {
  const client = loadGrid();
  client.setAgent('claude:');
  const handled = client.availability.handleCreateRefusal({
    type: 'error',
    code: 'launch_cli_unavailable',
    message: 'The requested agent CLI is not present in the published readiness cache.',
  });

  assert.equal(handled, true, 'the refusal is recognised as an agent-availability refusal');
  assert.equal(client.toasts.length, 1);
  const [toastCall] = client.toasts;
  assert.equal(toastCall.opts.type, 'error', 'it is an error toast, not a console line');
  assert.match(toastCall.message, /Claude Code/, 'the message names the agent');
  assert.match(toastCall.message, /claude/, 'and its CLI command');
  assert.ok(String(toastCall.opts.key || '').length > 0, 'error toasts carry a dedupe key');
});

test('agent_disabled (turned off in Settings) is named too', () => {
  const client = loadGrid();
  client.setAgent('codex:');
  assert.equal(client.availability.handleCreateRefusal({ type: 'error', code: 'agent_disabled', message: 'turned off' }), true);
  assert.equal(client.toasts.length, 1);
  assert.match(client.toasts[0].message, /Codex/);
  assert.equal(client.toasts[0].opts.type, 'error');
});

test('an unrelated server error is left to the existing handler', () => {
  const client = loadGrid();
  client.setAgent('claude:');
  assert.equal(client.availability.handleCreateRefusal({ type: 'error', code: 'machine_unreachable', message: 'timeout' }), false);
  assert.equal(client.availability.handleCreateRefusal({ type: 'error', code: 'create_in_progress', message: 'dupe' }), false);
  assert.deepEqual(client.toasts, []);
});

// ── wiring: index.html's websocket `error` case forwards the refusal to the module ──────────
// The `error` case is extracted verbatim (brace-counted) and run inside a switch, so its `break`
// statements behave exactly as they do in the shipped dispatch. This pins the WIRING, while the
// tests above pin the behaviour it delegates to.
function runErrorCase(msg, globals) {
  const html = readDashboardClientSource(ROOT);
  const anchor = html.indexOf("case 'error': {");
  assert.ok(anchor > 0, 'expected the websocket error case in public/index.html');
  const openBrace = html.indexOf('{', anchor);
  let depth = 0;
  let i = openBrace;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, 'expected the error case block to close');
  const context = Object.assign(
    { console: { error() {} }, PendingCreate: { settleError: () => false }, toast: () => {}, state: { pendingCloseIds: new Set() } },
    globals || {},
  );
  vm.createContext(context);
  vm.runInContext(
    'function __run(msg) { switch (String(msg && msg.type)) { ' + html.slice(anchor, i + 1) + ' } }',
    context,
    { filename: 'index.html#error-case' },
  );
  context.__run(msg);
}

test('wiring: the websocket error case hands an agent-availability refusal to NewSessionAgentAvailability', () => {
  const seen = [];
  runErrorCase(
    { type: 'error', code: 'launch_cli_unavailable', message: 'The requested agent CLI is not present in the published readiness cache.' },
    { NewSessionAgentAvailability: { handleCreateRefusal: (msg) => { seen.push(msg); return true; } } },
  );
  assert.equal(seen.length, 1, 'the error case forwards the refusal to the availability module');
  assert.equal(seen[0].code, 'launch_cli_unavailable');
});

test('wiring: the error case survives a page without the availability module', () => {
  assert.doesNotThrow(() => runErrorCase({ type: 'error', code: 'launch_cli_unavailable', message: 'x' }, { NewSessionAgentAvailability: undefined }));
});

// ── the split itself ─────────────────────────────────────────────────────────────────────────────
test('the module is a page script, loaded before the grid that delegates to it', () => {
  assert.match(INDEX_HTML, /<script src="js\/new-session-agent-availability\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/,
    'index.html loads the availability module as an ordinary page script');
  assert.ok(
    INDEX_HTML.indexOf('js/new-session-agent-availability.js') < INDEX_HTML.indexOf('js/new-session-agent-grid.js'),
    'the module is loaded before the grid whose render calls it',
  );
  assert.doesNotMatch(GRID_SOURCE, /function handleCreateRefusal\(/, 'the wording moved out of the grid, not copied into it');
  assert.match(GRID_SOURCE, /NewSessionAgentAvailability/, 'the grid reads the module through its guarded _availability seam');
});

test('the moved code-workspace rule: index.html delegates, the module keeps the rule verbatim', () => {
  const decl = INDEX_HTML.split('\n').find((line) => line.startsWith('function _nsAgentUsesCodeWorkspace('));
  assert.ok(decl, 'index.html still declares _nsAgentUsesCodeWorkspace (its call site is unchanged)');
  assert.match(decl, /NewSessionAgentAvailability\.agentUsesCodeWorkspace\(\)/, 'the page delegates to the module');

  const client = loadGrid();
  const uses = (value) => { client.dom.agentInput.value = value; return client.availability.agentUsesCodeWorkspace(); };
  for (const id of ['claude:', 'codex:', 'gemini:', 'memda:', 'dsh:']) {
    assert.equal(uses(id), true, id + ' runs in a code workspace');
  }
  for (const id of ['shell:', 'cursor:', 'opencode:']) {
    assert.equal(uses(id), false, id + ' does not');
  }
  client.dom.agentInput.value = '';
  assert.equal(client.availability.agentUsesCodeWorkspace(), true, 'an empty value keeps the claude: default');
});
