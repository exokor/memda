'use strict';

// The client ASK
// before a program close, and the two controls that raise it. The module is a browser IIFE
// (public/js/core/active-session-tree-ui.js) that reads page globals -- `state`, `send`,
// `killSession`, `getSessionStatus`, `activeStatusBucket`, `groupByProgram` -- so it runs here in a vm
// sandbox with a DOM stub, the same style tests/program-groups.test.js uses for the frozen inline
// script. The real grouping and child rules are the REAL modules, never re-implemented here.
//
// The EM predicate and the Resume click moved VERBATIM out of that module into
// public/js/core/program-em-resume.js (its ONE top-level IIFE was at the function-size budget). Those
// tests load the NEW file's source here (`loadResumeUi`), same DOM stub and page globals, same
// assertions -- never the UI module's.
//
// Nothing in this file boots a server, a browser or a database: a fake `send`/`killSession` pair
// records what the page would have transmitted.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tree = require('../public/js/core/active-session-tree.js');
const { groupByProgram } = require('../public/js/core/program-groups.js');
const workerTree = require('../public/js/core/worker-tree.js');

const UI_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'active-session-tree-ui.js'), 'utf8');
// The EM predicate and the Resume click live here now; the tests below load THIS source.
const RESUME_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'program-em-resume.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// --- DOM stub -------------------------------------------------------------------------------------
// Only the selectors the module actually uses: one compound selector each (`.close-btn`,
// `.session-item[data-session-id]`, `#session-list`, `[data-program-close]`). `matches` is deliberately
// not a general selector engine -- a broader one would stop testing the module's own lookups.

function makeDom() {
  const created = [];
  const docListeners = {};

  function matches(node, selector) {
    const compound = String(selector).trim();
    const attr = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(compound);
    if (attr) {
      const value = node.getAttribute(attr[1]);
      if (attr[2] === undefined) { if (value === null) return false; }
      else if (value !== attr[2]) return false;
    }
    const rest = compound.replace(/\[[^\]]*\]/g, '');
    const cls = /\.([\w-]+)/.exec(rest);
    if (cls && !String(node.className).split(/\s+/).includes(cls[1])) return false;
    const id = /#([\w-]+)/.exec(rest);
    if (id && node.getAttribute('id') !== id[1]) return false;
    const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
    if (tag && node.tagName !== tag[1].toUpperCase()) return false;
    return true;
  }

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '', textContent: '', type: '',
      childNodes: [], parentNode: null, attrs: {}, listeners: {},
      appendChild(child) { el.childNodes.push(child); child.parentNode = el; return child; },
      removeChild(child) {
        const at = el.childNodes.indexOf(child);
        if (at >= 0) el.childNodes.splice(at, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(name, value) { el.attrs[String(name)] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attrs, String(name)) ? el.attrs[String(name)] : null; },
      addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
      removeEventListener(type, fn) {
        const list = el.listeners[type] || [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
      matches(selector) { return matches(el, selector); },
      closest(selector) {
        let cursor = el;
        while (cursor) { if (matches(cursor, selector)) return cursor; cursor = cursor.parentNode; }
        return null;
      },
      focus() { el.focused = true; },
      click() { el.fire('click'); },
      fire(type, event) { for (const fn of (el.listeners[type] || []).slice()) fn(event || { type: type, target: el }); },
    };
    created.push(el);
    return el;
  }

  const body = node('body');
  const document = {
    body: body,
    documentElement: node('html'),
    createElement: (tag) => node(tag),
    getElementById: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
  };
  return {
    document: document,
    body: body,
    created: created,
    docListeners: docListeners,
    node: node,
    // What the page's own capture-phase dispatch would do: run the document's capture listeners with
    // the event, stopping at the first that calls stopPropagation (the module's own contract).
    clickCapture(target) {
      const event = {
        type: 'click', target: target, defaultPrevented: false, propagationStopped: false,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() { event.propagationStopped = true; },
      };
      for (const fn of (docListeners.click || []).slice()) {
        if (event.propagationStopped) break;
        fn(event);
      }
      return event;
    },
    keydown(key) {
      const event = {
        type: 'keydown', key: key,
        preventDefault() { event.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const fn of (docListeners.keydown || []).slice()) fn(event);
      return event;
    },
  };
}

// --- page sandbox ---------------------------------------------------------------------------------

const PROGRAM = { id: 'prg_merge', label: 'merge', role: 'em', ticketId: null };

function sessionRow(id, bucket, program, extra) {
  return Object.assign({
    id: id,
    meta: Object.assign({ label: id + ' title', program: program || null, bucket: bucket }, (extra && extra.meta) || {}),
  }, extra && extra.top || {});
}

/**
 * Load the module into a vm sandbox with a DOM stub and a fake page. `buckets` maps session id ->
 * status bucket; `programs` maps session id -> program object. `fetch` / `toast` are the two page
 * globals the Resume click resolves through `_pageFn`; leaving them out leaves them absent,
 * exactly as a page that never loaded that script would.
 */
function loadUi(options) {
  const opts = options || {};
  const dom = makeDom();
  const sent = [];
  const killed = [];
  const toasts = [];
  const sessions = new Map();
  for (const row of opts.sessions || []) sessions.set(row.id, row);

  const sandbox = {
    document: dom.document,
    window: null,
    state: {
      sessions: sessions,
      pendingCloseIds: new Map(),
      tabOrder: [],
      programExpanded: {},
    },
    // The two page generators the module calls, wired to the buckets the caller declared.
    getSessionStatus: (s) => ({ cls: (s && s.meta && s.meta.bucket) || 'idle', text: 'x' }),
    // public/index.html:25391, verbatim.
    activeStatusBucket: (cls) => (cls === 'stale' ? 'idle' : cls),
    activeSessionDisplayLabel: (s, id) => String((s && s.meta && s.meta.label) || id),
    groupByProgram: groupByProgram,
    groupWorkerRows: workerTree.groupWorkerRows,
    send: (msg) => { sent.push(msg); return true; },
    killSession: (id, killOpts) => { killed.push({ id: id, opts: killOpts || {} }); },
    savePref: () => {},
    renderSessionList: () => {},
    console: console,
    fetch: opts.fetch,
    toast: (message, toastOpts) => { toasts.push({ message: message, opts: toastOpts || {} }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // The caller may name another shipped module source; the DOM stub and page globals are the
  // same either way.
  vm.runInContext(opts.source || UI_SOURCE, sandbox, { filename: opts.filename || 'active-session-tree-ui.js' });
  return {
    sandbox: sandbox,
    dom: dom,
    sent: sent,
    killed: killed,
    toasts: toasts,
    sessions: sessions,
    pendingCloseIds: sandbox.state.pendingCloseIds,
    programEmStateFor: sandbox.programEmStateFor,
  };
}

// The same loader, pointed at the module the EM-resume half now lives in
// (public/js/core/program-em-resume.js). The DOM stub, the page globals and the returned shape are
// identical, so the assertions below are unchanged.
function loadResumeUi(options) {
  return loadUi(Object.assign({ source: RESUME_SOURCE, filename: 'program-em-resume.js' }, options));
}

// The EM row the frozen page template draws (public/index.html:27003): `.session-item[data-session-id]`
// with a `.close-btn` whose inline handler the capture listener must beat to the event.
function mountEmRow(ui, emId, program) {
  const list = ui.dom.node('div');
  list.setAttribute('id', 'session-list');
  ui.dom.body.appendChild(list);
  const item = ui.dom.node('div');
  item.className = 'session-item has-pin';
  item.setAttribute('data-session-id', emId);
  const btn = ui.dom.node('span');
  btn.className = 'close-btn';
  let inline = 0;
  btn.addEventListener('click', () => { inline += 1; });
  item.appendChild(btn);
  list.appendChild(item);
  return { list: list, item: item, btn: btn, inlineCount: () => inline };
}

// The EM-less head the tree emits for an orphaned program (active-session-tree.js: programLanesChipHtml
// + the page's synthetic head template), rebuilt from the real chip HTML so the id escaping under test
// is the shipped one.
function mountProgramHead(ui, programId) {
  const list = ui.dom.node('div');
  list.setAttribute('id', 'session-list');
  ui.dom.body.appendChild(list);
  const root = { programId: programId, em: null, counts: { lanes: 1, running: 0, waiting: 0 } };
  const html = tree.programLanesChipHtml(root, false, { escHtml: (v) => String(v == null ? '' : v) });
  const id = /data-program-close="([^"]*)"/.exec(html);
  assert.ok(id, 'the EM-less chip must carry a close control: ' + html);
  const item = ui.dom.node('div');
  item.className = 'session-item program-head';
  const btn = ui.dom.node('button');
  btn.className = 'program-close-btn';
  btn.setAttribute('data-program-close', id[1]);
  item.appendChild(btn);
  list.appendChild(item);
  return { btn: btn, item: item, html: html };
}

// The dialog is mounted on document.body as `<backdrop><dialog/></backdrop>`; a torn-down dialog is
// gone from the body, so these two helpers always name the LIVE one (a re-ask mounts a second).
function dialogHost(ui) {
  return ui.dom.body.childNodes.find((el) => el.className === 'program-close-backdrop') || null;
}

function dialogNode(ui) {
  const host = dialogHost(ui);
  if (!host) return null;
  return host.childNodes.find((child) => child.className === 'program-close-dialog') || null;
}

function dialogTitle(ui) {
  const card = dialogNode(ui);
  if (!card) return null;
  const heading = card.childNodes.find((child) => child.className === 'program-close-title');
  return heading ? heading.textContent : null;
}

function dialogButtons(ui) {
  const card = dialogNode(ui);
  if (!card) return {};
  const actions = card.childNodes.find((child) => child.className === 'program-close-actions');
  return {
    confirm: actions.childNodes.find((child) => child.className === 'program-close-primary'),
    cancel: actions.childNodes.find((child) => child.className === 'program-close-secondary'),
  };
}

// Everything the module records crosses the vm boundary, so its objects carry the sandbox's own
// Object.prototype; `deepStrictEqual` compares prototypes, so compare a host-realm projection.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// The "merge" shape of the incident: an active program, 5 lanes, none running.
function mergeSessions(buckets) {
  const list = [sessionRow('em1', 'idle', PROGRAM)];
  const ids = ['lane-alpha', 'lane-bravo', 'lane-charlie', 'lane-delta', 'lane-echo'];
  ids.forEach((id, i) => list.push(sessionRow(id, buckets[i] || 'idle', { id: PROGRAM.id, label: 'merge', role: 'tl' })));
  return list;
}

// --- The EM × with no running lane ---------------------------------------------------------

test('the EM × with no running lane asks "Close merge and its 5 stopped lanes?"', () => {
  const ui = loadUi({ sessions: mergeSessions(['idle', 'idle', 'waiting', 'idle', 'idle']) });
  const row = mountEmRow(ui, 'em1', PROGRAM);

  const event = ui.dom.clickCapture(row.btn);

  assert.strictEqual(event.propagationStopped, true, 'the inline killSession handler must not run');
  assert.strictEqual(event.defaultPrevented, true);
  assert.strictEqual(dialogTitle(ui), 'Close merge and its 5 stopped lanes?');
  const buttons = dialogButtons(ui);
  assert.strictEqual(buttons.confirm.textContent, 'Close');
  assert.strictEqual(buttons.cancel.textContent, 'Cancel');
  assert.deepStrictEqual(plain(ui.killed), [], 'nothing is closed before the owner answers');
  assert.deepStrictEqual(plain(ui.sent), []);
});

test('confirming sends exactly one plain kill for the EM, and never opens the native confirm()', async () => {
  const ui = loadUi({ sessions: mergeSessions([]) });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);

  dialogButtons(ui).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(plain(ui.killed), [{ id: 'em1', opts: { skipConfirm: true } }],
    'the EM is closed through killSession with skipConfirm, so no native confirm() appears');
  assert.deepStrictEqual(plain(ui.sent), [], 'no raw frame is needed when nothing is running');
  assert.strictEqual(dialogHost(ui), null, 'the dialog is torn down');
  assert.strictEqual(row.inlineCount(), 0);
});

test('cancel closes nothing and leaves pendingCloseIds alone', async () => {
  const ui = loadUi({ sessions: mergeSessions([]) });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);

  dialogButtons(ui).cancel.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(ui.killed, []);
  assert.deepStrictEqual(ui.sent, []);
  assert.strictEqual(ui.pendingCloseIds.size, 0);
  assert.ok(ui.dom.created.some((el) => el.className === 'program-close-dialog'), 'the dialog was shown');
});

test('Escape and a backdrop click both mean "wait"', async () => {
  for (const mode of ['escape', 'backdrop']) {
    const ui = loadUi({ sessions: mergeSessions([]) });
    const row = mountEmRow(ui, 'em1', PROGRAM);
    ui.dom.clickCapture(row.btn);
    if (mode === 'escape') ui.dom.keydown('Escape');
    else ui.dom.created.find((el) => el.className === 'program-close-backdrop').fire('click', { target: ui.dom.created.find((el) => el.className === 'program-close-backdrop') });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(ui.killed, [], mode + ' sends nothing');
    assert.deepStrictEqual(ui.sent, [], mode + ' sends nothing');
  }
});

// --- The EM × with running lanes -----------------------------------------------------------

test('the EM × with 2 running lanes names the count and lists every lane', () => {
  const ui = loadUi({ sessions: mergeSessions(['running', 'idle', 'running', 'idle', 'idle']) });
  const row = mountEmRow(ui, 'em1', PROGRAM);

  ui.dom.clickCapture(row.btn);

  assert.strictEqual(dialogTitle(ui), 'Close 2 running lanes and merge?');
  const card = dialogNode(ui);
  const list = card.childNodes.find((child) => child.className === 'program-close-lanes');
  assert.ok(list, 'the running lanes are listed');
  assert.deepStrictEqual(list.childNodes.map((item) => item.textContent),
    ['lane-alpha title', 'lane-charlie title', 'lane-bravo title', 'lane-delta title', 'lane-echo title'],
    'running lanes first, then the stopped ones, in the grouping order');
  const buttons = dialogButtons(ui);
  assert.strictEqual(buttons.confirm.textContent, 'Close all');
  assert.strictEqual(buttons.cancel.textContent, 'Wait');
});

test('"Wait" sends nothing at all', async () => {
  const ui = loadUi({ sessions: mergeSessions(['running', 'running', 'idle', 'idle', 'idle']) });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);

  dialogButtons(ui).cancel.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(ui.sent, []);
  assert.deepStrictEqual(ui.killed, []);
});

test('"Close all" sends one flagged kill for the EM and no unflagged kill', async () => {
  const ui = loadUi({ sessions: mergeSessions(['running', 'running', 'idle', 'idle', 'idle']) });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);

  dialogButtons(ui).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(plain(ui.sent), [{ type: 'kill', id: 'em1', closeRunningLanes: true }],
    'the EM close carries closeRunningLanes, so nothing is refused');
  assert.deepStrictEqual(plain(ui.killed), [], 'the flagged frame is the only close the EM gets');
  assert.ok(ui.pendingCloseIds.has('em1'), 'the pending entry is set exactly as killSession sets it');
});

// --- The EM-less program head ---------------------------------------------------------------

test('the EM-less head carries a close control, and it asks before closing the lanes', async () => {
  const ui = loadUi({ sessions: mergeSessions([]).slice(1) });
  const head = mountProgramHead(ui, PROGRAM.id);
  assert.match(head.html, /class="program-close-btn" data-program-close="prg_merge"/);

  ui.dom.clickCapture(head.btn);
  assert.strictEqual(dialogTitle(ui), 'Close merge and its 5 stopped lanes?');
  assert.deepStrictEqual(ui.killed, [], 'nothing closes before the owner answers');

  dialogButtons(ui).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(ui.killed.map((entry) => entry.id),
    ['lane-alpha', 'lane-bravo', 'lane-charlie', 'lane-delta', 'lane-echo'],
    'one kill per live lane; the server ends the program with the last one');
  for (const entry of ui.killed) assert.deepStrictEqual(plain(entry.opts), { skipConfirm: true });
  assert.deepStrictEqual(plain(ui.sent), []);
});

test('with running lanes the head asks first, and "Wait" closes none of them', async () => {
  const ui = loadUi({ sessions: mergeSessions(['running', 'idle', 'running', 'idle', 'idle']).slice(1) });
  const head = mountProgramHead(ui, PROGRAM.id);
  ui.dom.clickCapture(head.btn);

  assert.strictEqual(dialogTitle(ui), 'Close 2 running lanes and merge?');
  dialogButtons(ui).cancel.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(ui.killed, [], 'the running lanes are only closed after the dialog said so');

  ui.dom.clickCapture(head.btn);
  dialogButtons(ui).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(ui.killed.map((entry) => entry.id),
    ['lane-alpha', 'lane-charlie', 'lane-bravo', 'lane-delta', 'lane-echo']);
});

// --- A lane on another machine is closed by THIS client ---------------------------------------

test('a lane whose row names another machine is killed here, before the EM close', async () => {
  const sessions = mergeSessions([]);
  sessions[1].meta.machine = 'box-other';
  sessions[2].meta.machine = 'box-alpha';
  const ui = loadUi({ sessions: sessions });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);

  dialogButtons(ui).confirm.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(plain(ui.killed), [
    { id: 'lane-alpha', opts: { skipConfirm: true } },
    { id: 'lane-bravo', opts: { skipConfirm: true } },
    { id: 'em1', opts: { skipConfirm: true } },
  ], 'the remote lanes first, then the ordinary EM close; local lanes ride the server cascade');
  assert.deepStrictEqual(plain(ui.sent), []);
});

// --- the fences ------------------------------------------------------------------------------------

test('every dialog string is written with textContent, never markup', () => {
  const start = UI_SOURCE.indexOf('function programCloseDialog(');
  assert.ok(start > -1, 'programCloseDialog is in the module');
  const end = UI_SOURCE.indexOf('\n  function ', start + 1);
  const source = UI_SOURCE.slice(start, end);
  assert.ok(source.length > 400, 'the dialog builder is a whole function');
  assert.strictEqual(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(source), false,
    'no markup string is ever parsed');
  for (const name of ['program-close-title', 'program-close-lane', 'program-close-primary', 'program-close-secondary']) {
    assert.ok(source.includes(name), 'the dialog owns the ' + name + ' node');
  }
  assert.ok(!/\bconfirm\s*\(/.test(UI_SOURCE), 'no native confirm() anywhere in the module');

  // And the live behaviour: a lane title carrying markup arrives as TEXT, byte for byte.
  const hostile = '<img src=x onerror="alert(1)">';
  const sessions = mergeSessions([]);
  sessions[2].meta.label = hostile;
  const ui = loadUi({ sessions: sessions });
  const row = mountEmRow(ui, 'em1', PROGRAM);
  ui.dom.clickCapture(row.btn);
  const card = dialogNode(ui);
  const list = card.childNodes.find((child) => child.className === 'program-close-lanes');
  const items = list.childNodes.map((item) => item.textContent);
  assert.ok(items.includes(hostile), 'the raw title is the text content, not markup: ' + JSON.stringify(items));
  assert.strictEqual(card.childNodes.filter((child) => child.tagName === 'IMG').length, 0);
});

test('regression guard: a plain (non-program) row keeps its own close button', () => {
  const ui = loadUi({ sessions: [sessionRow('plain', 'idle', null)] });
  const list = ui.dom.node('div');
  list.setAttribute('id', 'session-list');
  ui.dom.body.appendChild(list);
  const item = ui.dom.node('div');
  item.className = 'session-item';
  item.setAttribute('data-session-id', 'plain');
  const btn = ui.dom.node('span');
  btn.className = 'close-btn';
  item.appendChild(btn);
  list.appendChild(item);

  const event = ui.dom.clickCapture(btn);

  assert.strictEqual(event.propagationStopped, false, 'the row is left to its own handler');
  assert.strictEqual(dialogNode(ui), null, 'no dialog for a session with no program');
  assert.deepStrictEqual(ui.killed, []);
});

test('the head control is the EM-less head only, and the id is escaped', () => {
  const emRoot = { programId: 'p1', em: ['em1', {}], counts: { lanes: 1, running: 0, waiting: 0 } };
  assert.ok(!tree.programLanesChipHtml(emRoot, false, {}).includes('data-program-close'),
    'a program WITH an EM keeps the EM row × as its only close control');
  const hostileRoot = { programId: 'p<1"', em: null, counts: { lanes: 1, running: 0, waiting: 0 } };
  const escaped = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const html = tree.programLanesChipHtml(hostileRoot, false, { escHtml: escaped });
  assert.ok(html.includes('data-program-close="p&lt;1&quot;"'), 'the id is escaped: ' + html);
  assert.ok(!html.includes('p<1"'), 'the raw id never reaches the markup');
  assert.match(html, /class="program-close-btn"[^>]*title="Close this program"[^>]*aria-label="Close this program"/);
  assert.match(html, /&times;<\/button>$/);
});

test('the byte-pinned page companions are not the module\'s business', () => {
  // The module and its chip carry the close ask; index.html is never edited. The page's
  // own error handler (public/index.html:4295-4299) is what drops pendingCloseIds on a refusal.
  assert.match(INDEX_SOURCE, /state\.pendingCloseIds\.delete\(msg\.id\)/);
  const pageCopy = UI_SOURCE.match(/public\/index\.html:\d+/g) || [];
  assert.ok(pageCopy.length > 0, 'the module cites the page lines it depends on');
});

// ==================================================================================================
// The EM predicate and the Resume click. The predicate decides over the UNFILTERED
// `state.sessions` -- the tree is built from the same rows after the filters, so `root.em === null`
// alone cannot tell "closed" from "filtered out".
//
// This half moved to public/js/core/program-em-resume.js, so these tests load that source
// (`loadResumeUi`) rather than the UI module's; the assertions are unchanged.
// ==================================================================================================

// A lane row: a program member that is NOT the EM, on `machine` ('' = this machine).
function laneRow(id, programId, machine, programExtra) {
  const program = Object.assign({ id: programId, label: programId + ' label', role: 'tl', ticketId: null }, programExtra || {});
  return sessionRow(id, 'idle', program, { meta: { machine: machine } });
}

// The program's EM row, as the server's LOCAL stamp writes it (no `home`).
function programEmRow(id, programId, machine) {
  return sessionRow(id, 'idle', { id: programId, label: programId + ' label', role: 'em', ticketId: null }, { meta: { machine: machine } });
}

function emState(ui, programId) {
  return plain(ui.programEmStateFor(programId));
}

test('programEmStateFor says absent only when no listed row can be the program\'s EM', () => {
  // (a)+(d): one lane row on one machine -> absent, with that machine.
  assert.deepStrictEqual(emState(loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')] }), 'prg-1'),
    { absent: true, machine: 'box-a' });

  // (d): a local program carries machine '' (String(meta.machine || '')).
  assert.deepStrictEqual(emState(loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', '')] }), 'prg-1'),
    { absent: true, machine: '' });

  // (b): the EM row is listed, whatever its bucket -> the head stays silent.
  assert.deepStrictEqual(emState(loadResumeUi({ sessions: [
    programEmRow('sess-em', 'prg-1', 'box-a'), laneRow('sess-lane', 'prg-1', 'box-a'),
  ] }), 'prg-1'), { absent: false, machine: '' });

  // (c): a CLAIM stamp (`program.home`) puts the EM on another machine whose frame arrives separately.
  assert.deepStrictEqual(emState(loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a', { home: 'box-b' })] }), 'prg-1'),
    { absent: false, machine: '' });

  // (d): rows on two machines prove nothing about one of them.
  assert.deepStrictEqual(emState(loadResumeUi({ sessions: [
    laneRow('sess-lane', 'prg-1', 'box-a'), laneRow('sess-lane-2', 'prg-1', 'box-b'),
  ] }), 'prg-1'), { absent: false, machine: '' });

  // (a): no row names the program at all; and a missing program id is never "absent".
  const none = loadResumeUi({ sessions: [sessionRow('plain', 'idle', null), laneRow('other', 'prg-2', 'box-a')] });
  assert.deepStrictEqual(emState(none, 'prg-1'), { absent: false, machine: '' });
  assert.deepStrictEqual(emState(none, ''), { absent: false, machine: '' });
  assert.deepStrictEqual(emState(none, undefined), { absent: false, machine: '' }, 'never throws on a missing id');
});

test('the predicate ignores the filters the tree applies (an EM the tree would hide still counts)', () => {
  // The EM row is in `state.sessions` but nothing was rendered from it: no tree unit exists, no chip
  // is in the DOM. The decision must still come from the list, never from the drawing.
  const ui = loadResumeUi({ sessions: [programEmRow('sess-em', 'prg-1', 'box-a'), laneRow('sess-lane', 'prg-1', 'box-a')] });
  assert.strictEqual(ui.programEmStateFor('prg-1').absent, false);
  assert.deepStrictEqual(plain(ui.killed), [], 'the predicate reads nothing and acts on nothing');
});

// The real head markup, so the attributes the click path reads are the shipped ones.
function mountResumeHead(ui, programId, machine) {
  const list = ui.dom.node('div');
  list.setAttribute('id', 'session-list');
  ui.dom.body.appendChild(list);
  const root = { programId: programId, em: null, counts: { lanes: 1, running: 1, waiting: 0 } };
  const html = tree.programLanesChipHtml(root, false, {
    escHtml: (v) => String(v == null ? '' : v),
    programEmStateOf: () => ({ absent: true, machine: machine }),
  });
  const attrs = /class="program-resume-btn" data-program-resume="([^"]*)" data-program-machine="([^"]*)"/.exec(html);
  assert.ok(attrs, 'an absent EM must render the Resume control: ' + html);
  const item = ui.dom.node('div');
  item.className = 'session-item program-head';
  const btn = ui.dom.node('button');
  btn.className = 'program-resume-btn';
  btn.setAttribute('data-program-resume', attrs[1]);
  btn.setAttribute('data-program-machine', attrs[2]);
  btn.textContent = 'Resume';
  item.appendChild(btn);
  list.appendChild(item);
  return { btn: btn, item: item, html: html };
}

// The page's own fetch, recording what the click transmitted and answering with `plan(callNumber)`.
function fetchStub(plan) {
  const calls = [];
  return {
    calls: calls,
    fetch: async (url, init) => {
      calls.push({ url: url, init: init });
      return plan(calls.length);
    },
  };
}

test('the Resume click POSTs the program door once, on the row\'s own machine', async () => {
  const stub = fetchStub(() => ({ ok: true, status: 201, json: async () => ({ ok: true, id: 'sess-em' }) }));
  const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')], fetch: stub.fetch });
  const head = mountResumeHead(ui, 'prg-1', 'box-a');

  const event = ui.dom.clickCapture(head.btn);

  assert.strictEqual(event.propagationStopped, true, 'the click never reaches the head row or the chip');
  assert.strictEqual(event.defaultPrevented, true);
  assert.strictEqual(head.btn.disabled, true, 'the button says it is working');
  assert.strictEqual(head.btn.textContent, 'Resuming…');
  assert.strictEqual(stub.calls.length, 1, 'one click, one POST');
  assert.strictEqual(stub.calls[0].url, '/api/programs/prg-1/em/resume?machine=box-a');
  assert.strictEqual(stub.calls[0].init.method, 'POST');
  assert.deepStrictEqual(plain(stub.calls[0].init.headers), { 'Content-Type': 'application/json' });
  assert.strictEqual(stub.calls[0].init.body, '{}');
  assert.deepStrictEqual(plain(ui.sandbox.state.programExpanded), {}, 'the chip is not toggled');
  assert.deepStrictEqual(plain(ui.killed), [], 'no lane is activated or closed');

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(plain(ui.toasts), [], '2xx is silent: the next sessions frame replaces the head');
  assert.strictEqual(head.btn.disabled, true, 'the button stays disabled once the resume is away');
});

test('a local program posts no ?machine=, and a disabled button posts nothing', async () => {
  const stub = fetchStub(() => ({ ok: true, status: 201, json: async () => ({ ok: true }) }));
  const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', '')], fetch: stub.fetch });
  const head = mountResumeHead(ui, 'prg-1', '');

  ui.dom.clickCapture(head.btn);
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(stub.calls.length, 1);
  assert.strictEqual(stub.calls[0].url, '/api/programs/prg-1/em/resume');

  const second = fetchStub(() => ({ ok: true, status: 201, json: async () => ({ ok: true }) }));
  const busy = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', '')], fetch: second.fetch });
  const busyHead = mountResumeHead(busy, 'prg-1', '');
  busyHead.btn.disabled = true; // already in flight
  const event = busy.dom.clickCapture(busyHead.btn);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(second.calls.length, 0, 'a second click while one runs is ignored');
  assert.strictEqual(event.propagationStopped, true, 'and it still must not toggle the chip');
  assert.strictEqual(event.defaultPrevented, true);
});

test('a refusal is one toast naming the program, and the button comes back', async () => {
  const stub = fetchStub(() => ({
    ok: false, status: 409, json: async () => ({ ok: false, code: 'program_ended', message: 'the program has ended' }),
  }));
  const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')], fetch: stub.fetch });
  const head = mountResumeHead(ui, 'prg-1', 'box-a');
  ui.dom.clickCapture(head.btn);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepStrictEqual(plain(ui.toasts), [{
    message: '"prg-1 label": the program has ended',
    opts: { type: 'error', title: 'Could not resume the main session', key: 'program-em-resume-prg-1' },
  }], 'the toast names the program and carries the server text');
  assert.strictEqual(head.btn.disabled, false, 'the owner may try again');
  assert.strictEqual(head.btn.textContent, 'Resume');
});

test('a launch failure ({error}) and a body-less failure both toast, never throw', async () => {
  const shapes = [
    // A launch failure at the resume door (step 7).
    { plan: () => ({ ok: false, status: 500, json: async () => ({ ok: false, code: 'resume_launch_failed', error: 'Resume launch did not start.' }) }),
      text: 'Resume launch did not start.' },
    // A 404 from a box that has not been restarted onto the new code yet (version skew).
    { plan: () => ({ ok: false, status: 404, json: async () => { throw new Error('not json'); } }),
      text: 'could not resume' },
    // A network failure: no response at all.
    { plan: () => { throw new Error('fetch failed'); }, text: 'could not resume' },
  ];
  for (const shape of shapes) {
    const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')], fetch: fetchStub(shape.plan).fetch });
    const head = mountResumeHead(ui, 'prg-1', 'box-a');
    ui.dom.clickCapture(head.btn);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(ui.toasts.length, 1, 'exactly one toast: ' + shape.text);
    assert.strictEqual(ui.toasts[0].message, '"prg-1 label": ' + shape.text);
    assert.strictEqual(ui.toasts[0].opts.key, 'program-em-resume-prg-1');
    assert.strictEqual(head.btn.disabled, false);
    assert.strictEqual(head.btn.textContent, 'Resume');
  }
});

test('with no fetch on the page the click still reports instead of throwing', async () => {
  const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')] });
  const head = mountResumeHead(ui, 'prg-1', 'box-a');
  ui.dom.clickCapture(head.btn);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(ui.toasts.length, 1);
  assert.strictEqual(ui.toasts[0].message, '"prg-1 label": could not resume');
  assert.strictEqual(head.btn.disabled, false);
});

test('regression guard: a click outside the Active list is left alone', async () => {
  const stub = fetchStub(() => ({ ok: true, status: 201, json: async () => ({ ok: true }) }));
  const ui = loadResumeUi({ sessions: [laneRow('sess-lane', 'prg-1', 'box-a')], fetch: stub.fetch });
  const orphan = ui.dom.node('button');
  orphan.className = 'program-resume-btn';
  orphan.setAttribute('data-program-resume', 'prg-1');
  orphan.setAttribute('data-program-machine', 'box-a');

  const event = ui.dom.clickCapture(orphan);
  await new Promise((resolve) => setImmediate(resolve));

  assert.strictEqual(event.propagationStopped, false, 'a control outside #session-list is not this module\'s');
  assert.strictEqual(stub.calls.length, 0);
  assert.deepStrictEqual(ui.toasts, []);
});

// --- the wiring (public/index.html) ----------------------------------------------------------------

test('wiring: the page loads the resume module on the shared core script line, after the UI module', () => {
  assert.match(INDEX_SOURCE, /<script src="js\/core\/program-em-resume\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/,
    'the module the resume half moved to is served');
  assert.ok(INDEX_SOURCE.indexOf('js/core/active-session-tree-ui.js') < INDEX_SOURCE.indexOf('js/core/program-em-resume.js'),
    'the resume module loads after the UI module it was extracted from');
});

test('the resume half is no longer in the UI module (and its @provides entry went with it)', () => {
  assert.ok(!UI_SOURCE.includes('function _installProgramEmResume'), 'the resume install left active-session-tree-ui.js');
  assert.ok(!UI_SOURCE.includes('programEmStateFor'), 'and so did the predicate it published');
  // The module now also owns the door -- `programEmIdFor` (the EM-id resolution) and
  // `openProgramEm` (the click/keydown that opens it) -- so its `@provides` list grew with them.
  assert.match(RESUME_SOURCE, /^\/\/@provides: programEmStateFor, programEmIdFor, openProgramEm$/m, 'the new module declares the provider');
});
