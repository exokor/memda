'use strict';

// @test-inputs: ../public/js/new-session-agent-grid.js ../public/js/memda-session.js

// The New Session agent grid's per-machine DeepSeek Harness rule.
//
// The card is disabled ONLY when the picked machine's OWN registry row says the box does not have
// the harness (`agentPresence.dsh === false`). Unknown (null / no row / a hub that never read the
// box) leaves the card ENABLED — the box answers for itself, and its refusal is the authority
// (P3 "Unknown != Dead": the hub must never invent a "no").
//
// The module under test is the SHIPPED public/js/new-session-agent-grid.js, run in a vm context
// against a DOM stub small enough to reason about (the same shape tests/machines-page.test.js uses).
// The client picks the machine in #ns-machine and keeps the rows the picker already fetched in
// `_nsMachineState.machines` (public/js/core/session-commands.js) — this test provides that state as
// a plain context global, exactly the binding the module reads at CALL time.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const GRID_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'new-session-agent-grid.js'), 'utf8');
// The grid's read-only "starts on" line is a call site into this module; the grid keeps
// only the calls (its own factory stays inside its own-lines budget), so the module is loaded here
// the way index.html loads it — a global, reached through the global object.
const LEAD_UI_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'lead-default-model-ui.js'), 'utf8');
// The Memda tab's model surfaces live in this module — the second half of "no
// <select> that lists models remains on the Memda tab or in New Session".
const MEMDA_SESSION_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'memda-session.js'), 'utf8');

// ── the DOM stub ─────────────────────────────────────────────────────────────────────────────────
function makeNode(tagName, onHtmlIds) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    className: '',
    value: '',
    title: '',
    disabled: false,
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    onclick: null,
    style: { display: '', setProperty() {} },
    _html: '',
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    insertBefore(child, ref) {
      const index = ref ? this.children.indexOf(ref) : -1;
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      child.parentNode = this;
      return child;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
  };
  // `grid.innerHTML = ''` is how the renderer clears the board — the stub must drop the children
  // with it, or a re-render would leave stale cards behind and every count would lie.
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(value) {
      this._html = String(value);
      if (this._html === '') this.children = [];
      // A real browser parses the markup into children; the grid looks its own field host up by id
      // right after writing it, so the stub has to register the ids it finds.
      if (onHtmlIds) onHtmlIds(this._html, this);
    },
    enumerable: true,
    configurable: true,
  });
  return el;
}

function createDom() {
  const byId = new Map();
  const created = [];   // every tag the modules asked for — the "no <select> lists models" witness
  // Markup written through innerHTML is parsed: each `id="…"` in it becomes a registered node, so
  // `document.getElementById` finds what the module just wrote (the field host, the row, the hint).
  const registerIds = (html, host) => {
    const re = /<(\w+)[^>]*\bid="([^"]+)"/g;
    let match;
    while ((match = re.exec(html)) !== null) {
      if (byId.has(match[2])) continue;
      const node = makeNode(match[1], registerIds);
      node.id = match[2];
      node.parentNode = host;
      host.children.push(node);
      byId.set(match[2], node);
    }
  };
  // A real document answers null for an unknown id — the grid relies on that to tell "not built
  // yet" from "already built", so the stub must not invent an element. It DOES resolve any id
  // present in the tree (an element built with createElement and given an id is in the document),
  // which is why a tree walk backs the id map up.
  const findInTree = (node, id) => {
    if (!node) return null;
    if (String(node.id) === id) return node;
    for (const child of node.children || []) {
      const hit = findInTree(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const document = {
    getElementById(id) {
      const key = String(id);
      if (byId.has(key)) return byId.get(key);
      return findInTree(document.body, key) || findInTree(grid, key);
    },
    createElement: (tag) => { created.push(String(tag)); return makeNode(tag, registerIds); },
    querySelector: () => null,
    querySelectorAll: () => [],
    body: makeNode('body', registerIds),
  };
  // The two hidden inputs the grid reads, and the board it renders into.
  ['ns-machine', 'ns-agent'].forEach((id) => {
    const input = makeNode('input', registerIds);
    input.id = id;
    byId.set(id, input);
  });
  const grid = makeNode('div', registerIds);
  grid.id = 'ns-agent-grid';
  byId.set('ns-agent-grid', grid);
  return { document, byId, grid, created };
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
function machineRow(instanceId, extra) {
  return Object.assign({
    instanceId,
    displayName: 'Box ' + instanceId,
    url: 'http://192.0.2.9:3456',
    // null is the hub's honest "no verdict" — the value /api/machines serves when it never read.
    agentPresence: { dsh: null },
  }, extra || {});
}

const AGENTS_PAYLOAD = {
  ok: true,
  agents: {
    claude: { available: true, path: '/usr/local/bin/claude' },
    codex: { available: true, path: '/usr/local/bin/codex' },
    dsh: { available: true, path: '/box/node_modules/@deepseek-ai/dsh/bin/dsh' },
  },
  claude: true,
  codex: true,
  dsh: true,
};

// GET /api/models/lead-default. The unset shape is what the server answers with no CTM
// default (Claude Code's own global decides); the set shape carries the owner's pick plus the option
// rows the line names it from. Made-up ids.
const LEAD_DEFAULT_UNSET = {
  ok: true,
  agent: 'claude',
  default: null,
  cli_default: { value: 'sonnet', source: 'global' },
  options: [{ value: 'opus-4-9', label: 'Opus 4.9' }, { value: 'sonnet', label: 'Sonnet' }],
};
const LEAD_DEFAULT_SET = {
  ok: true,
  agent: 'claude',
  default: { model: 'opus-4-9', set_at: '2026-11-21T00:00:00.000Z' },
  cli_default: { value: 'sonnet', source: 'global' },
  options: [{ value: 'opus-4-9', label: 'Opus 4.9' }, { value: 'sonnet', label: 'Sonnet' }],
};

// ── the client under test ────────────────────────────────────────────────────────────────────────
function loadGrid(opts) {
  const options = opts || {};
  const dom = createDom();
  const selected = [];
  const fields = [];        // every CtmModelPicker.field(host, spec) the grid mounted
  const walks = [];         // every fetchAllModelPages(path, options) the grid made
  const fetches = [];       // every URL the grid fetched (the lead-default read's machine scope)

  // The two hidden inputs and the board the grid renders into are in the tree; the board needs a
  // PARENT so the "starts on" line (a sibling of the cards) can be inserted under it.
  dom.grid.parentNode = dom.document.body;
  dom.document.getElementById('ns-agent').parentNode = dom.document.body;

  const context = {
    console,
    document: dom.document,
    fetch: (url) => {
      fetches.push(String(url));
      const path = String(url);
      // GET /api/models/lead-default — the modal's read-only "starts on" line. A test
      // can pin the payload, a 5xx (ok:false) or a rejection; the default is "not read".
      if (path.indexOf('/api/models/lead-default') === 0) {
        if (options.leadRejects) return Promise.reject(new Error('lead-default read failed'));
        if (options.leadBody === null) return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ ok: false, code: 'lead_options_unavailable' }) });
        const body = options.leadBody === undefined ? LEAD_DEFAULT_UNSET : options.leadBody;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      }
      if (path.indexOf('/api/models/delegate-prefs') === 0) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ json: () => Promise.resolve(AGENTS_PAYLOAD) });
    },
    providerIconSvg: (agent) => '<svg data-agent="' + agent + '"></svg>',
    _selectAgentCard: (value) => { selected.push(String(value)); },
  };
  if (options.picker !== false) {
    // The real widget (public/js/model-picker-field.js) mounts a popover; these tests own the
    // GRID's half of the contract — which purpose it mounts with, what onChoose resolves to — so
    // the field is a capture stub and its own behaviour stays covered by the model-picker tests.
    context.CtmModelPicker = {
      field(host, spec) {
        const handle = { host, spec, setValue() {}, setDisabled() {}, destroy() {} };
        fields.push(handle);
        return handle;
      },
    };
  }
  if (options.catalog) {
    context.fetchAllModelPages = (path, walkOptions) => {
      walks.push({ path, options: walkOptions || {} });
      return Promise.resolve(options.catalog);
    };
  }
  // The repo's client scripts reach each other through the global object; `window` is that object.
  context.window = context;
  vm.createContext(context);

  const setRows = (rows) => { context._nsMachineState = { machines: rows }; };
  const setMachine = (value) => { dom.document.getElementById('ns-machine').value = value; };
  const setAgent = (value) => { dom.document.getElementById('ns-agent').value = value; };
  setRows(options.machines || []);
  setMachine(options.machine || '');

  // The module is a separate script in index.html, loaded BEFORE the grid; either order works
  // (the grid reads the global at CALL time), but load it the way the page does.
  vm.runInContext(LEAD_UI_SOURCE, context, { filename: 'lead-default-model-ui.js' });
  vm.runInContext(GRID_SOURCE, context, { filename: 'new-session-agent-grid.js' });

  const cardFor = (id) => dom.grid.children.filter((card) => card.dataset && card.dataset.value === id)[0] || null;
  const line = () => dom.document.getElementById('ns-lead-default-line');

  return {
    context, dom, selected, fields, walks, fetches, setRows, setMachine, setAgent, cardFor, line,
    render: (agents) => context.NewSessionAgentGrid.render(agents === undefined ? AGENTS_PAYLOAD : agents),
    refresh: () => context.NewSessionAgentGrid.refresh(),
    open: () => context.NewSessionAgentGrid.open(),
    // The dsh Model row is created by the grid's own _selectAgentCard wrapper (installed by open()),
    // and `#ns-agent` must be IN the tree for it to be inserted next to.
    openOnDsh: () => {
      dom.document.getElementById('ns-agent').parentNode = dom.document.body;
      setAgent('dsh:');
      return context.NewSessionAgentGrid.open();
    },
    pick: () => context.NewSessionAgentGrid.dshRoutePick(),
  };
}

// ── A remote machine without dsh disables the card ────────────────────────────────────────
test('a remote machine whose row says dsh === false disables the card, with the machine named', () => {
  const client = loadGrid({
    machine: 'box-lacks',
    machines: [machineRow('box-lacks', { displayName: 'box-a', agentPresence: { dsh: false } })],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.ok(card, 'the dsh card is on the board');
  assert.match(card.className, /not-available/, 'the card carries the disabled class');
  assert.strictEqual(card.title, 'DeepSeek Harness is not installed on box-a');
  assert.strictEqual(card.getAttribute('aria-disabled'), 'true');
  assert.match(card.innerHTML, /not installed on this machine/, 'the sub-label says why');
  // Selecting it is inert: the hub refuses a forwarded dsh create with machine_agent_not_installed.
  card.onclick();
  assert.deepStrictEqual(client.selected.filter((v) => v === 'dsh:'), [], 'clicking the disabled card selects nothing');
});

test('agentPresence.dsh === true leaves the card enabled and selectable', () => {
  const client = loadGrid({
    machine: 'box-has',
    machines: [machineRow('box-has', { agentPresence: { dsh: true } })],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.ok(card);
  assert.doesNotMatch(card.className, /not-available/);
  assert.strictEqual(card.getAttribute('aria-disabled'), null);
  assert.doesNotMatch(String(card.title), /not installed/);
  card.onclick();
  assert.ok(client.selected.includes('dsh:'), 'a present harness is selectable');
});

test('agentPresence.dsh === null (never read) leaves the card enabled — the hub invents no "no"', () => {
  const client = loadGrid({
    machine: 'box-unread',
    machines: [machineRow('box-unread', { agentPresence: { dsh: null } })],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.doesNotMatch(card.className, /not-available/);
  card.onclick();
  assert.ok(client.selected.includes('dsh:'));
});

test('a row with no agentPresence at all (an older hub) also leaves the card enabled', () => {
  const client = loadGrid({
    machine: 'box-old',
    machines: [{ instanceId: 'box-old', displayName: 'old', url: 'http://127.0.0.1:3556' }],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.doesNotMatch(card.className, /not-available/);
  card.onclick();
  assert.ok(client.selected.includes('dsh:'));
});

test('a machine the picker has no row for is unknown, not missing', () => {
  const client = loadGrid({
    machine: 'ghost',
    machines: [machineRow('box-other', { agentPresence: { dsh: false } })],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.doesNotMatch(card.className, /not-available/, 'another machine\'s verdict is not this machine\'s');
  card.onclick();
  assert.ok(client.selected.includes('dsh:'));
});

test('a LOCAL session (no machine picked) is never touched by the per-machine rule', () => {
  const client = loadGrid({
    machine: '',
    // The rows are still loaded (the picker fetched them) — the local card must ignore all of them.
    machines: [machineRow('box-lacks', { agentPresence: { dsh: false } })],
  });
  client.render();

  const card = client.cardFor('dsh:');
  assert.doesNotMatch(card.className, /not-available/);
  card.onclick();
  assert.ok(client.selected.includes('dsh:'));
});

test('a machine switch retires a now-disabled dsh pick rather than leaving it selected', () => {
  const client = loadGrid({
    machine: '',
    machines: [machineRow('box-lacks', { displayName: 'box-a', agentPresence: { dsh: false } })],
  });
  // The operator picks dsh on This Mac…
  client.context.document.getElementById('ns-agent').value = 'dsh:';
  client.render();
  assert.strictEqual(client.context.document.getElementById('ns-agent').value, 'dsh:', 'local dsh stays picked');

  // …then switches to a box that does not have it.
  client.setMachine('box-lacks');
  client.render();
  assert.strictEqual(client.context.document.getElementById('ns-agent').value, 'claude:',
    'the retired card falls back to the default agent');
  assert.match(client.cardFor('dsh:').className, /not-available/);
});

test('a re-render (refresh) reads the SAME per-machine rule — no stale disabled card', () => {
  const client = loadGrid({
    machine: 'box-lacks',
    machines: [machineRow('box-lacks', { agentPresence: { dsh: false } })],
  });
  client.render();
  assert.match(client.cardFor('dsh:').className, /not-available/);

  // The box is updated (or the picker re-read the rows): the verdict flips to "has it".
  client.setRows([machineRow('box-lacks', { agentPresence: { dsh: true } })]);
  client.refresh();
  const card = client.cardFor('dsh:');
  assert.doesNotMatch(card.className, /not-available/, 'the refreshed board reflects the new row');
  assert.strictEqual(client.dom.grid.children.length, client.context.NewSessionAgentGrid._agentDefs.length,
    'exactly one card per agent — the re-render cleared the board first');
});

test('the removed remote-wording is gone — the title names the machine, not "remote machines"', () => {
  const client = loadGrid({
    machine: 'box-lacks',
    machines: [machineRow('box-lacks', { displayName: 'box-a', agentPresence: { dsh: false } })],
  });
  client.render();
  const html = client.cardFor('dsh:').innerHTML + client.cardFor('dsh:').title;
  assert.doesNotMatch(html, /remote machine/i);
  assert.doesNotMatch(GRID_SOURCE, /DSH_REMOTE_TITLE|not on remote machines/);
});

// ── The dsh model row ─────────────────────────────────────────────────────────
// The dsh Model row is
// now a CtmModelPicker.field with purpose `delegate:dsh` (no <select> lists models), whose
// rows come from the purpose catalog — so servability is the engine's own `item.choice`, and the
// create payload's {routeAlias, model} is read back off the ranked route.

// One catalog page as GET /api/models/coding-catalog?purpose=delegate:dsh serves it: identity-grouped
// items carrying the engine's `choice`, plus the providers[] rows the REMOVED servability check read.
const DSH_CATALOG = {
  providers: [
    { id: 'portkey-ds', name: 'Portkey · DeepSeek', connection_kind: 'portkey', upstream_apis: ['anthropic-messages'] },
    { id: 'portkey-openrouter', name: 'OpenRouter', upstream_apis: ['anthropic-messages'] },
    { id: 'openai-direct', name: 'OpenAI', upstream_apis: ['chat-completions'] },
  ],
  items: [
    {
      catalog_id: 'id-ds-flash', identity_id: 'id-ds-flash', display_name: 'DeepSeek v4.1 Flash',
      model_id: 'deepseek-v4p1-flash', provider_type: 'deepseek', provider_name: 'DeepSeek',
      routes: [
        { provider_id: 'portkey-ds', provider_name: 'Portkey · DeepSeek', model_id: 'deepseek-v4p1-flash', connection_kind: 'portkey' },
        { provider_id: 'portkey-openrouter', provider_name: 'OpenRouter', model_id: 'deepseek/deepseek-v4p1-flash' },
      ],
      choice: {
        purpose: 'delegate:dsh', servable: true,
        chosen: { registry_id: 'r-ds-1', route: 'portkey-ds', model: 'deepseek-v4p1-flash', reason: '' },
        excluded: [], offers: [],
      },
    },
    {
      catalog_id: 'id-gemini', identity_id: 'id-gemini', display_name: 'Gemini 3 Pro',
      model_id: 'gemini-3-pro', provider_type: 'google', provider_name: 'Google',
      routes: [{ provider_id: 'openai-direct', provider_name: 'OpenAI', model_id: 'gemini-3-pro' }],
      choice: {
        purpose: 'delegate:dsh', servable: false, chosen: null,
        excluded: [{ registry_id: 'r-g', reason: 'not_servable' }], offers: [],
      },
    },
  ],
};

// A value handed back by the module under test lives in the vm realm, so its prototype is not this
// realm's — compare the data, not the prototype.
function plain(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

// The ORACLE: the deleted `<select>` builder, verbatim — the value its chosen option put on
// the wire for one provider. The new field must produce the same payload for the same route.
function oldSelectPayload(catalog, providerId) {
  const providers = (catalog && catalog.providers) || [];
  const items = (catalog && catalog.items) || [];
  const byRoute = {};
  items.forEach((item) => (item.routes || []).forEach((route) => {
    if (!route || !route.provider_id) return;
    const key = String(route.provider_id);
    if (!byRoute[key]) byRoute[key] = [];
    if (route.model_id) byRoute[key].push(String(route.model_id));
  }));
  const p = providers.filter((row) => {
    if (!row || !row.id) return false;
    if (row.routable === false) return false;
    const apis = Array.isArray(row.upstream_apis) ? row.upstream_apis : null;
    return !!apis && apis.indexOf('anthropic-messages') >= 0;
  }).filter((row) => row.id === providerId)[0];
  if (!p) return null;
  const models = byRoute[String(p.id)] || [];
  const deepseek = models.filter((id) => /deepseek/i.test(id))[0];
  return { routeAlias: String(p.id), model: deepseek || models[0] || '' };
}

test('the dsh Model row is a field — no <select> lists models in New Session', () => {
  // The private option list and its servability scan are gone from the module (deleted
  // new-session-agent-grid.js:198-207,240).
  assert.doesNotMatch(GRID_SOURCE, /_optionsHtml|ANTHROPIC_MESSAGES/, 'the private option list and its scan are deleted');
  assert.doesNotMatch(GRID_SOURCE, /'<select|"<select/, 'no <select> markup literal is authored');

  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    const row = client.dom.document.getElementById('ns-dsh-model-row');
    assert.match(row.innerHTML, /data-model-field="delegate:dsh"/, 'the row hosts the shared field');
    assert.doesNotMatch(row.innerHTML, /<select/, 'the row markup has no <select>');
    assert.strictEqual(client.fields.length, 1, 'exactly one field is mounted');
    assert.strictEqual(client.fields[0].spec.purpose, 'delegate:dsh');
    assert.strictEqual(client.fields[0].spec.empty.label, 'Auto (DeepSeek on Portkey)');
    // The witness, on the DOM the modules actually built: a model list would have to create a
    // select (and its options) — the New Session surface now creates neither.
    assert.deepStrictEqual(client.dom.created.filter((tag) => tag === 'select' || tag === 'option'), [],
      'the New Session surface creates no select/option element');
  });
});

test('the Memda tab keeps no model <select> — one select remains, and it picks a turn attempt', () => {
  // Deletes memda-session.js:19784-19800 (`populateMemdaModelSelector`, which filled a <select>
  // with every catalog model and had no caller left).
  assert.doesNotMatch(MEMDA_SESSION_SOURCE, /populateMemdaModelSelector/, 'the Memda <select> populator is deleted');
  assert.doesNotMatch(MEMDA_SESSION_SOURCE, /'<select|"<select/, 'no <select> markup literal is authored');
  // The 1-line allow-list: this module builds exactly ONE <select> programmatically — the
  // response-ATTEMPT picker ("Attempt N of M"), which chooses a turn's attempt, never a model.
  const programmatic = MEMDA_SESSION_SOURCE.match(/createElement\('select'\)/g) || [];
  assert.strictEqual(programmatic.length, 1, 'exactly one programmatic <select> remains in memda-session.js');
  assert.match(MEMDA_SESSION_SOURCE, /'memda-attempt-picker'/, 'and it is the response-attempt picker');
  assert.doesNotMatch(MEMDA_SESSION_SOURCE, /memda-model-select|memdaModelSelect/, 'no model <select> id/helper remains');
});

test('the field reads the purpose catalog — one walk, purpose=delegate:dsh', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    assert.strictEqual(client.walks.length, 1, 'one walk');
    assert.strictEqual(client.walks[0].path, '/api/models/coding-catalog');
    assert.strictEqual(client.walks[0].options.params.purpose, 'delegate:dsh');
    // Re-selecting dsh must not start a second walk.
    client.context.NewSessionAgentGrid.refresh();
    client.setAgent('claude:');
    client.setAgent('dsh:');
    client.render();
    return client.openOnDsh();
  }).then(() => {
    assert.strictEqual(client.walks.length, 1, 'the walk is memoized for the page');
  });
});

test('choosing the engine-chosen row sends the same {routeAlias, model} the removed select did', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    const field = client.fields[0];
    return field.spec.onChoose({ identity_id: 'id-ds-flash', route: 'auto' });
  }).then((verdict) => {
    assert.strictEqual(verdict.ok, true);
    assert.deepStrictEqual(plain(client.pick()), oldSelectPayload(DSH_CATALOG, 'portkey-ds'));
    assert.deepStrictEqual(plain(client.pick()), { routeAlias: 'portkey-ds', model: 'deepseek-v4p1-flash' });
  });
});

test('pinning another route of the same identity sends that route\'s provider and model', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    return client.fields[0].spec.onChoose({ identity_id: 'id-ds-flash', route: 'portkey-openrouter' });
  }).then((verdict) => {
    assert.strictEqual(verdict.ok, true);
    assert.deepStrictEqual(plain(client.pick()), oldSelectPayload(DSH_CATALOG, 'portkey-openrouter'));
    assert.deepStrictEqual(plain(client.pick()), { routeAlias: 'portkey-openrouter', model: 'deepseek/deepseek-v4p1-flash' });
  });
});

test('the empty "Auto" row sends no routeAlias at all — the server picks the default', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    return client.fields[0].spec.onChoose(null);
  }).then((verdict) => {
    assert.strictEqual(verdict.ok, true);
    assert.strictEqual(client.pick(), null, 'core/session-commands.js then forwards no routeAlias/model');
  });
});

test('a route the purpose walk does not carry is refused, never sent as a near-miss alias', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    return client.fields[0].spec.onChoose({ identity_id: 'id-gemini', route: 'openai-direct' });
  }).then((verdict) => {
    assert.strictEqual(verdict.ok, false);
    assert.match(String(verdict.message), /not available/);
    assert.strictEqual(client.pick(), null, 'a refused pick leaves the payload at the server default');
  });
});

test('an identity the walk does not carry is refused too (no half-resolved alias)', () => {
  const client = loadGrid({ catalog: DSH_CATALOG });
  return client.openOnDsh().then(() => {
    return client.fields[0].spec.onChoose({ identity_id: 'id-unknown', route: 'auto' });
  }).then((verdict) => {
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(client.pick(), null);
  });
});

test('a catalog-less page keeps the field silent and the payload at the server default', () => {
  const client = loadGrid({ picker: false });
  return client.openOnDsh().then(() => {
    assert.strictEqual(client.fields.length, 0, 'no picker on the page: no field, no crash');
    assert.strictEqual(client.pick(), null);
  });
});

// ── The read-only "starts on" line ───────────────────────────────────────────────────
// While the Claude card
// is selected the modal shows ONE line naming which model the session will start on and why; a failed
// read or a non-Claude card shows nothing. No model CHOICE is added (the create frame is unchanged).

test('with a CTM default set, the line names its label as "your CTM default"', () => {
  const client = loadGrid({ leadBody: LEAD_DEFAULT_SET });
  return client.open().then(() => {
    const line = client.line();
    assert.ok(line, 'the line exists under the cards');
    assert.strictEqual(line.textContent, 'Starts on Opus 4.9 — your CTM default');
    assert.notStrictEqual(line.style.display, 'none', 'the line is visible for a Claude session');
  });
});

test('with no CTM default, the line names Claude Code\'s own default and points at Settings', () => {
  const client = loadGrid({ leadBody: LEAD_DEFAULT_UNSET });
  return client.open().then(() => {
    assert.strictEqual(client.line().textContent,
      'Starts on Claude Code\'s default (sonnet) — set one in Settings › Models');
  });
});

test('a failed read hides the line — unknown is never a guess', () => {
  const client = loadGrid({ leadRejects: true });
  return client.open().then(() => {
    const line = client.line();
    assert.ok(line, 'the element may exist, but carries nothing');
    assert.strictEqual(line.textContent, '');
    assert.strictEqual(line.style.display, 'none');
  });
});

test('a non-2xx read hides the line too', () => {
  const client = loadGrid({ leadBody: null });
  return client.open().then(() => {
    assert.strictEqual(client.line().textContent, '');
    assert.strictEqual(client.line().style.display, 'none');
  });
});

test('a non-Claude card selected shows no line', () => {
  const client = loadGrid({ leadBody: LEAD_DEFAULT_SET });
  client.setAgent('codex:');
  return client.open().then(() => {
    assert.strictEqual(client.line().textContent, '', 'the line belongs to the Claude card alone');
    assert.strictEqual(client.line().style.display, 'none');
  });
});

test('a remote machine\'s read carries machine=<id>, and a machine switch re-reads', () => {
  const client = loadGrid({
    machine: 'box-9',
    machines: [machineRow('box-9')],
    leadBody: LEAD_DEFAULT_SET,
  });
  return client.open().then(() => {
    assert.ok(client.fetches.some((u) => u.indexOf('/api/models/lead-default') === 0 && u.indexOf('machine=box-9') > 0),
      'the read is scoped to the picked box: ' + JSON.stringify(client.fetches));
    // Back to This Mac: the switch re-reads (no machine param) rather than showing the box's answer.
    client.setMachine('');
    client.refresh();
    return new Promise((resolve) => setTimeout(resolve, 0));
  }).then(() => {
    assert.ok(client.fetches.some((u) => u.indexOf('/api/models/lead-default') === 0 && u.indexOf('machine=') < 0),
      'a machine switch re-reads for the local box: ' + JSON.stringify(client.fetches));
    assert.strictEqual(client.line().textContent, 'Starts on Opus 4.9 — your CTM default');
  });
});
