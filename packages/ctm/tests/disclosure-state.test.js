'use strict';
// Session-view disclosure state.
//
// Three groups here:
//   1. the module contract;
//   2. the render regression test: the REAL renderer + the REAL phone wiring, driven with records
//      whose `historyIndex` (the value the renderer stamps into `data-msg-idx`) is 400..420 against a
//      21-item local array — exactly the measured mismatch. On the base code the reply collapses on
//      the first re-render; with the disclosure store it stays open.
//   3. the source pin: `public/m/app.js` no longer reads `dataset.msgIdx`.
//
// app.js is a DOMContentLoaded IIFE with no exported internals (an established pattern here — see
// tests/mobile-session-message-card.test.js), so the phone's three functions are sliced out of the
// real bytes with tests/helpers/source-slice.js and run in a vm realm. The renderer and the
// disclosure store are the REAL required modules.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const APP_PATH = path.join(ROOT, 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');

// The assets carry this project's directory in their path, and that directory is named by the tree,
// not by a literal (the OSS export moves it to packages/ctm/ -- tools/layout-literal-lint.js). Same
// resolver tools/layout-literal-lint.js itself uses.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const PROJECT_DIR = projectDirs(path.join(__dirname, '..', '..', '..')).ctm;
const CORE_MODULE_REL = 'public/js/core/disclosure-state.js';

const DisclosureState = require('../public/js/core/disclosure-state.js');

// ── the phone's own escaper (public/m/app.js#esc's window.escHtml path) ────────────────────────────
function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── a minimal DOM ─────────────────────────────────────────────────────────────────────────────────
// tests/helpers/mr-dom-shim.js has no sibling navigation and does not parse an innerHTML assignment,
// and the phone's Show-more path is exactly sibling navigation (`button.previousElementSibling`) plus
// a full innerHTML repaint. This stub adds those two things and nothing else.
const _VOID_TAGS = new Set(['br', 'img', 'input', 'hr', 'meta', 'link', 'source']);

function _decodeEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

const _camel = (name) => name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());

function _readAttr(node, name) {
  return name.indexOf('data-') === 0
    ? (node.dataset || {})[_camel(name.slice(5))]
    : (node.getAttribute ? node.getAttribute(name) : null);
}

function _oneMatcher(selector) {
  const predicates = [];
  const token = /\.([\w-]+)|\[([\w:-]+)(?:\s*(\^?=)\s*"([^"]*)")?\]/g;
  let match;
  while ((match = token.exec(selector))) {
    if (match[1]) {
      const cls = match[1];
      predicates.push((node) => node.classList.contains(cls));
      continue;
    }
    const attr = match[2];
    const operator = match[3];
    const wanted = match[4];
    if (!operator) predicates.push((node) => _readAttr(node, attr) != null);
    else if (operator === '^=') predicates.push((node) => String(_readAttr(node, attr) || '').startsWith(wanted));
    else predicates.push((node) => _readAttr(node, attr) === wanted);
  }
  return (node) => node.nodeType === 1 && predicates.every((predicate) => predicate(node));
}

function selectorMatcher(selector) {
  const parts = String(selector || '').split(',').map((s) => s.trim()).filter(Boolean).map(_oneMatcher);
  return (node) => parts.some((match) => match(node));
}

function makeEl(tag) {
  const el = {
    nodeType: 1, tagName: String(tag).toUpperCase(), className: '', type: '', open: false,
    children: [], parentNode: null, dataset: {}, _attrs: {}, _text: '', _listeners: {}, style: {},
  };
  Object.defineProperty(el, 'classList', {
    value: {
      contains: (cls) => String(el.className || '').split(/\s+/).includes(cls),
      add: (cls) => { const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean)); set.add(cls); el.className = [...set].join(' '); },
      remove: (cls) => { el.className = String(el.className || '').split(/\s+/).filter((c) => c && c !== cls).join(' '); },
      toggle: (cls, force) => {
        const want = force === undefined ? !el.classList.contains(cls) : !!force;
        if (want) el.classList.add(cls); else el.classList.remove(cls);
        return want;
      },
    },
  });
  Object.defineProperty(el, 'textContent', {
    get() { return el._text || el.children.map((c) => c.textContent || '').join(''); },
    set(value) { el._text = String(value == null ? '' : value); el.children.length = 0; },
  });
  Object.defineProperty(el, 'nextElementSibling', {
    get() {
      if (!el.parentNode) return null;
      const siblings = el.parentNode.children;
      const index = siblings.indexOf(el);
      return index >= 0 ? (siblings[index + 1] || null) : null;
    },
  });
  Object.defineProperty(el, 'previousElementSibling', {
    get() {
      if (!el.parentNode) return null;
      const siblings = el.parentNode.children;
      const index = siblings.indexOf(el);
      return index > 0 ? (siblings[index - 1] || null) : null;
    },
  });
  el.setAttribute = (name, value) => {
    el._attrs[name] = String(value);
    if (name.indexOf('data-') === 0) el.dataset[_camel(name.slice(5))] = String(value);
  };
  el.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(el._attrs, name) ? el._attrs[name] : null);
  el.removeAttribute = (name) => {
    delete el._attrs[name];
    if (name.indexOf('data-') === 0) delete el.dataset[_camel(name.slice(5))];
  };
  el.appendChild = (child) => {
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') child.parentNode.removeChild(child);
    child.parentNode = el;
    el.children.push(child);
    return child;
  };
  el.removeChild = (child) => {
    const index = el.children.indexOf(child);
    if (index >= 0) el.children.splice(index, 1);
    child.parentNode = null;
    return child;
  };
  el.remove = () => { if (el.parentNode) el.parentNode.removeChild(el); };
  el.contains = (node) => { for (let n = node; n; n = n.parentNode) if (n === el) return true; return false; };
  el.addEventListener = (type, listener) => { (el._listeners[type] || (el._listeners[type] = [])).push(listener); };
  el.removeEventListener = () => {};
  el.querySelectorAll = (selector) => {
    const match = selectorMatcher(selector);
    const out = [];
    const visit = (node) => {
      for (const child of node.children || []) { if (match(child)) out.push(child); visit(child); }
    };
    visit(el);
    return out;
  };
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  el.closest = (selector) => {
    const match = selectorMatcher(selector);
    for (let node = el; node; node = node.parentNode) { if (node.nodeType === 1 && match(node)) return node; }
    return null;
  };
  return el;
}

function parseHtmlFragment(html) {
  const root = { nodeType: 11, children: [] };
  const stack = [{ el: root, tag: null }];
  const tagRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let match;
  while ((match = tagRe.exec(String(html || '')))) {
    if (match[0].indexOf('<!--') === 0) continue;
    if (match[5] !== undefined) {
      const text = _decodeEntities(match[5]);
      if (text) stack[stack.length - 1].el.children.push({ nodeType: 3, textContent: text, className: '' });
      continue;
    }
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrsStr = match[3] || '';
    const selfClose = match[4] === '/';
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) { if (stack[i].tag === tag) { stack.length = i; break; } }
      continue;
    }
    const node = makeEl(tag);
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]+))?/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(attrsStr))) {
      const name = attrMatch[1];
      const raw = attrMatch[3] !== undefined ? attrMatch[3] : (attrMatch[4] !== undefined ? attrMatch[4] : (attrMatch[2] || ''));
      const value = _decodeEntities(raw);
      if (name === 'class') node.className = value;
      else node.setAttribute(name, value);
    }
    const parent = stack[stack.length - 1].el;
    parent.children.push(node);
    node.parentNode = parent === root ? null : parent;
    if (!selfClose && !_VOID_TAGS.has(tag)) stack.push({ el: node, tag });
  }
  return root.children;
}

function makeBox() {
  const box = makeEl('div');
  box.id = 'detail-messages';
  return box;
}

/** The phone's `replaceTimelineHtml`: the markup replaces the box's children wholesale. */
function mountInto(box, html) {
  box.children.length = 0;
  for (const node of parseHtmlFragment(html)) box.appendChild(node);
  return box;
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => {
      const el = makeEl(tag);
      if (String(tag).toLowerCase() === 'template') {
        let frag = { nodeType: 11, children: [], get firstChild() { return this.children[0] || null; }, get firstElementChild() { return this.children[0] || null; } };
        Object.defineProperty(el, 'innerHTML', {
          configurable: true,
          get() { return el._rawHtml || ''; },
          set(value) { el._rawHtml = String(value == null ? '' : value); frag = { nodeType: 11, children: parseHtmlFragment(el._rawHtml), get firstChild() { return this.children[0] || null; }, get firstElementChild() { return this.children[0] || null; } }; },
        });
        Object.defineProperty(el, 'content', { configurable: true, get() { return frag; } });
      }
      return el;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener: () => {},
    documentElement: makeEl('html'),
    body: makeEl('body'),
  };
  return doc;
}

// ── page globals, then the REAL renderer and store ────────────────────────────────────────────────
globalThis.escHtml = escHtml;
globalThis.window = { document: fakeDocument() };
globalThis.document = globalThis.window.document;
if (typeof globalThis.DOMPurify === 'undefined') globalThis.DOMPurify = undefined;
globalThis.DisclosureState = DisclosureState;
Object.assign(globalThis, require('../public/js/core/message-origin.js'));
globalThis.TurnActivityFold = require('../public/js/core/turn-activity-fold.js');

delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');

// ── the phone's three functions, sliced out of the real bytes ─────────────────────────────────────
function appFunctionSource(name) {
  return extractFunctionSource(APP_SOURCE, name, { kind: 'function', sourcePath: APP_PATH }).text;
}

/**
 * A realm whose globals are exactly what these app.js functions resolve at call time on the phone
 * (`window.DisclosureState` from the core module tag, `state.detail`, the session-id getter) plus the
 * helpers the PRE-FIX implementation used. `mobileMessageKeyForText` is gone from app.js now,
 * so it is extracted only when present — the pre-fix build needs it, the fixed one does not.
 */
function loadPhoneRealm() {
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    window: { DisclosureState },
    state: { detail: { expandedMessageKeys: new Set() } },
    activeTimelineExpansionSessionId: () => 'sess-1',
    // Only the pre-fix `annotateMobileMessageKeys` reads this source array (the fixed one ignores it).
    normalizeMobileReviewMessage: (record) => record,
    timelineMessageKey: (item) => 'stable:' + ((item && (item.stableKey || item.eventId)) || ''),
  });
  for (const name of ['annotateMobileMessageKeys', 'toggleMobileMsgExpand', 'wireMobileMsgExpandButtons', 'mobileMessageKeyForText']) {
    try {
      vm.runInContext(appFunctionSource(name), context, { filename: `m/app.js#${name}` });
    } catch (error) {
      if (!/not found$/.test(String(error && error.message))) throw error;
      // Post-fix app.js no longer declares this helper — expected.
    }
  }
  return context;
}

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
const at = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-11-26T10:00:00.000Z');
const LONG_REPLY = 'The long answer explains the whole thing in detail. '.repeat(40); // > 1500 chars

/**
 * 21 records with an ABSOLUTE `historyIndex` 400..420 (what lib/session-messages-page.js stamps and
 * what buildTurns puts into `data-msg-idx`), one of them a duplicate of another (the phone dedupes,
 * so its local array is shorter than the ordinals suggest), and the last one a long assistant reply.
 */
function buildRecords() {
  const records = [{ role: 'user', kind: 'user_prompt', provenance: 'human', text: 'Explain it', historyIndex: 400, timestamp: at(T0) }];
  for (let n = 1; n <= 18; n += 1) {
    records.push({ role: 'assistant', kind: 'assistant_final', text: `Reply number ${n}: short.`, stableKey: `sk-${n}`, historyIndex: 400 + n, timestamp: at(T0 + n * 1000) });
  }
  // The duplicate: same identity AND same text as record sk-3 — the phone's dedupeMobileReviewMessages
  // drops one copy, shifting every later array position.
  records.push({ role: 'assistant', kind: 'assistant_final', text: 'Reply number 3: short.', stableKey: 'sk-3', historyIndex: 419, timestamp: at(T0 + 3000) });
  records.push({ role: 'assistant', kind: 'assistant_final', text: LONG_REPLY, stableKey: 'sk-long', historyIndex: 420, timestamp: at(T0 + 20 * 1000) });
  return records;
}

/** The phone's conversation render: MR.buildTurns(...).map(renderReviewTurn).join('') (app.js:9778). */
function renderConversation(records) {
  return MR.buildTurns(records, { sessionId: 'sess-1' }).map((turn) => MR.renderReviewTurn(turn)).join('');
}

function lastExpandButton(box) {
  const buttons = box.querySelectorAll('.msg-expand');
  return buttons[buttons.length - 1] || null;
}

// ══ contract tests ════════════════════════════════════════════════════════════════════════════════

test('require() works in Node and the module is the page global on both shells', () => {
  assert.equal(typeof DisclosureState, 'object');
  assert.equal(typeof DisclosureState.recordIdentity, 'function');
  assert.equal(DisclosureState.MAX_KEYS_PER_SESSION, 500);
  assert.equal(DisclosureState.ALIAS_MIN_CHARS, 80);
  assert.equal(DisclosureState.ALIAS_PREFIX_CHARS, 240);
  const desktop = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const phone = fs.readFileSync(path.join(ROOT, 'public/m/index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(ROOT, 'public/m/sw.js'), 'utf8');
  const init = fs.readFileSync(path.join(ROOT, 'server/init/12.js'), 'utf8');
  assert.ok(desktop.includes('<script src="js/core/disclosure-state.js?v=__CTM_ASSET_EPOCH__"></script>'), 'desktop page loads it');
  assert.ok(phone.includes('<script src="/js/core/disclosure-state.js?v=__CTM_MOBILE_ASSET__"></script>'), 'phone page loads it');
  assert.ok(sw.includes("'/js/core/disclosure-state.js?v=__CTM_MOBILE_ASSET__'"), 'phone service worker precaches it');
  const listed = `'${PROJECT_DIR}/${CORE_MODULE_REL}'`;
  assert.equal(init.split(listed).length - 1, 2, 'both server/init/12.js shell lists name it exactly once each');
  // Loaded before the renderer on the phone page (the shell whose annotate path needs it).
  assert.ok(phone.indexOf('/js/core/disclosure-state.js') < phone.indexOf('/js/message-renderer/core.js'), 'phone: core module precedes the renderer');
});

test('identity comes from the record; ordinals and parentUuid never do', () => {
  assert.equal(DisclosureState.recordIdentity({ historyIndex: 5, msgIdx: 5, parentUuid: 'p' }), '');
  assert.equal(DisclosureState.recordIdentity({ stableKey: 's', eventId: 'e' }), 'id:s');
  assert.equal(DisclosureState.recordIdentity({ uuid: 'u' }), 'id:u');
  assert.equal(DisclosureState.recordIdentity({ eventId: 'e' }), 'id:e');
  assert.equal(DisclosureState.recordIdentity({ data: { eventId: 'de', uuid: 'du' } }), 'id:de');
  assert.equal(DisclosureState.recordIdentity({ historyRowUuid: 'h', recordKey: 'r' }), 'id:h');
  assert.equal(DisclosureState.recordIdentity({ stableKey: 's', parentUuid: 'p', historyIndex: 9 }), 'id:s');
  assert.equal(DisclosureState.recordIdentity(null), '');
});

test('an alias match keeps a reply open when its key changes; another session never', () => {
  DisclosureState._reset();
  const alias = DisclosureState.recordAlias({ role: 'assistant' }, LONG_REPLY);
  assert.ok(alias.startsWith('fp:assistant:'), 'alias is fp:<role>:<normalised prefix>');
  const host = { dataset: { disclosureKind: 'msg', disclosureKey: 'id:e1', disclosureAlias: alias } };
  assert.equal(DisclosureState.remember(host, true, 'sid'), true);
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:e1', ''), true, 'the key itself matches');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:s1', alias), true, 'the alias matches across the id change');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:s1', ''), false);
  assert.equal(DisclosureState.isOpen('other-sid', 'msg', 'id:e1', ''), false, 'state is per session');
  assert.equal(DisclosureState.isOpen('sid', 'tool', 'id:e1', ''), false, 'state is per kind');
  // A host with no identity stores nothing.
  assert.equal(DisclosureState.remember({ dataset: { disclosureKind: 'msg' } }, true, 'sid'), false);
});

test('the 501st key evicts the least-recently-touched; absence never prunes', () => {
  DisclosureState._reset();
  const keyHost = (key) => ({ dataset: { disclosureKind: 'msg', disclosureKey: key, disclosureAlias: '' } });
  for (let i = 0; i < 500; i += 1) DisclosureState.remember(keyHost(`id:k${i}`), true, 'sid');
  DisclosureState.remember(keyHost('id:k0'), true, 'sid'); // touch k0 -> most recent
  DisclosureState.remember(keyHost('id:k500'), true, 'sid'); // 501st -> evicts the LRU (k1)
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k1', ''), false, 'the least-recently-touched key was evicted');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k0', ''), true, 'the touched key survived');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k500', ''), true, 'the new key is stored');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k2', ''), true, 'its neighbours survived');
  // Reading/pruning: absence never deletes, and remember(el,false) is the only explicit delete.
  DisclosureState.isOpen('sid', 'msg', 'id:k0', '');
  DisclosureState.apply(null, 'sid');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k0', ''), true, 'reads and applies never prune');
  DisclosureState.remember(keyHost('id:k0'), false, 'sid');
  assert.equal(DisclosureState.isOpen('sid', 'msg', 'id:k0', ''), false, 'remember(el,false) closes it');
});

test('apply restores a stored host, leaves an unstored one exactly as rendered', () => {
  DisclosureState._reset();
  const box = makeBox();
  mountInto(box, '<div class="msg-text collapsed" data-disclosure-kind="msg" data-disclosure-key="id:a"></div>'
    + '<button class="msg-expand visible">Show more</button>'
    + '<div class="msg-text collapsed" data-disclosure-kind="msg" data-disclosure-key="id:b"></div>'
    + '<button class="msg-expand visible">Show more</button>');
  DisclosureState.remember({ dataset: { disclosureKind: 'msg', disclosureKey: 'id:a', disclosureAlias: '' } }, true, 'sid');
  const opened = DisclosureState.apply(box, 'sid');
  const hosts = box.querySelectorAll('.msg-text');
  assert.equal(opened, 1);
  assert.equal(hosts[0].classList.contains('collapsed'), false, 'the stored host opens');
  assert.equal(hosts[0].nextElementSibling.textContent, 'Show less');
  assert.equal(hosts[0].nextElementSibling.getAttribute('aria-expanded'), 'true');
  assert.equal(hosts[1].classList.contains('collapsed'), true, 'the unstored host is untouched');
  assert.equal(hosts[1].nextElementSibling.textContent, 'Show more');
  // Idempotent.
  assert.equal(DisclosureState.apply(box, 'sid'), 1);
  assert.equal(DisclosureState.apply(box, 'sid'), 1);
});

test('hostAttrs escapes attribute values and omits empty key/alias', () => {
  assert.equal(DisclosureState.hostAttrs('msg', { historyIndex: 3 }, 'short'), '', 'no key, text too short -> no attributes');
  const attrs = DisclosureState.hostAttrs('msg', { stableKey: 's"<&>' }, LONG_REPLY);
  assert.ok(attrs.startsWith(' data-disclosure-kind="msg"'));
  assert.ok(attrs.includes('data-disclosure-key="id:s&quot;&lt;&amp;&gt;"'), 'the value is HTML-escaped');
  const aliasOnly = DisclosureState.hostAttrs('msg', { historyIndex: 3 }, LONG_REPLY);
  assert.ok(aliasOnly.includes('data-disclosure-alias="fp:assistant:'), 'alias-only host still carries kind + alias');
  assert.equal(aliasOnly.includes('data-disclosure-key'), false);
});

// ══ The regression ═════════════════════════════════════════════════════════════════════

test('public/m/app.js no longer reads dataset.msgIdx (the ordinal reverse-map cannot return)', () => {
  assert.equal(APP_SOURCE.includes('dataset.msgIdx'), false);
});

test('the renderer stamps identity on the collapsible host', () => {
  DisclosureState._reset();
  const box = mountInto(makeBox(), renderConversation(buildRecords()));
  const host = lastExpandButton(box).previousElementSibling;
  assert.ok(host.classList.contains('collapsed'), 'the long reply renders collapsed');
  assert.equal(host.dataset.disclosureKind, 'msg');
  assert.equal(host.dataset.disclosureKey, 'id:sk-long');
  assert.ok(String(host.dataset.disclosureAlias || '').startsWith('fp:assistant:'));
});

test('expanding the latest reply survives a live append + full re-render', () => {
  DisclosureState._reset();
  const phone = loadPhoneRealm();
  const records = buildRecords();
  const box = makeBox();

  // 1. First render, through the phone's own path.
  mountInto(box, renderConversation(records));
  phone.annotateMobileMessageKeys(box, records, 'conversation');
  phone.wireMobileMsgExpandButtons(box);

  const button = lastExpandButton(box);
  assert.ok(button, 'the long reply has a Show-more button');
  const host = button.previousElementSibling;
  assert.ok(host && host.classList.contains('msg-text'), 'the button sits beside its .msg-text host');

  // The phone's own toggle (app.js handleDetailMessagesClick calls toggleMobileMsgExpand).
  assert.equal(phone.toggleMobileMsgExpand(button), true);
  assert.equal(host.classList.contains('collapsed'), false, 'tapped open');
  phone.wireMobileMsgExpandButtons(box);
  assert.equal(button.textContent, 'Show less');

  // 2. A live update: one more record appended, then a FULL re-render (renderUnifiedTimeline ->
  //    replaceTimelineHtml -> annotate -> wireMobileMsgExpandButtons).
  const withUpdate = records.concat([{ role: 'assistant', kind: 'assistant_final', text: 'One more thing.', stableKey: 'sk-new', historyIndex: 421, timestamp: at(T0 + 21 * 1000) }]);
  mountInto(box, renderConversation(withUpdate));
  phone.annotateMobileMessageKeys(box, withUpdate, 'conversation');
  phone.wireMobileMsgExpandButtons(box);

  const after = lastExpandButton(box);
  const afterHost = after.previousElementSibling;
  assert.equal(afterHost.classList.contains('collapsed'), false, 'the reply is STILL expanded after the re-render');
  assert.equal(after.textContent, 'Show less');
  assert.equal(after.getAttribute('aria-expanded'), 'true');
});

test('the same reply stays open when its live id is replaced by the durable row (alias case)', () => {
  DisclosureState._reset();
  const phone = loadPhoneRealm();
  const records = buildRecords();
  const box = makeBox();
  mountInto(box, renderConversation(records));
  phone.annotateMobileMessageKeys(box, records, 'conversation');
  phone.wireMobileMsgExpandButtons(box);
  const button = lastExpandButton(box);
  assert.equal(phone.toggleMobileMsgExpand(button), true);

  // The re-render delivers the durable row: a different id, the same body text.
  const swapped = records.map((record) => (record.stableKey === 'sk-long'
    ? Object.assign({}, record, { stableKey: undefined, eventId: undefined, uuid: 'durable-uuid', data: { uuid: 'durable-uuid' } })
    : record));
  mountInto(box, renderConversation(swapped));
  phone.annotateMobileMessageKeys(box, swapped, 'conversation');
  phone.wireMobileMsgExpandButtons(box);
  const after = lastExpandButton(box);
  assert.equal(after.previousElementSibling.classList.contains('collapsed'), false,
    'the alias carries the open state across the live -> durable id change');
});

test('"Full log": the flat renderer mode is wired the same way and stays consistent', () => {
  DisclosureState._reset();
  const phone = loadPhoneRealm();
  const box = makeBox();
  // Exactly the row markup public/m/app.js#renderMobileMessage emits in "Full log" mode: an article
  // carrying data-mobile-event-key and a .message-body. Nothing collapses in this mode, so there is no
  // .msg-expand host to restore — what must hold is that the row still receives its identity, and that
  // a re-render neither throws nor loses it.
  const flatRow = (key, text) => `<article class="message-row peer" data-mobile-event-key="${key}">`
    + `<div class="message-head"><span>Assistant</span></div>`
    + `<div class="message-body">${escHtml(text)}</div></article>`;
  const page = flatRow('ev-1', 'first') + flatRow('ev-2', 'second');
  mountInto(box, page);
  phone.annotateMobileMessageKeys(box);
  phone.wireMobileMsgExpandButtons(box);
  assert.equal(box.querySelectorAll('.msg-expand').length, 0, 'Full log has no Show-more host');
  const bodies = box.querySelectorAll('.message-body');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].dataset.disclosureKind, 'msg');
  assert.equal(bodies[1].dataset.disclosureKey, 'id:ev-2');
  // A live update repaints the same shape: identity is re-stamped, and applying the store is a no-op
  // rather than a throw (there is no collapsed host to disagree with it).
  mountInto(box, page);
  phone.annotateMobileMessageKeys(box);
  phone.wireMobileMsgExpandButtons(box);
  assert.equal(box.querySelectorAll('.message-body')[1].dataset.disclosureKey, 'id:ev-2');
  assert.equal(box.querySelectorAll('.message-body')[0].dataset.disclosureAlias, undefined, 'the flat mode sets no alias');
});
